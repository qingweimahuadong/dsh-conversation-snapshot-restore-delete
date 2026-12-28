# 用 AI 复刻 dsh-conversation-snapshot-restore-delete（最终版）

> 用途：把本文整段复制给另一个 DSH / DeepSeek 对话，让它按这份规格重建一个功能等价的插件。
> 目标不是“差不多能用”，而是复刻我们最终版本的行为，并绕开我们踩过的坑。
> 文中提到的路径、API 名称、字段名都是实际实现，不要凭印象改名。

## 0. 交付物

一个 DSH bundle，包名 `dsh-conversation-snapshot-restore-delete`，同时包含：

- `index.js`：Host 半区；
- `client.js`：浏览器半区；
- `lib/*.js`：存储、遍历、快照、删除、备份等模块；
- `restore-helper.ps1`、`restore-runner.js`、`restore-progress.ps1`：整机备份的离线还原链路；
- `cordis.patch.yml`：bundle patch；
- `package.json`、`README.md`、`LICENSE`、`icon.svg`、`locale/*.json`；
- `docs/RECREATE.md`（本文）。

安装方式：

```sh
dsh plugin --profile desktop add https://github.com/<owner>/dsh-conversation-snapshot-restore-delete
```

## 1. 能力总览

1. **新对话快照**：`session/created` 时立即拍工作目录快照；第一个 `user/message` 再确保一次；快照记录挂在 session 上。
2. **快照回滚**：还原缺失/被改文件，把快照之后新建的文件移入插件回收站，逐文件 sha256 校验；同时在快照页还原时删除该快照对应的对话（等于回滚这次对话）。
3. **删除旧对话**：按工具调用痕迹、文件 birth/mtime、跨会话引用，扫出记录目录、新建文件、被改文件、共享文件、附件、定时任务；确认后移入回收站并做残留检查。删除主对话时连带删除它的全部子智能体会话（Agent Teams 的 `origin:'subagent'` 会话），确认框写明「将同时删除 N 个子对话」。
4. **对话回收站**：删除对话/工作区/还原快照移走的文件与会话目录，按对话分组；子智能体对话作为「子对话」挂在主对话分组下面并标注「属于《主对话标题》」；还原对话会重新挂回原工作区并自动刷新页面。
5. **空对话草稿清理**：切走后约十秒永久删除没有消息的空草稿（可关）；不进回收站。
6. **整机备份/还原**：备份 `~/.dsh`、所有工作区、可选程序目录；离线 helper 关 DSH、跑 runner、写回文件、自动重启；带 cmd 风格进度窗口。
7. **UI**：设置页五个标签；会话行「⋯」有删除对话；工作区「⋯」有撤销新对话和彻底删除工作区；结果弹窗 + 提示音；批量删快照。

硬约束：插件不注册任何 agent 工具/命令，不读取对话正文；所有 host 响应只含 id、标题、路径、大小、时间、计数、错误码。AI 只接收路径/大小/时间/工具名等元数据。

## 2. 环境与安全边界

- DSH Desktop `^0.4.0-rc.1`（基线 0.4.0-rc.1），Windows 10/11 才能用整机备份的离线还原；其他平台仍可快照/删除，但 `desktopFacts()` 不通过。
- 所有 HTTP 路由前缀 `/conversation-snapshot`。
- 所有 POST 必须带请求头 `x-dsh-conversation-snapshot: 1`；Host 还要校验同源：`host` 为 `127.0.0.1` / `localhost` / `::1`，或 `origin` 为 `dsh-app://app` / loopback / 空。跨站直接 403。
- body 上限 256 KB。
- 数据目录：`$DSH_HOME/conversation-snapshot/`；备份默认 `%USERPROFILE%\dsh-backups`，必须在 `.dsh` 之外。
- 日志只写 id、路径、计数、错误码，绝不写消息正文。

## 3. 目录与模块

```
index.js                 Host：Runtime、HTTP 路由、hooks、sweep、空草稿 watcher、WorkspaceWatchers 生命周期
client.js                浏览器：设置页、菜单、回滚预览弹窗、任务进度面板、结果反馈、刷新/重载
lib/util.js              dshHome/dataDir/backupRoot、sha256、gzip、路径闸门、原子写、moveInto、pruneEmptyParents、pluginRoot/isPluginPath、protectedRoots/isProtectedPath（10s 缓存）
lib/store.js             index.json、manifest、blob、ledger、trash、备份记录、设置、ChangesHub（store.changes）
lib/changes.js           变更账本：ChangesHub / WorkspaceLedger、按天分片 append、加载上限、按字节裁剪、shared 标记、子会话→根解析
lib/watch.js             fs.watch(root,{recursive:true})、100ms 去抖、running/宽限期归属、忽略规则、写账本 + 行归属
lib/lines.js             行级归属：LRU 上一版内容、自实现 LCS diff、segs 映射、行级回滚（备份 + 切行 + 标记）、降级
lib/jobs.js              内存任务；create() 上挂 step/bump；snapshot 带 cancelRequested
lib/walk.js              元数据遍历；compileExcludes；skip/onSkip 回调
lib/ledger.js            DSH 归属/归档/置顶/定时任务/配置/目录清单
lib/workspace.js         DSH 0.4 workspace v3 归属/环境根、等待挂载、目录安全边界
lib/schedule.js          DSH 0.4 schedule `{items}` 分页、全状态读取、session/workspace 目标匹配
lib/snapshot.js          拍快照、回滚分析（analyseRestore）、回滚预览（previewRestore）、带取消的回滚执行
lib/sessions.js          listSessions/readEvents/readTitle/sessionDirectories/projectCacheFile/extractTraces/descendantsOf/ownershipFor
lib/scan.js              buildDeletionPlan（时间窗、created/modified/shared/delivered/scanned、cascade 子会话列表、protected 计数）
lib/purge.js             purgeSession/undoSession/cleanupSessionRecords/removeEmptyDraft/detachLive/purgeDescendants/cleanupDescendants
lib/residue.js           删除后残留扫描
lib/backup.js            整机备份、restore plan、WMI 拉 helper
lib/ai.js                metadata-only 的 AI 建议与失败修复
restore-helper.ps1       隐藏 worker：杀 DSH、跑 runner、隐藏控制台、清环境变量、启动 DSH
restore-runner.js        离线写回 manifest、删除多余文件、写 result
restore-progress.ps1     可见进度窗口（UTF-8 BOM），读 restore-progress.json
```

`package.json` 必须有：

```json
"dsh": { "bundle": { "patch": "./cordis.patch.yml" }, "client": { "platform": "web", "immediately": true, "inject": [] } }
```

`cordis.patch.yml` 只 insert 一行：

```yaml
- insert:
    - id: conversation-snapshot
      name: dsh-conversation-snapshot-restore-delete
```

## 4. 数据模型

### 4.1 index.json

```json
{
  "version": 3,
  "settings": { ... },
  "workspaces": {
    "<workspaceId>": { "workspaceId": "...", "title": "...", "environmentId": "...", "roots": [], "snapshots": [ ... ] },
    "<legacyPathHash>": { "path": "...", "snapshots": [ ... ] }
  },
  "sessions": { "<sessionId>": { "snapshotId": "snap-...", "createdAt": 0, "lastActivityAt": 0 } },
  "backups": [ { "id": "bk-...", "name": "...", "createdAt": 0, "dir": "...", "sources": [], "files": 0, "bytesRaw": 0, "bytesStored": 0 } ],
  "cascadeLog": [ { "at": "ISO", "reason": "delete|rollback", "rootSessionId": "...", "rootTitle": "...", "children": [{ "id": "...", "title": "..." }], "removed": 0, "errors": 0 } ],
  "pendingRestoreReport": null
}
```

- 旧版本是 1/2。`Store.open()` 必须走迁移函数：补 `version: 3`、补 `cascadeLog: []`、把旧路径桶按会话归属/唯一主目录迁移到 workspaceId 桶，并规整 `workspaces[*].snapshots` 和 `sessions`；保留原有设置、快照、备份、未知字段。无法唯一归类的旧快照保留在旧路径桶中，只有版本号变化时重写文件一次。不要因为版本陌生就清空数据。
- `cascadeLog` 只保留最近 100 条，`recordCascade()` 追加；`/state` 返回最近 20 条给回收站页做审计展示。

### 4.2 settings 默认值

```js
{
  enabled: true,
  excludes: ['.git','node_modules','.venv','venv','__pycache__','.pytest_cache','.mypy_cache','dist','build','target','.next','.cache','.tmp','.idea','.turbo','coverage'],
  includeAll: false,
  maxFileBytes: 50*1024*1024,
  maxWorkspaceBytes: 2*1024*1024*1024,
  keepSnapshots: 20,
  keepDays: 30,
  emptyHours: 24,
  autoDeleteEmptyDrafts: true,
  trashDays: 7,
  autoDeleteSnapshotAfterRestore: false,
  aiSuggest: true,
  aiRepair: true,
  aiProvider: '', aiModel: '',
  hideTitles: false,
  timeWindowScan: false,
  includeCredentials: false,
  backupRoot: defaultBackupRoot(),
  // v1.3.0 变更账本 / 按归属回滚
  ledgerMaxBytes: 32*1024*1024,   // 1MB..4GB
  ledgerGraceSeconds: 120,        // 0..86400
  lineRollback: false,
  oldSnapshotPolicy: 'restore-only', // 或 'legacy-delete'
  restoreWarnFiles: 500           // 0 = 不提醒
}
```

