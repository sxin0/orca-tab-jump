# Tab & Session Jump (`tab-jump`)

An Orca plugin that lets you quickly find, jump to, and restore open tabs or historical agent sessions by pasting copied Orca tab references, `orcaSessionId`, or bare UUIDs.

## Supported Inputs

- **Multi-line Copy Tab ID reference blocks**:
  ```text
  orcaTabId: structured-agent-session-67e09b03-9a77-4afe-8437-531ebb75b110
  tabKind: chat
  orcaSessionId: 67e09b03-9a77-4afe-8437-531ebb75b110
  ```
- **Single-line references & prefixes**: `orcaSessionId: <id>`, `orca_session_id:<id>`, `structured-agent-session-<id>`, `agent-session:<id>`, `browserPageId: <id>`, `filePath: <path>` (backticks/quotes automatically unwrapped)
- **Bare UUIDs**: e.g. `3502c3d2-3716-484c-8776-2f46cd270ac4`
- **Plain text**: fuzzy searches recent Agent Session History by title, branch, or agent.

## Capabilities

- Jump directly to open terminals (`terminal.focus`), editor files (`editor.open` via workspace-relative paths), and browser pages (`orca tab switch`).
- Resolve `orcaTabId` / `orcaSessionId` to native provider session IDs and owning workspaces (including closed chats via read-only `node:sqlite` lookup of local `agent-session-domain.db`).
- Resume historical CLI/agent sessions (`agent.listSessions` + `agent.resume`) and remember the last 6 queries.
- Global shortcut **`⌘J`** (`Ctrl+J` on Windows/Linux) to open the **Tab Jump** panel directly (customizable in Orca **Settings → Shortcuts**), with full keyboard navigation (`↑↓`, `Enter`, `Esc`).

## Install

```bash
orca plugin install https://github.com/sxin0/orca-tab-jump
```

Or load locally as a development plugin:

```bash
orca plugin dev load /path/to/orca-tab-jump
```

## Development & Release

See [AGENTS.md](./AGENTS.md) for the full architecture constraints, local testing/validation commands, and community release SOP (`orca-plugin` topic + semver Git tag + GitHub Release).
