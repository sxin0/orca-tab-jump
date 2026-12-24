import {
  atom,
  Badge,
  Button,
  EmptyState,
  Heading,
  List,
  ListItem,
  plugin,
  read,
  Row,
  set,
  Stack,
  Text,
  Textarea,
  update
} from 'orca'

type SearchMatch = {
  key: string
  group: 'open' | 'chat' | 'history'
  action: 'focus-terminal' | 'open-editor' | 'open-workspace' | 'resume-session'
  title: string
  description: string
  badge: string
  workspaceId: string | null
  terminalId?: string
  filePath?: string
  agent?: string
  sessionId?: string
}

type ParsedRef = {
  hasExplicitPrefix: boolean
  orcaTabId: string | null
  tabKind: string | null
  orcaSessionId: string | null
  terminalTabId: string | null
  browserPageId: string | null
  filePath: string | null
  bareUuid: string | null
}

type SearchResponse = {
  parsed: ParsedRef | null
  matches: SearchMatch[]
  error: string | null
}

type ActivateResponse = {
  ok: boolean
  message: string
}

const query = atom('')
const loading = atom(false)
const matches = atom<SearchMatch[]>([])
const parsed = atom<ParsedRef | null>(null)
const statusText = atom<string | null>(null)
const statusTone = atom<'success' | 'danger' | 'neutral'>('neutral')
const recentQueries = atom<string[]>('recentQueries', [], { persist: 'plugin' })

let searchTimer: ReturnType<typeof setTimeout> | null = null
let searchSeq = 0

function recordRecent(raw: string): void {
  const trimmed = raw.trim()
  if (!trimmed) return
  update(recentQueries, (prev) => [trimmed, ...prev.filter((item) => item !== trimmed)].slice(0, 6))
}

async function runSearch(rawValue?: string): Promise<void> {
  const value = (rawValue ?? read(query)).trim()
  if (!value) {
    set(matches, [])
    set(parsed, null)
    set(statusText, null)
    return
  }
  const seq = ++searchSeq
  set(loading, true)
  set(statusText, null)
  try {
    const res = (await plugin.request('tabJump.search', { raw: value })) as SearchResponse
    if (seq !== searchSeq) return
    set(parsed, res.parsed)
    set(matches, res.matches ?? [])
    if (res.error) {
      set(statusTone, 'danger')
      set(statusText, res.error)
    }
  } catch (err) {
    if (seq !== searchSeq) return
    set(statusTone, 'danger')
    set(statusText, err instanceof Error ? err.message : String(err))
  } finally {
    if (seq === searchSeq) {
      set(loading, false)
    }
  }
}

function handleQueryChange(next: string): void {
  set(query, next)
  if (searchTimer) {
    clearTimeout(searchTimer)
  }
  if (!next.trim()) {
    set(matches, [])
    set(parsed, null)
    set(statusText, null)
    return
  }
  searchTimer = setTimeout(() => {
    void runSearch(next)
  }, 180)
}

async function handleActivate(item: SearchMatch): Promise<void> {
  recordRecent(read(query))
  set(statusTone, 'neutral')
  set(statusText, '正在跳转/恢复…')
  try {
    const res = (await plugin.request('tabJump.activate', item)) as ActivateResponse
    set(statusTone, res.ok ? 'success' : 'danger')
    set(statusText, res.message)
  } catch (err) {
    set(statusTone, 'danger')
    set(statusText, err instanceof Error ? err.message : String(err))
  }
}

function iconFor(item: SearchMatch): 'terminal' | 'file-text' | 'bot' | 'play' {
  if (item.action === 'focus-terminal') return 'terminal'
  if (item.action === 'open-editor') return 'file-text'
  if (item.action === 'open-workspace') return 'bot'
  return 'play'
}

export default function Panel() {
  const currentQuery = read(query)
  const isLoading = read(loading)
  const items = read(matches)
  const ref = read(parsed)
  const status = read(statusText)
  const tone = read(statusTone)
  const recents = read(recentQueries)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>Tab & Session Jump</Heading>
        {isLoading ? <Badge tone="accent">Searching…</Badge> : null}
      </Row>

      <Textarea
        label="Tab Reference / Session ID"
        labelHidden
        rows={4}
        placeholder={
          '粘贴 orcaTabId / orcaSessionId / 裸 UUID 或历史标题…\n支持多行粘贴，Cmd+Enter 查找'
        }
        value={currentQuery}
        onChange={handleQueryChange}
        onSubmit={(val) => void runSearch(val)}
      />

      <Row gap="xs" justify="between">
        <Row gap="xs">
          <Button
            variant="solid"
            icon="search"
            disabled={!currentQuery.trim() || isLoading}
            onPress={() => void runSearch()}
          >
            查找
          </Button>
          <Button
            variant="ghost"
            disabled={!currentQuery}
            onPress={() => handleQueryChange('')}
          >
            清空
          </Button>
        </Row>
        {ref ? (
          <Row gap="xs">
            {ref.tabKind ? <Badge tone="accent">{ref.tabKind}</Badge> : null}
            {ref.orcaSessionId ? <Badge tone="neutral">session</Badge> : null}
          </Row>
        ) : null}
      </Row>

      {status ? (
        <Text size="xs" tone={tone === 'neutral' ? undefined : tone}>
          {status}
        </Text>
      ) : null}

      {items.length > 0 ? (
        <List label="匹配结果">
          {items.map((item) => (
            <ListItem
              key={item.key}
              title={item.title}
              description={item.description}
              icon={iconFor(item)}
              onPress={() => void handleActivate(item)}
            >
              <Badge tone={item.group === 'open' ? 'success' : 'accent'}>{item.badge}</Badge>
            </ListItem>
          ))}
        </List>
      ) : currentQuery.trim() && !isLoading ? (
        <EmptyState
          icon="search"
          title="未找到匹配的标签页或历史会话"
          description="请确认 ID 是否正确，或历史会话是否在本机 Agent Session History 中。"
        />
      ) : null}

      {recents.length > 0 && !currentQuery.trim() ? (
        <Stack gap="xs">
          <Text muted size="xs" weight="medium">
            最近查找
          </Text>
          <List label="最近查找">
            {recents.map((entry) => (
              <ListItem
                key={entry}
                title={entry.replace(/\s*\r?\n\s*/g, ' ')}
                icon="search"
                onPress={() => {
                  set(query, entry)
                  void runSearch(entry)
                }}
              />
            ))}
          </List>
        </Stack>
      ) : null}
    </Stack>
  )
}
