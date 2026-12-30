# dsh-conversation-snapshot-restore-delete

> **v2.0.2 · DSH 0.4.0-rc.2 compatibility (2026-12-31):** supported range is now `engines.dsh: ^0.4.0-rc.2`, and the version reported by the plugin state endpoint now matches `package.json`. DSH 0.4.0-rc.2 changes only default text-file modes and turn-tail fork-button visibility, so snapshot, restore, deletion, backup and schedule flows need no API migration. The full suite passed **76/76** with rc.2 fixtures, including an assertion that backups written by 0.4.0-rc.1 are accepted by an rc.2 runtime; destructive tests used temporary DSH homes.

> **v2.0.1 · DSH 0.4.0-rc.1 stability fixes (2026-12-28):** new-session snapshots now wait for the workspace attach before capturing `workspaceId`/environment roots; workspace deletion preflights every member and aborts before unregistering or moving folders if a member is running or any deletion fails; a workspace's own subagent/side conversations no longer make its roots look shared; standalone subagent deletion is refused early with a message guiding the user to the main conversation; and DSH 0.4 schedule discovery now reads `{items}` across active/paused states and removes both session-target and workspace-target tasks. Supported range remains `engines.dsh: ^0.4.0-rc.1`.

> **v2.0.0 · DSH 0.4.0-rc.1 workspace migration (2026-12-28):** supported range is now `engines.dsh: ^0.4.0-rc.1`. Workspace membership is resolved by workspace/session IDs, snapshots and backups cover every environment directory, and deletion uses the official session lifecycle. Legacy single-folder snapshots and trash records remain readable and restorable; destructive tests run only in temporary DSH homes.

> **v1.3.5 · DSH 0.3.0-rc.5 revalidation (2026-12-25):** loaded as an active Host plugin on DSH Desktop 0.3.0-rc.5. The core + host smoke suites pass **49/49**, and the unchanged `>=0.2.2-rc.1 <0.4.0-0` range accepts rc.5. Existing snapshots, trash and settings need no migration.

对话快照 · 回滚 · 删除 · 备份 —— 一个 DSH 插件，给每个新对话拍快照、记「这个对话改了哪些文件」，回滚时按归属把本对话产生的东西删干净，同时不碰别的对话、工具链和插件源码；旧对话可以删干净；整份 DSH 还能备份和还原。

它主要解决三类麻烦：

- 新对话把工作目录改乱了，想**连这次对话带文件一起**回到开始前；
- 旧对话不想留，但会话记录、附件、定时任务散落在各处，想**删干净**；
- 整份 DSH 想回到某个时间点，像 Windows 还原点一样**整体备份/还原**。

删除和还原只看路径、大小、时间、工具名、内容哈希，不读取对话正文。

## 它做什么

设置页里多一页「对话清理」，五个标签：

