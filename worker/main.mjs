import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parseTabReference } from './parse.mjs'

const execFileAsync = promisify(execFile)
// Must start with alphanumeric to block CLI flag injection (`--*`), bounded to 256 chars.
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/
const PLUGIN_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+(?:-[a-z0-9]+)*$/

function eq(a, b) {
  return Boolean(a && b && String(a).toLowerCase() === String(b).toLowerCase())
}

function shortId(id) {
  const s = String(id ?? '')
  return s.length > 14 ? `${s.slice(0, 8)}…${s.slice(-4)}` : s
}

function expandAndNormalizePath(rawPath) {
  let s = String(rawPath ?? '').trim().replace(/\\/g, '/')
  if (!s) return ''
  if (s === '~' || s.startsWith('~/')) {
    const home = homedir().replace(/\\/g, '/').replace(/\/+$/, '')
    s = s === '~' ? home : `${home}/${s.slice(2)}`
  }
  const driveMatch = /^([a-zA-Z]):(\/.*)?$/.exec(s)
  if (driveMatch) {
    const rest = posix.normalize(driveMatch[2] || '/')
    return `${driveMatch[1].toLowerCase()}:${rest}`
  }
  return s.startsWith('/') ? posix.normalize(s) : s
}

function comparablePath(normalizedPath) {
  return /^[a-z]:\//i.test(normalizedPath) || process.platform === 'win32'
    ? normalizedPath.toLowerCase()
    : normalizedPath
}

function resolveWorkspaceRelativeFile(workspaces, rawFilePath) {
  const targetNorm = expandAndNormalizePath(rawFilePath)
  if (!targetNorm) return null
  const targetCmp = comparablePath(targetNorm)

  // Match deepest workspace path first so nested worktrees beat enclosing folder workspaces.
  const candidates = workspaces
    .map((ws) => {
      const wsNorm = expandAndNormalizePath(ws.path).replace(/\/+$/, '')
      return { ws, wsNorm, wsCmp: comparablePath(wsNorm) }
    })
    .filter((entry) => entry.wsNorm.length > 0)
    .sort((a, b) => b.wsCmp.length - a.wsCmp.length)

  for (const { ws, wsNorm, wsCmp } of candidates) {
    if (targetCmp.startsWith(`${wsCmp}/`)) {
      const relativePath = targetNorm.slice(wsNorm.length + 1)
      const segments = relativePath.split('/').filter(Boolean)
      if (
        segments.length > 0 &&
        !segments.includes('..') &&
        !segments.includes('.') &&
        !/^[a-z]:/i.test(relativePath)
      ) {
        return { owner: ws, relativePath: segments.join('/') }
      }
    }
  }
  return null
}

function resolveListedWorkspace(
  workspaces,
  workspaceById,
  rawWorkspaceId,
  workspaceKind,
  launchDirectory
) {
  if (rawWorkspaceId) {
    if (workspaceById.has(rawWorkspaceId)) return workspaceById.get(rawWorkspaceId)
    const folderPrefixed = rawWorkspaceId.startsWith('folder:')
      ? rawWorkspaceId
      : `folder:${rawWorkspaceId}`
    if (workspaceKind === 'folder' && workspaceById.has(folderPrefixed)) {
      return workspaceById.get(folderPrefixed)
    }
    if (workspaceById.has(folderPrefixed)) {
      return workspaceById.get(folderPrefixed)
    }
    const embeddedPath = rawWorkspaceId.includes('::')
      ? rawWorkspaceId.slice(rawWorkspaceId.indexOf('::') + 2)
      : null
    const candidatePath = embeddedPath || launchDirectory
    if (candidatePath) {
      const targetCmp = comparablePath(expandAndNormalizePath(candidatePath).replace(/\/+$/, ''))
      const byPath = workspaces.find(
        (w) => comparablePath(expandAndNormalizePath(w.path).replace(/\/+$/, '')) === targetCmp
      )
      if (byPath) return byPath
    }
  }
  if (launchDirectory) {
    const targetCmp = comparablePath(expandAndNormalizePath(launchDirectory).replace(/\/+$/, ''))
    return (
      workspaces.find(
        (w) => comparablePath(expandAndNormalizePath(w.path).replace(/\/+$/, '')) === targetCmp
      ) ?? null
    )
  }
  return null
}

