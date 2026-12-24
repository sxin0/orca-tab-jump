import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parseTabReference } from './parse.mjs'

const execFileAsync = promisify(execFile)
const SAFE_ID_RE = /^[a-zA-Z0-9_.:-]+$/

function eq(a, b) {
  return Boolean(a && b && String(a).toLowerCase() === String(b).toLowerCase())
}

function shortId(id) {
  const s = String(id ?? '')
  return s.length > 14 ? `${s.slice(0, 8)}…${s.slice(-4)}` : s
}

function normalizePath(p) {
  return String(p ?? '').replace(/\\/g, '/')
}

function resolveSessionDomainDbPath() {
  const candidates = [
    join(homedir(), 'Library', 'Application Support', 'orca', 'agent-session-domain.db'),
    join(homedir(), '.config', 'orca', 'agent-session-domain.db'),
    join(process.env.APPDATA || '', 'orca', 'agent-session-domain.db')
  ]
  return candidates.find((p) => p && existsSync(p)) ?? null
}

/**
 * Read-only lookup in Orca's local `agent-session-domain.db` to map between
 * `orcaSessionId`, `tab_id`, and `adopted_native_id` (provider session ID)
 * and recover the owning `workspaceId` + `provider` even for closed chats.
 */
async function locateInSessionDomainDb({ sessionId, tabId }) {
  const dbPath = resolveSessionDomainDbPath()
  if (!dbPath) return null
  const cleanSession = sessionId && SAFE_ID_RE.test(sessionId) ? sessionId : null
  const cleanTab = tabId && SAFE_ID_RE.test(tabId) ? tabId : null
  if (!cleanSession && !cleanTab) return null

  const parseRow = (row) => {
    if (!row) return null
    let location = null
    try {
      location = typeof row.location === 'string' ? JSON.parse(row.location) : row.location
    } catch {
      location = null
    }
    return {
      sessionId: row.session_id || null,
      nativeSessionId: row.adopted_native_id || null,
      provider: row.provider || null,
      name: row.name || null,
      workspaceId: location?.workspaceId || null,
      workspaceKind: location?.workspaceKind || null,
      executionHostId: location?.executionHostId || 'local'
    }
  }

  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      let resolvedSessionId = cleanSession
      if (!resolvedSessionId && cleanTab) {
        const tabRow = db
          .prepare('SELECT session_id FROM agent_session_tabs WHERE tab_id = ? LIMIT 1')
          .get(cleanTab)
        if (tabRow?.session_id) {
          resolvedSessionId = tabRow.session_id
        }
      }
      const lookupId = resolvedSessionId || cleanTab
      const row = db
        .prepare(
          `SELECT session_id, adopted_native_id,
                  json_extract(record_json, '$.provider') AS provider,
                  json_extract(record_json, '$.location') AS location,
                  json_extract(record_json, '$.name') AS name
           FROM agent_session_records
           WHERE lower(session_id) = lower(?) OR lower(adopted_native_id) = lower(?)
           LIMIT 1`
        )
        .get(lookupId, lookupId)
      return parseRow(row)
    } finally {
      db.close()
    }
  } catch {
    // Fallback to read-only sqlite3 CLI if node:sqlite is unavailable.
    try {
      const lookupId = (cleanSession || cleanTab).replace(/'/g, "''")
      const sql = `SELECT session_id, adopted_native_id, json_extract(record_json, '$.provider') AS provider, json_extract(record_json, '$.location') AS location, json_extract(record_json, '$.name') AS name FROM agent_session_records WHERE lower(session_id) = lower('${lookupId}') OR lower(adopted_native_id) = lower('${lookupId}') LIMIT 1;`
      const { stdout } = await execFileAsync('sqlite3', ['-readonly', '-json', dbPath, sql], {
        timeout: 2000
      })
      const rows = JSON.parse(stdout || '[]')
      return parseRow(rows[0])
    } catch {
      return null
    }
  }
}