- **快照**：每个新对话创建时自动拍一份快照（工作目录文件 + DSH 账本），列出对话、时间、文件数、占用、状态；可以还原或删除快照。新会话快照会等 DSH 完成工作区挂载后再采集，记录 `workspaceId`/`environmentId` 和全部环境目录，避免只拍到主目录。还原先弹**回滚预览**：会删哪些（按顶层目录汇总、可展开）、会恢复哪些、哪些共享/未归属/受保护/被别的对话改过而保留；确认后带着进度面板执行，可以随时**停止**（已处理的保持）。快照名称用「开启「标题」新对话前的快照」这种人类可读格式，支持勾选批量删除；快照不收录插件自身代码，还原时也不会动插件目录。
- **删除对话**：选一个旧对话（可以是安装插件之前的、已归档的，甚至 `Content Exists Risk` 报错的），扫描出「它的记录 / 它新建的文件 / 被改的老文件 / 仍被别的对话使用的文件 / 附件 / 定时任务」，逐项确认后删除。所有文件先移入回收站；删完自动做一次残留检查。下拉列表里子智能体对话会缩进挂在主对话下面（主对话行显示「N 个子对话」），不会和主对话平级出现；删除主对话时会连带删除跟随它的子对话，确认框会写明数量。
- **对话回收站**：按对话分组列出删除对话、彻底删除工作区、还原快照时移走的文件与会话目录，可整组或逐项还原/彻底删除。子智能体对话作为「子对话」挂在主对话分组下面，并标明「属于《主对话标题》」；删除主对话时连带删掉的子对话也会在主的对话记录里留痕。还原对话会把它重新挂回原工作区，并自动刷新页面、提示“已还原对话，列表已刷新”。删除快照**不进**这个回收站，是直接删除。
- **备份**：像 Windows 还原点，把 `~/.dsh` 和所有已登记工作区存成一份备份；还原时关闭 DSH、离线恢复、再自动启动。备份清单不收录插件自身代码，还原也不会动插件目录。还原期间会弹出一个 cmd 风格的进度窗口，进度条走满后 DSH 自动打开、窗口自动关闭；这期间不要手动打开 DSH。
- **设置**：排除规则、单文件/单工作区大小上限、快照保留份数与天数、空对话自动清理、账本容量、结束宽限期、行级回滚、老快照策略、删除提醒阈值、受保护目录清单等；每一项下面都有一句白话说明（见文末「每个设置项是什么意思」）。

每个对话行右侧的「⋯」菜单里多一项 **删除对话…**：先扫描这个对话创建的内容，勾选后输入 `DELETE` 确认；工作区标题的「⋯」菜单里还有两项：

- **撤销新对话**：撤掉这个工作区最近一次新对话，删掉对话并还原它改动的文件（快捷键默认 `Ctrl+Alt+Z`，可在设置 → 快捷键里改）；
- **彻底删除工作区…**：先全量预检本工作区所有成员对话，再删除对话、移除工作区，带风险须知和免责声明确认框。若有对话仍在运行、扫描失败或任一对话删除失败，会中止并保留工作区、文件夹和快照，返回错误供处理后重试；把工作区自己的子智能体/旁支后代视为内部成员，不会因此把目录误判为共享。

每次由你触发的操作结束后都会弹一个结果框（成功 / 失败 / 提示）并响一声；自动快照在后台完成，不弹框。

## 回滚到底会删什么

插件从 v1.3.0 起维护一本「变更账本」，回滚不再按时间窗口猜，而是按账本归属决定：

- **账本怎么记**：插件对所有「已经建过快照的工作区」挂文件监听；文件变化 100ms 去抖后，把「哪个对话改了哪个相对路径、什么操作（新建/修改/删除）、内容哈希、字节数、时间」追加到
  `$DSH_HOME/conversation-snapshot/changes/<workspaceKey>-<YYYY-MM-DD>.jsonl`（按天分片、只追加）。子智能体会话写入时沿 `parentSession` 向上解析到根主对话，所以账本里记的是**根对话 id**。内存里每个路径只留最后写者；同一个路径被两个不同对话写过就标 `shared`。
