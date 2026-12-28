/**
 * dsh-conversation-snapshot-restore-delete — browser half.
 *
 * Contributes:
 *   - a Settings section with five tabs (snapshots / delete / trash / backup / settings);
 *   - workspace and session context-menu actions (undo the newest conversation,
 *     delete one conversation, delete the whole workspace) plus their keyed icons;
 *   - a Mod+Alt+Z shortcut for the undo action.
 *
 * Panels and dialogs are drawn with plain DOM so a failure in one of them can
 * never take down the shell; the settings page uses React through the slot.
 * Every call carries the plugin header so the host can reject cross-site
 * requests.
 */
window.__ModuleLoader__.load({
  id: 'dsh-conversation-snapshot-restore-delete',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const ROUTE = '/conversation-snapshot'
    const HEADER = 'x-dsh-conversation-snapshot'
    const NS = 'dsh-conversation-snapshot-restore-delete'
    const UNDO_KEY = 'conversation-snapshot.undo'
    const TRASH_KEY = 'conversation-snapshot.trash'
    const RESTORE_FLAG_KEY = 'dsh-conversation-snapshot:restored-at'

    const ZH = {
      settingsLabel: '对话清理',
      title: '对话快照与清理',
      tabSnapshots: '快照', tabDelete: '删除对话', tabTrash: '对话回收站', tabBackup: '备份', tabSettings: '设置',
      refresh: '刷新', cancel: '取消', confirm: '确定', loading: '加载中…', retry: '重试', close: '关闭',
      delete: '删除', restore: '还原', unknown: '未知', none: '无', open: '打开',
      snapshotsEmpty: '还没有快照。创建新对话后会自动出现。',
      colSnapshot: '快照名称',
      snapshotName: '开启「{title}」新对话前的快照',
      snapshotNameManual: '「{title}」的手动快照',
      snapshotNameUnknown: '已删除对话的快照（{id}）',
      snapshotNameUntitled: '未命名对话的快照（{id}）',
      deletedConversationName: '已删除的对话（{id}）',
      untitledConversationName: '未命名对话（{id}）',
      emptySession: '空对话', ungroupedSession: '未分组', archivedSession: '已归档', liveSession: '打开中',
      colConversation: '对话', colSnapshot: '快照名称', colTrashItem: '内容', colTime: '快照时间', colFiles: '文件', colSize: '占用', colStatus: '状态', colActions: '操作',
      snapshotIncompleteToast: '有 {count} 份快照不完整：{reason}。不完整的快照回滚时只恢复文件，不删除任何东西。',
      statusReady: '可用', statusPartial: '不完整', statusFailed: '失败', statusRestored: '已还原', statusUndone: '已撤销',
      restoreConfirm: '还原会补回缺失文件、恢复被改文件，把之后新建的文件移入回收站，并删除这份快照对应的对话「{title}」。继续？',
      deleteSnapshotConfirm: '删除这份快照？快照不进入回收站，删除后不能再还原到它。',
      conversationDeleted: '快照对应的对话已删除',
      deleteSelected: '删除选中', batchDeleteConfirm: '删除选中的 {count} 份快照？快照不进入回收站，删除后不能再还原到这些快照。',
      batchDeleteDone: '已删除 {count} 份快照', batchDeletePartial: '已删除 {count} 份，失败 {failed} 份',
      deleteTabTitle: '删除对话',
      deleteTabDesc: '选择要删除的对话（子对话会缩进挂在主对话下面），先扫描出清单，再执行。文件会先移入回收站；删除主对话会连同跟随它的子对话一起删除。这里也会列出侧栏没显示的空对话和未分组会话。',
      selectConversation: '选择对话', scan: '扫描', scanning: '正在扫描…', plan: '删除计划',
      records: '对话记录', filesCreated: '新建的文件', modified: '被修改的文件（无快照，无法直接还原）',
      shared: '仍被其他对话使用（保留）', attachments: '附件', schedules: '定时任务',
      selectAll: '全选', execute: '执行删除', confirmHint: '输入 DELETE 确认', done: '完成',
      residue: '残留检查', residueClean: '无残留', residueFound: '发现 {count} 项残留', repair: '让 AI 修复',
      skip: '跳过', openFolder: '打开所在文件夹', errors: '失败项', removed: '已移入回收站',
      trashEmpty: '对话回收站是空的', origin: '原位置', size: '大小', purge: '彻底删除', clearTrash: '清空回收站',
      clearTrashConfirm: '清空回收站？里面的文件与会话记录会被彻底删除，不能恢复。',
      trashDesc: '这里按对话分组存放这些操作移走的文件、会话记录和投影缓存：删除对话、彻底删除工作区、还原快照。子智能体对话会作为「子对话」挂在主对话分组下面，并标出「属于《主对话标题》」；还原整组会把对话记录和文件一起放回。删除快照本身不进回收站，是直接删除。',
      trashCacheHint: '同一次对话的缓存，还原对话时会一起恢复',
      trashNameSession: '已删除的对话「{title}」',
      trashNameSessionUnknown: '已删除的对话（{id}）',
      trashNameCache: '对话缓存「{title}」',
      trashNameCacheUnknown: '对话缓存（{id}）',
      trashNameRestoreFile: '还原时移走的文件：{name}',
      trashNameWorkspace: '工作区文件夹：{name}',
      trashNameCreatedFile: '对话创建的文件：{name}',
      trashNameAttachment: '对话附件（{name}）',
      trashWithChildren: '（还有 {count} 项）',
      trashGroupConversation: '已删除的对话《{title}》',
      trashGroupConversationUnknown: '已删除的对话（{id}）',
      trashSubagentGroup: '子对话《{title}》',
      trashSubagentGroupParent: '子对话《{title}》 · 属于《{parent}》',
      trashSubagentGroupOrphan: '子对话《{title}》（主对话不在回收站）',
      trashGroupWorkspace: '工作区《{title}》',
      trashGroupUnknown: '未知对话',
      trashGroupUnknownHint: '旧条目没有归属信息，无法判断属于哪个对话；可以单独还原或彻底删除。',
      trashItemsCount: '{count} 项',
      trashGroupRestore: '还原整组',
      trashGroupPurge: '彻底删除整组',
      trashGroupRestoreConfirm: '还原这一组共 {count} 项？对话记录会放回原位置，并尝试重新挂回工作区。',
      trashGroupPurgeConfirm: '彻底删除这一组共 {count} 项？删除后不能恢复。',
      trashRestoredCount: '已还原 {count} 项',
      trashPurgedCount: '已彻底删除 {count} 项',
      trashRestorePartial: '还原完成，但有 {failed} 项失败',
      trashCascadeEvidence: '删除这个对话时，一并删除了 {count} 个子对话',
      trashCascadeAudit: '最近级联：{time} 删除《{title}》时一并删除了 {count} 个子对话',
      trashAuditTitle: '级联删除记录',
      backupDesc: '像 Windows 还原点：把 DSH 数据和所有工作区整体存一份，之后可以回到这个时刻。',
      backupName: '备份名称', backupIncludeApp: '包含 DSH 程序目录（较大，还原需重启）', createBackup: '创建备份',
      backupList: '备份列表', backupEmpty: '还没有备份', backupRestore: '还原到此时刻…',
      backupConfirm: '还原会关闭 DSH，把数据和所有工作区恢复到这个备份，然后自动重新打开。备份之后的改动会丢失。还原通常需要 30 秒到几分钟；期间请不要手动打开 DSH，否则会锁住文件，导致部分内容还原失败。继续？',
      restoring: '正在准备还原，应用随后会自动关闭并重新启动…',
      settingsExcludes: '排除规则（逗号分隔）', settingsIncludeAll: '包含全部文件（忽略排除规则）',
      settingsMaxFile: '单文件上限（MB）', settingsMaxWorkspace: '每工作区上限（MB）',
      settingsKeepSnapshots: '每个工作区保留份数', settingsKeepDays: '保留天数',
      settingsEmptyHours: '空对话自动清理（小时，0 关闭）', settingsAutoDeleteDrafts: '切走后自动删除空对话草稿', settingsTrashDays: '回收站保留天数',
      settingsAutoDelete: '还原成功后自动删除快照', settingsAiSuggest: '删除时用 AI 给出归类建议（只发路径等元数据）',
      settingsAiRepair: '失败项允许让 AI 尝试修复', settingsHideTitles: '隐藏对话标题（只显示会话 id）',
      settingsTimeWindow: '扫描对话期间新建但无工具记录的文件', save: '保存设置', saved: '已保存',
      menuUndo: '撤销新对话', menuDeleteWorkspace: '彻底删除工作区…',
      riskTitle: '彻底删除工作区', riskBody: '将按工作区成员逐一停止并删除本工作区所有对话（含已归档；按 workspaceId 的 sessionIds 枚举，不按目录猜），删除它们的文件与记录，并移除工作区。文件会先进回收站，但这是破坏性操作。共享目录里的文件不会动。若预检发现有对话在运行，或任一对话删除失败，会保留工作区与文件夹并中止。',
      riskDisclaimer: '免责声明：因误删造成的损失由操作者承担。建议先创建一次备份。',
      riskAck: '我已阅读并理解，愿意承担风险', optFolder: '同时把工作区文件夹移入回收站',
      optSnapshots: '删除相关快照', optRollback: '先回滚有快照的对话再删除',
      undoConfirm: '撤销这个工作区最近一次新对话？会删掉该对话并还原它改动的文件。',
      noSnapshot: '这个工作区没有可撤销的新对话',
      undoDone: '已撤销新对话并还原文件', deleteDone: '已删除对话', restoreDone: '已还原',
      backupDone: '备份完成', restoredFromBackup: '已从备份还原', failed: '操作失败：{reason}',
      progress: '{phase}（{done}/{total}）', current: '当前：{path}',
      deletingWorkspace: '正在删除工作区…', repairing: '正在让 AI 尝试修复…',
      workspaceAbortedHint: '工作区与文件夹未被移除；请先处理上述错误后重试。',
      notice: '提示', readOnlyHint: '这里只显示路径、大小和时间，不读取对话内容。',
      menuDeleteSession: '删除对话…', deleteDialogDesc: '先扫描这个对话创建的东西，确认后再删。文件会先进回收站。',
      deleteDialogWarn: '对话会被停止并从列表移除，它的记录、附件和定时任务会一起清理。',
      childSession: '子对话',
      childrenCount: '{count} 个子对话',
      childOf: '属于《{title}》',
      orphanChildren: '孤立子对话（原父对话已不在列表）',
      orphanChildHint: '原父对话已不在列表',
      childSessionHint: '这是子智能体对话，跟随主对话「{title}」；主对话仍存在时不能单独删除，请删除或回滚主对话（会连同它一起删除）。',
      childSessionOrphanHint: '这是子智能体对话，但它的原主对话已不在列表里。',
      cascadeChildrenSection: '跟随本对话的子对话',
      cascadeWillDelete: '将同时删除 {count} 个子对话：{titles}',
      cascadeWillDeleteShort: '将同时删除 {count} 个子对话（它们跟随本对话）。',
      cascadeDeleted: '一并删除了 {count} 个子对话',
      cascadeFailed: '子对话删除失败 {count} 项',
      scanningSession: '正在扫描这个对话创建的内容…', recordsCount: '{count} 个记录目录',
      filesCount: '{count} 个文件', noFiles: '没有扫描到需要清理的文件',
      protectedSkipped: '{count} 个文件在受保护目录中（跳过）',
      confirmDelete: '确认删除', deleteSummary: '已移入回收站 {removed} 项',
      okDeleted: '对话已删除', okSnapshotRestored: '快照已还原', okSnapshotDeleted: '快照已删除',
      okTrashRestored: '已从回收站还原', okTrashPurged: '已彻底删除', okTrashCleared: '回收站已清空',
      restoredReloaded: '已还原对话，列表已刷新',
      okBackupCreated: '备份已完成', okBackupDeleted: '备份已删除', okBackupRestore: '正在准备还原',
      okSettingsSaved: '设置已保存', okUndone: '已撤销新对话', okWorkspaceDeleted: '工作区已删除',
      failedTitle: '操作没有完成', okButton: '知道了',
      linesRestored: '恢复 {restored} 个文件，把 {deleted} 个新文件移入回收站',
      linesVerify: '文件校验：{status}（不一致 {count} 个）', verifiedOk: '通过', verifiedBad: '未通过',
      linesErrors: '有 {count} 项失败', linesResidue: '残留检查：{status}',
      linesWorkspace: '处理了 {sessions} 个对话，失败 {errors} 项',
      linesMismatch: '校验不一致 {count} 个',
      linesResidueClean: '干净', linesResidueLeft: '还有 {count} 项',
      linesBackup: '{files} 个文件，压缩后 {size}', linesSettings: '新设置立即生效，之后的新对话和快照会按它执行。',
      linesRestart: 'DSH 已关闭，正在还原（约 30 秒到几分钟）；完成后会自动打开，期间请不要手动启动它。', linesTrash: '已放进回收站，可以在回收站页还原。',
      lastRestoreTitle: '上次还原结果', lastRestoreLine: '恢复 {restored} 个文件，删除 {removed} 个，失败 {errors} 个',
      lastRestoreHint: '失败通常是还原期间 DSH 被提前打开、文件被占用；关掉 DSH 后再还原一次即可。',
      linesSnapshotKept: '快照仍然保留，可以再还原一次。',
      hintExcludes: '这些名字的文件或文件夹不进快照，用来省空间。逗号分隔；node_modules、.git 这类本来就不用备份。',
      hintIncludeAll: '一般不用开。开了会把上面排除的也全部拍进去，快照会很大、很慢。',
      hintMaxFile: '单个文件超过这个大小就跳过，避免一个视频把快照撑爆。',
      hintMaxWorkspace: '一个工作区快照的总大小上限，到了就停下，快照会标记为“不完整”。',
      hintKeepSnapshots: '每个工作区最多留几份快照，超出的先删最旧的。',
      hintKeepDays: '超过这个天数的快照会自动清理。',
      hintEmptyHours: '一条消息都没有的空对话，闲置超过这个小时数就自动撤销并删掉它的快照。0 表示不自动清理。',
      hintAutoDeleteDrafts: '新建对话后一句话都没发就切走，约十秒后自动彻底删除这个空草稿；不进回收站。',
      hintTrashDays: '删除对话、还原快照时移走的文件在回收站里留几天，过期自动彻底删除；删除快照本身不进回收站。',
      hintAutoDelete: '还原成功后要不要顺手删掉这份快照。默认关，留着可以再还原一次。',
      hintAiSuggest: '扫描后让 AI 按文件名、大小、修改时间给出勾选建议。只发这些信息，不读对话内容。',
      hintAiRepair: '删除失败时让 AI 给出处理办法：重试、改只读、改名、移到回收站或跳过。',
      hintHideTitles: '列表里不显示对话标题，只显示会话 id，截图或录屏时用。',
      hintTimeWindow: '把对话时间范围内新建、但没有工具调用记录的文件也列出来。可能有误判，默认关。',
      settingsLedgerMax: '账本容量上限（MB）',
      hintLedgerMax: '变更账本最多占多大硬盘。调大能记住更久的历史、回滚删得更准；调小会更快开始删最早的记录。',
      settingsLedgerGrace: '对话结束宽限期（秒）',
      hintLedgerGrace: '对话结束后多少秒内的文件变化仍算这个对话的，用来覆盖后台命令收尾。调小更保守（可能少删）；0 = 只认正在运行的对话。',
      settingsLineRollback: '共享文件按行回滚（实验）',
      hintLineRollback: '共享文件默认整份保留。开启后，回滚只删掉本对话写入的行，先备份成 .bak，并在切口留一行说明。无法安全判断时退回整份保留。',
      settingsOldSnapshotPolicy: '老快照的回滚策略',
      hintOldSnapshotPolicy: '账本里没有记录的老快照：默认只恢复、不删除；选「按旧版规则删除」后，每次回滚还要在预览里勾选风险确认，才会按旧版时间窗删除快照后新建的文件（可能误删，属危险操作）。',
      oldPolicyRestoreOnly: '只恢复，不删除（推荐）',
      oldPolicyLegacy: '按旧版规则删除（危险）',
      settingsRestoreWarnFiles: '删除前提醒阈值（文件数）',
      hintRestoreWarnFiles: '一次回滚要删的文件超过这个数时，会要求再点一次「我确认删除」才执行。0 = 不提醒。',
      settingsProtectedRoots: '受保护目录（自动识别，只读）',
      hintProtectedRoots: '从 ~/.dsh/profiles/*/package.json 里 link:/file: 依赖解析出的插件源码目录，加上 profiles 目录本身。回滚、扫描、删除一律跳过，避免误删正在开发的插件。',
      ledgerUsage: '账本已用 {used} / 上限 {max}（{paths} 条路径）',
      ledgerTrimmed: '账本已满，已删除最早的记录。',
      ledgerTrimmedHint: '账本超过容量上限后已自动裁剪到 80%，最早的变更记录被删除；老对话的回滚会更依赖快照本身。可在上面调大容量。',
      ledgerNoData: '还没有账本记录（新对话开始后自动记录）。',
      restorePreviewTitle: '回滚预览',
      previewSummary: '会删除 {delete} 个文件、恢复 {restore} 个；共享 {shared} 个、未归属 {unowned} 个、受保护 {protected} 个将保留。',
      previewDeleteTitle: '将要删除（按顶层目录汇总，可展开）',
      previewRestoreTitle: '将要恢复',
      previewSharedTitle: '共享文件（整文件保留，不删不改）',
      previewUnownedTitle: '未归属文件（账本里没有记录，保留）',
      previewProtectedTitle: '受保护目录（跳过）',
      previewKeptOtherTitle: '被其他对话改过（未覆盖）',
      previewLinesTitle: '行级回滚预览（共享文件）',
      previewLineItem: '{rel}：将删除第 {ranges} 行（本对话写入）',
      previewLineUnsupported: '{rel}：无法安全切行（{reason}），只备份、不切',
      previewRootDir: '（根目录）',
      previewOldRestoreOnly: '这是老快照：账本里没有它的记录，本次只恢复、不删除。',
      previewOldLegacyDanger: '这是老快照，且本次按旧版规则删除：会删除快照之后新建的全部文件，可能误删。建议先创建一次备份。',
      previewOldLegacyAck: '我已理解风险，仍按旧版规则删除',
      previewLegacyPotential: '这是老快照：勾选后将按旧版规则删除 {count} 个快照后新建的文件（潜在列表见上），可能误删。',
      previewIncomplete: '快照覆盖不完整（{reason}）：本次只恢复，不删除任何文件。',
      previewBusySelf: '这个对话正在运行：请先停止后再回滚。',
      previewBusyOther: '工作区里还有对话在运行：{names}。请先等它们结束再回滚。',
      previewChangedAfterTitle: '账本记录之后被改过（不删除）',
      previewUnsafeTitle: '无法确认真实路径在工作区内（跳过）',
      previewDeletedByOtherTitle: '被其他对话删除过（不补回）',
      previewCascade: '将同时删除这个对话及 {count} 个子对话：{titles}',
      previewNeedsWarn: '本次会删除 {count} 个文件，超过提醒阈值 {warn}。',
      previewNeedsWarnHint: '请再点一次「我确认删除」才会执行。',
      previewAcknowledge: '我确认删除',
      previewExecute: '执行回滚',
      previewLoading: '正在分析会删什么、恢复什么…',
      previewTruncated: '…还有更多未列出（计数是完整的）',
      previewNoDeletes: '没有要删除的文件',
      previewNoRestores: '没有要恢复的文件',
      previewRestoreOnlyHint: '被改过的文件会恢复到快照里的样子。',
      jobProgress: '正在处理 {done} / {total}',
      jobElapsed: '已用 {seconds} 秒',
      jobStop: '停止',
      jobStopping: '正在停止…',
      jobDone: '处理完成',
      jobCancelled: '已停止，已处理的保持',
      jobStarting: '正在准备…',
      working: '正在处理，请稍候…',
      deleteWorking: '删除进行中，请稍候…',
      deletePhasePrepare: '正在准备删除',
      deletePhaseMain: '正在删除主对话',
      deletePhaseChildren: '正在清理子对话',
      deletePhaseFinish: '正在收尾',
      linesSharedKeep: '共享文件 {count} 个（整文件保留）',
      linesUnownedKeep: '未归属文件 {count} 个（保留）',
      linesProtectedSkip: '受保护目录 {count} 项（跳过）',
      linesKeptOther: '被其他对话改过的 {count} 个文件未覆盖',
      linesKeptOtherList: '未覆盖：{list}',
      linesOldRestoreOnly: '老快照：本次只恢复、不删除',
      linesLegacy: '按旧版规则删除了快照后新建的文件',
      linesRollback: '行级回滚：处理了 {files} 个共享文件',
      linesBackupOnly: '只备份、未切行 {count} 个共享文件（格式不支持安全切行）',
      linesRollbackBackup: '备份文件：{paths}',
      linesRollbackFailed: '行级回滚跳过 {count} 个文件：{reasons}',
      linesIncomplete: '快照覆盖不完整：本次只恢复，不删除任何文件',
      linesChangedAfter: '账本记录之后被改过的 {count} 个文件未删除',
      linesChangedAfterList: '保留：{list}',
      linesUnsafe: '{count} 个路径无法确认真实位置（可能被链接到工作区外），已跳过',
      linesDeletedByOther: '{count} 个文件是被其他对话删除的，未恢复',
      linesSessionNotDeleted: '已停止，对话记录未删除',
      linesCancelled: '已停止，已处理的保持',
      planRootsTitle: '本对话的可写目录（主目录 + 跟随环境的目录）',
      planWorkspace: '工作区：{title}',
      previewRoots: '快照记录的可写目录：',
      previewUnavailableRoots: '以下记录的工作目录已不可用，本次会跳过：{paths}',
      previewUnbaselinedRoots: '环境在快照后新增了目录：本次只清理本对话在那里新建的文件，不恢复那里的旧文件：{paths}',
      previewUnbaselinedKept: '新增目录里被改过的旧文件（没有快照基线，保留）',
      rootSharedBadge: '共享',
      riskSharedFolders: '注意：有些目录与其他工作区或对话共享（或互相包含）。这些目录即使勾选也不会移入回收站，里面的文件也会保留。',
      optFolder: '同时把工作区独占的文件夹移入回收站（共享目录会跳过）',
      workspaceNoExclusiveFolder: '这个工作区没有独占的文件夹，不能移入回收站。',
      linesFoldersMoved: '已将 {count} 个工作区文件夹移入回收站',
      linesFoldersSkipped: '{count} 个文件夹未移入回收站（共享或未勾选）',
      linesSharedFilesKept: '{count} 个文件位于共享目录中，已保留',
      linesUnbaselinedRoots: '{count} 个环境目录是快照之后新增的',
      trashUngroupedAfterRestore: '{count} 个对话找不到原工作区，留在未分组',
      backupLegacyConfirm: '这个备份来自旧版 DSH 或旧版插件（{version}）。还原后首次启动会重新迁移 workspace/schedule 数据，而且不能退回旧版。仍要还原？',
      backupLegacyVersionUnknown: '未记录版本',
      backupNewerRefused: '不能还原这个备份：{reasons}',
      backupCheckFailed: '检查备份兼容性失败：{reason}',
      backupVersionLine: 'DSH {dsh} · workspace v{workspace} · schedule v{schedule}',
      backupWarningsTitle: '兼容性提示',
    }
    const EN = {
      settingsLabel: 'Conversation cleanup',
      title: 'Conversation snapshots & cleanup',
      tabSnapshots: 'Snapshots', tabDelete: 'Delete', tabTrash: 'Conversation trash', tabBackup: 'Backup', tabSettings: 'Settings',
      refresh: 'Refresh', cancel: 'Cancel', confirm: 'OK', loading: 'Loading…', retry: 'Retry', close: 'Close',
      delete: 'Delete', restore: 'Restore', unknown: 'Unknown', none: 'None', open: 'Open',
      snapshotsEmpty: 'No snapshots yet. They appear after you start a conversation.',
      colSnapshot: 'Snapshot name',
      snapshotName: 'Snapshot before opening "{title}"',
      snapshotNameManual: 'Manual snapshot of "{title}"',
      snapshotNameUnknown: 'Snapshot of a deleted conversation ({id})',
      snapshotNameUntitled: 'Snapshot of an untitled conversation ({id})',
      deletedConversationName: 'Deleted conversation ({id})',
      untitledConversationName: 'Untitled conversation ({id})',
      emptySession: 'empty', ungroupedSession: 'ungrouped', archivedSession: 'archived', liveSession: 'open',
      colConversation: 'Conversation', colSnapshot: 'Snapshot name', colTrashItem: 'Item', colTime: 'Taken', colFiles: 'Files', colSize: 'Size', colStatus: 'Status', colActions: 'Actions',
      snapshotIncompleteToast: '{count} snapshot(s) are incomplete: {reason}. Rolling back an incomplete snapshot only restores files and deletes nothing.',
      statusReady: 'Ready', statusPartial: 'Partial', statusFailed: 'Failed', statusRestored: 'Restored', statusUndone: 'Undone',
      restoreConfirm: 'Restore puts the working directory back to this snapshot: missing files return, changed files revert, newer files move to trash, and the conversation this snapshot belongs to is deleted: "{title}". Continue?',
      deleteSnapshotConfirm: 'Delete this snapshot? Snapshots do not go to the trash; after deletion it cannot be restored.',
      conversationDeleted: 'The conversation this snapshot belongs to was deleted',
      deleteSelected: 'Delete selected', batchDeleteConfirm: 'Delete the {count} selected snapshots? Snapshots do not go to the trash; they cannot be restored after deletion.',
      batchDeleteDone: 'Deleted {count} snapshots', batchDeletePartial: 'Deleted {count}, {failed} failed',
      deleteTabTitle: 'Delete conversation',
      deleteTabDesc: 'Pick a conversation (sub-conversations are indented under their main conversation), scan the plan, then delete. Files move to trash first; deleting a main conversation also deletes the sub-conversations that follow it. Empty and ungrouped sessions that the sidebar hides are listed here too.',
      selectConversation: 'Conversation', scan: 'Scan', scanning: 'Scanning…', plan: 'Deletion plan',
      records: 'Conversation records', filesCreated: 'Files it created', modified: 'Modified files (no snapshot)',
      shared: 'Still used by other conversations (kept)', attachments: 'Attachments', schedules: 'Scheduled tasks',
      selectAll: 'Select all', execute: 'Delete', confirmHint: 'Type DELETE to confirm', done: 'Done',
      residue: 'Residue check', residueClean: 'No residue', residueFound: '{count} items left', repair: 'Ask AI to repair',
      skip: 'Skip', openFolder: 'Open folder', errors: 'Failures', removed: 'Moved to trash',
      trashEmpty: 'Conversation trash is empty', origin: 'Original path', size: 'Size', purge: 'Delete permanently', clearTrash: 'Empty trash',
      clearTrashConfirm: 'Empty the trash? Files and conversation records inside are deleted permanently.',
      trashDesc: 'Items here are grouped by conversation: files, session records and projection caches moved out by deleting a conversation, deleting a workspace or restoring a snapshot. Subagent conversations appear as "sub-conversations" under their main conversation and say which conversation they belong to. Restoring a group puts the records and files back together. Deleting a snapshot does not use the trash; it is permanent.',
      trashCacheHint: 'Cache of the same conversation; restored together with it',
      trashNameSession: 'Deleted conversation "{title}"',
      trashNameSessionUnknown: 'Deleted conversation ({id})',
      trashNameCache: 'Conversation cache "{title}"',
      trashNameCacheUnknown: 'Conversation cache ({id})',
      trashNameRestoreFile: 'File moved by a restore: {name}',
      trashNameWorkspace: 'Workspace folder: {name}',
      trashNameCreatedFile: 'File created by the conversation: {name}',
      trashNameAttachment: 'Conversation attachment ({name})',
      trashWithChildren: '({count} more items)',
      trashGroupConversation: 'Deleted conversation "{title}"',
      trashGroupConversationUnknown: 'Deleted conversation ({id})',
      trashSubagentGroup: 'Sub-conversation "{title}"',
      trashSubagentGroupParent: 'Sub-conversation "{title}" · belongs to "{parent}"',
      trashSubagentGroupOrphan: 'Sub-conversation "{title}" (main conversation not in trash)',
      trashGroupWorkspace: 'Workspace "{title}"',
      trashGroupUnknown: 'Unknown conversation',
      trashGroupUnknownHint: 'Older entries carry no ownership information, so the conversation is unknown. Restore or delete them individually.',
      trashItemsCount: '{count} items',
      trashGroupRestore: 'Restore group',
      trashGroupPurge: 'Delete group permanently',
      trashGroupRestoreConfirm: 'Restore all {count} items in this group? Conversation records return to their original place and are attached back to the workspace.',
      trashGroupPurgeConfirm: 'Permanently delete all {count} items in this group? This cannot be undone.',
      trashRestoredCount: 'Restored {count} items',
      trashPurgedCount: 'Permanently deleted {count} items',
      trashRestorePartial: 'Restored, but {failed} items failed',
      trashCascadeEvidence: 'Deleting this conversation also deleted {count} sub-conversations',
      trashCascadeAudit: 'Recent cascade: "{title}" was deleted together with {count} sub-conversations at {time}',
      trashAuditTitle: 'Cascade audit',
      backupDesc: 'Like a Windows restore point: capture DSH data and every workspace, return to this moment later.',
      backupName: 'Backup name', backupIncludeApp: 'Include the DSH program directory (large, restart required)', createBackup: 'Create backup',
      backupList: 'Backups', backupEmpty: 'No backups yet', backupRestore: 'Restore to this point…',
      backupConfirm: 'Restore closes DSH, restores the data and every workspace, then opens DSH again automatically. Later changes are lost. It usually takes 30 seconds to a few minutes; do not open DSH yourself during that time, or locked files will make part of the restore fail. Continue?',
      restoring: 'Preparing the restore; the app will close and start again…',
      settingsExcludes: 'Exclude rules (comma separated)', settingsIncludeAll: 'Include all files (ignore exclude rules)',
      settingsMaxFile: 'Max file size (MB)', settingsMaxWorkspace: 'Max size per workspace (MB)',
      settingsKeepSnapshots: 'Snapshots kept per workspace', settingsKeepDays: 'Retention days',
      settingsEmptyHours: 'Auto-clean empty conversations after (hours, 0 = off)', settingsAutoDeleteDrafts: 'Delete abandoned empty drafts after switching away', settingsTrashDays: 'Trash retention days',
      settingsAutoDelete: 'Delete the snapshot after a successful restore', settingsAiSuggest: 'Let AI suggest what to delete (metadata only)',
      settingsAiRepair: 'Allow AI to repair failed items', settingsHideTitles: 'Hide conversation titles',
      settingsTimeWindow: 'Scan files created during the conversation without a tool record', save: 'Save settings', saved: 'Saved',
      menuUndo: 'Undo new conversation', menuDeleteWorkspace: 'Delete workspace completely…',
      riskTitle: 'Delete workspace completely', riskBody: 'Every conversation accounted by this workspace (including archived ones; enumerated by the workspace\'s sessionIds, never guessed from directories) is stopped and deleted together with its files and records, then the workspace is removed. Files move to trash first, but this is destructive. Files in shared directories are never touched. If a conversation is running or any deletion fails, the workspace and folders are preserved and the operation aborts.',
      riskDisclaimer: 'Disclaimer: losses caused by an accidental deletion are the operator\'s responsibility. Creating a backup first is recommended.',
      riskAck: 'I have read and understood, and accept the risk', optFolder: 'Also move the workspace folder to trash',
      optSnapshots: 'Delete related snapshots', optRollback: 'Restore conversations that have snapshots first',
      undoConfirm: 'Undo the newest conversation of this workspace? It is deleted and its file changes are reverted.',
      noSnapshot: 'No undoable new conversation in this workspace',
      undoDone: 'New conversation undone and files restored', deleteDone: 'Conversation deleted', restoreDone: 'Restored',
      backupDone: 'Backup complete', restoredFromBackup: 'Restored from backup', failed: 'Failed: {reason}',
      progress: '{phase} ({done}/{total})', current: 'Current: {path}',
      deletingWorkspace: 'Deleting workspace…', repairing: 'Asking AI to repair…',
      workspaceAbortedHint: 'The workspace and folders were not removed; resolve the errors above and retry.',
      notice: 'Notice', readOnlyHint: 'Only paths, sizes and times are shown; conversation content is never read.',
      menuDeleteSession: 'Delete conversation…', deleteDialogDesc: 'Scan what this conversation created, confirm, then delete. Files move to trash first.',
      deleteDialogWarn: 'The conversation is stopped and removed from the list; its records, attachments and scheduled tasks are cleaned up too.',
      childSession: 'sub-conversation',
      childrenCount: '{count} sub-conversations',
      childOf: 'belongs to "{title}"',
      orphanChildren: 'Orphan sub-conversations (parent is gone)',
      orphanChildHint: 'parent is gone',
      childSessionHint: 'This is a subagent conversation that follows "{title}"; while the main conversation still exists it cannot be deleted on its own. Delete or roll back the main conversation, which removes it too.',
      childSessionOrphanHint: 'This is a subagent conversation, but its main conversation is no longer listed.',
      cascadeChildrenSection: 'Sub-conversations following this one',
      cascadeWillDelete: 'This also deletes {count} sub-conversations: {titles}',
      cascadeWillDeleteShort: 'This also deletes {count} sub-conversations that follow it.',
      cascadeDeleted: 'Also deleted {count} sub-conversations',
      cascadeFailed: 'Failed to delete {count} sub-conversations',
      scanningSession: 'Scanning what this conversation created…', recordsCount: '{count} record folders',
      filesCount: '{count} files', noFiles: 'No files found to clean up',
      protectedSkipped: '{count} files are inside protected directories (skipped)',
      confirmDelete: 'Delete', deleteSummary: '{removed} items moved to trash',
      okDeleted: 'Conversation deleted', okSnapshotRestored: 'Snapshot restored', okSnapshotDeleted: 'Snapshot deleted',
      okTrashRestored: 'Restored from trash', okTrashPurged: 'Deleted permanently', okTrashCleared: 'Trash emptied',
      restoredReloaded: 'Conversation restored; list refreshed',
      okBackupCreated: 'Backup complete', okBackupDeleted: 'Backup deleted', okBackupRestore: 'Preparing the restore',
      okSettingsSaved: 'Settings saved', okUndone: 'Conversation undone', okWorkspaceDeleted: 'Workspace deleted',
      failedTitle: 'The operation did not finish', okButton: 'Got it',
      linesRestored: '{restored} files restored, {deleted} newer files moved to trash',
      linesVerify: 'File check: {status} ({count} mismatched)', verifiedOk: 'passed', verifiedBad: 'failed',
      linesErrors: '{count} items failed', linesResidue: 'Residue check: {status}',
      linesWorkspace: '{sessions} conversations handled, {errors} failures',
      linesMismatch: '{count} files did not match',
      linesResidueClean: 'clean', linesResidueLeft: '{count} items left',
      linesBackup: '{files} files, {size} compressed', linesSettings: 'New settings apply immediately to upcoming conversations and snapshots.',
      linesRestart: 'DSH is closed and the restore is running (about 30 seconds to a few minutes); it opens automatically when done. Do not start it yourself.', linesTrash: 'Moved to trash; restore it from the Trash tab.',
      lastRestoreTitle: 'Last restore', lastRestoreLine: '{restored} files restored, {removed} removed, {errors} failed',
      lastRestoreHint: 'Failures usually mean DSH was opened during the restore and locked files; close DSH and restore again.',
      linesSnapshotKept: 'The snapshot is kept, so you can restore it again.',
      hintExcludes: 'Files or folders with these names are left out of snapshots to save space. Comma separated; node_modules and .git never need backing up.',
      hintIncludeAll: 'Leave this off unless needed. It captures everything above too, so snapshots get very large and slow.',
      hintMaxFile: 'A file bigger than this is skipped, so one video cannot blow up a snapshot.',
      hintMaxWorkspace: 'Total size limit for one workspace snapshot. At the limit it stops and the snapshot is marked partial.',
      hintKeepSnapshots: 'How many snapshots to keep per workspace; older ones are removed first.',
      hintKeepDays: 'Snapshots older than this many days are cleaned up automatically.',
      hintEmptyHours: 'A conversation with no messages is undone and its snapshot removed after this many idle hours. 0 turns this off.',
      hintAutoDeleteDrafts: 'When you open a new conversation, send nothing and switch away, the empty draft is permanently deleted after about ten seconds; it does not go to the trash.',
      hintTrashDays: 'Files moved out by conversation deletion or snapshot restore stay here for this many days, then are purged. Deleting a snapshot does not use the trash.',
      hintAutoDelete: 'Also delete the snapshot after a successful restore. Off by default so you can restore again.',
      hintAiSuggest: 'After a scan, AI suggests which files to select from name, size and modified time only. Conversation content is never read.',
      hintAiRepair: 'When a deletion fails, AI proposes a remedy: retry, clear read-only, rename aside, move to trash or skip.',
      hintHideTitles: 'Hide conversation titles and show session ids only, for screenshots or recordings.',
      hintTimeWindow: 'Also list files created in the conversation time window that have no tool call. May catch unrelated files; off by default.',
      settingsLedgerMax: 'Change ledger budget (MB)',
      hintLedgerMax: 'How much disk the change ledger may use. Larger remembers more history and makes rollbacks more precise; smaller starts trimming the oldest records sooner.',
      settingsLedgerGrace: 'Grace period after a conversation ends (seconds)',
      hintLedgerGrace: 'Changes within this many seconds after a conversation ends are still credited to it, covering background commands finishing up. Smaller is more conservative (may delete less); 0 = only conversations that are running.',
      settingsLineRollback: 'Line-level rollback for shared files (experimental)',
      hintLineRollback: 'Shared files are kept whole by default. When enabled, rollback removes only the lines this conversation wrote, after backing the file up to .bak and leaving a note line at the cut. Falls back to keeping the whole file when it cannot decide safely.',
      settingsOldSnapshotPolicy: 'Rollback policy for old snapshots',
      hintOldSnapshotPolicy: 'Old snapshots with no ledger records: by default only restore, never delete. Choosing "delete by the old rule" still requires checking the risk box in each rollback preview before it deletes files created after the snapshot (may delete too much).',
      oldPolicyRestoreOnly: 'Restore only, never delete (recommended)',
      oldPolicyLegacy: 'Delete by the old rule (dangerous)',
      settingsRestoreWarnFiles: 'Deletion warning threshold (files)',
      hintRestoreWarnFiles: 'When one rollback would delete more files than this, it asks you to click "I confirm deletion" once more. 0 = never warn.',
      settingsProtectedRoots: 'Protected directories (detected automatically, read-only)',
      hintProtectedRoots: 'Plugin source directories resolved from link:/file: dependencies in ~/.dsh/profiles/*/package.json, plus the profiles directory itself. Rollback, scans and deletion always skip them so plugins under development are never deleted.',
      ledgerUsage: 'Ledger: {used} / {max} used ({paths} paths)',
      ledgerTrimmed: 'The ledger is full; the oldest records have been deleted.',
      ledgerTrimmedHint: 'After exceeding the budget the ledger was trimmed to 80%, dropping the oldest change records; rollbacks for older conversations rely more on the snapshot itself. Raise the budget above if needed.',
      ledgerNoData: 'No ledger records yet (recording starts with the next new conversation).',
      restorePreviewTitle: 'Rollback preview',
      previewSummary: '{delete} files will be deleted, {restore} restored; {shared} shared, {unowned} unowned and {protected} protected files are kept.',
      previewDeleteTitle: 'Files to delete (grouped by top-level directory, expandable)',
      previewRestoreTitle: 'Files to restore',
      previewSharedTitle: 'Shared files (kept whole, not deleted or overwritten)',
      previewUnownedTitle: 'Unowned files (no ledger record, kept)',
      previewProtectedTitle: 'Protected directories (skipped)',
      previewKeptOtherTitle: 'Changed by another conversation (not overwritten)',
      previewLinesTitle: 'Line-level rollback preview (shared files)',
      previewLineItem: '{rel}: lines {ranges} written by this conversation will be removed',
      previewLineUnsupported: '{rel}: cannot cut safely ({reason}); backup only, no cut',
      previewRootDir: '(workspace root)',
      previewOldRestoreOnly: 'This is an old snapshot: the ledger has no record of it, so this run only restores and never deletes.',
      previewOldLegacyDanger: 'This is an old snapshot and this run deletes by the old rule: every file created after the snapshot is removed, which may delete too much. Creating a backup first is recommended.',
      previewOldLegacyAck: 'I understand the risk and still delete by the old rule',
      previewLegacyPotential: 'This is an old snapshot: checking the box deletes {count} files created after the snapshot using the old rule (potential list above), which may delete too much.',
      previewIncomplete: 'Snapshot coverage is incomplete ({reason}): this run only restores and deletes nothing.',
      previewBusySelf: 'This conversation is running: stop it before rolling back.',
      previewBusyOther: 'Other conversations are running in this workspace: {names}. Wait for them to finish before rolling back.',
      previewChangedAfterTitle: 'Changed after the ledger record (not deleted)',
      previewUnsafeTitle: 'Real path cannot be proven inside the workspace (skipped)',
      previewDeletedByOtherTitle: 'Deleted by another conversation (not restored)',
      previewCascade: 'This also deletes the conversation and {count} sub-conversations: {titles}',
      previewNeedsWarn: 'This run deletes {count} files, above the warning threshold {warn}.',
      previewNeedsWarnHint: 'Click "I confirm deletion" once more to run it.',
      previewAcknowledge: 'I confirm deletion',
      previewExecute: 'Run rollback',
      previewLoading: 'Analyzing what will be deleted and restored…',
      previewTruncated: '… more not listed (counts are complete)',
      previewNoDeletes: 'No files to delete',
      previewNoRestores: 'No files to restore',
      previewRestoreOnlyHint: 'Changed files return to the content stored in the snapshot.',
      jobProgress: 'Processing {done} / {total}',
      jobElapsed: '{seconds}s elapsed',
      jobStop: 'Stop',
      jobStopping: 'Stopping…',
      jobDone: 'Done',
      jobCancelled: 'Stopped; already processed items are kept',
      jobStarting: 'Preparing…',
      working: 'Working — please wait…',
      deleteWorking: 'Deletion in progress — please wait…',
      deletePhasePrepare: 'Preparing to delete',
      deletePhaseMain: 'Deleting the main conversation',
      deletePhaseChildren: 'Cleaning up sub-conversations',
      deletePhaseFinish: 'Finishing up',
      linesSharedKeep: '{count} shared files kept whole',
      linesUnownedKeep: '{count} unowned files kept',
      linesProtectedSkip: '{count} protected items skipped',
      linesKeptOther: '{count} files changed by other conversations were not overwritten',
      linesKeptOtherList: 'Not overwritten: {list}',
      linesOldRestoreOnly: 'Old snapshot: restored only, nothing deleted',
      linesLegacy: 'Deleted files created after the snapshot using the old rule',
      linesRollback: 'Line-level rollback: handled {files} shared files',
      linesBackupOnly: 'Backed up but not cut: {count} shared files (format not safe to cut)',
      linesRollbackBackup: 'Backup files: {paths}',
      linesRollbackFailed: 'Line-level rollback skipped {count} files: {reasons}',
      linesIncomplete: 'Snapshot coverage is incomplete: this run only restores and deletes nothing',
      linesChangedAfter: '{count} files changed after the ledger record were not deleted',
      linesChangedAfterList: 'Kept: {list}',
      linesUnsafe: '{count} paths could not be proven inside the workspace (possibly linked outside) and were skipped',
      linesDeletedByOther: '{count} files were deleted by other conversations and were not restored',
      linesSessionNotDeleted: 'Stopped; the conversation records were not deleted',
      linesCancelled: 'Stopped; already processed items are kept',
      planRootsTitle: 'Writable directories of this conversation (main folder + followed environment)',
      planWorkspace: 'Workspace: {title}',
      previewRoots: 'Writable directories recorded by this snapshot:',
      previewUnavailableRoots: 'These recorded directories are unavailable and will be skipped: {paths}',
      previewUnbaselinedRoots: 'The environment added directories after the snapshot: only files created there by this conversation are cleaned, older files there are not restored: {paths}',
      previewUnbaselinedKept: 'Pre-existing files changed in added directories (no snapshot baseline, kept)',
      rootSharedBadge: 'shared',
      riskSharedFolders: 'Note: some directories are shared with (or contain) another workspace or conversation. They are never moved to trash even when checked, and files inside them are kept.',
      optFolder: 'Also move this workspace\'s exclusive folders to trash (shared directories are skipped)',
      workspaceNoExclusiveFolder: 'This workspace has no exclusive folder that can be moved to trash.',
      linesFoldersMoved: 'Moved {count} workspace folder(s) to trash',
      linesFoldersSkipped: '{count} folder(s) were not moved to trash (shared or not requested)',
      linesSharedFilesKept: '{count} file(s) inside shared directories were kept',
      linesUnbaselinedRoots: '{count} environment directories were added after the snapshot',
      trashUngroupedAfterRestore: '{count} conversation(s) could not find their original workspace and stay ungrouped',
      backupLegacyConfirm: 'This backup came from an older DSH or plugin version ({version}). On first start the workspace/schedule data will be migrated again and cannot be rolled back. Restore anyway?',
      backupLegacyVersionUnknown: 'version not recorded',
      backupNewerRefused: 'This backup cannot be restored: {reasons}',
      backupCheckFailed: 'Backup compatibility check failed: {reason}',
      backupVersionLine: 'DSH {dsh} · workspace v{workspace} · schedule v{schedule}',
      backupWarningsTitle: 'Compatibility notes',
    }
    const T = String(navigator.language || '').toLowerCase().startsWith('zh') ? ZH : EN

    const CSS = `
.dcs-root{display:flex;flex-direction:column;gap:10px;font:13px/20px var(--dsw-font-family,system-ui);color:var(--dsw-alias-label-primary,#111);min-height:0}
.dcs-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dcs-title{font-size:15px;font-weight:600}
.dcs-desc{color:var(--dsw-alias-label-secondary,#666);font-size:12px}
.dcs-tabs{display:flex;gap:4px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.1));padding-bottom:6px}
.dcs-tab{padding:5px 10px;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,#555);cursor:pointer;font:inherit}
.dcs-tab[data-active="1"]{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.05));color:var(--dsw-alias-label-primary,#111);font-weight:600}
.dcs-panel{display:flex;flex-direction:column;gap:10px;min-height:120px}
.dcs-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dcs-btn{padding:4px 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;cursor:pointer;font:inherit}
.dcs-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.05))}
.dcs-btn:disabled{opacity:.5;cursor:default}
.dcs-btnDanger{color:#fff;background:#da1e28;border-color:#da1e28}
.dcs-btnDanger:hover:not(:disabled){background:#b81921;border-color:#b81921}
.dcs-btnPrimary{color:#fff;background:#0f62fe;border-color:#0f62fe}
.dcs-btnPrimary:hover:not(:disabled){background:#0353e9;border-color:#0353e9}
.dcs-table{width:100%;border-collapse:collapse;font-size:12px}
.dcs-table th{text-align:left;font-weight:600;color:var(--dsw-alias-label-secondary,#666);padding:4px 6px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.1))}
.dcs-table td{padding:5px 6px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06));vertical-align:top}
.dcs-mono{font-family:ui-monospace,Consolas,monospace;font-size:11px;word-break:break-all}
.dcs-muted{color:var(--dsw-alias-label-secondary,#666);font-size:12px}
.dcs-badge{display:inline-block;padding:0 6px;border-radius:999px;font-size:11px;line-height:18px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.06))}
.dcs-badgeOk{background:rgba(22,163,74,.16);color:color-mix(in srgb,#15803d 65%,var(--dsw-alias-label-primary,#111))}
.dcs-badgeBad{background:rgba(220,38,38,.16);color:color-mix(in srgb,#b91c1c 65%,var(--dsw-alias-label-primary,#111))}
.dcs-badgeWarn{background:rgba(217,119,6,.18);color:color-mix(in srgb,#b45309 65%,var(--dsw-alias-label-primary,#111))}
.dcs-input,.dcs-select{font:inherit;padding:4px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;min-width:0}
.dcs-inputWide{width:100%}
.dcs-field{display:flex;flex-direction:column;gap:4px;max-width:520px}
.dcs-field > label{font-size:12px;color:var(--dsw-alias-label-secondary,#666)}
.dcs-check{display:flex;align-items:center;gap:6px;font-size:12px}
.dcs-list{max-height:220px;overflow:auto;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.1));border-radius:6px;padding:6px 8px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.02))}
.dcs-listRow{display:flex;gap:8px;align-items:flex-start;padding:2px 0;font-size:12px}
.dcs-trashGroup > td{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.04));font-weight:600;padding-top:7px;padding-bottom:7px}
.dcs-trashSubGroup > td{background:color-mix(in srgb,var(--dsw-alias-label-primary,#111) 4%,transparent);font-weight:600;padding-top:5px;padding-bottom:5px}
.dcs-trashItemSub td:first-child{padding-left:34px}
.dcs-tree{color:color-mix(in srgb,var(--dsw-alias-label-primary,#111) 45%,transparent);font-family:ui-monospace,Consolas,monospace}
.dcs-btnTiny{padding:0 6px;min-width:22px;font-size:12px}
.dcs-progress{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.04))}
.dcs-bar{height:6px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#111) 14%,transparent);overflow:hidden}
.dcs-barFill{height:100%;background:#0f62fe;width:0%;transition:width .2s ease-out}
.dcs-barFill[data-indeterminate="1"]{width:35%!important;animation:dcsIndeterminate 1.1s ease-in-out infinite}
@keyframes dcsIndeterminate{from{transform:translateX(-120%)}to{transform:translateX(300%)}}
.dcs-overlay{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.32)}
.dcs-card{width:min(560px,92vw);max-height:86vh;overflow:auto;border-radius:12px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111);box-shadow:0 20px 60px rgba(0,0,0,.3);padding:16px 18px;display:flex;flex-direction:column;gap:10px;font:13px/20px var(--dsw-font-family,system-ui)}
.dcs-card h3{margin:0;font-size:15px}
.dcs-card .dcs-warn{color:color-mix(in srgb,#b45309 60%,var(--dsw-alias-label-primary,#111));font-size:12px;background:rgba(217,119,6,.12);border:1px solid rgba(217,119,6,.28);padding:8px 10px;border-radius:8px}
.dcs-card .dcs-danger{color:color-mix(in srgb,#b91c1c 60%,var(--dsw-alias-label-primary,#111));font-size:12px}
.dcs-cardActions{display:flex;justify-content:flex-end;gap:8px}
.dcs-toastLayer{position:fixed;top:calc(var(--dsh-windows-titlebar-height,40px) + 16px);left:50%;transform:translateX(-50%);display:flex;flex-direction:column;gap:8px;z-index:2147483647;pointer-events:none}
.dcs-toast{pointer-events:auto;padding:8px 14px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111);font:13px/20px var(--dsw-font-family,system-ui);box-shadow:0 8px 24px rgba(0,0,0,.16)}
.dcs-toast[data-kind="error"]{border-color:rgba(220,38,38,.4)}
.dcs-veil{position:fixed;inset:0;background:#fff;opacity:0;pointer-events:none;z-index:2147483646;transition:opacity .09s ease-out}
.dcs-hint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#777)}
.dcs-resultHead{display:flex;align-items:center;gap:10px}
.dcs-resultIcon{width:28px;height:28px;border-radius:999px;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:16px;color:#fff;flex:none}
.dcs-resultIcon[data-kind="success"]{background:#16a34a}
.dcs-resultIcon[data-kind="error"]{background:#da1e28}
.dcs-resultIcon[data-kind="info"]{background:#0f62fe}
.dcs-resultLines{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px}
.dcs-resultLines li{font-size:12px;color:var(--dsw-alias-label-secondary,#555)}
@media (prefers-reduced-motion: reduce){.dcs-barFill{transition:none}.dcs-barFill[data-indeterminate="1"]{animation:none;width:100%!important;opacity:.4}}
`

    let styleEl = null
    function ensureStyle() {
      if (typeof document === 'undefined') return
      if (styleEl !== null && styleEl.isConnected === true) return
      styleEl = document.createElement('style')
      styleEl.dataset.dshConversationSnapshot = ''
      styleEl.textContent = CSS
      document.head.appendChild(styleEl)
    }

    function fmtBytes(bytes) {
      const value = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0
      if (value < 1024) return `${value} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let size = value / 1024
      let unit = 0
      while (size >= 1024 && unit < units.length - 1) {
        size /= 1024
        unit += 1
      }
      return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`
    }

    function fmtTime(ms) {
      if (typeof ms !== 'number' || !(ms > 0)) return T.unknown
      try {
        return new Date(ms).toLocaleString()
      } catch {
        return T.unknown
      }
    }

    function format(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (match, key) => (
        Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match
      ))
    }

    function shortSessionId(value) {
      return String(value ?? '').replace(/^session-/, '').slice(0, 8)
    }

    function normalizePathKey(value) {
      return String(value ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
    }

    /** Parent/child links between main conversations and subagent conversations. */
    function sessionTree(sessions) {
      const list = (Array.isArray(sessions) ? sessions : [])
        .filter(row => row !== null && typeof row === 'object' && typeof row.id === 'string' && row.id !== '')
      const byId = new Map(list.map(row => [row.id, row]))
      const isSubagent = (row) => row?.origin === 'subagent' || row?.isSubagent === true
      const parentOf = (row) => (isSubagent(row) && typeof row.parentSession === 'string' ? row.parentSession : '')
      const byParent = new Map()
      for (const row of list) {
        const parent = parentOf(row)
        if (parent === '' || !byId.has(parent)) continue
        const bucket = byParent.get(parent)
        if (bucket === undefined) byParent.set(parent, [row])
        else bucket.push(row)
      }
      for (const bucket of byParent.values()) bucket.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
      const childrenOf = (id) => byParent.get(id) ?? []
      const descendants = (id) => {
        const out = []
        const seen = new Set([id])
        let queue = [id]
        while (queue.length > 0) {
          const next = []
          for (const current of queue) {
            for (const child of childrenOf(current)) {
              if (seen.has(child.id)) continue
              seen.add(child.id)
              out.push(child)
              next.push(child.id)
            }
          }
          queue = next
        }
        return out
      }
      const orphans = (() => {
        const roots = list.filter(row => !isSubagent(row))
        const reachable = new Set()
        for (const root of roots) {
          reachable.add(root.id)
          for (const row of descendants(root.id)) reachable.add(row.id)
        }
        return list.filter(row => !reachable.has(row.id))
      })()
      const roots = list.filter(row => !isSubagent(row))
      return { list, byId, childrenOf, descendants, childCount: id => descendants(id).length, orphans, roots }
    }

    /** "titles of up to five children…" for a confirm line. */
    function cascadeTitleList(children) {
      const names = (Array.isArray(children) ? children : [])
        .map(child => (typeof child?.title === 'string' && child.title !== '' ? child.title : shortSessionId(child?.id)))
        .filter(name => name !== '')
      const shown = names.slice(0, 5).join('、')
      return names.length > 5 ? `${shown}…` : shown
    }

    function cascadeLine(children, template) {
      const count = Array.isArray(children) ? children.length : 0
      if (count === 0) return ''
      return format(template ?? T.cascadeWillDeleteShort, { count, titles: cascadeTitleList(children) })
    }

    async function api(path, body, method) {
      const init = { method: method || (body === undefined ? 'GET' : 'POST'), headers: {} }
      if (init.method !== 'GET') {
        init.headers['content-type'] = 'application/json'
        init.headers[HEADER] = '1'
        init.body = JSON.stringify(body ?? {})
      }
      const response = await fetch(`${ROUTE}${path}`, init)
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok || payload === null || payload.ok !== true) {
        throw new Error(payload?.error ?? `${response.status} ${response.statusText}`)
      }
      return payload
    }

    function toast(message, kind) {
      if (typeof document === 'undefined') return
      ensureStyle()
      let layer = document.querySelector('.dcs-toastLayer')
      if (layer === null) {
        layer = document.createElement('div')
        layer.className = 'dcs-toastLayer'
        document.body.appendChild(layer)
      }
      const card = document.createElement('div')
      card.className = 'dcs-toast'
      card.dataset.kind = kind === 'error' ? 'error' : 'ok'
      card.setAttribute('role', 'status')
      card.textContent = message
      layer.appendChild(card)
      setTimeout(() => card.remove(), 4200)
    }

    function consumeRestoredFlag() {
      try {
        const raw = sessionStorage.getItem(RESTORE_FLAG_KEY)
        if (raw === null) return
        sessionStorage.removeItem(RESTORE_FLAG_KEY)
        let at = 0
        let ungrouped = 0
        try {
          const parsed = JSON.parse(raw)
          at = Number(parsed?.at ?? 0)
          ungrouped = Number(parsed?.ungrouped ?? 0) || 0
        } catch {
          at = Number(raw) || 0
        }
        if (Number.isFinite(at) && at > 0 && Date.now() - at < 60_000) {
          const extra = ungrouped > 0 ? ` · ${format(T.trashUngroupedAfterRestore, { count: ungrouped })}` : ''
          toast(`${T.restoredReloaded}${extra}`, ungrouped > 0 ? 'warn' : 'ok')
        }
      } catch {
        /* storage is unavailable in private modes */
      }
    }

    function flashAndReload() {
      if (typeof window === 'undefined') return
      const reduced = typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      if (reduced) {
        window.location.reload()
        return
      }
      const veil = document.createElement('div')
      veil.className = 'dcs-veil'
      document.body.appendChild(veil)
      requestAnimationFrame(() => { veil.style.opacity = '0.55' })
      window.setTimeout(() => { window.location.reload() }, 140)
    }

    function newOperationId(prefix) {
      return `${prefix || 'operation'}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    }

    /** Human-readable progress for one job; never claims the request is done. */
    function progressTextForJob(job) {
      const phaseLabels = {
        prepare: T.deletePhasePrepare,
        main: T.deletePhaseMain,
        children: T.deletePhaseChildren,
        finish: T.deletePhaseFinish,
      }
      const phase = phaseLabels[job.phase] ?? job.phase ?? ''
      const total = Number(job.total) > 0 ? Number(job.total) : 0
      if (total === 0) return T.working
      const done = Math.max(0, Math.min(total, Number(job.done) || 0))
      return format(T.progress, { phase: phase || T.working, done, total })
    }

    /** A targeted operation must be the one that is running; never borrow another job. */
    function selectProgressJob(jobs, operationId) {
      const list = Array.isArray(jobs) ? jobs : []
      if (operationId === '') return list.find(item => item.status === 'running')
      const job = list.find(item => item.meta?.operationId === operationId)
      return job !== undefined && job.status === 'running' ? job : undefined
    }

    /**
     * Blocking progress overlay. It follows the operation record when the
     * caller supplied one (otherwise the newest running job for legacy
     * actions) and never reports completion from a gap in the job list.
     * Only the caller may close it, after its request has actually settled.
     */
    function openProgress(title, options = {}) {
      ensureStyle()
      const overlay = document.createElement('div')
      overlay.className = 'dcs-overlay'
      const card = document.createElement('div')
      card.className = 'dcs-card'
      const heading = document.createElement('h3')
      heading.textContent = title
      const line = document.createElement('div')
      line.className = 'dcs-muted'
      line.textContent = T.loading
      const bar = document.createElement('div')
      bar.className = 'dcs-bar'
      const fill = document.createElement('div')
      fill.className = 'dcs-barFill'
      bar.appendChild(fill)
      const current = document.createElement('div')
      current.className = 'dcs-mono'
      card.append(heading, line, bar, current)
      overlay.appendChild(card)
      document.body.appendChild(overlay)
      let closed = false
      let timer = null
      const operationId = typeof options.operationId === 'string' ? options.operationId : ''
      const showPending = () => {
        fill.style.width = '0%'
        fill.dataset.indeterminate = '1'
        current.textContent = ''
        line.textContent = operationId === '' ? T.working : T.deleteWorking
      }
      if (options.quiet !== true) {
        showPending()
        timer = setInterval(async () => {
          try {
            const query = operationId === ''
              ? '/jobs'
              : `/jobs?operationId=${encodeURIComponent(operationId)}`
            const result = await api(query)
            if (closed) return
            const jobs = Array.isArray(result.jobs) ? result.jobs : []
            const job = selectProgressJob(jobs, operationId)
            if (job === undefined) {
              showPending()
              return
            }
            const total = Number(job.total) > 0 ? Number(job.total) : 0
            if (total === 0) {
              showPending()
              return
            }
            const done = Math.max(0, Math.min(total, Number(job.done) || 0))
            fill.dataset.indeterminate = '0'
            fill.style.width = `${Math.round((done / total) * 100)}%`
            line.textContent = progressTextForJob(job)
            current.textContent = job.current ? format(T.current, { path: job.current }) : ''
          } catch {
            /* host busy or reloading: keep the last truthful in-progress view */
          }
        }, 700)
      }
      const close = () => {
        if (closed) return
        closed = true
        if (timer !== null) clearInterval(timer)
        overlay.remove()
      }
      return { close }
    }

    function confirmDialog(title, bodyText, confirmLabel) {
      return new Promise((resolve) => {
        ensureStyle()
        const overlay = document.createElement('div')
        overlay.className = 'dcs-overlay'
        const card = document.createElement('div')
        card.className = 'dcs-card'
        const heading = document.createElement('h3')
        heading.textContent = title
        const body = document.createElement('div')
        body.textContent = bodyText
        const actions = document.createElement('div')
        actions.className = 'dcs-cardActions'
        const cancel = document.createElement('button')
        cancel.className = 'dcs-btn'
        cancel.textContent = T.cancel
        const ok = document.createElement('button')
        ok.className = 'dcs-btn dcs-btnPrimary'
        ok.textContent = confirmLabel || T.confirm
        actions.append(cancel, ok)
        card.append(heading, body, actions)
        overlay.appendChild(card)
        document.body.appendChild(overlay)
        const finish = (value) => {
          overlay.remove()
          resolve(value)
        }
        cancel.onclick = () => finish(false)
        ok.onclick = () => finish(true)
        overlay.onclick = (event) => { if (event.target === overlay) finish(false) }
      })
    }

    /** 执行进度面板：显示 done/total、当前路径、已用秒数，并提供真正生效的「停止」。 */
    function openJobProgress(title) {
      ensureStyle()
      const overlay = document.createElement('div')
      overlay.className = 'dcs-overlay'
      const card = document.createElement('div')
      card.className = 'dcs-card'
      const heading = document.createElement('h3')
      heading.textContent = title
      const line = document.createElement('div')
      line.className = 'dcs-muted'
      line.textContent = T.jobStarting
      const bar = document.createElement('div')
      bar.className = 'dcs-bar'
      const fill = document.createElement('div')
      fill.className = 'dcs-barFill'
      bar.appendChild(fill)
      const current = document.createElement('div')
      current.className = 'dcs-mono'
      const actions = document.createElement('div')
      actions.className = 'dcs-cardActions'
      const stop = document.createElement('button')
      stop.className = 'dcs-btn dcs-btnDanger'
      stop.textContent = T.jobStop
      stop.disabled = true
      actions.appendChild(stop)
      card.append(heading, line, bar, current, actions)
      overlay.appendChild(card)
      document.body.appendChild(overlay)
      let closed = false
      let runningId = ''
      let requested = false
      const startedAt = Date.now()
      const timer = setInterval(async () => {
        if (closed) return
        try {
          const result = await api('/jobs')
          if (closed) return
          const running = (result.jobs || []).find(job => job.status === 'running')
          const elapsed = Math.max(0, Math.round((Date.now() - startedAt) / 1000))
          if (running === undefined) {
            if (!requested) line.textContent = format(T.jobElapsed, { seconds: elapsed })
            return
          }
          if (runningId === '') runningId = running.id
          const total = running.total > 0 ? running.total : 0
          const done = running.done > 0 ? running.done : 0
          const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 25
          fill.style.width = `${percent}%`
          line.textContent = `${format(T.jobProgress, { done, total })} · ${format(T.jobElapsed, { seconds: elapsed })}`
          current.textContent = running.current ? format(T.current, { path: running.current }) : ''
          if (requested || running.cancelRequested === true) {
            stop.textContent = T.jobStopping
            stop.disabled = true
          } else {
            stop.disabled = false
          }
        } catch {
          /* 宿主忙时继续轮询 */
        }
      }, 400)
      stop.onclick = async () => {
        if (runningId === '' || requested) return
        requested = true
        stop.disabled = true
        stop.textContent = T.jobStopping
        try {
          await api('/job/cancel', { id: runningId })
        } catch {
          /* 任务可能刚好结束了 */
        }
      }
      const close = () => {
        if (closed) return
        closed = true
        clearInterval(timer)
        overlay.remove()
      }
      return { close }
    }

    /**
     * 回滚预览弹窗：会删 N / 恢复 M / 共享 / 未归属 / 受保护 / 被他人改过 + 行级预览。
     * 删除数超过阈值时，第一次点按钮只会变成「我确认删除」，再点一次才执行。
     */
    function openRestorePreviewDialog(plan, options = {}) {
      return new Promise((resolve) => {
        ensureStyle()
        const overlay = document.createElement('div')
        overlay.className = 'dcs-overlay'
        overlay.setAttribute('role', 'dialog')
        overlay.setAttribute('aria-modal', 'true')
        const card = document.createElement('div')
        card.className = 'dcs-card'
        const title = typeof plan?.snapshot?.title === 'string' && plan.snapshot.title !== ''
          ? plan.snapshot.title
          : shortSessionId(plan?.snapshot?.sessionId ?? '')
        const heading = document.createElement('h3')
        heading.textContent = `${T.restorePreviewTitle}${title === '' ? '' : `：${title}`}`
        card.appendChild(heading)
        const roots = Array.isArray(plan?.snapshot?.roots) && plan.snapshot.roots.length > 0
          ? plan.snapshot.roots
          : (typeof plan?.snapshot?.workspacePath === 'string' && plan.snapshot.workspacePath !== ''
            ? [{ path: plan.snapshot.workspacePath, role: 'cwd', available: true, baseline: true }]
            : [])
        if (roots.length > 0) {
          const sub = document.createElement('div')
          sub.className = 'dcs-muted'
          sub.textContent = plan?.snapshot?.workspaceTitle
            ? `${T.planWorkspace.replace('{title}', plan.snapshot.workspaceTitle)} · ${T.previewRoots}`
            : T.previewRoots
          card.appendChild(sub)
          for (const root of roots) {
            const line = document.createElement('div')
            line.className = 'dcs-mono dcs-muted'
            const reason = root.available === false ? ` · ${root.reason ?? T.unknown}` : ''
            line.textContent = `${root.path}${reason}`
            card.appendChild(line)
          }
        }
        const counts = plan?.counts ?? {}
        const summary = document.createElement('div')
        summary.className = 'dcs-desc'
        summary.textContent = format(T.previewSummary, {
          delete: counts.delete ?? 0,
          restore: counts.restore ?? 0,
          shared: counts.shared ?? 0,
          unowned: counts.unowned ?? 0,
          protected: counts.protected ?? 0,
        })
        card.appendChild(summary)

        const addDetails = (label, rows, renderRow) => {
          if (!Array.isArray(rows) || rows.length === 0) return
          const details = document.createElement('details')
          const item = document.createElement('summary')
          item.textContent = `${label}（${rows.length}）`
          details.appendChild(item)
          const list = document.createElement('div')
          list.className = 'dcs-list'
          for (const row of rows.slice(0, 200)) {
            const line = document.createElement('div')
            line.className = 'dcs-mono dcs-listRow'
            line.textContent = renderRow(row)
            list.appendChild(line)
          }
          details.appendChild(list)
          card.appendChild(details)
        }

        const legacyNeedsAck = plan?.legacyEligible === true
        const busySelf = plan?.busy?.self === true
        const busyOthers = Array.isArray(plan?.busy?.others) ? plan.busy.others : []
        if (plan?.incomplete === true) {
          const note = document.createElement('div')
          note.className = 'dcs-warn'
          note.textContent = format(T.previewIncomplete, { reason: plan.incompleteReason || '' })
          card.appendChild(note)
        }
        const unavailableRoots = Array.isArray(plan?.unavailableRoots) ? plan.unavailableRoots : []
        if (unavailableRoots.length > 0) {
          const note = document.createElement('div')
          note.className = 'dcs-warn'
          note.textContent = format(T.previewUnavailableRoots, {
            paths: unavailableRoots.map(root => `${root.path}（${root.reason}）`).join(' · '),
          })
          card.appendChild(note)
        }
        const unbaselinedRoots = Array.isArray(plan?.unbaselinedRoots) ? plan.unbaselinedRoots : []
        if (unbaselinedRoots.length > 0) {
          const note = document.createElement('div')
          note.className = 'dcs-warn'
          note.textContent = format(T.previewUnbaselinedRoots, { paths: unbaselinedRoots.join(' · ') })
          card.appendChild(note)
        }
        if (busySelf) {
          const note = document.createElement('div')
          note.className = 'dcs-danger'
          note.textContent = T.previewBusySelf
          card.appendChild(note)
        }
        if (busyOthers.length > 0) {
          const note = document.createElement('div')
          note.className = 'dcs-danger'
          note.textContent = format(T.previewBusyOther, {
            names: busyOthers.map(row => row.title || shortSessionId(row.id)).join('、'),
          })
          card.appendChild(note)
        }
        const ack = document.createElement('label')
        ack.className = 'dcs-check'
        const ackBox = document.createElement('input')
        ackBox.type = 'checkbox'
        const ackText = document.createElement('span')
        if (plan?.oldSnapshot === true) {
          const note = document.createElement('div')
          note.className = legacyNeedsAck ? 'dcs-warn' : 'dcs-muted'
          note.textContent = legacyNeedsAck
            ? `${T.previewOldLegacyDanger} ${format(T.previewLegacyPotential, { count: counts.delete ?? 0 })}`
            : T.previewOldRestoreOnly
          card.appendChild(note)
          if (legacyNeedsAck) {
            ackText.textContent = T.previewOldLegacyAck
            ack.append(ackBox, ackText)
            card.appendChild(ack)
          }
        }
        if (plan?.deleteSession === true && (plan?.cascade?.count ?? 0) > 0) {
          const cascade = document.createElement('div')
          cascade.className = 'dcs-warn'
          cascade.textContent = format(T.previewCascade, {
            count: plan.cascade.count,
            titles: cascadeTitleList(plan.cascade.children ?? []),
          })
          card.appendChild(cascade)
        }

        if ((counts.restore ?? 0) > 0) {
          const head = document.createElement('strong')
          head.textContent = T.previewRestoreTitle
          card.appendChild(head)
          addDetails(T.previewRestoreTitle, plan.restoreSample ?? [], row => String(row))
        } else if (plan?.oldSnapshot !== true) {
          const none = document.createElement('div')
          none.className = 'dcs-muted'
          none.textContent = T.previewNoRestores
          card.appendChild(none)
        }

        if ((counts.delete ?? 0) > 0) {
          const head = document.createElement('strong')
          head.textContent = T.previewDeleteTitle
          card.appendChild(head)
          for (const group of plan.groups ?? []) {
            addDetails(group.dir === '' ? T.previewRootDir : group.dir, group.files ?? [], row => String(row))
          }
          if (plan.truncated?.deletes === true) {
            const more = document.createElement('div')
            more.className = 'dcs-muted'
            more.textContent = T.previewTruncated
            card.appendChild(more)
          }
        } else {
          const none = document.createElement('div')
          none.className = 'dcs-muted'
          none.textContent = T.previewNoDeletes
          card.appendChild(none)
        }

        if ((counts.shared ?? 0) > 0) {
          addDetails(T.previewSharedTitle, plan.sharedSample ?? [], row => String(row.rel ?? ''))
        }
        if ((counts.unowned ?? 0) > 0) {
          addDetails(T.previewUnownedTitle, plan.unownedSample ?? [], row => String(row))
        }
        if ((counts.protected ?? 0) > 0) {
          const protectedLine = document.createElement('div')
          protectedLine.className = 'dcs-muted'
          protectedLine.textContent = format(T.previewProtectedTitle, {})
          card.appendChild(protectedLine)
        }
        if ((counts.keptOther ?? 0) > 0) {
          addDetails(T.previewKeptOtherTitle, plan.keptByOthers ?? [], row => (
            `${row.rel ?? ''} · ${row.title || shortSessionId(row.sessionId ?? '')}`
          ))
        }
        if ((counts.changedAfterLedger ?? 0) > 0) {
          addDetails(T.previewChangedAfterTitle, plan.changedAfterLedger ?? [], row => (
            `${row.rel ?? ''} · ${row.reason || ''}`
          ))
        }
        if ((counts.unsafe ?? 0) > 0) {
          const unsafeNote = document.createElement('div')
          unsafeNote.className = 'dcs-warn'
          unsafeNote.textContent = format(T.linesUnsafe, { count: counts.unsafe })
          card.appendChild(unsafeNote)
        }
        if ((counts.deletedByOthers ?? 0) > 0) {
          addDetails(T.previewDeletedByOtherTitle, plan.deletedByOthers ?? [], row => (
            `${row.rel ?? ''} · ${row.title || shortSessionId(row.sessionId ?? '')}`
          ))
        }
        if (plan?.lineRollbackEnabled === true && (counts.lineFiles ?? 0) > 0) {
          const head = document.createElement('strong')
          head.textContent = T.previewLinesTitle
          card.appendChild(head)
          for (const row of (plan.lineSample ?? []).slice(0, 100)) {
            const line = document.createElement('div')
            line.className = 'dcs-listRow'
            if (row.supported === true) {
              line.textContent = format(T.previewLineItem, { rel: row.rel, ranges: formatRanges(row.ranges) })
            } else {
              line.textContent = format(T.previewLineUnsupported, { rel: row.rel, reason: row.reason || '' })
            }
            card.appendChild(line)
          }
        }

        const needsWarn = plan?.needsWarn === true && (counts.delete ?? 0) > 0
        if (needsWarn) {
          const warn = document.createElement('div')
          warn.className = 'dcs-warn'
          warn.textContent = `${format(T.previewNeedsWarn, { count: counts.delete, warn: plan.warnFiles })} ${T.previewNeedsWarnHint}`
          card.appendChild(warn)
        }

        const actions = document.createElement('div')
        actions.className = 'dcs-cardActions'
        const cancel = document.createElement('button')
        cancel.className = 'dcs-btn'
        cancel.textContent = T.cancel
        const execute = document.createElement('button')
        execute.className = 'dcs-btn dcs-btnDanger'
        execute.textContent = T.previewExecute
        execute.disabled = legacyNeedsAck || busySelf || busyOthers.length > 0
        actions.append(cancel, execute)
        card.appendChild(actions)
        overlay.appendChild(card)
        document.body.appendChild(overlay)
        let closed = false
        let acknowledgeStage = false
        const finish = (value) => {
          if (closed) return
          closed = true
          window.removeEventListener('keydown', onKey, true)
          overlay.remove()
          resolve(value)
        }
        const onKey = (event) => { if (event.key === 'Escape') finish(null) }
        window.addEventListener('keydown', onKey, true)
        cancel.onclick = () => finish(null)
        overlay.onclick = (event) => { if (event.target === overlay) finish(null) }
        ackBox.onchange = () => {
          onClickableChange()
        }
        const onClickableChange = () => {
          if (busySelf || busyOthers.length > 0) {
            execute.disabled = true
            return
          }
          if (legacyNeedsAck) execute.disabled = ackBox.checked !== true
        }
        execute.onclick = () => {
          if (busySelf || busyOthers.length > 0) return
          if (legacyNeedsAck && ackBox.checked !== true) return
          if (needsWarn && !acknowledgeStage) {
            acknowledgeStage = true
            execute.textContent = T.previewAcknowledge
            return
          }
          finish({
            acknowledgeDelete: needsWarn === true && acknowledgeStage === true,
            legacyAck: legacyNeedsAck ? ackBox.checked === true : false,
          })
        }
      })
    }

    // ── sound and result feedback ─────────────────────────────────────────

    let audioContext = null
    function ensureAudio() {
      if (audioContext !== null) return audioContext
      const Ctor = typeof window === 'undefined' ? undefined : (window.AudioContext || window.webkitAudioContext)
      if (Ctor === undefined || Ctor === null) return null
      try {
        audioContext = new Ctor()
      } catch {
        audioContext = null
      }
      return audioContext
    }

    function playChime(kind) {
      const audio = ensureAudio()
      if (audio === null) return
      if (audio.state === 'suspended') void audio.resume()
      const start = audio.currentTime + 0.01
      const notes = kind === 'error'
        ? [[520, 0], [392, 0.16]]
        : [[660, 0], [880, 0.09], [1320, 0.18]]
      for (const [frequency, offset] of notes) {
        const osc = audio.createOscillator()
        const gain = audio.createGain()
        osc.type = kind === 'error' ? 'triangle' : 'sine'
        osc.frequency.value = frequency
        gain.gain.setValueAtTime(0.0001, start + offset)
        gain.gain.exponentialRampToValueAtTime(0.12, start + offset + 0.02)
        gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.22)
        osc.connect(gain)
        gain.connect(audio.destination)
        osc.start(start + offset)
        osc.stop(start + offset + 0.24)
      }
    }

    function showResultDialog(kind, title, lines) {
      ensureStyle()
      playChime(kind)
      const overlay = document.createElement('div')
      overlay.className = 'dcs-overlay'
      overlay.setAttribute('role', 'dialog')
      overlay.setAttribute('aria-modal', 'true')
      const card = document.createElement('div')
      card.className = 'dcs-card'
      card.tabIndex = -1
      const head = document.createElement('div')
      head.className = 'dcs-resultHead'
      const icon = document.createElement('div')
      icon.className = 'dcs-resultIcon'
      icon.dataset.kind = kind
      icon.textContent = kind === 'success' ? '✓' : kind === 'error' ? '!' : 'i'
      const heading = document.createElement('h3')
      heading.textContent = title
      head.append(icon, heading)
      card.appendChild(head)
      const items = (Array.isArray(lines) ? lines : []).filter(line => typeof line === 'string' && line !== '')
      if (items.length > 0) {
        const list = document.createElement('ul')
        list.className = 'dcs-resultLines'
        for (const line of items) {
          const item = document.createElement('li')
          item.textContent = line
          list.appendChild(item)
        }
        card.appendChild(list)
      }
      const actions = document.createElement('div')
      actions.className = 'dcs-cardActions'
      const close = document.createElement('button')
      close.className = 'dcs-btn dcs-btnPrimary'
      close.textContent = T.okButton
      actions.appendChild(close)
      card.appendChild(actions)
      overlay.appendChild(card)
      document.body.appendChild(overlay)
      const finish = () => {
        window.removeEventListener('keydown', onKey, true)
        overlay.remove()
      }
      const onKey = (event) => { if (event.key === 'Escape') finish() }
      close.onclick = finish
      overlay.onclick = (event) => { if (event.target === overlay) finish() }
      window.addEventListener('keydown', onKey, true)
      close.focus()
    }

    function showFailure(error) {
      showResultDialog('error', T.failedTitle, [String(error?.message ?? error ?? '')])
    }

    function formatRanges(ranges) {
      return (Array.isArray(ranges) ? ranges : [])
        .map(range => (range !== null && typeof range === 'object' && range.from === range.to
          ? String(range.from)
          : `${range?.from ?? '?'}-${range?.to ?? '?'}`))
        .join('、')
    }

    /** 回滚完成后的报告文案（删除/恢复/保留/行级/错误）。计数一律用服务端 totals。 */
    function restoredLines(result, options = {}) {
      const counts = result?.counts ?? result?.restore ?? {}
      const lines = [format(T.linesRestored, {
        restored: counts.restored ?? 0,
        deleted: counts.deleted ?? 0,
      })]
      if (result?.incomplete === true) lines.push(T.linesIncomplete)
      if (result?.oldSnapshot === true) {
        lines.push(result?.legacy === true ? T.linesLegacy : T.linesOldRestoreOnly)
      }
      if ((counts.shared ?? 0) > 0) lines.push(format(T.linesSharedKeep, { count: counts.shared }))
      if ((counts.unowned ?? 0) > 0) lines.push(format(T.linesUnownedKeep, { count: counts.unowned }))
      if ((counts.protected ?? 0) > 0) lines.push(format(T.linesProtectedSkip, { count: counts.protected }))
      if ((counts.keptOther ?? 0) > 0) lines.push(format(T.linesKeptOther, { count: counts.keptOther }))
      const keptOthers = Array.isArray(result?.keptByOthers) ? result.keptByOthers : []
      if (keptOthers.length > 0) {
        lines.push(format(T.linesKeptOtherList, {
          list: keptOthers.slice(0, 10)
            .map(row => `${row?.rel ?? ''}（${row?.title || shortSessionId(row?.sessionId ?? '')}）`)
            .join('、'),
        }))
      }
      if ((counts.changedAfterLedger ?? 0) > 0) {
        lines.push(format(T.linesChangedAfter, { count: counts.changedAfterLedger }))
        const changed = Array.isArray(result?.changedAfterLedger) ? result.changedAfterLedger : []
        if (changed.length > 0) {
          lines.push(format(T.linesChangedAfterList, {
            list: changed.slice(0, 10).map(row => String(row?.rel ?? '')).join('、'),
          }))
        }
      }
      if ((counts.unsafe ?? 0) > 0) lines.push(format(T.linesUnsafe, { count: counts.unsafe }))
      if ((counts.deletedByOthers ?? 0) > 0) {
        lines.push(format(T.linesDeletedByOther, { count: counts.deletedByOthers }))
      }
      const lineReport = result?.lines ?? {}
      const cut = counts.lines ?? 0
      if (cut > 0) lines.push(format(T.linesRollback, { files: cut }))
      if ((counts.linesBackupOnly ?? 0) > 0) {
        lines.push(format(T.linesBackupOnly, { count: counts.linesBackupOnly }))
      }
      const backups = [
        ...(Array.isArray(lineReport.cut) ? lineReport.cut : []),
        ...(Array.isArray(lineReport.backupOnly) ? lineReport.backupOnly : []),
      ].map(row => String(row?.backupPath ?? '')).filter(path => path !== '')
      if (backups.length > 0) lines.push(format(T.linesRollbackBackup, { paths: backups.slice(0, 5).join('、') }))
      const lineFailed = Array.isArray(lineReport.failed) ? lineReport.failed : []
      if ((counts.linesFailed ?? 0) > 0) {
        lines.push(format(T.linesRollbackFailed, {
          count: counts.linesFailed,
          reasons: [...new Set(lineFailed.map(row => String(row?.reason ?? '')))].filter(Boolean).slice(0, 4).join('、'),
        }))
      }
      if (result?.verified !== undefined) {
        lines.push(format(T.linesVerify, {
          status: result.verified === true ? T.verifiedOk : T.verifiedBad,
          count: counts.mismatched ?? 0,
        }))
      } else if ((counts.mismatched ?? 0) > 0) {
        lines.push(format(T.linesMismatch, { count: counts.mismatched }))
      }
      if ((counts.errors ?? 0) > 0) lines.push(format(T.linesErrors, { count: counts.errors }))
      const cancelled = result?.cancelled === true || result?.cleanup?.cancelled === true
      if (cancelled) lines.push(T.linesCancelled)
      const cascadeCount = result?.cascade?.count ?? counts.children ?? 0
      if (cascadeCount > 0) lines.push(format(T.cascadeDeleted, { count: cascadeCount }))
      if ((result?.cascade?.errors ?? 0) > 0) lines.push(format(T.cascadeFailed, { count: result.cascade.errors }))
      if (result?.sessionDeleted === true) lines.push(T.conversationDeleted)
      else if (cancelled && options.deleteSession === true) lines.push(T.linesSessionNotDeleted)
      return lines
    }

    /**
     * 回滚主流程：先取预览 → 弹确认（阈值/老快照危险项） → 带进度面板执行。
     * 进度面板会一直轮询 /jobs，并允许「停止」（已处理的保持）。
     */
    let restoreFlowActive = false
    async function runRestoreFlow(options) {
      if (restoreFlowActive) return
      const snapshotId = String(options?.snapshotId ?? '')
      if (snapshotId === '') return
      restoreFlowActive = true
      try {
        await runRestoreFlowInner(options)
      } finally {
        restoreFlowActive = false
      }
    }

    async function runRestoreFlowInner(options) {
      const snapshotId = String(options?.snapshotId ?? '')
      const deleteSession = options?.deleteSession === true
      // 预览分析可能遍历大工作区：先显示一个安静的分析提示。
      const analyzing = openProgress(T.previewLoading, { quiet: true })
      let plan = null
      try {
        const response = await api('/restore/preview', { snapshotId, deleteSession })
        plan = response?.plan ?? null
      } catch (error) {
        showFailure(error)
        return
      } finally {
        analyzing.close()
      }
      if (plan === null) return
      if (plan.busy?.self === true || (plan.busy?.others?.length ?? 0) > 0) {
        // 执行端也会拒绝，这里提前给出同样的提示。
        showFailure(new Error(plan.busy?.self === true ? T.previewBusySelf : format(T.previewBusyOther, {
          names: (plan.busy?.others ?? []).map(row => row.title || shortSessionId(row.id)).join('、'),
        })))
        return
      }
      const decision = await openRestorePreviewDialog(plan, options)
      if (decision === null) return
      const progress = openJobProgress(deleteSession ? T.menuUndo : T.tabSnapshots)
      try {
        const body = {
          snapshotId,
          confirmed: true,
          deleteSession,
          // 旧版删除只认「策略 + 显式勾选」；其余情况服务端只恢复。
          legacyAck: plan.legacyEligible === true && decision.legacyAck === true,
          lineRollback: plan.lineRollbackEnabled === true,
          acknowledgeDelete: decision.acknowledgeDelete === true,
        }
        const response = deleteSession
          ? await api('/undo', body)
          : await api('/snapshot/restore', body)
        const cancelled = response?.cancelled === true || response?.cleanup?.cancelled === true
        showResultDialog(
          cancelled ? 'info' : 'success',
          cancelled ? T.jobCancelled : (deleteSession ? T.okUndone : T.okSnapshotRestored),
          [...restoredLines(response, { deleteSession }), ...(cancelled ? [] : [T.linesSnapshotKept])],
        )
      } catch (error) {
        showFailure(error)
      } finally {
        progress.close()
        try { window.dispatchEvent(new CustomEvent('conversation-snapshot:refresh')) } catch { }
      }
    }

    async function undoByWorkspace(target) {
      try {
        const state = await api('/state')
        const workspaceId = typeof target?.workspaceId === 'string' ? target.workspaceId : ''
        const key = normalizePathKey(target?.path ?? '')
        const snapshots = (state.snapshots || []).filter(item => !item.undoneAt)
        let snapshot = workspaceId === ''
          ? undefined
          : snapshots.find(item => item.workspaceId === workspaceId)
        if (snapshot === undefined && key !== '') {
          // Legacy snapshots without workspaceId: only when the directory is
          // owned by at most one workspace, otherwise ownership is ambiguous.
          const matches = (state.workspaces || []).filter(workspace =>
            normalizePathKey(workspace.mainPath) === key
            || (workspace.roots || []).some(root => normalizePathKey(root.path) === key))
          const legacy = snapshots.filter(item => !item.workspaceId && (
            normalizePathKey(item.workspacePath) === key
            || (item.roots || []).some(root => normalizePathKey(root.path) === key)))
          if (legacy.length > 0 && matches.length <= 1) snapshot = legacy[0]
        }
        if (snapshot === undefined) {
          showResultDialog('info', T.notice, [T.noSnapshot])
          return
        }
        await runRestoreFlow({ snapshotId: snapshot.id, deleteSession: true })
      } catch (error) {
        showFailure(error)
      }
    }

    async function undoLatest() {
      try {
        const state = await api('/state')
        const snapshot = (state.snapshots || []).find(item => !item.undoneAt)
        if (snapshot === undefined) {
          showResultDialog('info', T.notice, [T.noSnapshot])
          return
        }
        await runRestoreFlow({ snapshotId: snapshot.id, deleteSession: true })
      } catch (error) {
        showFailure(error)
      }
    }

    async function openWorkspaceDeleteDialog(target) {
      ensureStyle()
      let workspace = null
      try {
        const state = await api('/state')
        const rows = Array.isArray(state.workspaces) ? state.workspaces : []
        workspace = rows.find(row => row.id === target?.workspaceId) ?? null
        if (workspace === null && typeof target?.path === 'string' && target.path !== '') {
          const key = normalizePathKey(target.path)
          const matches = rows.filter(row => normalizePathKey(row.mainPath) === key
            || (row.roots || []).some(root => normalizePathKey(root.path) === key))
          if (matches.length === 1) workspace = matches[0]
        }
      } catch {
        workspace = null
      }
      const workspaceId = typeof workspace?.id === 'string' && workspace.id !== ''
        ? workspace.id
        : String(target?.workspaceId ?? '')
      const workspaceRoots = Array.isArray(workspace?.roots)
        ? workspace.roots
        : (typeof target?.path === 'string' && target.path !== ''
          ? [{ path: target.path, exclusive: true, sharedWith: [] }]
          : [])
      const sharedRoots = workspaceRoots.filter(root => root.exclusive === false || (root.sharedWith || []).length > 0)
      const exclusiveRoots = workspaceRoots.filter(root => root.exclusive !== false)
      const overlay = document.createElement('div')
      overlay.className = 'dcs-overlay'
      const card = document.createElement('div')
      card.className = 'dcs-card'
      const heading = document.createElement('h3')
      heading.textContent = T.riskTitle
      const sub = document.createElement('div')
      sub.className = 'dcs-muted'
      sub.textContent = workspace?.title ?? target?.displayTitle ?? target?.path ?? ''
      const roots = document.createElement('div')
      roots.className = 'dcs-list'
      for (const root of workspaceRoots) {
        const line = document.createElement('div')
        line.className = 'dcs-mono dcs-muted'
        const shared = root.exclusive === false || (root.sharedWith || []).length > 0
        line.textContent = `${root.path}${shared ? ` · ${T.rootSharedBadge}` : ''}`
        roots.appendChild(line)
      }
      const warn = document.createElement('div')
      warn.className = 'dcs-warn'
      warn.textContent = T.riskBody
      const sharedWarn = sharedRoots.length === 0 ? null : document.createElement('div')
      if (sharedWarn !== null) {
        sharedWarn.className = 'dcs-warn'
        sharedWarn.textContent = T.riskSharedFolders
      }
      const disclaimer = document.createElement('div')
      disclaimer.className = 'dcs-danger'
      disclaimer.textContent = T.riskDisclaimer
      const option = (label, checked) => {
        const row = document.createElement('label')
        row.className = 'dcs-check'
        const box = document.createElement('input')
        box.type = 'checkbox'
        box.checked = checked
        const text = document.createElement('span')
        text.textContent = label
        row.append(box, text)
        return { row, box }
      }
      const ack = option(T.riskAck, false)
      const fold = option(T.optFolder, false)
      fold.box.disabled = exclusiveRoots.length === 0
      if (exclusiveRoots.length === 0) fold.box.checked = false
      const snaps = option(T.optSnapshots, true)
      const rollback = option(T.optRollback, true)
      const actions = document.createElement('div')
      actions.className = 'dcs-cardActions'
      const cancel = document.createElement('button')
      cancel.className = 'dcs-btn'
      cancel.textContent = T.cancel
      const ok = document.createElement('button')
      ok.className = 'dcs-btn dcs-btnDanger'
      ok.textContent = T.delete
      ok.disabled = true
      ack.box.onchange = () => { ok.disabled = ack.box.checked !== true }
      actions.append(cancel, ok)
      const noExclusive = exclusiveRoots.length === 0 ? document.createElement('div') : null
      if (noExclusive !== null) {
        noExclusive.className = 'dcs-hint'
        noExclusive.textContent = T.workspaceNoExclusiveFolder
      }
      card.append(heading, sub, roots, warn, ...(sharedWarn === null ? [] : [sharedWarn]), disclaimer, ack.row, fold.row, ...(noExclusive === null ? [] : [noExclusive]), snaps.row, rollback.row, actions)
      overlay.appendChild(card)
      document.body.appendChild(overlay)
      cancel.onclick = () => overlay.remove()
      overlay.onclick = (event) => { if (event.target === overlay) overlay.remove() }
      ok.onclick = async () => {
        if (workspaceId === '') {
          showFailure(new Error(T.failedTitle))
          overlay.remove()
          return
        }
        overlay.remove()
        const progress = openProgress(T.deletingWorkspace)
        try {
          const result = await api('/workspace/delete', {
            workspaceId,
            ack: true,
            removeFolder: fold.box.checked === true && exclusiveRoots.length > 0,
            deleteSnapshots: snaps.box.checked === true,
            rollbackFirst: rollback.box.checked === true,
          })
          const report = result.report ?? {}
          const failed = report.errors?.length ?? 0
          const handled = report.sessions?.length ?? 0
          const lines = [format(T.linesWorkspace, { sessions: handled, errors: failed })]
          if ((report.folderMovedPaths?.length ?? 0) > 0) {
            lines.push(format(T.linesFoldersMoved, { count: report.folderMovedPaths.length }))
          }
          if ((report.folderSkipped?.length ?? 0) > 0) {
            lines.push(format(T.linesFoldersSkipped, { count: report.folderSkipped.length }))
          }
          if ((report.skippedShared?.length ?? 0) > 0) {
            lines.push(format(T.linesSharedFilesKept, { count: report.skippedShared.length }))
          }
          for (const warning of report.warnings ?? []) lines.push(String(warning))
          for (const error of report.errors ?? []) lines.push(String(error?.message ?? error))
          if (report.aborted === true) lines.push(T.workspaceAbortedHint)
          showResultDialog(
            failed === 0 ? 'success' : 'error',
            failed === 0 ? T.okWorkspaceDeleted : T.failedTitle,
            lines)
        } catch (error) {
          showFailure(error)
        } finally {
          progress.close()
          try { window.dispatchEvent(new CustomEvent('conversation-snapshot:refresh')) } catch { }
        }
      }
    }

    // ── delete one conversation from its row menu ─────────────────────────

    async function openDeleteConversationDialog(target) {
      ensureStyle()
      const sessionId = String(target?.sessionId ?? '')
      if (sessionId === '') return
      const overlay = document.createElement('div')
      overlay.className = 'dcs-overlay'
      overlay.setAttribute('role', 'dialog')
      overlay.setAttribute('aria-modal', 'true')
      const card = document.createElement('div')
      card.className = 'dcs-card'
      const heading = document.createElement('h3')
      heading.textContent = T.tabDelete
      const sub = document.createElement('div')
      sub.className = 'dcs-muted'
      sub.textContent = target?.displayTitle ?? sessionId
      const desc = document.createElement('div')
      desc.className = 'dcs-muted'
      desc.textContent = T.deleteDialogDesc
      const warn = document.createElement('div')
      warn.className = 'dcs-warn'
      warn.textContent = T.deleteDialogWarn
      const body = document.createElement('div')
      body.className = 'dcs-panel'
      const loading = document.createElement('div')
      loading.className = 'dcs-muted'
      loading.textContent = T.scanningSession
      body.appendChild(loading)
      const actions = document.createElement('div')
      actions.className = 'dcs-cardActions'
      const cancel = document.createElement('button')
      cancel.className = 'dcs-btn'
      cancel.textContent = T.cancel
      actions.appendChild(cancel)
      card.append(heading, sub, desc, warn, body, actions)
      overlay.appendChild(card)
      document.body.appendChild(overlay)
      let closed = false
      const close = () => {
        if (closed) return
        closed = true
        window.removeEventListener('keydown', onKey, true)
        overlay.remove()
      }
      const onKey = (event) => { if (event.key === 'Escape') close() }
      cancel.onclick = close
      overlay.onclick = (event) => { if (event.target === overlay) close() }
      window.addEventListener('keydown', onKey, true)

      let plan = null
      try {
        const response = await api('/delete/scan', { sessionId })
        plan = response.plan ?? null
      } catch (error) {
        close()
        showFailure(error)
        return
      }
      if (closed) return

      body.textContent = ''
      const summary = document.createElement('div')
      summary.className = 'dcs-row'
      const badge = (text) => {
        const item = document.createElement('span')
        item.className = 'dcs-badge'
        item.textContent = text
        return item
      }
      const cascadeChildren = Array.isArray(plan?.cascade?.children) ? plan.cascade.children : []
      const cascadeCount = Math.max(cascadeChildren.length, Number(plan?.cascade?.count) || 0)
      if (Array.isArray(plan?.roots) && plan.roots.length > 0) {
        const rootsHint = document.createElement('div')
        rootsHint.className = 'dcs-hint'
        rootsHint.textContent = `${T.planRootsTitle}：${plan.roots.map(root => root.path).join(' · ')}`
        body.appendChild(rootsHint)
      }
      if (plan?.session?.origin === 'subagent') {
        const relation = document.createElement('div')
        relation.className = 'dcs-hint'
        relation.textContent = plan.session.parentSession
          ? format(T.childSessionHint, { title: shortSessionId(plan.session.parentSession) })
          : T.childSessionOrphanHint
        body.appendChild(relation)
      }
      summary.appendChild(badge(format(T.recordsCount, { count: plan?.records?.directories?.length ?? 0 })))
      if (plan?.records?.projcache) summary.appendChild(badge('projcache'))
      const scheduleCount = plan?.records?.schedules?.length ?? 0
      if (scheduleCount > 0) summary.appendChild(badge(`${scheduleCount} · ${T.schedules}`))
      const protectedCount = plan?.totals?.protected ?? plan?.protected?.length ?? 0
      if (protectedCount > 0) summary.appendChild(badge(format(T.protectedSkipped, { count: protectedCount })))
      if (cascadeCount > 0) {
        summary.appendChild(badge(format(T.childrenCount, { count: cascadeCount })))
        warn.textContent = `${T.deleteDialogWarn} ${format(T.cascadeWillDelete, {
          count: cascadeCount,
          titles: cascadeTitleList(cascadeChildren),
        })}`
      }
      body.appendChild(summary)

      const selection = new Set((plan?.files?.created ?? []).map(row => row.path))
      const fileRows = [...(plan?.files?.created ?? []), ...(plan?.files?.scanned ?? [])]
      if (fileRows.length === 0) {
        const none = document.createElement('div')
        none.className = 'dcs-muted'
        none.textContent = T.noFiles
        body.appendChild(none)
      } else {
        const list = document.createElement('div')
        list.className = 'dcs-list'
        for (const row of fileRows) {
          const label = document.createElement('label')
          label.className = 'dcs-listRow'
          const box = document.createElement('input')
          box.type = 'checkbox'
          box.checked = selection.has(row.path)
          box.onchange = () => {
            if (box.checked) selection.add(row.path)
            else selection.delete(row.path)
          }
          const text = document.createElement('span')
          const mono = document.createElement('span')
          mono.className = 'dcs-mono'
          mono.textContent = row.path
          const meta = document.createElement('span')
          meta.className = 'dcs-muted'
          meta.textContent = ` · ${fmtBytes(row.size)}${row.tool ? ` · ${row.tool}` : ''}`
          text.append(mono, meta)
          label.append(box, text)
          list.appendChild(label)
        }
        body.appendChild(list)
      }

      const toggle = (label, checked) => {
        const row = document.createElement('label')
        row.className = 'dcs-check'
        const box = document.createElement('input')
        box.type = 'checkbox'
        box.checked = checked
        const text = document.createElement('span')
        text.textContent = label
        row.append(box, text)
        return { row, box }
      }
      if (cascadeChildren.length > 0) {
        const block = document.createElement('div')
        const head = document.createElement('strong')
        head.textContent = T.cascadeChildrenSection
        const list = document.createElement('div')
        list.className = 'dcs-list'
        for (const child of cascadeChildren) {
          const line = document.createElement('div')
          line.className = 'dcs-listRow'
          const icon = document.createElement('span')
          icon.className = 'dcs-muted'
          icon.textContent = '└─ '
          const text = document.createElement('span')
          text.textContent = `${T.childSession}：${typeof child.title === 'string' && child.title !== '' ? child.title : shortSessionId(child.id)}`
          line.append(icon, text)
          list.appendChild(line)
        }
        block.append(head, list)
        body.appendChild(block)
      }
      const attachments = toggle(T.attachments, true)
      const schedules = toggle(T.schedules, true)
      body.append(attachments.row, schedules.row)

      const confirmRow = document.createElement('div')
      confirmRow.className = 'dcs-row'
      const input = document.createElement('input')
      input.className = 'dcs-input'
      input.placeholder = T.confirmHint
      const execute = document.createElement('button')
      execute.className = 'dcs-btn dcs-btnDanger'
      execute.textContent = T.confirmDelete
      execute.disabled = true
      input.oninput = () => { execute.disabled = input.value.trim().toUpperCase() !== 'DELETE' }
      confirmRow.append(input, execute)
      body.appendChild(confirmRow)
      actions.appendChild(execute)

      execute.onclick = async () => {
        if (input.value.trim().toUpperCase() !== 'DELETE') return
        close()
        const operationId = newOperationId('delete')
        const progress = openProgress(T.tabDelete, { operationId })
        try {
          const response = await api('/delete/execute', {
            sessionId,
            operationId,
            confirmed: true,
            files: [...selection],
            attachments: attachments.box.checked,
            schedules: schedules.box.checked,
          })
          const result = response.result ?? {}
          const residue = result.residue ?? null
          const lines = [format(T.deleteSummary, { removed: result.counts?.removed ?? 0 })]
          if ((result.counts?.errors ?? 0) > 0) lines.push(format(T.linesErrors, { count: result.counts.errors }))
          if ((result.cascade?.count ?? 0) > 0) lines.push(format(T.cascadeDeleted, { count: result.cascade.count }))
          if ((result.cascade?.errors ?? 0) > 0) lines.push(format(T.cascadeFailed, { count: result.cascade.errors }))
          if (residue !== null) {
            lines.push(format(T.linesResidue, {
              status: residue.clean === true
                ? T.linesResidueClean
                : format(T.linesResidueLeft, { count: residue.items?.length ?? 0 }),
            }))
          }
          lines.push(T.linesTrash)
          showResultDialog('success', T.okDeleted, lines)
        } catch (error) {
          showFailure(error)
        } finally {
          progress.close()
          try { window.dispatchEvent(new CustomEvent('conversation-snapshot:refresh')) } catch { }
        }
      }
    }

    // ── settings page ──────────────────────────────────────────────────────

    function ProgressBar({ job }) {
      if (job === undefined || job === null) return null
      const total = job.total > 0 ? job.total : 0
      const percent = total > 0 ? Math.min(100, Math.round((job.done / total) * 100)) : 30
      return h('div', { className: 'dcs-progress' },
        h('div', { className: 'dcs-muted' }, format(T.progress, { phase: job.phase || '', done: job.done, total })),
        h('div', { className: 'dcs-bar' }, h('div', { className: 'dcs-barFill', style: { width: `${percent}%` } })),
        job.current === '' ? null : h('div', { className: 'dcs-mono' }, format(T.current, { path: job.current })))
    }

    function useJobs() {
      const [jobs, setJobs] = React.useState([])
      React.useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            const result = await api('/jobs')
            if (alive) setJobs(result.jobs || [])
          } catch {
            /* host busy */
          }
        }
        void tick()
        const timer = setInterval(tick, 900)
        return () => { alive = false; clearInterval(timer) }
      }, [])
      return jobs
    }

    /** 快照因达到上限等原因不完整时，当场弹出提示，而不是只在列表里标一个“不完整”。 */
    function notifyIncompleteSnapshots(snapshots) {
      const KEY = 'dsh-conversation-snapshot:notified-partial'
      const list = Array.isArray(snapshots) ? snapshots : []
      let seen = []
      try {
        const raw = sessionStorage.getItem(KEY)
        if (raw !== null) seen = JSON.parse(raw)
      } catch {
        seen = []
      }
      if (!Array.isArray(seen)) seen = []
      const fresh = []
      for (const row of list) {
        if (row === null || typeof row !== 'object' || row.status !== 'partial') continue
        if (seen.includes(row.id)) continue
        seen.push(row.id)
        fresh.push(row)
      }
      if (fresh.length === 0) return
      try {
        sessionStorage.setItem(KEY, JSON.stringify(seen.slice(-100)))
      } catch {
        /* 存储不可用时每次刷新都会提示一次，可以接受 */
      }
      const reason = Array.isArray(fresh[0].warnings) && fresh[0].warnings.length > 0
        ? String(fresh[0].warnings[0])
        : T.statusPartial
      toast(format(T.snapshotIncompleteToast, { count: fresh.length, reason }), 'error')
    }

    function SettingsPage() {
      const [tab, setTab] = React.useState('snapshots')
      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const jobs = useJobs()
      const running = jobs.find(job => job.status === 'running')

      const refresh = React.useCallback(async () => {
        try {
          const next = await api('/state')
          setState(next)
          notifyIncompleteSnapshots(next?.snapshots)
          setError('')
        } catch (loadError) {
          setError(loadError?.message ?? String(loadError))
        }
      }, [])

      React.useEffect(() => { void refresh() }, [refresh])
      React.useEffect(() => {
        const handler = () => { void refresh() }
        window.addEventListener('conversation-snapshot:refresh', handler)
        return () => window.removeEventListener('conversation-snapshot:refresh', handler)
      }, [refresh])

      const action = async (fn, title, done, progressOptions) => {
        setBusy(true)
        const progress = title === undefined ? null : openProgress(title, progressOptions)
        try {
          const result = await fn()
          await refresh()
          if (done !== undefined) {
            const info = typeof done === 'function' ? done(result) : done
            if (info !== null && info !== undefined) showResultDialog('success', info.title, info.lines ?? [])
          }
          return result
        } catch (actionError) {
          showFailure(actionError)
          return undefined
        } finally {
          if (progress !== null) progress.close()
          setBusy(false)
        }
      }

      if (state === null) {
        return h('div', { className: 'dcs-root' },
          h('div', { className: 'dcs-desc' }, error === '' ? T.loading : error))
      }

      const tabs = [
        ['snapshots', T.tabSnapshots], ['delete', T.tabDelete], ['trash', T.tabTrash],
        ['backup', T.tabBackup], ['settings', T.tabSettings],
      ]
      return h('div', { className: 'dcs-root' },
        h('div', { className: 'dcs-head' },
          h('div', { className: 'dcs-title' }, T.title),
          h('div', { style: { flex: 1 } }),
          h('button', { className: 'dcs-btn', onClick: () => { void refresh() }, disabled: busy }, T.refresh)),
        h('div', { className: 'dcs-tabs' }, tabs.map(([id, label]) =>
          h('button', {
            key: id, className: 'dcs-tab', 'data-active': tab === id ? '1' : '0',
            onClick: () => setTab(id),
          }, label))),
        running === undefined ? null : h(ProgressBar, { job: running }),
        error === '' ? null : h('div', { className: 'dcs-danger' }, error),
        h('div', { className: 'dcs-panel' },
          tab === 'snapshots' ? h(SnapshotsTab, { state, action, busy }) : null,
          tab === 'delete' ? h(DeleteTab, { state, action, busy, refresh }) : null,
          tab === 'trash' ? h(TrashTab, { state, action, busy }) : null,
          tab === 'backup' ? h(BackupTab, { state, action, busy }) : null,
          tab === 'settings' ? h(SettingsTab, { state, action, busy }) : null))
    }

    function SnapshotsTab({ state, action, busy }) {
      const rows = state.snapshots ?? []
      const tree = sessionTree(state.sessions)
      const [selected, setSelected] = React.useState(new Set())
      const selectedRows = rows.filter(row => selected.has(row.id))
      const allSelected = rows.length > 0 && selectedRows.length === rows.length
      const shortId = (sessionId) => String(sessionId ?? '').replace(/^session-/, '').slice(0, 8)
      const conversationTitle = (row) => {
        const session = (state.sessions ?? []).find(item => item.id === row.sessionId)
        if (session !== undefined && typeof session.title === 'string'
          && session.title !== '' && session.title !== row.sessionId) return session.title
        if (typeof row.title === 'string' && row.title !== '' && row.title !== row.sessionId) return row.title
        return ''
      }
      const snapshotName = (row) => {
        const title = conversationTitle(row)
        if (title !== '') return format(row.reason === 'manual' ? T.snapshotNameManual : T.snapshotName, { title })
        const exists = (state.sessions ?? []).some(item => item.id === row.sessionId)
        return format(exists ? T.snapshotNameUntitled : T.snapshotNameUnknown, { id: shortId(row.sessionId) })
      }
      const conversationName = (row) => {
        const title = conversationTitle(row)
        if (title !== '') return title
        const exists = (state.sessions ?? []).some(item => item.id === row.sessionId)
        return format(exists ? T.untitledConversationName : T.deletedConversationName, { id: shortId(row.sessionId) })
      }

      const toggle = (id) => {
        setSelected((current) => {
          const next = new Set(current)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }

      const toggleAll = () => {
        setSelected(allSelected ? new Set() : new Set(rows.map(row => row.id)))
      }

      const removeSelected = async () => {
        const ids = selectedRows.map(row => row.id)
        if (ids.length === 0) return
        if (!window.confirm(format(T.batchDeleteConfirm, { count: ids.length }))) return
        const result = await action(async () => {
          let deleted = 0
          const failures = []
          for (const id of ids) {
            try {
              await api('/snapshot/delete', { snapshotId: id })
              deleted += 1
            } catch (error) {
              failures.push(String(error?.message ?? error))
            }
          }
          setSelected(new Set())
          return { deleted, failures }
        }, undefined, (info) => (info.failures.length === 0
          ? { title: format(T.batchDeleteDone, { count: info.deleted }) }
          : null))
        if (result !== undefined && result.failures.length > 0) {
          showFailure(new Error(format(T.batchDeletePartial, {
            count: result.deleted,
            failed: result.failures.length,
          })))
        }
      }

      return h('div', { className: 'dcs-panel' },
        h('div', { className: 'dcs-desc' }, T.readOnlyHint),
        rows.length === 0
          ? h('div', { className: 'dcs-muted' }, T.snapshotsEmpty)
          : h('div', { className: 'dcs-panel' },
            h('div', { className: 'dcs-row' },
              h('button', {
                className: 'dcs-btn dcs-btnDanger', disabled: busy || selectedRows.length === 0,
                onClick: removeSelected,
              }, selectedRows.length === 0 ? T.deleteSelected : `${T.deleteSelected} (${selectedRows.length})`),
              h('span', { className: 'dcs-muted' }, `${selectedRows.length} / ${rows.length}`)),
            h('table', { className: 'dcs-table' },
              h('thead', null, h('tr', null,
                h('th', null, h('input', {
                  type: 'checkbox', checked: allSelected, disabled: busy || rows.length === 0,
                  onChange: toggleAll,
                })),
                h('th', null, T.colSnapshot), h('th', null, T.colTime), h('th', null, T.colFiles),
                h('th', null, T.colSize), h('th', null, T.colStatus), h('th', null, T.colActions))),
              h('tbody', null, rows.map(row => h('tr', { key: row.id },
                h('td', null, h('input', {
                  type: 'checkbox', checked: selected.has(row.id), disabled: busy,
                  onChange: () => toggle(row.id),
                })),
                h('td', null,
                  h('div', null, h('strong', null, snapshotName(row))),
                  h('div', { className: 'dcs-mono dcs-muted' },
                    row.workspaceTitle ? `${row.workspaceTitle} · ` : '',
                    Array.isArray(row.roots) && row.roots.length > 0
                      ? row.roots.map(root => root.path ?? root).join(' · ')
                      : row.workspacePath)),
                h('td', null, fmtTime(row.createdAt)),
                h('td', null, row.files ?? 0),
                h('td', null, fmtBytes(row.bytesStored ?? row.bytesRaw ?? 0)),
                h('td', null, h('span', { className: `dcs-badge ${row.status === 'ready' ? 'dcs-badgeOk' : row.status === 'failed' ? 'dcs-badgeBad' : 'dcs-badgeWarn'}` },
                  row.status === 'ready' ? T.statusReady : row.status === 'partial' ? T.statusPartial : T.statusFailed,
                  row.undoneAt ? ` · ${T.statusUndone}` : '')),
                h('td', null, h('div', { className: 'dcs-row' },
                  h('button', {
                    className: 'dcs-btn', disabled: busy,
                    onClick: async () => {
                      await runRestoreFlow({
                        snapshotId: row.id,
                        deleteSession: true,
                        title: conversationName(row),
                      })
                    },
                  }, T.restore),
                  h('button', {
                    className: 'dcs-btn', disabled: busy,
                    onClick: async () => {
                      if (!window.confirm(T.deleteSnapshotConfirm)) return
                      await action(() => api('/snapshot/delete', { snapshotId: row.id }), undefined,
                        { title: T.okSnapshotDeleted })
                    },
                  }, T.delete)))))))))
    }

    function DeleteTab({ state, action, busy }) {
      const sessions = state.sessions ?? []
      const tree = sessionTree(sessions)
      const [sessionId, setSessionId] = React.useState('')
      const [plan, setPlan] = React.useState(null)
      const [selection, setSelection] = React.useState([])
      const [confirmText, setConfirmText] = React.useState('')
      const [result, setResult] = React.useState(null)
      const [suggestion, setSuggestion] = React.useState(null)
      const selectedSession = tree.byId.get(sessionId) ?? null
      const cascadeChildren = Array.isArray(plan?.cascade?.children) ? plan.cascade.children : []
      const cascadeCount = Math.max(cascadeChildren.length, Number(plan?.cascade?.count) || 0)

      const scan = async () => {
        if (sessionId === '') return
        setResult(null)
        setPlan(null)
        await action(async () => {
          const response = await api('/delete/scan', { sessionId })
          setPlan(response.plan)
          setSuggestion(response.suggestion ?? null)
          setSelection((response.plan?.files?.created ?? []).map(row => row.path))
        }, T.scanning)
      }

      const toggle = (path) => {
        setSelection((current) => current.includes(path)
          ? current.filter(item => item !== path)
          : [...current, path])
      }

      const execute = async () => {
        if (confirmText.trim().toUpperCase() !== 'DELETE') return
        const message = [T.deleteDialogWarn]
        if (cascadeCount > 0) {
          message.push(format(T.cascadeWillDelete, {
            count: cascadeCount,
            titles: cascadeTitleList(cascadeChildren),
          }))
        }
        if (!(await confirmDialog(T.confirmDelete, message.join('\n\n'), T.confirmDelete))) return
        const operationId = newOperationId('delete')
        await action(async () => {
          const response = await api('/delete/execute', {
            sessionId, operationId, confirmed: true, files: selection, attachments: true, schedules: true,
          })
          setResult(response.result)
          return response.result
        }, T.execute, (result) => ({
          title: T.okDeleted,
          lines: [
            format(T.deleteSummary, { removed: result?.counts?.removed ?? 0 }),
            (result?.cascade?.count ?? 0) > 0 ? format(T.cascadeDeleted, { count: result.cascade.count }) : '',
            (result?.cascade?.errors ?? 0) > 0 ? format(T.cascadeFailed, { count: result.cascade.errors }) : '',
            T.linesTrash,
          ].filter(line => line !== ''),
        }), { operationId })
      }

      const createdRows = plan === null ? [] : [...plan.files.created, ...plan.files.scanned]
      const createdList = plan === null ? null : h('div', { className: 'dcs-list' },
        createdRows.map(row => h('label', { key: row.path, className: 'dcs-listRow' },
          h('input', {
            type: 'checkbox', checked: selection.includes(row.path), disabled: busy,
            onChange: () => toggle(row.path),
          }),
          h('span', null,
            h('span', { className: 'dcs-mono' }, row.path),
            h('span', { className: 'dcs-muted' }, ` · ${fmtBytes(row.size)}${row.tool ? ` · ${row.tool}` : ''}${row.confidence === 'low' ? ' · 推测' : ''}`)))))
      const planNode = plan === null ? null : h('div', { className: 'dcs-panel' },
        (Array.isArray(plan.roots) && plan.roots.length > 0)
          ? h('div', { className: 'dcs-hint' },
            `${T.planRootsTitle}：${plan.roots.map(root => root.path).join(' · ')}`)
          : null,
        h('div', { className: 'dcs-row' },
          h('strong', null, T.records),
          h('span', { className: 'dcs-badge' }, `${plan.records.directories.length} dirs`),
          plan.records.projcache ? h('span', { className: 'dcs-badge' }, 'projcache') : null,
          plan.records.schedules.length > 0 ? h('span', { className: 'dcs-badge' }, `${plan.records.schedules.length} schedules`) : null),
        h('div', null,
          h('div', { className: 'dcs-row' },
            h('strong', null, T.filesCreated),
            h('button', {
              className: 'dcs-btn', disabled: busy,
              onClick: () => setSelection(selection.length === createdRows.length ? [] : createdRows.map(row => row.path)),
            }, T.selectAll),
            suggestion === null ? null : h('span', { className: 'dcs-badge dcs-badgeWarn' }, `AI: ${suggestion.select?.length ?? 0}`)),
          createdRows.length === 0 ? h('div', { className: 'dcs-muted' }, T.none) : createdList),
        plan.files.modified.length === 0 ? null : h('div', null,
          h('strong', null, T.modified),
          h('div', { className: 'dcs-list' }, plan.files.modified.map(row =>
            h('div', { key: row.path, className: 'dcs-listRow' },
              h('span', { className: 'dcs-mono' }, row.path),
              h('span', { className: 'dcs-muted' }, ` · ${fmtBytes(row.size)}`))))),
        (plan.totals?.protected ?? 0) === 0 ? null : h('div', { className: 'dcs-muted' },
          format(T.protectedSkipped, { count: plan.totals.protected })),
        plan.files.shared.length === 0 ? null : h('div', null,
          h('strong', null, T.shared),
          h('div', { className: 'dcs-list' }, plan.files.shared.map(row =>
            h('div', { key: row.path, className: 'dcs-mono dcs-muted' }, row.path)))),
        plan.attachments.objects.length === 0 ? null : h('div', null,
          h('strong', null, T.attachments),
          h('div', { className: 'dcs-list' }, plan.attachments.objects.map(row =>
            h('div', { key: row.path, className: 'dcs-mono' }, `${row.id}${row.shared ? ' · shared' : ''}`)))),
        plan.records.schedules.length === 0 ? null : h('div', null,
          h('strong', null, T.schedules),
          h('div', { className: 'dcs-list' }, plan.records.schedules.map(row =>
            h('div', { key: row.id }, row.title || row.id)))),
        cascadeChildren.length === 0 ? null : h('div', null,
          h('strong', null, T.cascadeChildrenSection),
          h('div', { className: 'dcs-list' }, cascadeChildren.map(child =>
            h('div', { key: child.id, className: 'dcs-listRow' },
              h('span', { className: 'dcs-muted' }, '└─ '),
              h('span', null, `${T.childSession}：${typeof child.title === 'string' && child.title !== '' ? child.title : shortSessionId(child.id)}`))))),
        cascadeCount === 0 ? null : h('div', { className: 'dcs-hint' },
          format(T.cascadeWillDeleteShort, { count: cascadeCount })),
        h('div', { className: 'dcs-row' },
          h('input', {
            className: 'dcs-input', placeholder: T.confirmHint, value: confirmText,
            disabled: busy, onChange: (event) => setConfirmText(event.target.value),
          }),
          h('button', {
            className: 'dcs-btn dcs-btnDanger', disabled: busy || confirmText.trim().toUpperCase() !== 'DELETE',
            onClick: execute,
          }, T.execute)))
      const resultNode = result === null ? null : h('div', { className: 'dcs-panel' },
        h('strong', null, T.done),
        h('div', { className: 'dcs-muted' }, `${T.removed}: ${result.counts?.removed ?? 0} · ${T.errors}: ${result.counts?.errors ?? 0}`),
        (result.cascade?.count ?? 0) > 0 ? h('div', { className: 'dcs-muted' }, format(T.cascadeDeleted, { count: result.cascade.count })) : null,
        result.residue === null || result.residue === undefined ? null : h('div', null,
          h('strong', null, T.residue),
          h('div', { className: result.residue.clean ? 'dcs-badge dcs-badgeOk' : 'dcs-badge dcs-badgeBad' },
            result.residue.clean ? T.residueClean : format(T.residueFound, { count: result.residue.items.length })),
          h('div', { className: 'dcs-list' }, (result.residue.items || []).map((item, index) =>
            h('div', { key: `${item.kind}:${index}`, className: 'dcs-mono' }, `${item.kind} ${item.path}`)))))
      const sessionLabel = (session) => {
        const id = String(session.id ?? '')
        const title = typeof session.title === 'string' ? session.title : ''
        const untitled = title === '' || title === id
        const parts = [untitled
          ? format(T.untitledConversationName, { id: id.replace(/^session-/, '').slice(0, 8) })
          : title]
        if (untitled && (session.sizeBytes ?? 0) <= 4096) parts.push(T.emptySession)
        if (session.workspacePath === '') parts.push(T.ungroupedSession)
        if (session.archived) parts.push(T.archivedSession)
        if (session.live) parts.push(T.liveSession)
        return parts.join(' · ')
      }
      // Subagent conversations are always drawn under their parent, never as a
      // sibling row: the indent + connector shows that they follow the main
      // conversation, and the parent row repeats how many follow it.
      const childOptionLabel = (child, depth) => {
        const parentId = typeof child.parentSession === 'string' ? child.parentSession : ''
        const orphan = parentId === '' || !tree.byId.has(parentId)
        const indent = '　'.repeat(Math.max(1, depth))
        return `${indent}└─ ${T.childSession}：${sessionLabel(child)}${orphan ? ` · ${T.orphanChildHint}` : ''}`
      }
      const sessionOptions = [h('option', { key: '__none', value: '' }, T.selectConversation)]
      for (const root of tree.roots) {
        const count = tree.childCount(root.id)
        sessionOptions.push(h('option', { key: root.id, value: root.id },
          `${sessionLabel(root)}${count > 0 ? ` · ${format(T.childrenCount, { count })}` : ''}`))
        const walk = (parentId, depth) => {
          for (const child of tree.childrenOf(parentId)) {
            sessionOptions.push(h('option', { key: child.id, value: child.id }, childOptionLabel(child, depth)))
            walk(child.id, depth + 1)
          }
        }
        walk(root.id, 1)
      }
      if (tree.orphans.length > 0) {
        const orphanOptions = []
        const seenOrphans = new Set()
        const visitOrphan = (child, depth) => {
          if (seenOrphans.has(child.id)) return
          seenOrphans.add(child.id)
          orphanOptions.push(h('option', { key: child.id, value: child.id }, childOptionLabel(child, depth)))
          for (const grand of tree.childrenOf(child.id)) visitOrphan(grand, depth + 1)
        }
        for (const child of tree.orphans) {
          const parentId = typeof child.parentSession === 'string' ? child.parentSession : ''
          if (parentId !== '' && tree.byId.has(parentId)) continue
          visitOrphan(child, 1)
        }
        sessionOptions.push(h('optgroup', { key: '__orphans', label: T.orphanChildren }, orphanOptions))
      }
      const relationNode = selectedSession === null
        || !(selectedSession.origin === 'subagent' || selectedSession.isSubagent === true)
        ? null
        : h('div', { className: 'dcs-hint' },
          selectedSession.parentSession && tree.byId.has(selectedSession.parentSession)
            ? format(T.childSessionHint, { title: sessionLabel(tree.byId.get(selectedSession.parentSession)) })
            : T.childSessionOrphanHint)
      return h('div', { className: 'dcs-panel' },
        h('div', { className: 'dcs-desc' }, T.deleteTabDesc),
        h('div', { className: 'dcs-row' },
          h('select', {
            className: 'dcs-select', value: sessionId, disabled: busy,
            onChange: (event) => { setSessionId(event.target.value); setPlan(null); setResult(null) },
          }, sessionOptions),
          h('button', { className: 'dcs-btn', disabled: busy || sessionId === '', onClick: scan }, T.scan)),
        relationNode,
        planNode,
        resultNode)
    }

    function TrashTab({ state, action, busy }) {
      const items = state.trash ?? []
      const sessions = state.sessions ?? []
      const [collapsed, setCollapsed] = React.useState(new Set())
      const sessionById = new Map((Array.isArray(sessions) ? sessions : []).map(row => [row?.id, row]))
      const baseName = (value) => String(value ?? '').split(/[\\/]/).filter(Boolean).pop() ?? ''
      const shortId = (id) => String(id ?? '').replace(/^session-/, '').slice(0, 8)
      const atOf = (item) => {
        const ms = Date.parse(typeof item?.at === 'string' ? item.at : '')
        return Number.isFinite(ms) ? ms : 0
      }
      const sessionTitle = (id) => {
        const found = sessionById.get(id)
        if (found === undefined || typeof found.title !== 'string') return ''
        return found.title !== '' && found.title !== id ? found.title : ''
      }
      const titleFor = (item) => {
        if (typeof item.title === 'string' && item.title !== '' && item.title !== item.sessionId) return item.title
        const fromState = sessionTitle(item.sessionId)
        if (fromState !== '') return fromState
        const sibling = items.find(other => other.kind === 'session-log'
          && other.sessionId === item.sessionId
          && typeof other.title === 'string' && other.title !== '')
        return sibling?.title ?? ''
      }
      const trashName = (item) => {
        const title = titleFor(item)
        const id = shortId(item.sessionId)
        if (item.kind === 'session-log') {
          return title !== '' ? format(T.trashNameSession, { title }) : format(T.trashNameSessionUnknown, { id })
        }
        if (item.kind === 'projcache') {
          return title !== '' ? format(T.trashNameCache, { title }) : format(T.trashNameCacheUnknown, { id })
        }
        if (item.kind === 'restore-created') return format(T.trashNameRestoreFile, { name: baseName(item.origin) })
        if (item.kind === 'workspace-folder') return format(T.trashNameWorkspace, { name: baseName(item.origin) })
        if (item.kind === 'created-file') return format(T.trashNameCreatedFile, { name: baseName(item.origin) })
        if (item.kind === 'attachment') return format(T.trashNameAttachment, { name: baseName(item.origin).slice(0, 12) })
        return item.name ?? item.kind
      }
      const kindRank = (item) => (item.kind === 'session-log' ? 0 : item.kind === 'projcache' ? 1 : 2)
      const orderItems = (list) => [...list].sort((a, b) => kindRank(a) - kindRank(b) || atOf(b) - atOf(a))
      const sizeLabel = (item) => ((item.size ?? 0) > 0 ? fmtBytes(item.size) : '—')

      // ── group by conversation (subagents belong to their root conversation) ──
      const groupKeyOf = (item) => {
        const sessionId = typeof item.sessionId === 'string' ? item.sessionId : ''
        if (sessionId !== '') {
          if (item.isSubagent === true) return `c:${item.rootSessionId || item.parentSessionId || sessionId}`
          return `c:${sessionId}`
        }
        if (item.groupKind === 'workspace') return `w:${item.workspaceId || item.workspaceTitle || item.origin || item.id}`
        return '__unknown'
      }
      const groupMap = new Map()
      for (const item of items) {
        const key = groupKeyOf(item)
        let group = groupMap.get(key)
        if (group === undefined) {
          const kind = key === '__unknown' ? 'unknown' : key.startsWith('w:') ? 'workspace' : 'conversation'
          group = { key, kind, items: [], subagents: new Map(), latest: 0 }
          groupMap.set(key, group)
        }
        group.items.push(item)
        group.latest = Math.max(group.latest, atOf(item))
        if (item.isSubagent === true && typeof item.sessionId === 'string' && item.sessionId !== '') {
          let sub = group.subagents.get(item.sessionId)
          if (sub === undefined) {
            sub = { sessionId: item.sessionId, items: [], latest: 0 }
            group.subagents.set(item.sessionId, sub)
          }
          sub.items.push(item)
          sub.latest = Math.max(sub.latest, atOf(item))
        }
      }
      const groups = [...groupMap.values()].sort((a, b) => {
        const rank = (group) => (group.kind === 'conversation' ? 0 : group.kind === 'workspace' ? 1 : 2)
        return rank(a) - rank(b) || b.latest - a.latest
      })

      const groupLabel = (group) => {
        if (group.kind === 'workspace') {
          const first = group.items[0] ?? {}
          const title = first.workspaceTitle || first.title || baseName(first.origin) || first.workspaceId || T.unknown
          return format(T.trashGroupWorkspace, { title })
        }
        if (group.kind === 'unknown') return T.trashGroupUnknown
        const rootId = group.key.slice(2)
        const own = group.items.find(item => item.sessionId === rootId && item.isSubagent !== true)
        let title = own === undefined ? '' : titleFor(own)
        if (title === '') {
          const any = group.items.find(item => item.sessionId === rootId)
          title = any === undefined ? '' : titleFor(any)
        }
        if (title === '') {
          const sub = group.items.find(item => item.isSubagent === true)
          title = (typeof sub?.rootTitle === 'string' && sub.rootTitle !== '') ? sub.rootTitle : ''
        }
        if (title === '') title = sessionTitle(rootId)
        return title === ''
          ? format(T.trashGroupConversationUnknown, { id: shortId(rootId) })
          : format(T.trashGroupConversation, { title })
      }
      const subagentLabel = (sub) => {
        const first = sub.items[0] ?? {}
        const title = titleFor(first) || shortId(sub.sessionId)
        const parentTitle = typeof first.parentTitle === 'string' && first.parentTitle !== ''
          ? first.parentTitle
          : (typeof first.rootTitle === 'string' ? first.rootTitle : '')
        return parentTitle === ''
          ? format(T.trashSubagentGroupOrphan, { title })
          : format(T.trashSubagentGroupParent, { title, parent: parentTitle })
      }
      const cascadeEvidence = (group) => {
        const log = group.items.find(item => item.kind === 'session-log' && Array.isArray(item.cascadeChildren) && item.cascadeChildren.length > 0)
        if (log === undefined) return null
        const names = cascadeTitleList(log.cascadeChildren)
        return h('div', { className: 'dcs-hint' },
          format(T.trashCascadeEvidence, { count: log.cascadeChildren.length }),
          names === '' ? '' : `（${names}）`)
      }

      // ── actions ───────────────────────────────────────────────────────────
      const toggleGroup = (key) => {
        setCollapsed((current) => {
          const next = new Set(current)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }
      const restoreOrder = (list) => [...list].sort((a, b) => {
        const rank = (item) => (item.kind === 'session-log'
          ? (item.isSubagent === true ? 1 : 0)
          : item.kind === 'projcache' ? 2 : 3)
        return rank(a) - rank(b)
      })
      const restoreItems = async (list) => {
        if (list.length === 0) return
        const ordered = restoreOrder(list)
        const result = await action(async () => {
          let restored = 0
          let failed = 0
          let reload = false
          let ungrouped = 0
          for (const item of ordered) {
            try {
              const response = await api('/trash/restore', { id: item.id })
              restored += 1
              if (item.kind === 'session-log' && item.isSubagent !== true) reload = true
              if (item.kind === 'session-log' && item.isSubagent !== true
                && response?.attachReport && response.attachReport.ok !== true) {
                ungrouped += 1
              }
            } catch {
              failed += 1
            }
          }
          return { restored, failed, reload, ungrouped }
        }, undefined, null)
        if (result === undefined) return
        if (result.failed > 0) {
          showFailure(new Error(format(T.trashRestorePartial, { failed: result.failed })))
          return
        }
        if (result.reload === true) {
          try {
            sessionStorage.setItem(RESTORE_FLAG_KEY, JSON.stringify({ at: Date.now(), ungrouped: result.ungrouped }))
          } catch { }
          flashAndReload()
          return
        }
        showResultDialog('success', T.okTrashRestored, [
          format(T.trashRestoredCount, { count: result.restored }),
          ...(result.ungrouped > 0 ? [format(T.trashUngroupedAfterRestore, { count: result.ungrouped })] : []),
        ])
      }
      const purgeItems = async (list) => {
        if (list.length === 0) return
        if (!window.confirm(format(T.trashGroupPurgeConfirm, { count: list.length }))) return
        const result = await action(async () => {
          let purged = 0
          const failures = []
          for (const item of list) {
            try {
              await api('/trash/purge', { id: item.id })
              purged += 1
            } catch (error) {
              failures.push(String(error?.message ?? error))
            }
          }
          return { purged, failures }
        }, undefined, (info) => (info.failures.length === 0
          ? { title: T.okTrashPurged, lines: [format(T.trashPurgedCount, { count: info.purged })] }
          : null))
        if (result !== undefined && result.failures.length > 0) {
          showFailure(new Error(format(T.linesErrors, { count: result.failures.length })))
        }
      }

      // ── rows ──────────────────────────────────────────────────────────────
      const itemRow = (item, sub) => h('tr', {
        key: `i:${item.id}`, className: sub ? 'dcs-trashItem dcs-trashItemSub' : 'dcs-trashItem',
      },
      h('td', null,
        h('span', { className: 'dcs-muted' }, sub ? '└─ ' : ''),
        trashName(item),
        item.kind === 'projcache' ? h('div', { className: 'dcs-muted' }, T.trashCacheHint) : null),
      h('td', null, sizeLabel(item)),
      h('td', null, fmtTime(atOf(item) || undefined)),
      h('td', { className: 'dcs-mono' }, typeof item.origin === 'string' ? item.origin : ''),
      h('td', null, h('div', { className: 'dcs-row' },
        h('button', { className: 'dcs-btn', disabled: busy, onClick: () => { void restoreItems([item]) } }, T.restore),
        h('button', { className: 'dcs-btn dcs-btnDanger', disabled: busy, onClick: () => { void purgeItems([item]) } }, T.purge))))

      const bodyRows = []
      for (const group of groups) {
        const open = !collapsed.has(group.key)
        bodyRows.push(h('tr', { key: `g:${group.key}`, className: 'dcs-trashGroup' },
          h('td', { colSpan: 5 },
            h('div', { className: 'dcs-row' },
              h('button', {
                className: 'dcs-btn dcs-btnTiny',
                title: open ? T.close : T.open,
                onClick: () => toggleGroup(group.key),
              }, open ? '▾' : '▸'),
              h('strong', null, groupLabel(group)),
              h('span', { className: 'dcs-badge' }, format(T.trashItemsCount, { count: group.items.length })),
              h('div', { style: { flex: 1 } }),
              h('button', { className: 'dcs-btn', disabled: busy, onClick: () => { void restoreItems(group.items) } }, T.trashGroupRestore),
              h('button', { className: 'dcs-btn dcs-btnDanger', disabled: busy, onClick: () => { void purgeItems(group.items) } }, T.trashGroupPurge)),
            cascadeEvidence(group))))
        if (!open) continue
        const subSessions = [...group.subagents.values()].sort((a, b) => b.latest - a.latest)
        const subItems = new Set()
        for (const sub of subSessions) for (const item of sub.items) subItems.add(item)
        for (const item of orderItems(group.items.filter(item => !subItems.has(item)))) {
          bodyRows.push(itemRow(item, false))
        }
        for (const sub of subSessions) {
          bodyRows.push(h('tr', { key: `s:${group.key}:${sub.sessionId}`, className: 'dcs-trashSubGroup' },
            h('td', { colSpan: 5 },
              h('div', { className: 'dcs-row' },
                h('span', { className: 'dcs-tree' }, '↳'),
                h('strong', null, subagentLabel(sub)),
                h('span', { className: 'dcs-badge' }, format(T.trashItemsCount, { count: sub.items.length }))))))
          for (const item of orderItems(sub.items)) bodyRows.push(itemRow(item, true))
        }
      }

      const auditRows = Array.isArray(state.cascadeLog) ? state.cascadeLog.slice(-3).reverse() : []
      const auditNode = auditRows.length === 0 ? null : h('div', { className: 'dcs-panel' },
        h('strong', null, T.trashAuditTitle),
        h('div', { className: 'dcs-list' }, auditRows.map((row, index) => h('div', {
          key: `${row.at}:${index}`, className: 'dcs-hint',
        }, format(T.trashCascadeAudit, {
          time: fmtTime(Date.parse(typeof row.at === 'string' ? row.at : '') || 0),
          title: typeof row.rootTitle === 'string' && row.rootTitle !== '' ? row.rootTitle : shortId(row.rootSessionId),
          count: Array.isArray(row.children) ? row.children.length : 0,
        })))))

      return h('div', { className: 'dcs-panel' },
        h('div', { className: 'dcs-desc' }, T.trashDesc),
        auditNode,
        h('div', { className: 'dcs-row' },
          h('strong', null, T.tabTrash),
          h('button', {
            className: 'dcs-btn', disabled: busy || groups.length === 0,
            onClick: async () => {
              if (!window.confirm(T.clearTrashConfirm)) return
              await action(() => api('/trash/purge', {}), undefined, { title: T.okTrashCleared })
            },
          }, T.clearTrash)),
        groups.length === 0 ? h('div', { className: 'dcs-muted' }, T.trashEmpty)
          : h('table', { className: 'dcs-table dcs-trashTable' },
            h('thead', null, h('tr', null, h('th', null, T.colTrashItem), h('th', null, T.size), h('th', null, T.colTime), h('th', null, T.origin), h('th', null, T.colActions))),
            h('tbody', null, bodyRows)))
    }

    function BackupTab({ state, action, busy }) {
      const [name, setName] = React.useState('')
      const [includeApp, setIncludeApp] = React.useState(false)
      const backups = state.backups ?? []
      const last = state.lastRestore
      const lastErrors = last?.errors?.length ?? 0
      const versionText = (backup) => {
        if (!backup?.dshVersion && !backup?.storages) return ''
        return format(T.backupVersionLine, {
          dsh: backup.dshVersion ?? '—',
          workspace: backup.storages?.workspace ?? '—',
          schedule: backup.storages?.schedule ?? '—',
        })
      }
      return h('div', { className: 'dcs-panel' },
        last === null || last === undefined ? null : h('div', { className: lastErrors > 0 ? 'dcs-warn' : 'dcs-muted' },
          h('strong', null, T.lastRestoreTitle),
          h('div', null, format(T.lastRestoreLine, {
            restored: last.restored ?? 0,
            removed: last.removed ?? 0,
            errors: lastErrors,
          })),
          lastErrors > 0 ? h('div', { className: 'dcs-hint' }, T.lastRestoreHint) : null),
        h('div', { className: 'dcs-desc' }, T.backupDesc),
        h('div', { className: 'dcs-field' }, h('label', null, T.backupName),
          h('input', { className: 'dcs-input', value: name, onChange: (event) => setName(event.target.value), disabled: busy })),
        h('label', { className: 'dcs-check' },
          h('input', { type: 'checkbox', checked: includeApp, onChange: (event) => setIncludeApp(event.target.checked), disabled: busy }),
          h('span', null, T.backupIncludeApp)),
        h('div', { className: 'dcs-row' },
          h('button', {
            className: 'dcs-btn dcs-btnPrimary', disabled: busy,
            onClick: () => action(() => api('/backup/create', { name, includeApp }), T.createBackup,
              (response) => ({
                title: T.okBackupCreated,
                lines: [format(T.linesBackup, {
                  files: response?.backup?.files ?? 0,
                  size: fmtBytes(response?.backup?.bytesStored ?? response?.backup?.bytesRaw ?? 0),
                })],
              })),
          }, T.createBackup)),
        backups.length === 0 ? h('div', { className: 'dcs-muted' }, T.backupEmpty)
          : h('table', { className: 'dcs-table' },
            h('thead', null, h('tr', null, h('th', null, T.backupList), h('th', null, T.colTime), h('th', null, T.colFiles), h('th', null, T.colSize), h('th', null, T.colActions))),
            h('tbody', null, backups.map(backup => h('tr', { key: backup.id },
              h('td', null, backup.name,
                h('div', { className: 'dcs-mono dcs-muted' }, backup.id),
                versionText(backup) === '' ? null : h('div', { className: 'dcs-mono dcs-muted' }, versionText(backup))),
              h('td', null, fmtTime(backup.createdAt)),
              h('td', null, backup.files ?? 0),
              h('td', null, fmtBytes(backup.bytesRaw ?? 0)),
              h('td', null, h('div', { className: 'dcs-row' },
                h('button', {
                  className: 'dcs-btn dcs-btnDanger', disabled: busy,
                  onClick: async () => {
                    let check = null
                    try {
                      check = await api('/backup/check', { backupId: backup.id })
                    } catch (error) {
                      showFailure(new Error(format(T.backupCheckFailed, { reason: String(error?.message ?? error) })))
                      return
                    }
                    const compat = check?.compatibility ?? {}
                    if (compat.refused === true) {
                      showFailure(new Error(format(T.backupNewerRefused, {
                        reasons: (compat.issues || []).map(issue => issue.message).join('；'),
                      })))
                      return
                    }
                    if (!window.confirm(T.backupConfirm)) return
                    let allowRemigration = false
                    if (compat.needsConfirm === true) {
                      const warnings = (compat.warnings || []).join('\n')
                      const version = compat.backup?.dshVersion || T.backupLegacyVersionUnknown
                      const message = [warnings, format(T.backupLegacyConfirm, { version })]
                        .filter(line => typeof line === 'string' && line !== '')
                        .join('\n\n')
                      if (!window.confirm(message)) return
                      allowRemigration = true
                    }
                    await action(() => api('/backup/restore', {
                      backupId: backup.id, confirmed: true, allowRemigration,
                    }),
                      T.backupRestore, { title: T.okBackupRestore, lines: [T.linesRestart] })
                  },
                }, T.backupRestore),
                h('button', {
                  className: 'dcs-btn', disabled: busy,
                  onClick: () => action(() => api('/backup/delete', { backupId: backup.id }), undefined,
                    { title: T.okBackupDeleted }),
                }, T.delete))))))))
    }

    function SettingsTab({ state, action, busy }) {
      const settings = state.settings ?? {}
      const [draft, setDraft] = React.useState(() => ({
        ...settings,
        excludesText: (settings.excludes ?? []).join(', '),
      }))
      const update = (key, value) => setDraft(current => ({ ...current, [key]: value }))
      const numberField = (key, label, multiplier, hint) => h('div', { className: 'dcs-field' },
        h('label', null, label),
        h('input', {
          className: 'dcs-input', type: 'number', disabled: busy,
          value: multiplier ? Math.round((draft[key] ?? 0) / multiplier) : draft[key] ?? 0,
          onChange: (event) => update(key, multiplier
            ? Math.max(0, Number(event.target.value) || 0) * multiplier
            : Number(event.target.value) || 0),
        }),
        h('div', { className: 'dcs-hint' }, hint))
      const checkField = (key, label, hint) => h('div', { className: 'dcs-field' },
        h('label', { className: 'dcs-check' },
          h('input', {
            type: 'checkbox', checked: draft[key] === true, disabled: busy,
            onChange: (event) => update(key, event.target.checked),
          }),
          h('span', null, label)),
        h('div', { className: 'dcs-hint' }, hint))
      const selectField = (key, label, hint, options) => h('div', { className: 'dcs-field' },
        h('label', null, label),
        h('select', {
          className: 'dcs-select', disabled: busy,
          value: draft[key] ?? options[0].value,
          onChange: (event) => update(key, event.target.value),
        }, options.map(option => h('option', { key: option.value, value: option.value }, option.label))),
        h('div', { className: 'dcs-hint' }, hint))
      const ledger = state.ledger ?? null
      const protectedList = Array.isArray(state.protectedRoots) ? state.protectedRoots : []
      const ledgerPaths = Array.isArray(ledger?.workspaces)
        ? ledger.workspaces.reduce((sum, row) => sum + (Number(row.paths) || 0), 0)
        : 0
      const ledgerUsage = ledger === null
        ? T.ledgerNoData
        : format(T.ledgerUsage, {
          used: fmtBytes(ledger.usedBytes ?? 0),
          max: fmtBytes(ledger.maxBytes ?? 0),
          paths: ledgerPaths,
        })
      return h('div', { className: 'dcs-panel' },
        h('div', { className: 'dcs-field' },
          h('label', null, T.settingsExcludes),
          h('input', {
            className: 'dcs-input dcs-inputWide', value: draft.excludesText ?? '', disabled: busy,
            onChange: (event) => update('excludesText', event.target.value),
          }),
          h('div', { className: 'dcs-hint' }, T.hintExcludes)),
        checkField('includeAll', T.settingsIncludeAll, T.hintIncludeAll),
        numberField('maxFileBytes', T.settingsMaxFile, 1024 * 1024, T.hintMaxFile),
        numberField('maxWorkspaceBytes', T.settingsMaxWorkspace, 1024 * 1024, T.hintMaxWorkspace),
        numberField('keepSnapshots', T.settingsKeepSnapshots, undefined, T.hintKeepSnapshots),
        numberField('keepDays', T.settingsKeepDays, undefined, T.hintKeepDays),
        numberField('emptyHours', T.settingsEmptyHours, undefined, T.hintEmptyHours),
        checkField('autoDeleteEmptyDrafts', T.settingsAutoDeleteDrafts, T.hintAutoDeleteDrafts),
        numberField('trashDays', T.settingsTrashDays, undefined, T.hintTrashDays),
        checkField('autoDeleteSnapshotAfterRestore', T.settingsAutoDelete, T.hintAutoDelete),
        checkField('aiSuggest', T.settingsAiSuggest, T.hintAiSuggest),
        checkField('aiRepair', T.settingsAiRepair, T.hintAiRepair),
        checkField('hideTitles', T.settingsHideTitles, T.hintHideTitles),
        checkField('timeWindowScan', T.settingsTimeWindow, T.hintTimeWindow),
        numberField('ledgerMaxBytes', T.settingsLedgerMax, 1024 * 1024, T.hintLedgerMax),
        numberField('ledgerGraceSeconds', T.settingsLedgerGrace, undefined, T.hintLedgerGrace),
        checkField('lineRollback', T.settingsLineRollback, T.hintLineRollback),
        selectField('oldSnapshotPolicy', T.settingsOldSnapshotPolicy, T.hintOldSnapshotPolicy, [
          { value: 'restore-only', label: T.oldPolicyRestoreOnly },
          { value: 'legacy-delete', label: T.oldPolicyLegacy },
        ]),
        numberField('restoreWarnFiles', T.settingsRestoreWarnFiles, undefined, T.hintRestoreWarnFiles),
        h('div', { className: 'dcs-field' },
          h('label', null, T.settingsProtectedRoots),
          h('div', { className: 'dcs-list' },
            protectedList.length === 0
              ? h('div', { className: 'dcs-muted' }, T.none)
              : protectedList.map(path => h('div', { key: path, className: 'dcs-mono' }, path))),
          h('div', { className: 'dcs-hint' }, T.hintProtectedRoots)),
        h('div', { className: 'dcs-field' },
          h('label', null, ledgerUsage),
          ledger?.trimmed === true
            ? h('div', { className: 'dcs-warn' }, `${T.ledgerTrimmed} ${T.ledgerTrimmedHint}`)
            : null),
        h('div', { className: 'dcs-row' },
          h('button', {
            className: 'dcs-btn dcs-btnPrimary', disabled: busy,
            onClick: () => action(async () => {
              const excludes = String(draft.excludesText ?? '').split(',').map(item => item.trim()).filter(item => item !== '')
              return api('/settings', { settings: { ...draft, excludes } })
            }, undefined, { title: T.okSettingsSaved, lines: [T.linesSettings] }),
          }, T.save)))
    }

    // ── icons and menu registration ──────────────────────────────────────

    function UndoIcon() {
      return h('svg', {
        viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
      h('path', { d: 'M4.5 10.5A7.5 7.5 0 1 1 6 16.6' }),
      h('path', { d: 'M4 4.8v5.7h5.7' }))
    }

    function TrashIcon() {
      return h('svg', {
        viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
      h('path', { d: 'M4 7h16' }),
      h('path', { d: 'M9 7V5h6v2' }),
      h('path', { d: 'M6 7l1 12h10l1-12' }),
      h('path', { d: 'M10 11v6M14 11v6' }))
    }

    function registerIcons(ctx) {
      for (const [key, component] of [[UNDO_KEY, UndoIcon], [TRASH_KEY, TrashIcon]]) {
        try {
          ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
            name: 'contextMenu.icon', key,
          }, component))
        } catch (error) {
          console.error('[conversation-snapshot] icon register failed', error)
        }
      }
    }

    function registerMenus(ctx) {
      const menus = ctx.contextMenus
      if (menus === undefined || typeof menus.register !== 'function') return
      ctx.effect(() => menus.register({
        id: 'conversation-snapshot.undo',
        target: 'workspace',
        order: 120,
        resolve: (target) => [{
          id: 'undo',
          label: T.menuUndo,
          icon: { key: UNDO_KEY },
          run: () => { void undoByWorkspace(target ?? {}) },
        }],
      }), 'conversation-snapshot: undo menu')
      ctx.effect(() => menus.register({
        id: 'conversation-snapshot.delete-workspace',
        target: 'workspace',
        order: 900,
        resolve: (target) => [{
          id: 'delete-workspace',
          label: T.menuDeleteWorkspace,
          icon: { key: TRASH_KEY },
          separatorBefore: true,
          run: () => openWorkspaceDeleteDialog(target),
        }],
      }), 'conversation-snapshot: delete workspace menu')
      ctx.effect(() => menus.register({
        id: 'conversation-snapshot.delete-session',
        target: 'session',
        order: 700,
        resolve: (target) => (typeof target?.sessionId !== 'string' || target.sessionId === ''
          ? []
          : [{
            id: 'delete-session',
            label: T.menuDeleteSession,
            icon: { key: TRASH_KEY },
            separatorBefore: true,
            run: () => { void openDeleteConversationDialog(target) },
          }]),
      }), 'conversation-snapshot: delete session menu')
    }

    function registerShortcut(ctx) {
      const shortcuts = ctx.shortcuts
      if (shortcuts === undefined || typeof shortcuts.register !== 'function') return
      const defaults = {}
      for (const profile of ['desktop:macos', 'desktop:windows', 'desktop:linux', 'web:macos', 'web:windows']) {
        defaults[profile] = { code: 'KeyZ', modifiers: ['primary', 'alt'] }
      }
      try {
        ctx.effect(() => shortcuts.register({
          id: 'conversation-snapshot.undo',
          label: () => T.menuUndo,
          aliases: ['undo conversation', '撤销新对话'],
          defaults,
          regions: ['page', 'editable'],
          resolve: () => ({ status: 'handled', run: () => { void undoLatest() } }),
        }), 'conversation-snapshot: undo shortcut')
      } catch (error) {
        console.error('[conversation-snapshot] shortcut register failed', error)
      }
    }

    function apply(ctx) {
      try {
        ensureStyle()
      } catch (error) {
        console.error('[conversation-snapshot] style failed', error)
      }
      try {
        window.setTimeout(consumeRestoredFlag, 800)
      } catch {
        /* no window yet */
      }
      try {
        ctx.effect(() => {
          const unlock = () => {
            const audio = ensureAudio()
            if (audio !== null && audio.state === 'suspended') void audio.resume()
          }
          window.addEventListener('pointerdown', unlock, true)
          window.addEventListener('keydown', unlock, true)
          return () => {
            window.removeEventListener('pointerdown', unlock, true)
            window.removeEventListener('keydown', unlock, true)
          }
        }, 'conversation-snapshot: audio unlock')
      } catch (error) {
        console.error('[conversation-snapshot] audio failed', error)
      }
      try {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'conversation-snapshot',
          order: 94,
          label: () => T.settingsLabel,
        }, SettingsPage))
      } catch (error) {
        console.error('[conversation-snapshot] settings section failed', error)
      }
      try { registerIcons(ctx) } catch (error) { console.error('[conversation-snapshot] icons failed', error) }
      try { registerMenus(ctx) } catch (error) { console.error('[conversation-snapshot] menus failed', error) }
      try { registerShortcut(ctx) } catch (error) { console.error('[conversation-snapshot] shortcut failed', error) }
    }

    const plugin = { name: NS, inject: ['slots', 'contextMenus', 'shortcuts'], apply }
    Object.defineProperty(plugin, '__test', {
      value: { newOperationId, progressTextForJob, selectProgressJob },
      enumerable: false,
    })
    return plugin
  },
})