### 4.3 snapshot record / manifest

```json
{
  "id": "snap-...", "sessionId": "session-...", "workspacePath": "D:\\...",
  "createdAt": 0, "status": "ready|partial|failed", "files": 118,
  "bytesRaw": 962376, "bytesStored": 391670, "reason": "conversation-start|first-user-message|manual",
  "restoredAt": 0, "undoneAt": 0, "verify": "ok|mismatch",
  "ledgerEra": true, "coverage": "full|partial",
  "excludes": [], "includeAll": false,
  "files": { "rel/path": { "s": 123, "m": 1790000000000, "b": "<sha256>", "bt": 0 } },
  "dirs": ["..."], "skipped": [{ "rel": "...", "reason": "too-large|too-many-entries|read-failed|symlink|..." }],
  "skippedTotal": 0, "title": ""
}
```

- `ledgerEra: true` 只由本版本（v1.3.0+）拍快照时写入；老记录没有该字段 → 回滚按「老快照」只恢复。
- `coverage`：只要工作区里有文件因「超单文件上限 / 条目过多 / 读失败」没进 manifest，就是 `partial`；`skipped` 只存前 200 条样本，`skippedTotal` 是**这些严重原因**的真实总量（符号链接/非普通文件不算，它们本来就不会成为删除候选）。分析时 `partial`/skippedTotal>0 一律禁止删除。
- 不要把 `skipped` 截成 2000 条就当成「清单完整」：那样会让预存在、被对话修改过的文件被当成「快照后新建」删掉。

manifest 存 `manifests/<id>.json`；内容 blob 存 `blobs/<hash前2>/<hash>.gz`（gzip，按内容寻址）。

### 4.4 trash meta

```json
{
  "id": "t-...",
  "kind": "session-log|projcache|created-file|attachment|restore-created|workspace-folder|repair|deferred",
  "origin": "abs", "at": "ISO", "size": 0, "name": "...",
  "sessionId": "...|null",
  "title": "...|可选",
  "workspaceId": "...|可选",
  "isSubagent": true,
  "parentSessionId": "父会话 id",
  "parentTitle": "父对话标题",
  "rootSessionId": "最顶层主对话 id",
  "rootTitle": "最顶层主对话标题",
  "cascadeChildren": [{ "id": "...", "title": "..." }],
  "groupKind": "workspace|可选",
  "workspaceTitle": "...|可选",
  "snapshotId": "...|可选"
}
```

- 归属字段由 `lib/sessions.js` 的 `ownershipFor(ctx, sessionId, {title,parentTitle,sessions})` 计算：主对话 `isSubagent:false`、`rootSessionId === sessionId`；子会话 `isSubagent:true`，`parentTitle` 是直接父对话标题，`rootTitle` 是最顶层主对话标题，`depth` 是层数。
- `trashAdd` 要按白名单复制这些字段（空字符串不写），并且 `sessionId` 统一改成 `null` 而不是省略。
- `kind` 为 `session-log` 且属于主对话时，`cascadeChildren` 记录「删这个主对话时一起删掉了哪些子对话」，作为回收站里的留痕；子对话自己的 `session-log` 记录 `isSubagent/parentSessionId/parentTitle`。
- `kind` 为 `session-log` 时 `size` 是目录大小，UI 显示 `—`，不要显示 0 B。
- 旧条目可能完全没有 `sessionId/title/isSubagent` 等字段；读取端必须容忍，归到「未知对话」分组，不能崩。

### 4.5 变更账本（`lib/changes.js`）

```
$DSH_HOME/conversation-snapshot/changes/
  <workspaceKey>-<YYYY-MM-DD>.jsonl   变更账本，按天分片，只追加
  <workspaceKey>.lines.json           行级归属（见 4.6）
  <workspaceKey>.trimmed.json         被裁剪过的持久标记（设置页黄色提示跨重启）
```

每行一条 JSON：

```json
{ "t": 1760000000000, "p": "src/a.js", "s": "session-根对话id", "o": "c", "h": "<sha256|空串>", "z": 1234 }
```

- `t` 时间、`p` 相对路径（正斜杠）、`s` 根会话 id、`o` 操作 `c|m|d`、`h` 内容 sha256（>2MB 不读内容，留空）、`z` 字节数。
- `workspaceKey` 用 `util.workspaceKey(path)`（sha256 前 16 位，小写路径）。
- 内存索引：`Map<小写相对路径, {p,s,t,o,h,z,shared}>`，同一路径只留最后写者；`pathSessions: Map<路径, Set<会话>>` 用来判定 shared 和取写者列表；`sessionPaths: Map<会话, Set<路径>>` 用来判断「本对话有没有记录」和取归属路径。
- **加载**：启动时为所有「index.workspaces 里有快照」的工作区加载。分片从新到旧挑，累计大小不超过 `settings.ledgerMaxBytes` 才读；单个分片就超限时只读它的**尾部**（文件尾 maxBytes 字节，从第一个换行后开始）。逐行 stream 读，损坏行跳过，不整份读入内存。
- **追加**：`append(records)` 串行链式写当日分片；写完并入内存索引，然后 `trimIfNeeded()`。
- **容量**：总字节超过 `ledgerMaxBytes` 时，先设 `trimmed=true`、写 `plugin.log`（`ledger full: ...`）与 `.trimmed.json`，再从旧到新删整份分片直到 ≤ 80%；只剩一份还超就只保留该文件的**尾部**（最新行）。裁剪后 `rebuild()` 只读保留的数据重建索引，保证索引与落盘一致。
- **子会话归属**：`resolveRootSessionId(byId, sessionId)` 沿 parentSession 向上（只跟 `origin==='subagent'` 的父子关系），防环、最多 32 层；账本只记根 id。
- 回滚期间 `hub.pause()` / `hub.resume()`：监听器丢弃这期间的变化，避免把回滚自身的写/删重新记到被回滚对话名下。

### 4.6 行级归属（`lib/lines.js`）

`<workspaceKey>.lines.json`：

```json
{ "v": 1, "workspacePath": "D:\\ws", "updatedAt": 0,
  "files": { "src/a.js": { "segs": [{ "from": 1, "to": 10, "s": "session-id" }], "h": "<sha256>", "z": 1234, "at": 0,
             "unsupported": "可选：ext|too-large|encoding|reload|unknown-history|multi-owner|diff-too-large" } } }
```

- 只处理 ≤2MB、扩展名白名单里的文本文件（js/ts/tsx/py/json/md/yaml/css/html/sh/ps1/txt/…，完整表在 `LINE_EXTENSIONS`）；其它文件不记行归属，按整文件算。
- 内存 LRU 缓存上一版内容（最多 200 文件 / 64MB），用于下次 diff。
- 变化时：
  - 新建 → 全部行记给当前会话；
  - 修改 → 用缓存里的上一版内容做自实现 LCS diff（先裁公共前后缀，DP 单元格超 4,000,000 就降级）：equal 段平移旧归属，insert 段记给当前会话，delete 段丢弃；`mergeSegs` 合并相邻同归属。
  - 没有上一版内容（重启后第一次改） → `unsupported:'unknown-history'` 并不再信任旧 segs；编码非 UTF-8 / 超限 / 多会话同时运行 → 相应 `unsupported`，整文件保留。
- 防抖 2 秒写一次 `.lines.json`，`close()` 强制 flush。
- **行级回滚**：只对「共享文件里本对话有行归属」的文件。先 `copyFile` 成 `<文件名>.rollback-<短会话id>.bak`，再按扩展名选注释语法（`//`、`#`、`--`、`<!-- -->`、`/* */`），删除对应行并在每个切口插入一行
  `删除于回滚（对话 abc123，原第 12-17 行，备份 x.js.rollback-abc123.bak）`；
  json/txt 等无注释语法的格式只备份、不切，返回 `reason:'unsupported-format'`。切之前校验磁盘内容 sha256 必须等于账本里的 `h`，否则 `changed-since-ledger` 只备份不切。降级原因写进回滚报告。

### 4.7 受保护目录（`lib/util.js`）

- `protectedRoots()`：读 `~/.dsh/profiles/*/package.json` 的 `dependencies/devDependencies/optionalDependencies`，把 `link:<path>` / `file:<path>` 的目标解析成绝对路径（相对路径相对 profile 目录；`file://` URL 用 `fileURLToPath`），再加上 `~/.dsh/profiles` 本身。去重、大小写不敏感，缓存 10 秒（dshHome 变化立即失效）。
- `isProtectedPath(value)`：路径等于/位于任一受保护根之下即 true（大小写不敏感、含子路径）。
- 快照采集、回滚的 walk/写/删/校验、删除扫描、时间窗扫描全部跳过它们，并在报告里计数。

## 5. Host 依赖与关键 API