- **删除候选** = 账本里归属本对话（含它的子/孙对话）的路径，且不在快照清单里、当前确实存在。这些文件会被移入回收站（可还原），不是直接抹掉。
- **恢复** = 快照清单里缺失的文件补回；内容被改过、且账本归属本对话的恢复成快照里的内容。**被别的对话改过的文件不覆盖**，报告里会列出「被 X 改过，未覆盖」。
- **共享文件**（账本标了 shared，或同一路径被多个对话写过）：默认**整文件保留**，报告里单列。开启「共享文件按行回滚」后，只删掉本对话写入的行，并先备份成 `.bak`、在切口留一行说明注释；判断不了（格式化工具重排、非 UTF-8、超 2MB、json 等无注释语法格式）就退回整文件保留并说明原因。
- **未归属文件**（账本里完全没有记录，比如 DSH 没运行期间手工创建的）：一律保留，只在报告里计数。
- **受保护目录**：从 `~/.dsh/profiles/*/package.json` 里 `link:` / `file:` 依赖解析出的插件源码目录，加上 `~/.dsh/profiles` 本身。回滚、扫描、删除一律跳过并计数，避免误删正在开发的插件。
- **删除前再校验**：候选文件在分析时和执行前各校验一次内容 sha256（大文件按字节数）：账本记录之后被改过就不删，列入报告「账本后被改过，保留」；账本最后一次操作是 `d`（删除）的路径一律不删。
- **真实路径闸门**：工作区根不行是符号链接/junction；每个恢复目标和删除候选都用 `realpath` 确认真实父路径在真实工作区根内。中间目录被换成 junction 指向工作区外时，一律跳过并计数，不会写到/删到外面。
- **快照不完整就不删**：`status != ready`、manifest 标了 `coverage: partial` 或记过 skipped（超单文件上限/条目过多/读失败）的快照，回滚**只恢复、绝不删除**，并明显警告。
- **有别的对话在跑就拒绝**：同一工作区里还有其它根对话 running 时，回滚/撤销直接拒绝并提示「请先等 X 对话结束」。回滚期间账本暂停但事件会缓冲，恢复后只丢弃回滚自己碰过的路径，其它并发变化补记。
- **老快照**（记录上没有 `ledgerEra` 标记，比如插件升级前拍的）：默认「**只恢复，不删**」；只有同时满足「设置里选『按旧版规则删除』」和「本次预览里勾选风险确认」两个条件，才会按 v1.1.0 的时间窗口径把「快照后新建的文件」移入回收站。`/undo`、快捷键、空对话自动清理都不会自己带这个确认。本版本新拍、但对话没写文件的快照**不算老快照**，不会触发旧版删除。
- **删除前提醒**：一次回滚要删的文件数超过「删除前提醒阈值」时，预览弹窗要求**再点一次「我确认删除」**才执行；不会直接拒绝，也不会静默执行。

## 已知风险

- **可能多删**：宽限期内（默认对话结束后 120 秒）你在同一个工作区里手工改的文件，仍会被算成这个对话的；这段时间改文件请等宽限期结束再回滚，或把宽限期调成 0。账本只记「最后写者」，如果文件在 DSH 关闭期间被手工改过、之后对话又改了一次，回滚仍会把它算成对话的。另外，**对话创建的文件**即使之后你手工改过、或删掉后在 DSH 外重建，只要账本最后记的是它、且不在快照清单里，回滚仍会把这个路径移入回收站——这是「删干净」的代价，不想删就先把文件移出工作区或把宽限期/账本口径考虑清楚。
- **可能少删**：DSH 没运行期间的变化不记账；对话结束后超过宽限期的后台写盘也不算；格式化工具重排导致行级归属失效时，共享文件只能整份保留。新装的插件从安装那一刻开始记，安装前就存在、之后又被这个对话改过的文件可能被当成「未归属」而保留。
- **共享文件默认保留**：被两个对话写过的文件整份不动（开启行级回滚才按行处理），所以「删干净」指的是本对话独占的文件；共享文件在报告里单列，需要你手动处理。
- **账本容量有限**：默认 32MB，超过上限后自动从旧到新裁剪到 80%、写一条 `plugin.log`、并在设置页显示黄色提示（提示出现在裁剪之后）；最早的记录会被删除，老对话的回滚会更依赖快照本身。可调大容量。
- **删除是移入回收站**：回滚删除的文件在插件回收站里（默认保留 7 天），不是立即永久删除；需要彻底清掉可在回收站里清空。
- **行级回滚是尽力而为**：diff 失败、文件超限、编码不是 UTF-8、行号已被格式化工具重排时，一律退回整份保留并在报告里说明原因。
- **其它对话在跑时不能回滚**：同一工作区还有对话 running 会直接拒绝，这是为了避免边写边删；等它结束再回滚即可。
- **快照不完整时只恢复**：超单文件上限/条目过多/读失败导致有文件没进快照时，回滚不删除任何文件，报告会标「快照覆盖不完整」。