function resolveOwnPluginKeys() {
  const keys = []
  try {
    const pluginRootName = basename(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
    if (PLUGIN_KEY_RE.test(pluginRootName)) {
      keys.push(pluginRootName)
    }
  } catch {
    // ignore
  }
  for (const fallback of ['local.tab-jump', 'sxin0.tab-jump']) {
    if (!keys.includes(fallback)) keys.push(fallback)
  }
  return keys
}

let cachedOrcaCliBin = undefined

function resolveOrcaCliExecutable() {
  if (cachedOrcaCliBin !== undefined) return cachedOrcaCliBin

  const envCmd = process.env.ORCA_CLI_COMMAND?.trim()
  if (envCmd && existsSync(envCmd)) {
    cachedOrcaCliBin = envCmd
    return cachedOrcaCliBin
  }

  const candidates = []
  const userData = process.env.ORCA_USER_DATA_PATH?.trim()
  const resourcesPath = process.env.ORCA_APP_RESOURCES_PATH?.trim()
  const binName =
    process.platform === 'win32'
      ? 'orca.exe'
      : process.platform === 'linux'
        ? 'orca-ide'
        : 'orca'

  if (userData) {
    candidates.push(
      join(userData, 'cli', 'bin', process.platform === 'win32' ? 'orca-dev.cmd' : 'orca-dev')
    )
  }
  if (resourcesPath) {
    candidates.push(join(resourcesPath, 'bin', binName))
  }
  if (process.execPath) {
    const execDir = dirname(process.execPath)
    candidates.push(
      join(execDir, '..', 'Resources', 'bin', binName),
      join(execDir, '..', '..', '..', '..', 'Resources', 'bin', binName),
      join(execDir, 'resources', 'bin', binName)
    )
  }
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      join(homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'),
      '/usr/local/bin/orca',
      '/opt/homebrew/bin/orca',
      join(homedir(), '.local', 'bin', 'orca')
    )
  } else if (process.platform === 'linux') {
    candidates.push(
      join(homedir(), '.local', 'bin', 'orca-ide'),
      '/usr/local/bin/orca-ide',
      '/usr/bin/orca-ide'
    )
  } else if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    candidates.push(
      join(process.env.LOCALAPPDATA, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'),
      join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    )
  }

  const found = candidates.find((p) => p && existsSync(p))
  // Never fall back to bare 'orca' on Linux (conflicts with GNOME Orca screen reader).
  cachedOrcaCliBin = found ?? (process.platform === 'linux' ? 'orca-ide' : 'orca')
  return cachedOrcaCliBin
}