- `ctx.inject(['webServer'], scope => ...)` 注册路由；不要假设 `ctx.webServer` 一定存在。
- `ctx.on('session/created', session => ensureSnapshot(session, 'conversation-start'))`
- `ctx.on('session/event', (session, event) => ...)`：更新 lastActivity；`event.type === 'user/message'` 时 `ensureSnapshot(session,'first-user-message')`。
- `ctx.on('tools/pre-execute', async (exec,next) => { await pendingSnapshot(sessionId); return next() })`：等快照完成，最多 120 秒。
- 会话日志读取：
  - 优先 `ctx.sessionQuery.listSessions()` / `readSession(id)`；
  - 回退 `ctx.sessionPersistence.list()` / `open(id,'read')` + `handle.read()`；
  - **绝对不要自己用 `zstdDecompressSync` 解压 session.v4.jsonl.zstd**。它是多帧，单次解压只得到第一帧（通常只有 header），会得出“所有会话都是空的”错误结论。
- 活跃判断：`ctx.get('sessions')?.get?.(id) !== undefined`，不要用 `persistence.list()` 里的 `live` 字段（经常是 false）。
- 运行判断（账本归属用）：`ctx.get('agents')?.list()` 返回 live agent 数组，`agent.status === 'running'` 才是正在跑；`agent.session.header` 里有 `id/cwd/origin/parentSession`。`agents.get(sessionId)?.status === 'running'` 也可用。不要用 `sessions.get()` 猜运行状态。
- 文件监听：`fs.watch(root, { recursive: true }, (event, filename) => ...)`；Windows/Node 24 原生支持 recursive。监听启动/异常时 try/catch 降级，只记一次 warning，不能影响插件其它功能。
- 子智能体会话：`listSessions` 出来的 header 带 `origin === 'subagent'` 和 `parentSession`（父会话 id）；用 `descendantsOf()` 递归建树，不要读事件正文判断。UI 的 `state.sessions` 也要带 `origin/parentSession/isSubagent`，前端才能把子会话挂在主对话下面。
- 工作区：`ctx.get('workspaceRegistry')`；有 `archivedSessionIds`、`pinnedSessionIds`、`list()`、`get(id)`、`resolveBySession(id)`、`delete(id)`、`deleteSession(id)`；workspace 实体用 `defaultEnvironmentId` + `environments.require(id).resources` 保存多目录，成员归属是 `sessionIds`，**不再有 `workspace.path`/`status()`**；`attachSession(id)` 不按 cwd 判断归属。子智能体/旁支会话不在工作区账号里，但删除主会话时由 `deleteSession` 级联；本工作区成员的后代不能算外部共享。
- 定时任务：`ctx.get('schedule')`，0.4 的 `list()` 返回 `{items, shown, total, limit, offset}`（最大 limit 500），`active:false` 只返回 paused/ended；要拿全部任务必须不传 `active` 并翻页。目标可能在 `target.sessionId`（session/new_once）或 `target.create.workspaceId`（new/new_once）。
- LLM：`ctx.llm.stream()`；只发元数据，不建会话、不落盘、日志不存回复文本。
- 客户端：`ctx.slots.inject('settings.section', ...)`、`ctx.contextMenus.register({ target:'session'|'workspace' })`、`ctx.slots.inject('contextMenu.icon', ...)`、`ctx.shortcuts.register(...)`。

## 6. 快照

### 6.1 资格

- `settings.enabled === true`
- 不是 `header.origin === 'subagent'`
- `header.cwd` 存在、不是 `DSH_HOME` 或其中一个子目录、不是盘符根、目录存在

### 6.2 采集流程

phases：`ledger` → `walk` → `content` → `finish`。

0. 归属等待：`session/created` 早于 DSH 的 workspace attach。自动快照先有界轮询 `workspaceRegistry.resolveBySession(sessionId)`（默认最多 5 秒，首个 user message / tool pre-execute 可提前结束等待），再解析 `environmentId`、全部环境目录和 cwd；不能只按当时的 cwd 定稿。回归测试必须模拟“先 `session/created`、后 attach”。
1. 账本：`captureLedger(ctx)`，存 `ledger/<id>.json`；失败只记 warning，不阻止快照。
2. 遍历：`walkTree(cwd, {excludes, includeAll, maxFileBytes, job, skip: abs => isPluginPath(abs) || isProtectedPath(abs)})`。
3. 内容：对每个文件，若上一份 manifest 有相同 `rel + size + mtime` 且 blob 存在，复用 blob；否则读文件、sha256、`putBlob`（gzip、按 hash 去重）。
4. 达到 `maxWorkspaceBytes` 或文件超过 `maxFileBytes` 时停止/跳过，`status: 'partial'`，写 warning。
5. 写 manifest、记录 snapshot、更新 `index.sessions[sessionId]`；`pruneSnapshots`（keepSnapshots/keepDays）。
6. 快照创建后，若 `readTitle` 能拿到标题且不等于 sessionId，`patchSnapshot({title})`；标题是 UI 名称的一部分。
7. 快照创建成功后 `Runtime` 调 `watcher.ensureWorkspace(cwd)`，把新工作区挂进变更监听；插件启动时对 index 里所有「有快照的工作区」挂监听。
8. 覆盖标记：`tree.skipped` 里有 `too-large`/`too-many-entries`/`read-failed` 时 `coverage:'partial'`、`status:'partial'`；manifest 写 `skippedTotal` + 最多 200 条 `skipped` 样本；record 写 `ledgerEra:true` 与 `coverage`。
9. 旧 manifest/record 没有 `coverage`/`ledgerEra`：读取端按「覆盖未知 → 不删」「老快照 → 只恢复」处理，不能当成完整清单。

### 6.3 拍什么 / 不拍什么

- 工作目录普通文件；默认排除大目录；不跟随符号链接/junction。
- DSH 账本（约 30–200 KB）：workspace 归属、归档、置顶、定时任务、`profiles/*/package.json`、`cordis.patch.yml`、`cordis.yml`、`settings.yaml`、skills/插件 data 目录清单、projection cache 清单。
- 不拍：会话日志、附件、缓存——它们由删除流程按引用处理。
- **必须跳过插件自身目录**（见 13.1）。

## 7. 变更账本、监听与回滚

### 7.0 监听与归属（`lib/watch.js`）

- `WorkspaceWatchers({ctx, store})`：`start()` 对 `store.index.workspaces` 里所有有快照的工作区 `ensureWorkspace()`；`ensureWorkspace(root)` 里 `fs.watch(root,{recursive:true})`（异常只记一次 warning）；`stop()` 关闭 watcher、清定时器、把 pending 批处理尽量写掉。
- 事件处理：`onEvent` 过滤 → `pending[workspaceKey]` 按绝对路径去重 → 100ms 去抖 → `record()`。
- 忽略规则：`isPluginPath`、`isProtectedPath`、`DSH_HOME` 内部、快照 excludes（`compileExcludes(settings.excludes, settings.includeAll)`）。
- 归属：
  - `Attribution` 类维护「最近活跃会话 + 过期时间」：每轮把当前 running 集合喂进去，刚结束的会话记 `expiresAt = now + ledgerGraceSeconds*1000`；`ownersFor()` 有 running 就只返回 running，否则返回还在宽限期内的。
  - `collectRunning()`：`agents.list()` 里 `status==='running'` 且 `session.header.cwd` 等于该工作区根。多个不同根对话同时 running → 对每个根各写一条记录，账本加载时自动标 shared；主对话与它的子代理同时 running → `resolveOwners` 解析到同一个根后去重，只记一条。
  - 宽限期为 0 时等价于严格只认正在跑的；DSH 没运行期间的变化不记（这是设计）。
- `record()`：对每个变化路径 `stat`：失败 → `o:'d'`；目录跳过；文件 ≤2MB 读内容算 sha256（更大只记字节数）；账本里没记过且 `birthtime > startedAt-5s` → `o:'c'`，否则 `o:'m'`。对每个 owner 写一条 `{t,p,s,o,h,z}`，同时 `lineLedger.note({rel,abs,op,owners,size})`。批内每 25 条 `await setImmediate`。

### 7.1 回滚分析（`analyseRestore`，预览与执行共用）

`previewRestore(ctx, store, snapshotId, {deleteSession})` 只读分析，返回 plan；`restoreSnapshot(..., options)` 复用同一分析再执行。

1. 读 manifest 的 `workspacePath`；`lstat` 必须是目录且**不是符号链接/junction**（是就拒绝，避免还原到工作区外）；`realRoot = realpath(root)`，后续所有文件访问用 `realRoot`。`snapshotIncomplete(record, manifest)`：`record.status !== 'ready'`、`manifest.status !== 'ready'`、`manifest.coverage === 'partial'`、或 `skippedTotal > 0`（旧 manifest 只要记过 skipped）都算覆盖不完整。
2. `treeIds` = 快照会话 + 全部后代（`descendantsOf`）；`ledger = store.changes.ledger(root)`。
3. **老快照只看时代标记**：`oldSnapshot = record.ledgerEra !== true`（本版本拍的无写入快照也不是老快照）；`legacyEligible = oldSnapshot && settings.oldSnapshotPolicy === 'legacy-delete'`；`legacy = legacyEligible && options.legacyAck === true`；预览时 `legacyPreview = legacyEligible`，把「勾选后会删哪些」先算出来展示。`deleteCreated`/`legacyDelete` 不再能触发旧版删除；带这些参数但没有 `legacyAck` 时直接抛 `code='legacy-ack-required'`。
4. 以相同 excludes/includeAll 遍历当前工作区（skip 插件 + 受保护目录，`onSkip` 计 protected）；`protectedCount` 同时统计被跳过的 manifest 文件。
5. 对 manifest 每个文件：
   - 缺失：先 `resolveSafeTarget` 真实路径闸门；再查账本，若是**别的会话**删除的（`info.o==='d' && !treeIds.has(info.s)`）→ 不补回，记 `deletedByOthers`；否则恢复（`reason:'missing'`）；
   - 内容没变 → same；
   - 内容变了：老快照 → 恢复；账本无记录 → 未归属（保留，计入 unowned）；`info.shared` → 共享（保留，计入 shared，并做行级预览）；`info.s ∈ treeIds` → 恢复；否则 → 被别的对话改过（保留，记 `keptByOthers: {rel,sessionId,title}`）。