## 每个设置项是什么意思

- **排除规则**：这些名字的文件/文件夹不进快照、也不参与回滚删除（如 `node_modules`、`.git`）。逗号分隔。
- **包含全部文件**：一般别开。开了会把排除规则也拍进快照，快照又大又慢。
- **单文件上限 / 每工作区上限**：超过就跳过/停止，快照标记「不完整」，防止一个视频撑爆快照。
- **每个工作区保留份数 / 保留天数**：快照只留最近这么多、这么久，超出的先删最旧的。
- **空对话自动清理**：一条消息都没发的空对话闲置多少小时后自动撤销并删掉快照；0 关闭。
- **切走后自动删除空对话草稿**：新建对话一句话没发就切走，约十秒后彻底删除这个空草稿（不进回收站）。
- **回收站保留天数**：删除/还原时移走的文件在回收站留几天，过期自动彻底删除。
- **还原成功后自动删除快照**：默认关；关着可以再还原一次。
- **AI 建议 / AI 修复**：删除扫描后让 AI 按路径、大小、时间给出勾选建议；删除失败时让 AI 给出重试/改名/跳过等处理办法。只发元数据，不读对话内容。
- **隐藏对话标题**：只显示会话 id，截图/录屏用。
- **扫描时间窗内无工具记录的文件**：删除对话时把对话时间范围内新建、但没有工具调用记录的文件也列出来，可能有误判，默认关。
- **账本容量上限（MB，默认 32）**：变更账本最多占多大硬盘。调大能记住更久的历史、回滚删得更准；调小会更快开始删最早的记录。设置页会显示当前已用多少、是否已裁剪过。
- **对话结束宽限期（秒，默认 120）**：对话结束后多少秒内的文件变化仍算这个对话的，用来覆盖后台命令收尾。调小更保守（可能少删）；0 = 只认正在运行的对话。
- **共享文件按行回滚（默认关）**：共享文件默认整份保留。开启后，回滚只删掉本对话写入的行：先备份为 `<文件名>.rollback-<短会话id>.bak`，再删行，并在切口插入 `// 删除于回滚（对话 abc123，原第 12-17 行，备份 x.js.rollback-abc123.bak）` 这样的标记；json/二进制等无注释语法格式只备份不切。
- **老快照的回滚策略（默认「只恢复，不删除」）**：记录上没有 `ledgerEra` 的老快照默认只恢复；选「按旧版规则删除」后，**每次回滚仍要在预览里勾选风险确认**才会按 v1.1.0 时间窗删除快照后新建的文件，**可能误删**，属危险操作。
- **删除前提醒阈值（默认 500 个文件）**：一次回滚要删的文件超过这个数时，弹窗要求再点一次「我确认删除」才执行；0 = 不提醒。
- **受保护目录**：只读展示自动识别的结果（profiles 目录 + link:/file: 插件源码目录）。回滚、扫描、删除都会跳过，不能在这里改。

## 子智能体对话（Agent Teams）怎么处理

开启智能体团队协作后，子智能体会产生自己的会话（会话头里 `origin: 'subagent'`、`parentSession` 指向主对话）。插件把它们当成主对话的附属，而不是平级的独立对话：