function resolveSessionDomainDbPath() {
  if (process.env.ORCA_USER_DATA_PATH?.trim()) {
    const domainDb = join(process.env.ORCA_USER_DATA_PATH.trim(), 'agent-session-domain.db')
    return existsSync(domainDb) ? domainDb : null
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config')
  const candidates = [
    join(homedir(), 'Library', 'Application Support', 'orca', 'agent-session-domain.db'),
    join(xdgConfig, 'orca', 'agent-session-domain.db'),
    process.env.APPDATA ? join(process.env.APPDATA, 'orca', 'agent-session-domain.db') : ''
  ]
  return candidates.find((p) => p && existsSync(p)) ?? null
}

/**
 * Read-only parameterized lookup in Orca's local `agent-session-domain.db` via `node:sqlite`
 * with busy_timeout, defensive mode, attach=0, query_only=ON, and trusted_schema=OFF.
 */
async function locateInSessionDomainDb({ sessionId, tabId }) {
  const dbPath = resolveSessionDomainDbPath()
  if (!dbPath) return null
  const cleanSession = sessionId && SAFE_ID_RE.test(sessionId) ? sessionId : null
  const cleanTab = tabId && SAFE_ID_RE.test(tabId) ? tabId : null
  if (!cleanSession && !cleanTab) return null

  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbPath, {
      readOnly: true,
      timeout: 1500,
      defensive: true,
      limits: { attach: 0 }
    })
    try {
      db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;')

      const hasMeta = Boolean(
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_session_store_meta'"
          )
          .get()
      )
      let resolvedSessionId = cleanSession
      if (!resolvedSessionId && cleanTab) {
        const tabRow = db
          .prepare(
            'SELECT session_id FROM agent_session_tabs WHERE lower(tab_id) = lower(?) LIMIT 1'
          )
          .get(cleanTab)
        if (tabRow?.session_id) {
          resolvedSessionId = String(tabRow.session_id)
        }
      }
      const lookupId = resolvedSessionId || cleanTab
      const forgottenFilter = hasMeta
        ? "AND NOT EXISTS (SELECT 1 FROM agent_session_store_meta AS m WHERE m.key = 'journal.forgotten-chat:' || r.session_id)"
        : ''
      const row = db
        .prepare(
          `SELECT r.session_id,
                  r.adopted_native_id,
                  json_extract(r.record_json, '$.provider') AS provider,
                  json_extract(r.record_json, '$.location') AS location,
                  json_extract(r.record_json, '$.launchDirectory') AS launch_directory,
                  COALESCE(
                    json_extract(r.record_json, '$.conversationName'),
                    json_extract(r.record_json, '$.providerConversationTitle.title')
                  ) AS name
           FROM agent_session_records AS r
           WHERE (lower(r.session_id) = lower(?) OR lower(r.adopted_native_id) = lower(?))
             ${forgottenFilter}
           LIMIT 1`
        )
        .get(lookupId, lookupId)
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
        launchDirectory: row.launch_directory || null,
        workspaceId: location?.workspaceId || null,
        workspaceKind: location?.workspaceKind || null,
        executionHostId: location?.executionHostId || 'local'
      }
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

/** Best-effort local CLI lookup for all live places of a chat/agent session. */
async function locateViaOrcaCli(sessionId) {
  if (!sessionId || !SAFE_ID_RE.test(sessionId)) return []
  try {
    const cli = resolveOrcaCliExecutable()
    const { stdout } = await execFileAsync(cli, ['agent', 'show', `--id=${sessionId}`, '--json'], {
      timeout: 3000,
      maxBuffer: 1024 * 1024
    })
    const data = JSON.parse(stdout)
    const places = Array.isArray(data?.result?.places) ? data.result.places : []
    return places
      .filter((place) => place?.worktreeId)
      .map((place) => ({
        sessionId: place.orcaSessionId ?? data?.result?.orcaSessionId ?? sessionId,
        workspaceId: place.worktreeId,
        kind: place.kind ?? data?.result?.kind ?? 'chat',
        agent: place.agent ?? null,
        title: place.title ?? `Chat ${shortId(sessionId)}`,
        state: place.state ?? null,
        workspaceName: place.workspace ?? null
      }))
  } catch {
    return []
  }
}

async function mapConcurrent(items, concurrency, iteratee, signal) {
  let index = 0
  const count = Math.min(concurrency, items.length)
  const workers = Array.from({ length: count }, async () => {
    while (index < items.length) {
      if (signal?.aborted) return
      const current = items[index++]
      await iteratee(current)
    }
  })
  await Promise.all(workers)
}