6. 删除候选（只能由账本产生；**覆盖不完整时 deletes 恒为空**）：
   - `legacyEligible`（预览或执行）→ 所有「当前有、manifest 里没有」的 extras（v1.1.0 时间窗口径），每个都要真实路径闸门；
   - 否则新快照 → `ledger.ownedPaths(treeIds)` 里非 shared、不在 manifest、当前确实存在（`lstat` 普通文件、非符号链接）、不在 excludes、不 protected 的路径；
     - `info.o === 'd'` → 跳过（最后一次操作是删除的路径永不再删）；
     - 执行前校验账本内容：`h !== ''` 时 `sha256(当前文件) !== info.h` → 不删（`changedAfterLedger: {rel,reason}`）；`h === ''` 时按 `size !== info.z` → 不删；
     - `resolveSafeTarget` 要求真实文件/真实父目录在 `realRoot` 内，否则记 `unsafe` 跳过；
   - 同时给 extras 分类计数：无记录 → unowned，shared → shared，其他会话 → keptByOthers。
7. 行级预览：`settings.lineRollback === true` 且非老快照时，对共享文件调 `lineLedger.preview(rel, treeIds)`，本对话有行归属的进 `lineFiles`。
8. 计数：plan 里给一份 `totals`（delete/restore/shared/unowned/protected/keptOther/same/changedAfterLedger/unsafe/deletedByOthers/incomplete/lineFiles），样本列表只用于展示。分组：删除候选按顶层目录汇总 `{dir, files}`；`needsWarn = restoreWarnFiles>0 && deletes.length>restoreWarnFiles`。

### 7.2 回滚执行（`restoreSnapshot`，phases：`walk → plan → write → delete → lines → verify`）

1. 前置检查：
   - 工作区根存在、是目录、不是符号链接/junction；
   - **同工作区运行冲突**：`agents.list()` 里 `status==='running'` 且 cwd 等于工作区根的会话解析到根 id；根 id 本树内 → 抛「这个对话正在运行，请先停止」；根 id 树外 → 抛「工作区里还有对话在运行（X），请先等它结束再回滚」。
2. 老快照旧版删除的授权：`oldSnapshot && policy==='legacy-delete' && (legacyDelete || deleteCreated) && !legacyAck` → 抛 `code='legacy-ack-required'`。
3. 开始前 `store.changes.pause(touched)`，结束（含异常）`resume()`。`touched` 是本次回滚自己写入/删除/切行的绝对路径小写集合；监听器在暂停期间缓冲事件，恢复后只丢弃 touched 内的路径，其它并发变化按恢复时刻补记，不整段丢失。
4. 分析；若 `needsWarn && options.acknowledgeDelete !== true` → 抛 `code='needs-confirm'` 的错误（UI 收到后要求再点一次「我确认删除」，不是直接拒绝）。
5. 恢复：`store.readBlob(b)` → 临时文件 → rename；写前再次检查真实父目录在 `realRoot` 内（否则记 unsafe 跳过）；逐文件 sha256 校验；失败记 errors；每成功一个 `touch(abs)`。
6. 删除：候选 `lstat` 校验（普通文件、非符号链接）→ 真实路径闸门 → **执行前再校验一次内容哈希/字节数**（TOCTOU）→ `trashAdd` 前再检查真实父目录 → `store.trashAdd(abs,'restore-created',{name:'restore-<rel>',snapshotId,...ownerMeta})`；`pruneEmptyParents` 用非递归 `rmdir`（目录非空就停，避免竞态误删别人新写的文件）；`touch(abs)`。
7. 行级：`lineRollbackEnabled && options.lineRollback !== false` 时逐个 `lineLedger.rollback(...)`；`cut > 0` 进 `report.lines.cut`，`ok && cut===0`（json/txt 等只备份未切）进 `report.lines.backupOnly` 并单独计数，失败进 `failed`。
8. verify：只校验真正恢复过的文件；`patchSnapshot({restoredAt, verify})`；`autoDeleteSnapshotAfterRestore` 且未取消时删快照。
9. **可停止**：每轮循环 `job.step()`；`CancelledError` 被捕获后 `report.cancelled=true`、`jobs.finish` 返回已处理结果（status done + cancelled），路由返回 `cancelled:true`，已处理的保持；自动删快照跳过。
10. 报告：`restored/deleted/shared/unowned/keptByOthers/deletedByOthers/changedAfterLedger/unsafe/protectedCount/incomplete/lines(`cut`/`backupOnly`/`failed`)/mismatched/errors/verified/cancelled/oldSnapshot/legacy/warnings/counts`。计数一律来自 `report.totals`，`jobs.finish` 里样本列表截断到 400；**不要拿截断后的数组长度当总数**。

### 7.3 撤销 = 回滚 + 删除对话记录

`POST /snapshot/restore` 或 `/undo` 若 `deleteSession === true`，走 `undoSession(ctx, store, jobs, snapshotId, options)`：

```js
const restoreReport = await restoreSnapshot(ctx, store, jobs, snapshotId, {
  legacyAck: options.legacyAck === true,        // 只有预览里勾选了风险确认才会是 true
  lineRollback: options.lineRollback ?? store.settings.lineRollback,
  acknowledgeDelete: options.acknowledgeDelete === true,
})
if (restoreReport.cancelled) return { restore: restoreReport, cleanup: {cancelled:true}, cascade: {count:0,cancelled:true} }
// 读标题（删文件后可能取不到）→ cleanupSessionRecords → cleanupDescendants → patchSnapshot({undoneAt})
```

- 路由把 `restore.counts`、`verified`、`cancelled`、`lines`、`keptByOthers`、`cleanup`、`cascade` 一起返回；`sessionDeleted = restore.cancelled !== true && cleanup.cancelled !== true`（取消时不能报「对话已删除」），客户端文案同步。
- 快照记录默认保留（可再还原一次）。`/undo`、快捷键、空对话自动清理都不会自带 `legacyAck`，因此老快照走这里只恢复、不按旧版规则删。
- `sweep()` 的自动清理显式传 `{ legacyAck: false }`。

### 7.4 预览与阈值

- `POST /restore/preview {snapshotId, deleteSession?}` → `{ok, plan}`；plan 里有 `snapshot/oldSnapshot/policy/legacyEligible/legacyPreview/lineRollbackEnabled/incomplete/incompleteReason/busy({self,others})/cascade({count,children})/counts(全量)/groups/deleteSample/restoreSample/sharedSample/lineSample/keptByOthers/deletedByOthers/changedAfterLedger/unownedSample/warnFiles/needsWarn/truncated`。
- `counts.delete` 在 `legacyEligible` 时是「勾选旧版删除后的潜在数量」，用于 UI 展示与阈值判断；执行时不带 `legacyAck` 就是 0。
- 预览与执行必须用同一套 `analyseRestore`，否则会出现「预览说删 0 个、执行删了 30 个」的错位。
- 客户端预览弹窗：覆盖不完整警告；运行冲突红字并禁用执行；老快照 `legacyEligible` 时显示危险文案 + 「我已理解风险」勾选框（勾选结果作为 `legacyAck` 发给服务端，执行按钮未勾选时禁用）；超过阈值第一次点「执行回滚」变「我确认删除」，再点才执行。

## 8. 删除计划与执行

### 8.1 痕迹提取（`extractTraces`）

从 `readEvents` 的事件里提取，不读正文：

- 写文件工具：`write`、`edit`、`str_replace_editor`、`create_file`、`apply_patch`、`multi_edit`；
  - 路径字段：`file_path` / `path` / `filePath` / `target_file`；
  - tool/call 的 `data.arguments` 可能是 JSON 字符串，解析后再找路径。
- `deliverables/presented` 的路径。
- 附件 id：从事件 JSON 里递归找 `attachmentId`。
- shell 调用次数、`endTime`。

### 8.2 时间窗

`windowStart = createdAt - 5s`，`windowEnd = (endTime || now) + 5min`。只按时间窗兜底扫描时，只有在 `settings.timeWindowScan === true` 才把“没有工具记录但在窗口内创建”的文件加入 `files.scanned`；默认关，避免误伤。

### 8.3 分类

- `created`：工具记录命中且 birth/mtime 在窗口内、没有更早引用；
- `modified`：工具记录命中但 birth 早于窗口（无快照无法还原，UI 列出但不默认删）；
- `shared`：被其他对话的 traces 引用（必须保留）；
- `delivered`：deliverables 路径（默认列出，不删）；
- `scanned`：仅 timeWindowScan 时的窗口内新文件；
- `protected`：落在受保护目录（`isProtectedPath`）或插件自身目录的路径，一律不删，进 `plan.protected` 并在 UI 显示「N 个文件在受保护目录中（跳过）」；时间窗扫描用 `walkTree` 的 `skip: skippedByPolicy` + `onSkip` 计数；
- 记录：`sessionDirectories`、`projectCacheFile`、workspaceIds、schedules；
- 附件：`plan.attachments.objects`，共享的 `shared:true` 跳过。