- **变更账本**：子会话写入账本时解析到根主对话 id，所以主对话回滚时子会话创建/修改的文件也算本对话的；不同根对话才算 shared。
- **删除对话的下拉**：主对话在前，子对话缩进一排接一排挂在它下面（`└─ 子对话：…`），主对话那一行显示「N 个子对话」；父对话已经不在列表里的子对话归入「孤立子对话」分组并注明。主对话仍存在时，DSH 0.4 不允许单独删除子对话；插件会在扫描前阻止并提示改为删除或回滚主对话（会连同子对话一起删除）。原父对话已不存在的孤立子对话仍可单独清理。
- **级联删除**：在快照页还原（回滚这次对话）、对话 ⋯ 菜单「删除对话…」、工作区菜单「撤销新对话」、删除对话页执行删除时，都会连同该对话的全部子会话一起删除——包括子会话的会话目录、投影缓存、子会话自己创建的文件、附件和定时任务。删除前的确认框会明确写「将同时删除 N 个子对话」，结果框会报告实际删掉了几个。
- **回收站归属**：回收站按对话分组显示（对话分组头 + 其下条目），主对话分组的头下面能看到「删除这个对话时，一并删除了 N 个子对话」的留痕；子对话的条目单独成小组，标题是「子对话《子标题》 · 属于《主对话标题》」。组头提供「还原整组 / 彻底删除整组」，会把主对话和它的子对话一起处理；每一行也可以单独还原或彻底删除。
- **不连带的范围**：快照只为新开的普通对话创建，子会话没有自己的快照；回滚时子会话写出的文件按账本归属由主对话的回滚一起移入回收站；和这棵对话树之外的其他对话共享的文件仍然保留。旧版本留下的回收站条目没有归属信息时归到「未知对话」组，仍可单独还原或彻底删除。

## 快照拍什么、多大

- 工作目录里的普通文件（内容、路径、大小、修改时间），默认排除 `.git`、`node_modules`、`dist`、`build` 等（可在设置里改，或勾「包含全部文件」）。
- 一份 DSH 账本（约 30–200 KB）：工作区归属、归档、置顶、定时任务、`profiles/*` 的 `package.json`/`cordis.patch.yml`/`cordis.yml`/`settings.yaml` 内容、`skills/`、`profiles/*/data/`、`profiles/*/node_modules/` 的目录清单、投影缓存清单。
- 不拍：会话日志、附件、缓存——它们由删除流程按引用处理，不占快照空间。
- 本机实测：工作区 182 个文件 / 0.9 MB → 首次快照约 **0.3 MB**（文本 gzip 约 1/3；图片接近 1:1），账本约 0.05 MB；之后每个对话只存变化过的文件。

## 安全边界

- 删除 / 还原只由你在界面上点击触发，插件不注册任何 agent 工具或命令，也不调用模型去读对话内容。
- 所有接口带 `x-dsh-conversation-snapshot: 1` 头和同源校验；响应只含 id、标题、路径、大小、时间、计数、错误码，**不含消息正文**。
- 会话日志通过宿主 `sessionQuery` / `sessionPersistence` 读取，插件自己不解压 zstd；读不出来就降级为“只按时间窗”，删除照常进行。
- 路径闸门：真实路径必须严格在会话工作目录内、不在 `DSH_HOME` 内、是普通文件、不是符号链接；受保护目录（插件源码/profile）与别的对话还在用的共享文件一律保留。
- AI 建议（默认开）只发送相对路径、大小、时间、工具名这些元数据；模型只给“建议勾选/保留”，最终你点确认才算数；模型调用不创建会话、不落盘，插件日志不存 AI 回复文本。
- 账本同时只记最近写者与内容哈希，不保存文件内容；回滚期间账本暂停，插件自己的写/删不会被重新记到对话名下。

## 兼容性

- 当前声明范围 `engines.dsh: ^0.4.0-rc.2`，兼容基线为 **DSH 0.4.0-rc.2**；完整测试使用临时 DSH home 和离线 host/route 假件运行，不接触真实 profile 或设备。`npm test` 全量 76 项通过（49 项 core/host-smoke、18 项 v3 引擎、9 项 v3 host 路由），并覆盖了 0.4.0-rc.1 备份在 rc.2 运行时上的兼容判断。
- DSH 0.4 的 workspace v3（`defaultEnvironmentId`/`environments` 多目录、`sessionIds` 归属）、官方 `deleteSession`/`session-stop` 生命周期、Schedule v3 的 `{items}` 列表及 workspace/target 模型均按 0.4 接口处理；兼容性测试覆盖多根目录、自动快照等待 workspace attach、工作区删除失败保护、子智能体归属边界和定时任务清理。

