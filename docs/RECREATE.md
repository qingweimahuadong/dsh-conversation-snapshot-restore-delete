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
3. **删除旧对话**：按工具调用痕迹、文件 birth/mtime、跨会话引用，扫出记录目录、新建文件、被改文件、共享文件、附件、定时任务；确认后移入回收站并做残留检查。
4. **对话回收站**：删除对话/工作区/还原快照移走的文件与会话目录；同一对话的日志、缓存、创建文件、附件归到父项下；还原对话会重新挂回原工作区并自动刷新页面。
5. **空对话草稿清理**：切走后约十秒永久删除没有消息的空草稿（可关）；不进回收站。
6. **整机备份/还原**：备份 `~/.dsh`、所有工作区、可选程序目录；离线 helper 关 DSH、跑 runner、写回文件、自动重启；带 cmd 风格进度窗口。
7. **UI**：设置页五个标签；会话行「⋯」有删除对话；工作区「⋯」有撤销新对话和彻底删除工作区；结果弹窗 + 提示音；批量删快照。

硬约束：插件不注册任何 agent 工具/命令，不读取对话正文；所有 host 响应只含 id、标题、路径、大小、时间、计数、错误码。AI 只接收路径/大小/时间/工具名等元数据。

## 2. 环境与安全边界

- DSH Desktop `>=0.2.2-rc.1 <0.3.0-0`，Windows 10/11 才能用整机备份的离线还原；其他平台仍可快照/删除，但 `desktopFacts()` 不通过。
- 所有 HTTP 路由前缀 `/conversation-snapshot`。
- 所有 POST 必须带请求头 `x-dsh-conversation-snapshot: 1`；Host 还要校验同源：`host` 为 `127.0.0.1` / `localhost` / `::1`，或 `origin` 为 `dsh-app://app` / loopback / 空。跨站直接 403。
- body 上限 256 KB。
- 数据目录：`$DSH_HOME/conversation-snapshot/`；备份默认 `%USERPROFILE%\dsh-backups`，必须在 `.dsh` 之外。
- 日志只写 id、路径、计数、错误码，绝不写消息正文。

## 3. 目录与模块