### 8.4 执行（`purgeSession`）

phases：`detach` → `records` → `files` → `attachments` → `verify`。

- detach：若 live，`detachLive`（flush + sessions.liveEntryFor/detachEntered + agents.store.get/detachEntered）；unarchive/unpin；workspace.detachSession。
- records：session 目录、projcache 用 `trashAdd`，meta 带 `sessionId, workspaceId, title`。
- files：只处理用户勾选且仍存在、真实路径在 cwd 内、不是 symlink 的文件；`trashAdd(path,'created-file',{name:'file-<basename>',sessionId})`。
- attachments：`trashAdd(path,'attachment',{name:'attachment-<id>',sessionId})`；shared 跳过。
- schedules：只在官方删除/回退成功之后按 `target.sessionId`/`target.create.workspaceId` 清理（先读 `{items}` 全状态任务）；删除失败不得提前删任务；`schedule.edit` 返回 `schedule_not_found` 视为 DSH 已处理。
- verify：`residueScan`；返回 `{ok, removed, errors, residue, counts}`；`ctx.emit('api-session/removed', sessionId)`。
- 删除是可恢复的：所有东西进插件回收站，默认 7 天清理。

### 8.5 级联删除子智能体对话（`purgeDescendants`）

Agent Teams 的子会话在会话头里是 `origin: 'subagent'` + `parentSession: <父会话 id>`，`lib/sessions.js` 用 `descendantsOf(sessions, rootId)` 递归建树（带 seen 集合防环，按 `createdAt` 升序，附 `depth`）。删除主对话时**必须级联**：

DSH 0.4 只允许把子智能体连同创建它的主对话一起删除。`Runtime.scan` / `Runtime.executeDelete` 和 `purgeSession` 必须在扫描、保留或改定时任务之前，用 `subagentParentBlocker` 拒绝仍有存活父会话的单独子对话删除（错误码 `subagent-delete-parent-first`），并引导用户删除/回滚主对话；父对话已不存在的孤立子对话才可直接清理。UI hint 与 README 必须同步说明该限制。

`POST /delete/execute`：

1. `buildDeletionPlan(ctx, store, sessionId)`：plan 增加 `session.origin/session.parentSession`、`cascade: {count, children: [{id,title,createdAt,parentSession,depth}]}`；共享文件/共享附件的探测要把**整棵官方删除集**（主对话 + subagent/side 后代）排除在外，否则同一棵对话树内部共享的文件会被永远判成“别的对话在用”。扫描子会话本身时用 `options.treeIds` 传入整棵树。
2. `purgeSession` 先保留整棵删除集的记录副本，再调用一次 `workspaceRegistry.deleteSession(rootId)`；DSH 负责 `workspace/session-stop`、释放句柄/写锁并删除主对话与全部 subagent/side 后代。成功后插件才移动文件/附件、清投影缓存并在成功之后清理定时任务；主对话的 `session-log` meta 带上 `cascadeChildren` 留痕。
3. 子会话的回收站条目用 `ownershipFor(child)` 覆盖 owner，所以目录/缓存/附件/文件都显示「子对话《…》 · 属于《主对话…》」。旧测试辅助 `purgeDescendants` 仍可逐个处理，但生产路径不再单独删子会话。
4. 审计：`store.recordCascade({reason:'delete', rootSessionId, rootTitle, children, removed, errors})` 写 `index.cascadeLog`，同时 `plugin.log` 写一行 `cascade delete <rootId>: children=N ...`。
5. 返回 `{...purgeResult, cascade:{count,removed,errors,children}}`；UI 在确认框写「将同时删除 N 个子对话」、结果框写「一并删除了 N 个子对话」。

删除工作区时只处理每个成员树的顶层会话，由官方 `deleteSession` 级联后代；工作区菜单「撤销新对话」走 `undoSession`，级联由第 7.2 节负责。不要让同一个会话被删两次（父对话先级联、后面循环又轮到它）：`undoSession` 返回的 `cascade.children` 要加进 handled 集合跳过。

工作区删除必须先全量预检每个成员树（运行中的 Agent、扫描/快照记录），任一成员在运行或预检失败就在 `registry.delete`/`removeFolder` 之前中止；任一成员随后删除失败也必须保留工作区注册、文件夹和快照并返回 `{ok:false, aborted:true, errors}`。文件/文件夹的可移动性用 `workspaceDirectorySafety` 计算，本工作区成员的全部 subagent/side 后代要计入内部集合，不能标记为共享；只有工作区外的会话或其它工作区的根才使目录非独占。工作区目标和工作区成员会话目标的定时任务在所有成员删除成功后统一清理；清理失败同样在移除工作区前中止。

## 9. 对话回收站

### 9.1 路由

- `GET /trash/list`
- `POST /trash/restore {id}`：`trashRestore` 后，若 `meta.kind === 'session-log'`，调用 `reattachSession(meta.sessionId, meta.workspaceId)`；返回 `{meta, attached}`。
- `POST /trash/purge {id}`：id 为空时清空全部。
- `POST /session/attach {sessionId, workspaceId?}`：手动重挂。

`reattachSession`：

- 优先用 `meta.workspaceId` 找 workspace；
- 否则用 `listSessions` 找 session.cwd，找 `samePath(workspace.path, cwd)` 的 workspace；
- 调用 `workspace.attachSession(sessionId)`；失败返回 null（对话留在未分组）。

### 9.2 UI 规则（按对话分组）

回收站表格不是平铺的，按「对话分组头 + 其下条目」渲染：

- **分组键**：有 `sessionId` 的条目按 `rootSessionId || sessionId` 归组；`isSubagent !== true` 的条目归自己的会话；`isSubagent === true` 的条目归 `rootSessionId`（没有则 `parentSessionId`）那棵主对话树。`groupKind === 'workspace'` 的条目（删除工作区移走的整个工作区文件夹）单独归「工作区《标题》」组。其余没有 `sessionId` 的条目（旧版本数据、`deferred`/`repair`）归到最后一组「未知对话」。
- **分组顺序**：对话组（按组内最新 `at` 倒序）→ 工作区组 → 未知组。
- **组头行**（`<tr class="dcs-trashGroup"><td colspan=5>`）：`▾/▸` 展开按钮、`已删除的对话《标题》`（无标题用 `（短 id）`）、`N 项`徽章、整组「还原整组」/「彻底删除整组」按钮；如果组内主对话的 `session-log` 带 `cascadeChildren`，下面加一行小字「删除这个对话时，一并删除了 N 个子对话（标题…）」。
- **主对话自己的条目**排在组头下面：`session-log` → `projcache` → 文件/附件，名称沿用 `已删除的对话「标题」`、`对话缓存「标题」`、`对话创建的文件：xxx`、`对话附件（hash）`、`还原时移走的文件：xxx`、`工作区文件夹：xxx`；每行仍有自己的还原/彻底删除按钮。
- **子对话小组**：组内按 `sessionId` 再分小组（`<tr class="dcs-trashSubGroup">`），标题 `↳ 子对话《子标题》 · 属于《主对话标题》`（只有 `parentTitle` 没有主记录时写 `（主对话不在回收站）`）；子条目缩进 34px、前缀 `└─`，`projcache` 保留「同一次对话的缓存，还原时会一起恢复」的提示。子对话小组不单独提供整组按钮，祖组的「还原整组/彻底删除整组」会一起处理。
- **整组还原**：先还原全部 `session-log`（主对话在前、子对话在后），再还原 `projcache` 和文件/附件；单项失败计数但不中断。只要还原了**非子会话**的 `session-log`，就写 sessionStorage 标记、白闪 140ms、`location.reload()`，重载后弹「已还原对话，列表已刷新」；只还原子对话或文件时弹结果框，不刷新页面。
- **整组彻底删除**：确认框写明「彻底删除这一组共 N 项？删除后不能恢复。」，逐项 `/trash/purge`，失败计数。
- **审计展示**：回收站页顶部列出 `/state` 返回的 `cascadeLog` 最近 3 条：「最近级联：{时间} 删除《标题》时一并删除了 N 个子对话」。
- 旧条目没有归属字段时归「未知对话」组，仍可单独还原/彻底删除；解析 `meta.json` 失败（返回 null）的条目直接跳过，不能崩。
- 删除快照**不进**回收站；快照删除永久，确认框要写清楚。

## 10. 空对话草稿

目的：点“新对话”但没发消息，切走后自动消失；**不进回收站**。

### 10.1 设置

`autoDeleteEmptyDrafts` 默认 true；设置页可关。

### 10.2 判断“空”

不要用 `events.length <= 1`。DSH 会给空草稿写初始化事件（`permission/preset`、`sandbox/mode`、`approval/policy` 等）。正确判断：

```js
function hasSessionContent(events) {
  return events.some(e => {
    const t = String(e?.type ?? '')
    return t === 'user/message' || t === 'assistant/message'
      || t === 'deliverables/presented' || t.startsWith('tool/')
      || t.startsWith('assistant/')
  })
}
```

空 = `events.length > 0 && !hasSessionContent(events)`。

### 10.3 删除

`Runtime` 每 4 秒 `watchEmptyDrafts`：