## 安装

```sh
dsh plugin --profile desktop add https://github.com/qingweimahuadong/dsh-conversation-snapshot-restore-delete
```

或本地开发（link）：

```powershell
mklink /J "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-conversation-snapshot-restore-delete" "D:\path\to\repo"
```

然后把 `dsh-conversation-snapshot-restore-delete` 加进 profile `package.json` 的 `dsh.profile.bundles` 并重启 DSH。

## 数据位置

- 快照与回收站：`$DSH_HOME/conversation-snapshot/`（`index.json`、`manifests/`、`blobs/`、`ledger/`、`trash/`、`changes/`、`plugin.log`）。
  - `index.json` 当前是版本 3：包含 workspaceId 桶、环境根目录和 `cascadeLog`（最近 100 次级联删除的审计记录）。旧版本 1/2 的 `index.json` 打开时自动迁移，快照、备份、设置原样保留。
  - `changes/<workspaceKey>-<YYYY-MM-DD>.jsonl`：变更账本，一行一条 `{t,p,s,o,h,z}`（时间、相对路径、根会话 id、操作 c/m/d、sha256、字节数），只追加；超过 `ledgerMaxBytes` 时自动从旧到新裁剪到 80%，并写一条 `plugin.log`、在设置页显示黄色提示。
  - 快照记录里有 `ledgerEra: true`（本版本拍的快照）与 `coverage`；manifest 里有 `coverage: full|partial`、`skippedTotal`（因超单文件上限/条目过多/读失败没进清单的真实数量）和最多 200 条 `skipped` 样本。没有这些字段的旧记录会被当成老快照/覆盖未知，按最保守的方式处理。
  - `changes/<workspaceKey>.lines.json`：行级归属（`segs: [{from,to,s}]` + 内容哈希），回滚按行删改时用。
  - `trash/<条目>/meta.json` 的归属字段：`sessionId`、`title`、`isSubagent`、`parentSessionId`、`parentTitle`、`rootSessionId`、`rootTitle`、`cascadeChildren`；旧条目缺这些字段也能正常显示。
- 备份：默认 `%USERPROFILE%\dsh-backups\`（在 `.dsh` 之外，还原时不会把备份自己删掉）。

## 让 AI 复刻

不想装这个插件、只想让另一个 AI 重建一份？把 [`docs/RECREATE.md`](docs/RECREATE.md) 整段复制给另一个 DSH / DeepSeek 对话，让它按规格实现。文档写的是**最终版本**：包含完整功能、数据格式、关键 API，以及我们实际踩过的坑（插件自身目录跳过、账本与监听、行级回滚、受保护目录、`ELECTRON_RUN_AS_NODE` 残留、凭据被误删、空草稿初始化事件、回收站重挂工作区等），按它做可以避免复刻时再踩一遍。

## 已知限制

- 自动快照只覆盖工作目录 + DSH 账本；整份 DSH 由手动备份负责。
- 撤销只针对“最近一次新对话”；更早的用快照页手动还原。
- 账本从插件运行期间开始记；DSH 关闭期间的变化、宽限期外的后台落盘没有归属，只能按「未归属保留」处理。
- 没有快照的对话，被改过的老文件无法原样还原，只能保留并在报告里列出（提供反向还原 / git 还原 / 文件历史入口）。
- shell 命令在工作目录之外创建的文件、网络副作用、云端数据不在任何还原范围。
- 整机备份还原需要重启 DSH；如果备份早于本插件安装，profile 里的插件登记会被还原掉，重新安装即可。还原不会删除或覆盖插件目录。

## 开发

```sh
# 语法检查
node --check index.js && node --check client.js
# 测试（沙箱里默认隔离会 spawn EPERM，用 --test-isolation=none）
node --test --test-isolation=none test/core.test.mjs test/host-smoke.test.mjs
```

MIT License.