/** Best-effort local CLI lookup for live chat/agent sessions (`orca agent show <id> --json`). */
async function locateViaOrcaCli(sessionId) {
  if (!sessionId || !SAFE_ID_RE.test(sessionId)) return null
  try {
    const { stdout } = await execFileAsync('orca', ['agent', 'show', sessionId, '--json'], {
      timeout: 3000,
      maxBuffer: 1024 * 1024
    })
    const data = JSON.parse(stdout)
    const place = data?.result?.places?.[0]
    if (!place?.worktreeId) return null
    return {
      sessionId: place.orcaSessionId ?? data?.result?.orcaSessionId ?? sessionId,
      workspaceId: place.worktreeId,
      kind: place.kind ?? data?.result?.kind ?? 'chat',
      agent: place.agent ?? null,
      title: place.title ?? `Chat ${shortId(sessionId)}`,
      state: place.state ?? null,
      workspaceName: place.workspace ?? null
    }
  } catch {
    return null
  }
}

/** @type {import('orca/worker').Activate} */
export default async function activate(orca) {
  orca.commands.register('tabJump.open', async () => {
    const candidates = [
      orca.pluginKey,
      orca.plugin?.key,
      'local.tab-jump',
      'sxin0.tab-jump'
    ].filter((key, index, list) => Boolean(key) && list.indexOf(key) === index)
    for (const key of candidates) {
      try {
        await execFileAsync('orca', ['plugin', 'open', key, '--panel', 'jump'], {
          timeout: 3000
        })
        orca.panels.post('tabJump.focusInput', {})
        setTimeout(() => orca.panels.post('tabJump.focusInput', {}), 80)
        return { opened: true, pluginKey: key }
      } catch {
        // Try next plugin key (dev vs git-installed)
      }
    }
    return { opened: false }
  })

  orca.panels.handle('tabJump.search', async ({ raw }) => {
    const query = String(raw ?? '').trim()
    if (!query) {
      return { parsed: null, matches: [], error: null }
    }

    const parsed = parseTabReference(query)
    const matches = []
    const seenKeys = new Set()

    const { workspaces = [] } = await orca.host.call('workspace.list', {}).catch(() => ({
      workspaces: []
    }))
    const workspaceById = new Map(workspaces.map((w) => [w.id, w]))

    // Resolve Orca sessionId <-> native provider sessionId <-> workspaceId from local session DB.
    const dbRecord = parsed
      ? await locateInSessionDomainDb({
          sessionId: parsed.orcaSessionId,
          tabId: parsed.orcaTabId
        })
      : null

    const candidateSessionIds = new Set()
    for (const id of [
      parsed?.orcaSessionId,
      dbRecord?.sessionId,
      dbRecord?.nativeSessionId
    ]) {
      if (id) candidateSessionIds.add(String(id).toLowerCase())
    }

    // 1. Open editor file match when `filePath` is provided.
    if (parsed?.filePath) {
      const targetPath = normalizePath(parsed.filePath)
      const owner = workspaces.find((ws) => {
        const wsPath = normalizePath(ws.path).replace(/\/+$/, '')
        return wsPath && (targetPath === wsPath || targetPath.startsWith(`${wsPath}/`))
      })
      if (owner) {
        matches.push({
          key: `editor:${owner.id}:${parsed.filePath}`,
          group: 'open',
          action: 'open-editor',
          title: parsed.filePath.split(/[\\/]/).pop() || parsed.filePath,
          description: `${owner.name} · ${parsed.filePath}`,
          badge: 'Editor',
          workspaceId: owner.id,
          filePath: parsed.filePath
        })
      }
    }

    // 2. Scan open terminals & live agents across workspaces when looking up an ID.
    if (parsed && parsed.tabKind !== 'browser' && parsed.tabKind !== 'editor') {
      const targetTerminalIds = [parsed.terminalTabId, parsed.orcaTabId].filter(Boolean)

      await Promise.all(
        workspaces.map(async (ws) => {
          const [agentsRes, termsRes] = await Promise.all([
            orca.host.call('agents.list', { workspaceId: ws.id }).catch(() => ({ agents: [] })),
            orca.host.call('terminal.list', { workspaceId: ws.id }).catch(() => ({ terminals: [] }))
          ])

          for (const agent of agentsRes.agents ?? []) {
            if (
              agent.sessionId &&
              candidateSessionIds.has(String(agent.sessionId).toLowerCase()) &&
              agent.terminalId
            ) {
              const key = `open-term:${agent.terminalId}`
              if (!seenKeys.has(key)) {
                seenKeys.add(key)
                seenKeys.add(`session:${String(agent.sessionId).toLowerCase()}`)
                matches.push({
                  key,
                  group: 'open',
                  action: 'focus-terminal',
                  title: agent.title || `${agent.agent || 'Agent'} (${shortId(agent.sessionId)})`,
                  description: `${ws.name}${ws.branch ? ` · ${ws.branch}` : ''} · ${agent.state}`,
                  badge: 'Open Terminal',
                  workspaceId: ws.id,
                  terminalId: agent.terminalId
                })
              }
            }
          }

          for (const term of termsRes.terminals ?? []) {
            if (targetTerminalIds.some((id) => eq(term.id, id))) {
              const key = `open-term:${term.id}`
              if (!seenKeys.has(key)) {
                seenKeys.add(key)
                matches.push({
                  key,
                  group: 'open',
                  action: 'focus-terminal',
                  title: term.title || `Terminal (${shortId(term.id)})`,
                  description: `${ws.name}${ws.branch ? ` · ${ws.branch}` : ''}`,
                  badge: 'Open Terminal',
                  workspaceId: ws.id,
                  terminalId: term.id
                })
              }
            }
          }
        })
      )
    }

    // 3. Locate live structured chat via `orca agent show`.
    const primaryOrcaSessionId = dbRecord?.sessionId ?? parsed?.orcaSessionId ?? null
    if (primaryOrcaSessionId) {
      const located = await locateViaOrcaCli(primaryOrcaSessionId)
      if (located && located.workspaceId) {
        const ws = workspaceById.get(located.workspaceId)
        const key = `chat-ws:${located.workspaceId}:${located.sessionId}`
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          matches.push({
            key,
            group: 'open',
            action: 'open-workspace',
            title: located.title || `Chat (${shortId(located.sessionId)})`,
            description: `${ws?.name || located.workspaceName || located.workspaceId}${located.state ? ` · ${located.state}` : ''} · 已打开，跳转所属工作区`,
            badge: located.kind === 'chat' ? 'Open Chat' : 'Open Agent',
            workspaceId: located.workspaceId,
            sessionId: located.sessionId
          })
        }
      }
    }

    // 4. Search historical agent sessions (matching both orcaSessionId and mapped nativeSessionId,
    //    or fuzzy title/branch match for plain text queries).
    let matchedHistory = false
    if (orca.host.has('agent.listSessions')) {
      const { sessions = [] } = await orca.host
        .call('agent.listSessions', { limit: 200 })
        .catch(() => ({ sessions: [] }))

      const lowerQuery = query.toLowerCase()
      const historyHits =
        candidateSessionIds.size > 0
          ? sessions.filter((s) => candidateSessionIds.has(String(s.sessionId).toLowerCase()))
          : sessions
              .filter((s) => {
                const haystack = `${s.title ?? ''} ${s.agent ?? ''} ${s.branch ?? ''} ${s.sessionId ?? ''}`.toLowerCase()
                return haystack.includes(lowerQuery)
              })
              .slice(0, 12)

      for (const s of historyHits) {
        if (seenKeys.has(`session:${String(s.sessionId).toLowerCase()}`)) {
          continue
        }
        const ws = s.workspaceId ? workspaceById.get(s.workspaceId) : null
        const key = `history:${s.agent}:${s.sessionId}`
        if (seenKeys.has(key)) continue
        seenKeys.add(key)
        matchedHistory = true
        matches.push({
          key,
          group: 'history',
          action: 'resume-session',
          title: s.title || `${s.agent} (${shortId(s.sessionId)})`,
          description: `${s.agent}${ws ? ` · ${ws.name}` : ''}${s.branch ? ` · ${s.branch}` : ''} · ${s.messageCount} msgs`,
          badge: s.running ? 'Running' : 'Resume',
          workspaceId: s.workspaceId ?? dbRecord?.workspaceId ?? null,
          agent: s.agent,
          sessionId: s.sessionId
        })
      }
    }

    // 5. Fallback to local session DB record (covers closed chats or sessions beyond the 200-item scan).
    if (dbRecord?.workspaceId && !matchedHistory) {
      const ws = workspaceById.get(dbRecord.workspaceId)
      const resumeId = dbRecord.nativeSessionId || dbRecord.sessionId
      const canResume = Boolean(dbRecord.provider && resumeId)
      const key = `db-record:${dbRecord.sessionId}`
      if (!seenKeys.has(key) && !seenKeys.has(`chat-ws:${dbRecord.workspaceId}:${dbRecord.sessionId}`)) {
        seenKeys.add(key)
        matches.push({
          key,
          group: 'history',
          action: canResume ? 'resume-session' : 'open-workspace',
          title: dbRecord.name || `${dbRecord.provider || 'Chat'} (${shortId(dbRecord.sessionId)})`,
          description: `${ws?.name || dbRecord.workspaceId}${ws?.branch ? ` · ${ws.branch}` : ''}${dbRecord.nativeSessionId ? ` · native ${shortId(dbRecord.nativeSessionId)}` : ''}`,
          badge: canResume ? 'Restore' : 'Workspace',
          workspaceId: dbRecord.workspaceId,
          agent: dbRecord.provider || undefined,
          sessionId: resumeId || undefined
        })
      }
    }

    return { parsed, matches, error: null }
  })

  orca.panels.handle('tabJump.activate', async (item) => {
    try {
      if (item.action === 'focus-terminal') {
        const res = await orca.host.call('terminal.focus', { terminalId: item.terminalId })
        return {
          ok: true,
          message: res?.focused
            ? `已跳转到终端：${item.title}`
            : `已切换到目标工作区：${item.title}`
        }
      }

      if (item.action === 'open-editor') {
        await orca.host.call('workspace.open', { workspaceId: item.workspaceId })
        await orca.host.call('editor.open', {
          workspaceId: item.workspaceId,
          path: item.filePath
        })
        return { ok: true, message: `已打开文件：${item.title}` }
      }

      if (item.action === 'open-workspace') {
        await orca.host.call('workspace.open', { workspaceId: item.workspaceId })
        return {
          ok: true,
          message: `已跳转到所属工作区：${item.title}`
        }
      }

      if (item.action === 'resume-session') {
        let workspaceId = item.workspaceId
        if (!workspaceId) {
          const ctx = await orca.host.call('workspace.readContext', {}).catch(() => null)
          workspaceId = ctx?.workspaceId ?? null
        }
        if (!workspaceId) {
          return { ok: false, message: '未找到可恢复的目标工作区，请先打开一个工作区。' }
        }
        await orca.host.call('workspace.open', { workspaceId })
        if (item.agent && item.sessionId) {
          const resumed = await orca.host.call('agent.resume', {
            workspaceId,
            agent: item.agent,
            sessionId: item.sessionId
          })
          if (resumed?.terminalId) {
            await orca.host.call('terminal.focus', { terminalId: resumed.terminalId }).catch(() => {})
          }
          return {
            ok: true,
            message: resumed?.started
              ? `已恢复历史会话：${item.title}`
              : `会话已在运行，已聚焦终端：${item.title}`
          }
        }
        return { ok: true, message: `已跳转到所属工作区：${item.title}` }
      }

      return { ok: false, message: '未知操作类型' }
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err)
      }
    }
  })
}