- 跳过 subagent、live、`persisted === false`、创建不足 6 秒、`sizeBytes > 4096`；
- 连续两次非 live 间隔 ≥4 秒；
- 读事件，确认空；
- `removeEmptyDraft(ctx, store, sessionId)`：
  - `sessionDirectories` 逐个 `rm(..., {recursive:true, force:true})`，**不要 trashAdd**；
  - 删除 projcache 文件；
  - 从 workspace detach；
  - 删除该会话的 snapshot 记录（`store.removeSnapshot`）；
  - `delete store.index.sessions[id]`，`store.save()`；
  - `ctx.emit('api-session/removed', id)`。
- 日志写 `auto-delete empty draft <id>`。

不要误删有内容的会话；不要把它放进回收站。

## 11. 整机备份 / 还原

### 11.1 备份

- sources：`.dsh`（skip 自己的 data 目录、dsh-runtimes、dsh-market/catalog-served；`includeCredentials=false` 时 skip `.credentials.yaml`；**skip 插件自身路径**）；每个注册工作区（skip 插件自身路径）；可选程序目录。
- 内容存 `backupRoot/<id>/blobs/<hash2>/<hash>.gz`，manifest `entries` 记录绝对路径、size、mtime、blob。
- 记录写到 `index.backups`。

### 11.2 还原计划

`startRestore`：

- 读备份 manifest；准备 `restore-plan.json`、`restore-args.json`、`restore-armed.txt`、`restore.log`、`restore-progress.json`。
- plan 包含 `{backupId, blobRoot, sources, entries, skip:{dshHome, ourData, pluginRoot}, resultPath, progressPath}`。
- `pluginRoot` 用 `realpathSync.native(fileURLToPath(new URL('..', import.meta.url)))` 解析；profile junction 也要解析到真实目录。
- 脚本路径必须从 `lib/backup.js` 用 `../restore-helper.ps1`、`../restore-runner.js`、`../restore-progress.ps1`；用 `./` 会找不到。
- `existsSync` 检查 helper 和 runner，错误信息要具体。
- 用 WMI 拉起 helper（PowerShell `Invoke-CimMethod Win32_Process Create`），轮询 armed 文件最多 6 秒。

### 11.3 helper

- 开头隐藏自己的控制台：`GetConsoleWindow()` + `ShowWindow(hwnd, 0)`；避免留一个关掉就带走 DSH 的 shell 窗口。
- 写 `armed`，启动可见进度窗口 `restore-progress.ps1`（PowerShell 5.1 + UTF-8 BOM）。
- 杀 `mainPid`、`hostPid`（Stop-Process -Force），等进程消失。
- 设置 `$env:ELECTRON_RUN_AS_NODE = '1'`，用 `Start-Process ... -Wait -WindowStyle Hidden` 跑 runner；**不要**用 `-NoNewWindow -PassThru`（会 Access denied）。
- runner 结束后 **必须** `Remove-Item Env:ELECTRON_RUN_AS_NODE`，再 `Start-Process` 启动 DSH；否则 DSH 以 Node 模式启动，立刻退出。
- 启动 DSH 时带 `-WorkingDirectory`；用 `Start-Process -PassThru`，等待并确认进程存活；已存在 DSH 实例时不要重复启动，写日志并完成。
- 进度状态：`starting` → `restoring` → `finishing` → `complete`；失败 `launch-failed`；worker 异常 `failed`。

### 11.4 runner

- 读 plan；按 entries 写回：读 blob → gunzip → 临时文件 → rename；跳过 `skipShard` 命中的路径（pluginRoot、`\node_modules\dsh-conversation-snapshot-restore-delete`、ourData、dsh-runtimes、catalog-served、`.credentials.yaml`）。
- 再遍历 sources，删除 manifest 里没有的文件，但同样跳过上述路径；`.credentials.yaml` 必须保留（备份默认没有它，删了会导致每次还原后重新登录）。
- 每恢复 25 个文件写一次 `restore-progress.json`（phase `restoring`、done/total/current/updatedAt）。
- 写 `restore-result.json`，包含 restored/removed/errors。

### 11.5 进度窗口

- 可见 PowerShell 控制台：`DSH 备份还原` + `[####----] 42%` + 状态 + 当前路径。
- 读 `restore-progress.json`，不要读日志。
- 100% 后停 1.5 秒自动关闭；`prefers-reduced-motion` 时不做动画。
- 还原期间不要手动打开 DSH，否则文件被占用会出现 EPERM，且进度条会被提前打开的实例顶掉。

## 12. Client UI

### 12.1 设置页

- `settings.section`，id `conversation-snapshot`，order 94，label「对话清理」。
- 五个 tab：快照 / 删除对话 / 对话回收站 / 备份 / 设置。
- 每个设置项都要有 plain-language hint（用户明确要求过）。
- 设置 tab 新增（都要白话 hint）：
  - **账本容量（MB，默认 32）**：显示当前已用 / 上限 / 路径条数；`state.ledger.trimmed` 为 true 时显示黄色提示「账本已满，已删除最早的记录」+ 说明。
  - **对话结束宽限期（秒，默认 120，0 = 严格）**：说明「对话结束后多久内的变化仍算这个对话的，覆盖后台命令收尾；调小更保守，可能少删」。
  - **共享文件按行回滚（默认关）**：说明风险与降级行为。
  - **老快照回滚策略**：select，`restore-only`（默认，推荐）/ `legacy-delete`（危险）。说明要写清：选 legacy-delete 后每次回滚还要在预览里勾选风险确认（`legacyAck`）才会按旧版规则删。
  - **受保护目录清单**：只读展示 `state.protectedRoots`（自动识别），不能编辑。
  - **删除前提醒阈值（默认 500）**：超过就要求再点一次「我确认删除」；0 = 不提醒。
- 设置保存后弹结果框 + 提示音。

### 12.2 快照 tab

- 列：勾选框、快照名称、时间、文件数、占用、状态、操作。
- 名称：
  - `开启「标题」新对话前的快照`
  - `「标题」的手动快照`（reason=manual）
  - `未命名对话的快照（短 id）`
  - `已删除对话的快照（短 id）`
  - 优先用 `state.sessions` 里的标题；再用 snapshot.title；都没有才用短 id。
- 批量删除：每行 checkbox + 表头全选 + 「删除选中 (N)」；逐条调用 `/snapshot/delete`，失败计数，结果框。
- 单行「还原…」：先 `POST /restore/preview {snapshotId, deleteSession:true}`，再弹**回滚预览弹窗**：
  - 标题「回滚预览：<对话标题>」，摘要「会删除 N 个文件、恢复 M 个；共享 J / 未归属 K / 受保护 P 将保留」；
  - 删除清单按顶层目录 `<details>` 可展开；恢复清单、共享、未归属、被其他对话改过（`<rel> · <标题|短id>`）都可展开；行级回滚开启时逐文件显示「将删除第 12–17、40–42 行」或「无法安全切行（原因），只备份不切」；
  - 老快照显示「本次只恢复不删除」；`legacy` 为 true 时显示危险文案 + 必须勾选「我已理解风险」；
  - `needsWarn` 时第一次点「执行回滚」只变成「我确认删除」，再点一次才执行；
  - 取消/Esc/点遮罩关闭。
- 执行时打开**任务进度面板**（轮询 `/jobs` 每 400ms）：`正在处理 done / total · 已用 N 秒`、当前相对路径、进度条、「停止」按钮（POST `/job/cancel`，显示「正在停止…」；路由返回 `cancelled:true` 后提示「已停止，已处理的保持」）。已有 `openProgress` 继续给其它操作使用。
- 完成报告：删除/恢复/共享/未归属/受保护/被他人改过计数 + 行级回滚处理文件数与备份路径 + 校验 + 错误 + 「快照仍保留」。
- 删除快照确认：`快照不进入回收站，删除后不能再还原到它。`

### 12.3 删除对话 tab

- 下拉列出所有持久化会话（包括侧栏没显示的），但子会话**不能**平铺：
  - 先按父/子关系建树（`origin === 'subagent'` + `parentSession`），主对话按 `createdAt` 倒序在前；主对话行文字后面加 `· N 个子对话`（N 是全部后代数）。
  - 每个主对话选项后面紧跟它的子会话选项，文本是 `　└─ 子对话：<会话标签>`（全角空格按层缩进，多层用 `　　└─`），父对话已不在列表的子会话放进 `<optgroup label="孤立子对话（原父对话已不在列表）">`，选项文字追加「原父对话已不在列表」。
  - 选中子会话时，下拉下面用一行 hint 说明「这是子智能体对话，跟随主对话「…」」或「它的主对话已不在列表」。
- 标签规则：未命名写“未命名对话（短 id）”；小会话 `· 空对话`；无工作区 `· 未分组`；归档/打开中标记。
- 扫描 → 计划（文件 checkbox、attachments/schedules 开关）。计划里额外展示「跟随本对话的子对话」列表（`plan.cascade.children`），写「将同时删除 N 个子对话（它们跟随本对话）」；有受保护路径时显示「N 个文件在受保护目录中（跳过）」；执行按钮要求输入 `DELETE`，点击后再弹一次确认框，正文包含同样的级联提示；结果框报告「一并删除了 N 个子对话」。
- 会话行「⋯」菜单加「删除对话…」，同样走扫描/确认；弹窗里在扫描完成后把顶部警告改成 `deleteDialogWarn + 将同时删除 N 个子对话：<标题列表>`，并在计划里列出子对话、显示受保护计数。
- 工作区菜单：撤销新对话（order 120）、彻底删除工作区…（order 900）。
- 快捷键：`Mod+Alt+Z` 撤销新对话（不要占用 Ctrl+Z，文本撤销优先）。撤销走与快照页相同的「预览 → 确认 → 进度面板 → 结果报告」流程（快捷键先 GET `/state` 找最新未撤销快照，工作区撤销按 workspacePath 找）。

