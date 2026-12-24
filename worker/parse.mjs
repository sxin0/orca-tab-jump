const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const VALID_EXTRACTED_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/
const CHAT_TAB_PREFIXES = ['structured-agent-session-', 'agent-session:']
const ORCA_SESSION_PREFIX = 'orca_session_id:'
const BOT_GROUP_MEMBER_PREFIX = 'bot-group-member-'

const LINE_FIELD_RE =
  /^(orcaTabId|tabKind|orcaSessionId|terminalTabId|browserPageId|filePath)\s*:\s*(.*)$/i
const INLINE_FIELD_ANCHOR_RE =
  /(orcaTabId|tabKind|orcaSessionId|terminalTabId|browserPageId|filePath)\s*:/gi

function unwrapQuotes(str) {
  if (
    str.length >= 2 &&
    ((str.startsWith('`') && str.endsWith('`')) ||
      (str.startsWith('"') && str.endsWith('"')) ||
      (str.startsWith("'") && str.endsWith("'")))
  ) {
    return str.slice(1, -1).trim()
  }
  return str
}

function sanitizeId(value) {
  const v = value ? unwrapQuotes(String(value).trim()) : ''
  return VALID_EXTRACTED_ID_RE.test(v) ? v : null
}

function extractEmbeddedChatSessionId(tabId) {
  if (!tabId) return null
  const lower = tabId.toLowerCase()
  for (const prefix of CHAT_TAB_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return sanitizeId(tabId.slice(prefix.length))
    }
  }
  return null
}

function parseTabKind(raw) {
  const lower = raw?.trim().toLowerCase()
  if (lower === 'terminal' || lower === 'chat' || lower === 'editor' || lower === 'browser') {
    return lower
  }
  return null
}

function stripOrcaSessionPrefix(value) {
  const trimmed = unwrapQuotes(value.trim())
  if (trimmed.toLowerCase().startsWith(ORCA_SESSION_PREFIX)) {
    return trimmed.slice(ORCA_SESSION_PREFIX.length).trim()
  }
  return trimmed
}

function parseFieldsFromLines(trimmed) {
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return null
  const fields = new Map()
  for (const line of lines) {
    const match = LINE_FIELD_RE.exec(line)
    if (!match) return null
    const key = match[1].toLowerCase()
    const value = match[2].trim()
    if (value && !fields.has(key)) {
      fields.set(key, value)
    }
  }
  return fields.size > 0 ? fields : null
}

function parseFieldsInline(trimmed) {
  INLINE_FIELD_ANCHOR_RE.lastIndex = 0
  const matches = []
  let match
  while ((match = INLINE_FIELD_ANCHOR_RE.exec(trimmed)) !== null) {
    if (matches.length === 0 && match.index !== 0) break
    const key = match[1].toLowerCase()
    matches.push({ key, keyStart: match.index, valueStart: match.index + match[0].length })
    if (key === 'filepath') break
  }
  if (matches.length === 0) return null
  const fields = new Map()
  for (let i = 0; i < matches.length; i++) {
    const valueEnd = i + 1 < matches.length ? matches[i + 1].keyStart : trimmed.length
    const value = trimmed.slice(matches[i].valueStart, valueEnd).trim()
    if (value && !fields.has(matches[i].key)) {
      fields.set(matches[i].key, value)
    }
  }
  return fields
}

export function parseTabReference(raw) {
  const initial = String(raw ?? '').trim()
  if (!initial) return null

  const isMultiLine = /[\r\n]/.test(initial)
  const trimmed = isMultiLine ? initial : unwrapQuotes(initial)
  if (!trimmed) return null

  const fields = isMultiLine ? parseFieldsFromLines(trimmed) : parseFieldsInline(trimmed)

  if (fields && fields.size > 0) {
    const orcaTabId = sanitizeId(fields.get('orcatabid'))
    const tabKind = parseTabKind(fields.get('tabkind'))
    const rawSession = fields.get('orcasessionid')
    const orcaSessionId =
      sanitizeId(rawSession ? stripOrcaSessionPrefix(rawSession) : null) ||
      extractEmbeddedChatSessionId(orcaTabId)
    const terminalTabId = sanitizeId(fields.get('terminaltabid'))
    const browserPageId = sanitizeId(fields.get('browserpageid'))
    const filePath = fields.get('filepath')?.trim() || null
    if (!orcaTabId && !orcaSessionId && !terminalTabId && !browserPageId && !filePath) {
      return null
    }
    return {
      hasExplicitPrefix: true,
      orcaTabId,
      tabKind,
      orcaSessionId,
      terminalTabId,
      browserPageId,
      filePath,
      bareUuid: null
    }
  }

  const lower = trimmed.toLowerCase()
  if (lower.startsWith(ORCA_SESSION_PREFIX)) {
    const id = sanitizeId(trimmed.slice(ORCA_SESSION_PREFIX.length))
    if (!id) return null
    return {
      hasExplicitPrefix: true,
      orcaTabId: null,
      tabKind: null,
      orcaSessionId: id,
      terminalTabId: null,
      browserPageId: null,
      filePath: null,
      bareUuid: null
    }
  }

  for (const prefix of CHAT_TAB_PREFIXES) {
    if (lower.startsWith(prefix)) {
      const id = sanitizeId(trimmed.slice(prefix.length))
      const tabId = sanitizeId(trimmed)
      if (!id || !tabId) return null
      return {
        hasExplicitPrefix: true,
        orcaTabId: tabId,
        tabKind: 'chat',
        orcaSessionId: id,
        terminalTabId: null,
        browserPageId: null,
        filePath: null,
        bareUuid: null
      }
    }
  }

  if (lower.startsWith(BOT_GROUP_MEMBER_PREFIX)) {
    const id = sanitizeId(trimmed)
    if (!id) return null
    return {
      hasExplicitPrefix: true,
      orcaTabId: null,
      tabKind: 'chat',
      orcaSessionId: id,
      terminalTabId: null,
      browserPageId: null,
      filePath: null,
      bareUuid: null
    }
  }

  if (UUID_RE.test(trimmed)) {
    const uuid = trimmed.toLowerCase()
    return {
      hasExplicitPrefix: false,
      orcaTabId: uuid,
      tabKind: null,
      orcaSessionId: uuid,
      terminalTabId: uuid,
      browserPageId: uuid,
      filePath: null,
      bareUuid: uuid
    }
  }

  return null
}