/** @type {import('orca/worker').Activate} */
export default async function activate(orca) {
  let pendingFocusAt = 0

  orca.commands.register('tabJump.open', async () => {
    const cli = resolveOrcaCliExecutable()
    const candidates = resolveOwnPluginKeys()
    pendingFocusAt = Date.now()
    for (const key of candidates) {
      try {
        await execFileAsync(cli, ['plugin', 'open', `--plugin=${key}`, '--panel=jump'], {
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

  orca.panels.handle('tabJump.panelReady', async () => {
    return { shouldFocus: Date.now() - pendingFocusAt < 5000 }
  })

  orca.panels.handle('tabJump.closePanel', async () => {
    await orca.host.call('commands.run', { action: 'sidebar.right.toggle' }).catch(() => {})
    return { ok: true }
  })

  orca.panels.handle('tabJump.search', async ({ raw }, context) => {
    const signal = context?.signal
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
    if (signal?.aborted) return { parsed, matches: [], error: null }
    const workspaceById = new Map(workspaces.map((w) => [w.id, w]))

    // 1. Browser tab match only when explicitly specified (`browserPageId:` or `tabKind: browser`).
    if (
      parsed?.hasExplicitPrefix &&
      (parsed.browserPageId || (parsed.tabKind === 'browser' && parsed.orcaTabId))
    ) {
      const pageId = parsed.browserPageId || parsed.orcaTabId
      if (pageId && SAFE_ID_RE.test(pageId)) {
        matches.push({
          key: `browser:${pageId.toLowerCase()}`,
          group: 'open',
          action: 'focus-browser',
          title: `Browser Page (${shortId(pageId)})`,
          description: `切换并聚焦浏览器标签页 ${pageId}`,
          badge: 'Browser',
          workspaceId: null,
          browserPageId: pageId
        })
      }
    }

    // 2. Open editor file match (converted to workspace-relative path for `editor.open`).
    if (parsed?.filePath) {
      const resolvedFile = resolveWorkspaceRelativeFile(workspaces, parsed.filePath)
      if (resolvedFile) {
        const { owner, relativePath } = resolvedFile
        matches.push({
          key: `editor:${owner.id}:${relativePath}`,
          group: 'open',
          action: 'open-editor',
          title: relativePath.split('/').pop() || relativePath,
          description: `${owner.name} · ${relativePath}`,
          badge: 'Editor',
          workspaceId: owner.id,
          relativePath
        })
      }
    }

    // Resolve Orca sessionId <-> native provider sessionId <-> workspaceId from local session DB.
    const dbRecord = parsed
      ? await locateInSessionDomainDb({
          sessionId: parsed.orcaSessionId,
          tabId: parsed.orcaTabId
        })
      : null
    if (signal?.aborted) return { parsed, matches: [], error: null }

    const candidateSessionIds = new Set()
    for (const id of [parsed?.orcaSessionId, dbRecord?.sessionId, dbRecord?.nativeSessionId]) {
      if (id) candidateSessionIds.add(String(id).toLowerCase())
    }

    // 3. Scan open terminals & live agents across workspaces with bounded concurrency (8).
    if (parsed && parsed.tabKind !== 'browser' && parsed.tabKind !== 'editor') {
      const targetTerminalIds = [parsed.terminalTabId, parsed.orcaTabId].filter(Boolean)

      await mapConcurrent(
        workspaces,
        8,
        async (ws) => {
          const [agentsRes, termsRes] = await Promise.all([
            orca.host.call('agents.list', { workspaceId: ws.id }).catch(() => ({ agents: [] })),
            orca.host.call('terminal.list', { workspaceId: ws.id }).catch(() => ({ terminals: [] }))
          ])
          if (signal?.aborted) return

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
        },
        signal
      )
    }

    if (signal?.aborted) return { parsed, matches: [], error: null }

    // 4. Locate all live places for a structured chat via `orca agent show`.
    const primaryOrcaSessionId = dbRecord?.sessionId ?? parsed?.orcaSessionId ?? null
    if (primaryOrcaSessionId) {
      const places = await locateViaOrcaCli(primaryOrcaSessionId)
      for (const located of places) {
        const listedWs = resolveListedWorkspace(
          workspaces,
          workspaceById,
          located.workspaceId,
          null,
          null
        )
        const targetWorkspaceId = listedWs?.id ?? null
        if (!targetWorkspaceId) continue
        const key = `chat-ws:${targetWorkspaceId}:${String(located.sessionId).toLowerCase()}`
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          seenKeys.add(`session:${String(located.sessionId).toLowerCase()}`)
          if (dbRecord?.sessionId) seenKeys.add(`session:${dbRecord.sessionId.toLowerCase()}`)
          if (dbRecord?.nativeSessionId) {
            seenKeys.add(`session:${dbRecord.nativeSessionId.toLowerCase()}`)
          }
          matches.push({
            key,
            group: 'open',
            action: 'open-workspace',
            title: located.title || `Chat (${shortId(located.sessionId)})`,
            description: `${listedWs.name || located.workspaceName || targetWorkspaceId}${located.state ? ` · ${located.state}` : ''} · 已打开，仅切工作区`,
            badge: located.kind === 'chat' ? 'Open Chat' : 'Open Agent',
            workspaceId: targetWorkspaceId,
            workspaceName: listedWs.name || located.workspaceName || targetWorkspaceId,
            sessionId: located.sessionId
          })
        }
      }
    }

    if (signal?.aborted) return { parsed, matches: [], error: null }

    // 5. Search historical agent sessions (exact match on orcaSessionId/nativeSessionId, or fuzzy text).
    let matchedHistory = false
    if (orca.host.has('agent.listSessions')) {
      const { sessions = [] } = await orca.host
        .call('agent.listSessions', { limit: 200 })
        .catch(() => ({ sessions: [] }))
      if (signal?.aborted) return { parsed, matches: [], error: null }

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
        const listedWs =
          resolveListedWorkspace(workspaces, workspaceById, s.workspaceId, null, null) ??
          resolveListedWorkspace(
            workspaces,
            workspaceById,
            dbRecord?.workspaceId,
            dbRecord?.workspaceKind,
            dbRecord?.launchDirectory
          )
        const key = `history:${s.agent}:${String(s.sessionId).toLowerCase()}`
        if (seenKeys.has(key)) continue
        seenKeys.add(key)
        matchedHistory = true
        const isStructuredChat = Boolean(
          dbRecord &&
            (eq(dbRecord.sessionId, s.sessionId) || eq(dbRecord.nativeSessionId, s.sessionId))
        )
        const isFolderWorkspace = Boolean(listedWs?.kind === 'folder')
        matches.push({
          key,
          group: 'history',
          action: 'resume-session',
          title: s.title || `${s.agent} (${shortId(s.sessionId)})`,
          description: `${s.agent}${listedWs ? ` · ${listedWs.name}` : ' · 原工作区已移除'}${s.branch ? ` · ${s.branch}` : ''} · ${s.messageCount} msgs${isStructuredChat || isFolderWorkspace ? ' · 仅切工作区' : ''}`,
          badge: isStructuredChat ? 'Chat History' : s.running ? 'Running' : 'Resume',
          workspaceId: listedWs?.id ?? null,
          workspaceName: listedWs?.name ?? null,
          agent: s.agent,
          sessionId: s.sessionId,
          isStructuredChat,
          isFolderWorkspace
        })
      }
    }

    // 6. Fallback to local session DB record (covers closed chats beyond the 200-item scan).
    if (dbRecord && !matchedHistory) {
      const listedWs = resolveListedWorkspace(
        workspaces,
        workspaceById,
        dbRecord.workspaceId,
        dbRecord.workspaceKind,
        dbRecord.launchDirectory
      )
      const sessionKey = `session:${String(dbRecord.sessionId).toLowerCase()}`
      const key = `db-record:${String(dbRecord.sessionId).toLowerCase()}`
      if (!seenKeys.has(sessionKey) && !seenKeys.has(key)) {
        seenKeys.add(key)
        matches.push({
          key,
          group: 'history',
          action: listedWs ? 'open-workspace' : 'resume-session',
          title: dbRecord.name || `${dbRecord.provider || 'Chat'} (${shortId(dbRecord.sessionId)})`,
          description: `${listedWs ? `${listedWs.name}${listedWs.branch ? ` · ${listedWs.branch}` : ''} · 仅切工作区` : '原工作区已移除'}${dbRecord.nativeSessionId ? ` · native ${shortId(dbRecord.nativeSessionId)}` : ''}`,
          badge: listedWs ? 'Chat History' : 'Unavailable',
          workspaceId: listedWs?.id ?? null,
          workspaceName: listedWs?.name ?? null,
          agent: dbRecord.provider || undefined,
          sessionId: dbRecord.nativeSessionId || undefined,
          isStructuredChat: true,
          isFolderWorkspace: Boolean(listedWs?.kind === 'folder')
        })
      }
    }

    return { parsed, matches, error: null }
  })

  orca.panels.handle('tabJump.activate', async (item) => {
    try {
      if (item.action === 'focus-browser') {
        if (!item.browserPageId || !SAFE_ID_RE.test(item.browserPageId)) {
          return { ok: false, message: '无效的浏览器页面 ID' }
        }
        const cli = resolveOrcaCliExecutable()
        await execFileAsync(
          cli,
          ['tab', 'switch', `--page=${item.browserPageId}`, '--focus', '--json'],
          { timeout: 3000 }
        )
        return { ok: true, message: `已切换到浏览器标签页：${shortId(item.browserPageId)}` }
      }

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
          path: item.relativePath
        })
        return { ok: true, message: `已打开文件：${item.title}` }
      }

      if (item.action === 'open-workspace') {
        if (!item.workspaceId) {
          return { ok: false, tone: 'err', message: '原工作区已不存在，无法跳转。' }
        }
        await orca.host.call('workspace.open', { workspaceId: item.workspaceId })
        const wsLabel = item.workspaceName ? `「${item.workspaceName}」` : ''
        return {
          ok: true,
          tone: 'warn',
          copyText: item.title,
          message: item.isStructuredChat
            ? `已切换到工作区${wsLabel}。受 Orca 插件 API 限制，原生 Chat 历史无法自动恢复，可复制标题在历史智能体会话中搜索。`
            : `已切换到工作区${wsLabel}。受 Orca 插件 API 限制，无法自动聚焦到 Chat 标签页，请点击顶部对应标签。`
        }
      }

      if (item.action === 'resume-session') {
        let workspaceId = item.workspaceId
        let fellBackToActive = false
        if (!workspaceId) {
          const ctx = await orca.host.call('workspace.readContext', {}).catch(() => null)
          workspaceId = ctx?.workspaceId ?? null
          fellBackToActive = Boolean(workspaceId)
        }
        if (!workspaceId) {
          return { ok: false, tone: 'err', message: '未找到可恢复的目标工作区，请先打开一个工作区。' }
        }
        await orca.host.call('workspace.open', { workspaceId })
        if (item.isStructuredChat || item.isFolderWorkspace) {
          const wsLabel = item.workspaceName ? `「${item.workspaceName}」` : ''
          return {
            ok: true,
            tone: 'warn',
            copyText: item.title,
            message: item.isStructuredChat
              ? `已切换到工作区${wsLabel}。受 Orca 插件 API 限制，原生 Chat 历史（如 Antigravity）无法自动恢复，可复制标题在历史智能体会话中搜索打开。`
              : `已切换到目录工作区${wsLabel}。受 Orca 插件 API 限制，目录工作区历史会话暂无法自动恢复，可复制标题在历史智能体会话中搜索打开。`
          }
        }
        if (item.agent && item.sessionId) {
          try {
            const resumed = await orca.host.call('agent.resume', {
              workspaceId,
              agent: item.agent,
              sessionId: item.sessionId
            })
            if (resumed?.terminalId) {
              await orca.host
                .call('terminal.focus', { terminalId: resumed.terminalId })
                .catch(() => {})
            }
            const suffix = fellBackToActive ? '（原工作区已移除，已在当前工作区恢复）' : ''
            return {
              ok: true,
              tone: 'ok',
              message: resumed?.started
                ? `已恢复历史会话${suffix}：${item.title}`
                : `会话已在运行，已聚焦终端：${item.title}`
            }
          } catch (resumeErr) {
            return {
              ok: true,
              tone: 'warn',
              copyText: item.title,
              message: `已切换到所属工作区，终端自动恢复受限：${resumeErr instanceof Error ? resumeErr.message : String(resumeErr)}`
            }
          }
        }
        return { ok: true, tone: 'ok', message: `已跳转到所属工作区：${item.title}` }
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