### 12.4 回收站 tab

- 顶部说明：删除对话/工作区/还原快照移走的文件、会话记录、投影缓存，按对话分组；删除快照不进这里。
- 分组/子对话小组/整组还原/整组删除/审计展示的规则见第 9.2 节。
- 还原对话后自动刷新页面（白闪 + reload），重载后 toast；不要只刷新插件状态。
- 同一对话的缓存、子对话的记录和文件都要随主分组一起还原：点组头的「还原整组」就够。

### 12.5 备份 tab

- 备份名称、是否包含程序目录、创建备份。
- 列表：还原、删除；上次还原结果 banner（恢复/删除/失败数）。
- 还原确认：会关闭 DSH、恢复数据和所有工作区、之后自动打开；约 30 秒到几分钟，期间不要手动打开 DSH。
- 结果框说明。

### 12.6 反馈

- 每次用户触发的操作：成功/失败/提示结果框 + WebAudio 提示音。
- 自动快照/自动空草稿删除保持静默，不打断用户。
- 深色模式按钮不能用主题“主色”+白字（浅色主题主色深、深色主题主色近白，会看不见）。主按钮固定 `#0f62fe` 底白字，危险按钮固定 `#da1e28` 底白字；状态徽章用 `color-mix` 与 label-primary 混合。

## 13. 必须避开的坑

### 13.1 插件不能拍进自己的快照/备份

插件源码可能就在被拍的工作区里（尤其 link 安装）。不跳过会导致：还原快照/备份把插件源码退回旧版，甚至删掉插件目录。

- 在 `lib/util.js` 实现：
  - `pluginRoot()`：`realpathSync.native(fileURLToPath(new URL('..', import.meta.url)))`，去掉尾部分隔符；
  - `isPluginPath(value)`：真实路径等于/位于 pluginRoot 下，或包含 `\node_modules\dsh-conversation-snapshot-restore-delete`。
- 快照采集、快照还原的写/校验/extras、备份采集、备份 runner 的写/删除，全部用这个判断跳过。
- 不要只在 UI 层跳过；manifest 里旧条目也要在 runner 写入时跳过。

### 13.2 会话日志是多帧 zstd

只解第一帧会误判所有会话为空。必须用 `sessionQuery` / `sessionPersistence`。

### 13.3 live 判断

`persistence.list()` 的 `live` 不可靠；用 `ctx.get('sessions')?.get?.(id) !== undefined`。删除/清理前必须 detach live。

### 13.4 定时任务 limit

`schedule.list({limit:500, offset})`：不要传 `active:false` 来“取全部”，它只返回 paused/ended。0.4 返回 `{items, shown, total, limit, offset}`；插件用 `lib/schedule.js` 翻页汇总全状态任务。

### 13.5 还原 worker

- helper/runner 路径 `../`；
- runner 必须在 `package.json files` 里；
- 启动 DSH 前清 `ELECTRON_RUN_AS_NODE`（否则 Node 模式秒退）；
- runner 隐藏窗口，不要 `-NoNewWindow -PassThru`；
- helper 自己隐藏控制台；
- 不要删 `.credentials.yaml`；
- 进度窗口启动前不要杀掉 DSH，否则用户看不到；
- 还原期间不要手动开 DSH。

### 13.6 空草稿事件

空草稿有 3 条初始化事件，不能用 `events.length <= 1`；用 `hasSessionContent`。

### 13.7 快照删除 vs 回收站

快照删除永久，不进回收站；不要给快照做 trash。

### 13.8 回收站还原

只恢复文件不够：session-log 要重新 attach 到 workspace；客户端要整页刷新，不要只刷插件 state。恢复标题要在删 session 之前读取。

### 13.9 UI 深色模式

按钮不要用 `var(--dsw-alias-brand-primary)` + 白字；用固定高对比色。

### 13.10 Windows PowerShell 编码

helper 只用 ASCII；进度脚本含中文时必须保存为 UTF-8 **带 BOM**，否则 Windows PowerShell 5.1 会按 ANSI 读，中文乱码/解析错。

### 13.11 子智能体对话（Agent Teams）

- 子会话靠会话头 `origin === 'subagent'` + `parentSession` 识别，别去读事件正文判断；递归时要防环。
- 删除下拉里子会话必须缩进挂在主对话下面，不能和主对话平级出现；父对话不在列表时要有「孤立子对话」分组兜底。
- 删除主对话/回滚快照必须级联子会话，否则子会话会变成列表里看不见、但磁盘上还在的残留。
- 共享文件/共享附件判断必须排除整棵对话树，否则树内共享会让文件永远被判成“其他对话在用”，残留检查永远不干净。扫描子会话时用 `treeIds` 把整棵树传进去。
- 级联删每个子会话时用 `ownershipFor(child)` 的 owner 覆盖 `trashAdd` meta，否则子会话的条目会被挂到主对话或未知分组。
- `cleanupDescendants`（回滚用）只清记录；不要再去删文件/附件，回滚时文件已经由 `restore-created` 移进回收站。
- 子会话没有快照，`undoSession` 不要给它们找快照；父对话先被删除后，子会话的 `parentTitle/rootTitle` 用内存里的父标题兜底（`ownershipFor` 的 `parentTitle` 选项），不要等重新 `readTitle`。
- 工作区删除/撤销时注意同一个会话别删两次：父对话走过的级联要把子会话 add 进 handled 集合。

### 13.12 变更账本与监听

- **不要按时间窗猜删**：用户明确否决过「默认不删 + 预览才删」和「只恢复不删」，也否决了纯时间窗；回滚的删除候选只能来自账本归属。老快照是唯一例外（默认只恢复）。
- 账本按字节裁剪而不是按条数：32MB 默认；超过上限后**先裁剪**（从旧到新裁到 80%，只剩一份就保留尾部），再写 `.trimmed.json` 与 `plugin.log` 并在设置页显示黄色提示；裁完必须 `rebuild()` 索引，否则内存索引会和落盘不一致。
- **时代标记**：record 的 `ledgerEra` 决定老快照，不能用「账本里有没有这个会话的记录」判断——本版本刚拍、对话没写文件的快照会被误判成老快照，撤销/自动清理就会走 legacy 全删（真实事故）。
- **legacy 授权**：旧版时间窗删除只能由 `settings.oldSnapshotPolicy === 'legacy-delete'` + 请求显式 `legacyAck === true` 进入；`deleteCreated`/`legacyDelete` 单独出现必须被忽略或直接报 `legacy-ack-required`；`undoSession` 默认不带 ack，`sweep()` 显式 `legacyAck:false`。
- **覆盖不完整禁止删除**：`status !== 'ready'` / `coverage === 'partial'` / `skippedTotal > 0` 的 manifest 一律只恢复；skipped 不能只截 2000 条了事，要存覆盖标记。
- **删除前校验账本内容**：`h !== ''` 比对 sha256，`h === ''` 比对字节数；不匹配就保留（`changedAfterLedger`）。`o === 'd'` 的路径永不再删。`trashAdd` 前再验一次（TOCTOU）。
- **realpath 闸门**：只做字符串 `inside()` 和最后一段 lstat 不够；工作区根做 realpath（根本身是链接/junction 直接拒绝），每个候选/恢复目标用 `realpath(自身或父目录)` 确认真实在真实根内，`trashAdd` 前再验一次。
- **运行冲突**：同工作区有其它根会话 running 时拒绝回滚/撤销（提示等它结束）；自己正在跑也拒绝。
- **暂停不能丢事件**：`hub.pause(touched)` 期间 watcher 把事件缓冲下来，`resume()` 后只丢弃 touched（本次回滚自己写/删/切行）里的路径，其它并发变化补记，不能直接全丢。
- 加载时别整份 `readFile`：分片流式读；单个分片超上限只读尾部；损坏行跳过；加载总量受 `ledgerMaxBytes` 约束。
- `fs.watch` 的 `filename` 可能是 null/含子目录分隔符；统一 `join(root, filename)` + `relative()` 校验在根内；`event` 在 rename/change 间不可靠，必须靠 `stat` 判断 c/m/d。
- 归属只能认 `agents.list()` 里 `status==='running'` 的 agent；`sessions.get()` 只能判断 live。会话结束后要能继续记 N 秒，否则后台命令收尾会漏；但 Y 秒后必须停，否则会把用户手改算进对话。
- 子会话写账本要解析到根：否则回滚主对话时删不到子会话创建的文件，或把同一棵树的文件误标 shared（树内共享不算 shared）。
- 回滚/删除执行期间必须 `store.changes.pause()`，否则插件自己移文件的事件又会被记到被回滚对话名下，越滚越脏。
- `append` 要串行（promise chain），并发 appendFile 可能交错；但写失败只记 `lastError`，不能抛到监听回调里。

