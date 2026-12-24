import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseTabReference } from './parse.mjs'

const SESSION_A = '67e09b03-9a77-4afe-8437-531ebb75b110'
const SESSION_B = '3502c3d2-3716-484c-8776-2f46cd270ac4'

describe('parseTabReference', () => {
  it('parses multi-line Copy Tab ID blocks', () => {
    assert.deepEqual(
      parseTabReference(
        `orcaTabId: structured-agent-session-${SESSION_A}\ntabKind: chat\norcaSessionId: ${SESSION_A}`
      ),
      {
        hasExplicitPrefix: true,
        orcaTabId: `structured-agent-session-${SESSION_A}`,
        tabKind: 'chat',
        orcaSessionId: SESSION_A,
        terminalTabId: null,
        browserPageId: null,
        filePath: null,
        bareUuid: null
      }
    )
  })

  it('parses concatenated single-line paste and preserves embedded field names in filePath', () => {
    assert.deepEqual(
      parseTabReference(
        `orcaTabId: tab-2 tabKind: editor filePath: /repo/myorcaSessionId:notes.ts`
      ),
      {
        hasExplicitPrefix: true,
        orcaTabId: 'tab-2',
        tabKind: 'editor',
        orcaSessionId: null,
        terminalTabId: null,
        browserPageId: null,
        filePath: '/repo/myorcaSessionId:notes.ts',
        bareUuid: null
      }
    )
  })

  it('unwraps backticks and quotes around IDs', () => {
    assert.equal(parseTabReference(`\`orca_session_id:${SESSION_A}\``)?.orcaSessionId, SESSION_A)
    assert.equal(parseTabReference(`"${SESSION_B.toUpperCase()}"`)?.bareUuid, SESSION_B)
  })

  it('rejects leading-dash CLI flag injection payloads', () => {
    assert.equal(parseTabReference('orca_session_id:--help'), null)
    assert.equal(parseTabReference('orcaSessionId: --version'), null)
  })
})
