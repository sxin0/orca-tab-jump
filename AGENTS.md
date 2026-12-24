# Tab & Session Jump (`orca-tab-jump`) 维护指南

> 本文件为 `orca-tab-jump` 插件仓库的唯一项目级架构与维护真相源。

## 1. 仓库信息与文件结构

- **GitHub 仓库**：`https://github.com/sxin0/orca-tab-jump`（Topic：`orca-plugin`）
- **插件 Key**：开发态 `local.tab-jump`，Git / 社区安装态 `sxin0.tab-jump`
- **目录结构**：
  - `orca-plugin.json`：Manifest v2（`trusted-worker`、Host API `1`、`engines.orca >= 1.4.291`、`ui: "html"`、`whenHidden: "keep"`、`Mod+J` 全局快捷键）
  - `worker/parse.mjs`：6 键白名单 Tab Reference / `orcaSessionId` / 裸 UUID 解析器（纯函数、零外部依赖）
  - `worker/parse.test.mjs`：`node:test` 核心解析单测
  - `worker/main.mjs`：Node Worker，注册命令 `tabJump.open` 及面板处理器 `tabJump.search`、`tabJump.activate`、`tabJump.panelReady`、`tabJump.closePanel`
  - `src/panel.html`：独立 HTML 面板（继承 Orca `--orca-*` 主题变量、单行粘贴规范化、`↑↓`/`Enter`/`Esc` 全键盘导航、纯 DOM 渲染）
  - `README.md` / `LICENSE`：用户文档与 MIT 协议

## 2. 核心设计约束与红线

1. **输入与命令安全**：
   - 所有 ID 必须通过 `SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/` 校验（禁止 `-` 开头，防止 CLI Flag 注入与过长参数）。
   - 调用 Orca CLI 必须使用显式键值参数（`--id=`、`--plugin=`、`--page=`）并通过 `resolveOrcaCliExecutable()` 解析跨平台可执行文件（Linux 下必须为 `orca-ide`，严禁回退裸 `orca`）。
2. **文件与路径规范**：
   - `orca.host.call('editor.open', { workspaceId, path })` **必须传工作区内相对路径**（经 `resolveWorkspaceRelativeFile()` 剥离前缀、展开 `~/`、按最深工作区路径匹配、过滤 `..`）。
   - POSIX 路径保留大小写敏感；仅 Windows 盘符路径折叠大小写。
3. **本机 SQLite 只读兜底规范**：
   - `resolveSessionDomainDbPath()` 严格优先 `process.env.ORCA_USER_DATA_PATH`，防止开发版串读正式版库。
   - 仅使用 `node:sqlite` 的 `DatabaseSync(dbPath, { readOnly: true, timeout: 1500, defensive: true, limits: { attach: 0 } })` + `PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;`，全部参数化查询，严禁拼接 SQL；读取 `conversationName` / `providerConversationTitle.title` 并过滤 `journal.forgotten-chat:`。
4. **面板安全与交互**：
   - `src/panel.html` 在 `'unsafe-inline'` CSP 下运行，**严禁使用 `innerHTML` 拼接动态内容**，所有节点用 `document.createElement` / `textContent` / `replaceChildren` 构建。
   - 输入框边框用 `--orca-input`，背景用 `--orca-muted`。
   - 监听 Worker 推送事件必须用 `orca.plugin.on(...)`（不能用 `orca.on(...)`）。
   - 保持 `isActivating` 激活防重入锁与 `suppressNextInput` 防止粘贴双重搜索。
   - 宿主 `orca plugin open` 不会将系统焦点移交进跨进程隔离 guest，切勿依赖 `visibilitychange` 或假设跨进程抢焦点生效。
5. **去重与恢复**：
   - 命中已打开 Chat 时，必须把 `orcaSessionId` 与 `adopted_native_id` 同时写入小写 `seenKeys`（`session:<id>`），防止同一会话同时出现在「已打开」和「历史会话」。
   - 原生 Structured Chat 与 Folder Workspace 禁止盲调 `agent.resume`，平滑降级为 `workspace.open` 跳转并提示。

## 3. 本地开发与验证命令

```bash
# 1. 运行单测
node --test worker/parse.test.mjs

# 2. 校验 Manifest 与 Host API 静态合规
orca plugin validate .
orca plugin check .

# 3. 仅改 JS/HTML 代码（未改 manifest 权限/版本/快捷键）时重启 Worker 即可热生效
orca plugin restart local.tab-jump

# 4. 直接测试 Worker handler（不依赖 UI）
orca plugin dev request local.tab-jump tabJump.search --data '{"raw":"orcaSessionId: <uuid>"}' --json

# 5. 查看 Worker 日志
orca plugin logs local.tab-jump

# 6. 修改了 orca-plugin.json 的 version / capabilities / commands / keybindings 时重新加载并审批
orca plugin dev reload .
# 按输出提示执行：
# orca plugin dev reload . --approve <fingerprint>
```

## 4. 发版与社区目录更新 SOP

`stablyai/orca-community-plugins` 是通过 GitHub Topic `orca-plugin` 与 Git Tag 自动抓取生成的，**不要向社区仓库手改 `orca-catalog.json` 提 PR**。

每次发布新版本严格按以下顺序执行：

1. **修改代码并自检**：
   - 运行 `node --test worker/parse.test.mjs`、`orca plugin validate .`、`orca plugin check .` 全部通过。
2. **递增版本号**：
   - 修改 `orca-plugin.json` 中的 `"version"`（如 `1.1.1` → `1.1.2`）。
   - **红线**：社区 `releases.lock.json` 是只追加（append-only）账本，**严禁复用已发布版本号或移动/强推已有 Tag**，否则会被自动拒绝。
3. **提交并推送 `main`**：
   ```bash
   git add -A
   git commit -m "feat(tab-jump): 简明中文描述"
   git push origin main
   ```
4. **打新 Tag 并创建 GitHub Release**：
   ```bash
   git tag -a v1.1.2 -m "Release v1.1.2"
   git push origin v1.1.2
   gh release create v1.1.2 --repo sxin0/orca-tab-jump --title "v1.1.2" --notes "更新说明"
   ```
5. **（可选）查看社区收录状态**：
   ```bash
   gh api repos/stablyai/orca-community-plugins/contents/status.json --jq '.content' | base64 -d | jq '.repos["sxin0/orca-tab-jump"]'
   ```
   - `state: "listed"` 表示已正式收录；
   - `state: "rejected"` + `category: "under-review"` 表示 `trusted-worker` 代码正在等待社区审核。