### 13.13 受保护目录

- 用户的插件源码目录经常就在工作区里（`link:` 安装），只跳过「插件自身目录」不够，会把别的插件源码/工具链当对话产物删掉。必须实现 `protectedRoots()` / `isProtectedPath()`，从 `~/.dsh/profiles/*/package.json` 的 `link:`/`file:` 依赖解析，再加 `~/.dsh/profiles` 本身；大小写不敏感、含子路径、缓存 10 秒（dshHome 变化立即失效；测试里用 `force:true`）。
- 回滚、删除扫描、时间窗扫描三处都要跳过并在报告里计数；只在一处做不够。

### 13.14 行级回滚与可停止

- 行级 diff 自己实现（LCS + 公共前后缀裁剪），要设单元格上限降级；不能因为 diff 把内存/事件循环卡死。
- 缓存里没有上一版内容时（重启后第一次改）绝对不能把现有行全部算成当前会话写的，否则回滚会删掉别人的行；降级为「整文件保留 / 从这次重新记」。
- 切行前必须校验磁盘内容 sha256 等于账本 `h`；先备份 `.bak` 再写；注释语法按扩展名选，json/txt/二进制只备份不切；写入用临时文件 + rename。
- 所有批量循环（分析、写、删、行级、校验）每 25 项 `await new Promise(r => setImmediate(r))`，否则大工作区会卡住宿主事件循环；任务必须每轮 `job.step()`，保证「停止」真的能停，已处理的保持。
- `pruneEmptyParents` 必须用非递归 `rmdir`（目录非空就失败停下），不能用 `rm(...,{recursive:true})`，否则可能在竞态里删掉别的进程刚写进去的文件。
- 报告计数一律用独立 `totals` 计数器；报表数组截断到 400 只是展示，不能拿数组长度当总数。行级「只备份未切」单独进 `lines.backupOnly` 计数，不算进 `linesCut`。
- 取消回滚时路由的 `sessionDeleted` 必须是 `false`（`restore.cancelled !== true && cleanup.cancelled !== true`），客户端同时显示「已停止，对话记录未删除」，不能误报对话已删除。
- 删除数超过 `restoreWarnFiles` 时服务端也要拦（缺 `acknowledgeDelete` 报 `needs-confirm`），不能只靠 UI：直接调接口也得二次确认。

## 14. 验收清单

1. 安装后设置页出现「对话清理」，五个 tab 正常；设置 tab 有账本容量/宽限期/行级回滚/老快照策略/受保护目录/提醒阈值六项，且显示账本已用与受保护目录清单。
2. 新建对话 → 发一条消息 → 快照 tab 出现 `开启「标题」新对话前的快照`。
3. 在对话里新建 a.txt、改 b.txt（快照里有）→ 要等宽限期结束（或把宽限期设 0）→ 快照页还原 → 预览显示「会删 1、恢复 1」，确认后 a.txt 进回收站、b.txt 恢复、其它文件不动。
4. 两个对话先后写同一个文件 → 回滚其中一个：该文件在预览里显示为共享、保留；另一个对话创建的文件保留并在「被其他对话改过」里列出。
5. 老快照（记录无 `ledgerEra`）还原：默认只恢复、不删；把策略改 legacy-delete 后，不勾选风险确认仍只恢复，勾选后才按旧版时间窗删除；带 `deleteCreated/legacyDelete` 但无 `legacyAck` 的请求被拒绝。
6. 本版本新快照 + 对话没写任何文件 + 工作区里有别人建的文件 → `/undo` 后别人的文件仍在（不能走 legacy 全删）。
7. partial 快照（超单文件上限导致有文件没进 manifest）+ 该文件预存在且被改 → 回滚不删、只恢复并显示「覆盖不完整」警告。
8. 账本记录后文件又被改（sha256/字节数不符）→ 不删；`o:'d'` 的路径不删；把工作区里的目录换成 junction 指向工作区外 → 外部文件不被移动/删除（unsafe 计数）。
9. 同工作区另一个对话 running 时回滚被拒绝并提示；回滚暂停期间其它并发变化在恢复后补记（只有回滚自己碰过的路径被丢弃）。
10. 建 3 个本对话新建文件、提醒阈值调 2 → 回滚预览提示需二次确认，第一次点「执行回滚」变「我确认删除」，再点才执行；直接调接口不带 `acknowledgeDelete` 会报 `needs-confirm`。
11. 大工作区回滚时进度面板显示 `正在处理 done/total · 已用 N 秒 · 当前 <相对路径>`，点「停止」后任务停在中途、已处理的保持、报告「已停止」；取消时 `sessionDeleted === false`，客户端显示「对话记录未删除」。
12. 开启行级回滚：共享文件里本对话写入的行被删除、插入 `// 删除于回滚（…）` 标记、生成 `.rollback-<短id>.bak`；json 文件只备份不切，进 `backupOnly` 计数而不是 cut。
13. 受保护目录：把某个插件源码目录 link 进 profile（`link:` 或 `mklink /J` 到 `node_modules`），确保它在一个会有对话的工作区里；回滚/删除扫描都不动它，报告有「受保护」计数。
14. 账本调很小（如 2MB）跑够数据 → 设置页出现黄色「账本已满」提示、`plugin.log` 有 `ledger full`、重启后提示仍在。
15. 删除一个旧对话 → 回收站出现对话分组头 + 其下条目；还原分组 → 对话回到原工作区（不是未分组）+ 页面自动刷新。
16. 批量勾选两份快照删除 → 成功计数正确。
17. 新建空对话不发消息 → 切走 → 约 10 秒后自动消失（不会触发老快照旧版删除）；设置关掉后不删；回收站不新增条目。
18. 创建备份 → 改文件 → 还原 → 进度窗口出现、DSH 自动关闭/重启、凭据仍有效、插件目录仍在、文件恢复。
19. 全程无消息正文出现在响应/日志；无 agent 工具注册。
20. `node --test --test-isolation=none test/core.test.mjs test/host-smoke.test.mjs` 全过（v1.3.0：core 40 项、host-smoke 9 项，共 49 项；原有 22 项一项都不能删）。
21. 开启 Agent Teams 产生子会话 → 删除对话页：子会话缩进挂在主对话下、主对话行有「N 个子对话」；父对话不在列表时进「孤立子对话」分组。
22. 回滚/彻底删除主对话 → 确认框显示「将同时删除 N 个子对话」；执行后子会话消失；回收站里主对话记录出现「一并删除了 N 个子对话」，子对话条目标注「子对话《…》 · 属于《主对话》」，整组还原后记录回来。
23. 用旧版 `index.json` 和缺归属字段的旧 trash 条目启动 → 不崩，旧条目归「未知对话」组，可单独还原/彻底删除。

## 15. 已知限制

- shell 在工作目录之外创建的文件、网络副作用、云端数据不在还原范围。
- 没有快照的对话，被改过的老文件无法原样还原。
- 整机备份还原需要重启 DSH；备份早于插件安装时，profile 里的插件登记可能被还原掉，重装即可；还原不会删除/覆盖插件目录。
- 还原期间手动打开 DSH 会造成文件占用，部分文件无法写回。
- 旧快照/旧回收站条目可能缺少标题/workspaceId/归属字段；能按 cwd 或现有会话标题回退，但没有来源时只能显示短 id 或归「未知对话」组。
- 子智能体对话没有独立快照；回滚主对话靠主对话的快照恢复文件，子会话的附件在回滚时不额外删除（沿用旧行为）。
- 级联删除的文件范围仅限子会话工具痕迹里、时间窗内新建、仍存在且位于其 cwd 内的文件；与对话树之外其他对话共享的文件会保留。
- **账本只从插件运行期间开始记**：DSH 关闭期间的变化、宽限期外的后台落盘无归属，回滚时按「未归属保留」处理；多删的边界是宽限期内用户自己手改的文件，少删的边界是这些无归属变化。
- **对话创建的文件**即使之后被手工改过、或删除后在 DSH 外重建，只要账本最后写者是本对话且不在快照清单里，回滚仍会把该路径移入回收站；这是「删干净」语义的代价，必须在 README「已知风险」里写清楚。
- **共享文件默认整份保留**（含被其他对话改过的文件），行级回滚是实验性的「尽力而为」：编码非 UTF-8、>2MB、格式化重排、diff 超限都会降级为整份保留。
- 账本容量有限（默认 32MB），超限会裁掉最早记录，因此很老的对话回滚更依赖快照本身。
- 回滚删除是「移入回收站」，不是立即永久删除（回收站默认 7 天）。
- 老快照（记录无 `ledgerEra`）默认只恢复；即使设置选 legacy-delete，也必须每次在预览里勾选风险确认（`legacyAck`）才会按旧版时间窗删除，且 `/undo`/快捷键/空对话自动清理永远不带这个确认。
- 文件在账本记录之后又被改过（sha256/字节数不符）或账本最后一次操作是删除时，回滚会保守保留并计入报告（`changedAfterLedger`）；快照覆盖不完整时整次回滚不删任何文件。
- 工作区里有别的对话 running 时不能回滚（拒绝），需要等它结束；中间目录被换成 junction 指向工作区外时相关路径会被跳过（`unsafe` 计数）。

---

按这份规格实现即可得到与最终版行为一致的插件。不要为了“简化”去掉第 13 节的任何一条，那些都是实际踩过的坑。