```
index.js                 Host：Runtime、HTTP 路由、hooks、sweep、空草稿 watcher
client.js                浏览器：设置页、菜单、对话框、结果反馈、刷新/重载
lib/util.js              dshHome/dataDir/backupRoot、sha256、gzip、路径闸门、原子写、moveInto、pruneEmptyParents、pluginRoot/isPluginPath
lib/store.js             index.json、manifest、blob、ledger、trash、备份记录、设置
lib/jobs.js              内存任务；create() 上挂 step/bump
lib/walk.js              元数据遍历；compileExcludes；skip 回调
lib/ledger.js            DSH 归属/归档/置顶/定时任务/配置/目录清单
lib/snapshot.js          拍快照、还原快照
lib/sessions.js          listSessions/readEvents/readTitle/sessionDirectories/projectCacheFile/extractTraces
lib/scan.js              buildDeletionPlan（时间窗、created/modified/shared/delivered/scanned）
lib/purge.js             purgeSession/undoSession/cleanupSessionRecords/removeEmptyDraft/detachLive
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
  "version": 1,
  "settings": { ... },
  "workspaces": { "<hash>": { "path": "...", "snapshots": [ ... ] } },
  "sessions": { "<sessionId>": { "snapshotId": "snap-...", "createdAt": 0, "lastActivityAt": 0 } },
  "backups": [ { "id": "bk-...", "name": "...", "createdAt": 0, "dir": "...", "sources": [], "files": 0, "bytesRaw": 0, "bytesStored": 0 } ],
  "pendingRestoreReport": null
}
```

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
  backupRoot: defaultBackupRoot()
}
```

### 4.3 snapshot record / manifest

```json
{
  "id": "snap-...", "sessionId": "session-...", "workspacePath": "D:\\...",
  "createdAt": 0, "status": "ready|partial|failed", "files": 118,
  "bytesRaw": 962376, "bytesStored": 391670, "reason": "conversation-start|first-user-message|manual",
  "restoredAt": 0, "undoneAt": 0, "verify": "ok|mismatch",
  "excludes": [], "includeAll": false,
  "files": { "rel/path": { "s": 123, "m": 1790000000000, "b": "<sha256>", "bt": 0 } },
  "dirs": ["..."], "skipped": [], "title": ""
}
```

manifest 存 `manifests/<id>.json`；内容 blob 存 `blobs/<hash前2>/<hash>.gz`（gzip，按内容寻址）。

### 4.4 trash meta

```json
{ "id":"t-...", "kind":"session-log|projcache|created-file|attachment|restore-created|workspace-folder", "origin":"abs", "at":"ISO", "size":0, "name":"...", "sessionId":"...|null", "workspaceId":"...|可选", "title":"...|可选" }
```

`kind` 为 `session-log` 时 `size` 是目录大小，UI 显示 `—`，不要显示 0 B。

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
- 工作区：`ctx.get('workspaceRegistry')`；有 `archivedSessionIds`、`pinnedSessionIds`、`list()`；workspace 实体有 `attachSession(id)`、`detachSession(id)`；`attachSession` 要求 session header 的 cwd 与 workspace.path 完全一致（realpath 后）。
- 定时任务：`ctx.get('schedule')`，`list({active:false, limit:500})`；**limit 最大 500**，写 5000 会报 `limit must be 1-500`。
- LLM：`ctx.llm.stream()`；只发元数据，不建会话、不落盘、日志不存回复文本。
- 客户端：`ctx.slots.inject('settings.section', ...)`、`ctx.contextMenus.register({ target:'session'|'workspace' })`、`ctx.slots.inject('contextMenu.icon', ...)`、`ctx.shortcuts.register(...)`。

## 6. 快照

### 6.1 资格

- `settings.enabled === true`
- 不是 `header.origin === 'subagent'`
- `header.cwd` 存在、不是 `DSH_HOME` 或其中一个子目录、不是盘符根、目录存在

### 6.2 采集流程

phases：`ledger` → `walk` → `content` → `finish`。

1. 账本：`captureLedger(ctx)`，存 `ledger/<id>.json`；失败只记 warning，不阻止快照。
2. 遍历：`walkTree(cwd, {excludes, includeAll, maxFileBytes, job, skip: isPluginPath})`。
3. 内容：对每个文件，若上一份 manifest 有相同 `rel + size + mtime` 且 blob 存在，复用 blob；否则读文件、sha256、`putBlob`（gzip、按 hash 去重）。
4. 达到 `maxWorkspaceBytes` 或文件超过 `maxFileBytes` 时停止/跳过，`status: 'partial'`，写 warning。
5. 写 manifest、记录 snapshot、更新 `index.sessions[sessionId]`；`pruneSnapshots`（keepSnapshots/keepDays）。
6. 快照创建后，若 `readTitle` 能拿到标题且不等于 sessionId，`patchSnapshot({title})`；标题是 UI 名称的一部分。

### 6.3 拍什么 / 不拍什么

- 工作目录普通文件；默认排除大目录；不跟随符号链接/junction。
- DSH 账本（约 30–200 KB）：workspace 归属、归档、置顶、定时任务、`profiles/*/package.json`、`cordis.patch.yml`、`cordis.yml`、`settings.yaml`、skills/插件 data 目录清单、projection cache 清单。
- 不拍：会话日志、附件、缓存——它们由删除流程按引用处理。
- **必须跳过插件自身目录**（见 13.1）。

## 7. 快照还原 / 回滚

### 7.1 `restoreSnapshot(ctx, store, jobs, snapshotId, {deleteCreated})`

phases：`walk` → `plan` → `write` → `verify`。

1. 读 manifest 的 `workspacePath`，确认目录存在。
2. 以相同 excludes/includeAll 遍历当前工作区，得到 current map。
3. 对 manifest 每个文件：缺失 → writes(missing)；size/mtime 不同 → 读当前文件算 sha256，不等于 manifest 的 b → writes(changed)。
4. extras = 当前有、manifest 没有的文件。
5. 写回：`store.readBlob(b)` → 临时文件 → rename；逐文件 sha256 校验；失败记 errors。
6. `deleteCreated === true` 时，extras 用 `store.trashAdd(extra.abs,'restore-created',{name:'restore-<rel>'})` 移入回收站；否则保留并记 skipped。
7. verify：再读每个 manifest 文件算 sha256，不一致记 mismatched；`verified` 布尔。
8. `patchSnapshot({restoredAt, verify})`；如果 `autoDeleteSnapshotAfterRestore` 为 true，删除快照记录。

### 7.2 快照页还原 = 回滚对话

`POST /snapshot/restore` 如果 `body.deleteSession === true`，不要只调用 `restoreSnapshot`，而是调用 `undoSession(ctx, store, jobs, snapshotId)`：

```js
const restoreReport = await restoreSnapshot(ctx, store, jobs, snapshotId, { deleteCreated: true })
let title = ''
try { title = await readTitle(ctx, sessionId) } catch {}
const cleanup = await cleanupSessionRecords(ctx, store, jobs, sessionId)
await store.patchSnapshot(snapshotId, { undoneAt: Date.now(), ...(title ? { title } : {}) })
if (store.settings.autoDeleteSnapshotAfterRestore) await store.removeSnapshot(snapshotId)
return { restore: restoreReport, cleanup }
```

- `cleanupSessionRecords` 必须在删文件之前读标题，删除后标题就取不到了。
- 返回 counts 时把 `restore.errors.length + cleanup.errors.length` 合并；`verified` 用 restore 的。
- 快照记录保留（默认），UI 显示“已撤销”。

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
- 记录：`sessionDirectories`、`projectCacheFile`、workspaceIds、schedules；
- 附件：`plan.attachments.objects`，共享的 `shared:true` 跳过。

### 8.4 执行（`purgeSession`）

phases：`detach` → `records` → `files` → `attachments` → `verify`。

- detach：若 live，`detachLive`（flush + sessions.liveEntryFor/detachEntered + agents.store.get/detachEntered）；unarchive/unpin；workspace.detachSession。
- records：session 目录、projcache 用 `trashAdd`，meta 带 `sessionId, workspaceId, title`。
- files：只处理用户勾选且仍存在、真实路径在 cwd 内、不是 symlink 的文件；`trashAdd(path,'created-file',{name:'file-<basename>',sessionId})`。
- attachments：`trashAdd(path,'attachment',{name:'attachment-<id>',sessionId})`；shared 跳过。
- schedules：`schedule.edit({id, action:'delete'})`。
- verify：`residueScan`；返回 `{ok, removed, errors, residue, counts}`；`ctx.emit('api-session/removed', sessionId)`。
- 删除是可恢复的：所有东西进插件回收站，默认 7 天清理。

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

### 9.2 UI 规则

- 父项 = `kind === 'session-log'` 且有 sessionId；子项 = 同 sessionId 的 `projcache`、`created-file`、`attachment`；其他无父项条目作为普通行。
- 父项可展开/收起；显示 `▾/▸` 和“（还有 N 项）”；子项缩进 + `└`。
- 父项名称：`已删除的对话「标题」`，没有标题 `已删除的对话（短 id）`。
- 子项名称：`对话缓存「标题」`、`对话创建的文件：xxx`、`对话附件（hash）`。
- 父项大小 = 子项 size 之和；纯目录（session-log）没有子项时显示 `—`。
- 父项「还原」：先还原 session-log，再逐个尝试还原子项（失败可忽略），然后写 sessionStorage 标记、白闪 140ms、`location.reload()`。
- 父项「彻底删除」：连同所有子项一起 purge。
- 子项操作只处理自己。
- 重载后读 `sessionStorage` 标记，弹“已还原对话，列表已刷新”。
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
- 单行还原：确认框显示要删除的对话标题；body 带 `{snapshotId, confirmed:true, deleteCreated:true, deleteSession:true}`；结果里显示“恢复 X 个文件、删除 Y 个、校验、对话已删除”。
- 删除快照确认：`快照不进入回收站，删除后不能再还原到它。`

### 12.3 删除对话 tab

- 下拉列出所有持久化会话（包括侧栏没显示的）；标签：
  - 未命名：“未命名对话（短 id）”
  - 小会话：“· 空对话”
  - 无工作区：“· 未分组”
  - 归档/打开中标记
- 扫描 → 计划（文件 checkbox、attachments/schedules 开关）→ 输入 DELETE → 执行 → 残留检查 → 结果框 + 音频。
- 会话行「⋯」菜单加「删除对话…」，同样走扫描/确认。
- 工作区菜单：撤销新对话（order 120）、彻底删除工作区…（order 900）。
- 快捷键：`Mod+Alt+Z` 撤销新对话（不要占用 Ctrl+Z，文本撤销优先）。

### 12.4 回收站 tab

- 顶部说明：删除对话/工作区/还原快照移走的文件、会话记录、投影缓存；删除快照不进这里。
- 层级/子项/还原/删除规则见第 9 节。
- 还原对话后自动刷新页面（白闪 + reload），重载后 toast；不要只刷新插件状态。
- 同一对话的缓存要随对话一起还原：只点对话父项的还原就够。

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

`schedule.list({active:false, limit:500})`，最大 500。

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

## 14. 验收清单

1. 安装后设置页出现「对话清理」，五个 tab 正常。
2. 新建对话 → 发一条消息 → 快照 tab 出现 `开启「标题」新对话前的快照`。
3. 在对话里写一个文件 → 快照页还原 → 对话从侧栏消失，文件恢复/新建文件进回收站。
4. 删除一个旧对话 → 回收站出现父项 + 子项；还原父项 → 对话回到原工作区（不是未分组）+ 页面自动刷新。
5. 批量勾选两份快照删除 → 成功计数正确。
6. 新建空对话不发消息 → 切走 → 约 10 秒后自动消失；设置关掉后不删；回收站不新增条目。
7. 创建备份 → 改文件 → 还原 → 进度窗口出现、DSH 自动关闭/重启、凭据仍有效、插件目录仍在、文件恢复。
8. 全程无消息正文出现在响应/日志；无 agent 工具注册。
9. `test/core.test.mjs`（7 项）和 `test/host-smoke.test.mjs`（5 项）通过。

## 15. 已知限制

- shell 在工作目录之外创建的文件、网络副作用、云端数据不在还原范围。
- 没有快照的对话，被改过的老文件无法原样还原。
- 整机备份还原需要重启 DSH；备份早于插件安装时，profile 里的插件登记可能被还原掉，重装即可；还原不会删除/覆盖插件目录。
- 还原期间手动打开 DSH 会造成文件占用，部分文件无法写回。
- 旧快照/旧回收站条目可能缺少标题/workspaceId；能按 cwd 或现有会话标题回退，但没有来源时只能显示短 id。

---

按这份规格实现即可得到与最终版行为一致的插件。不要为了“简化”去掉第 13 节的任何一条，那些都是实际踩过的坑。
