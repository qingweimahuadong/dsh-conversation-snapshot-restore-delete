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
      statusReady: '可用', statusPartial: '不完整', statusFailed: '失败', statusRestored: '已还原', statusUndone: '已撤销',
      restoreConfirm: '还原会补回缺失文件、恢复被改文件；快照之后新建的文件默认全部保留，只有你在预览里勾选才会移入回收站。继续？',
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
      trashDesc: '这里按对话分组存放这些操作移走的文件、会话记录和投影缓存：删除对话、彻底删除工作区、还原快照。子智能体对话会作为「子对话」挂在主对话分组下面，并标出「属于《主对话标题》」；还原整组会把对话记录和文件一起放回。一次回滚/删除涉及很多文件时会合并成一条批量条目，按原目录结构整批还原。删除快照本身不进回收站，是直接删除。',
      trashCacheHint: '同一次对话的缓存，还原对话时会一起恢复',
      trashBatchHint: '整批条目：还原时按原目录结构放回工作区',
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
      riskTitle: '彻底删除工作区', riskBody: '将逐个停止并删除本工作区所有对话（含已归档），删除它们的文件与记录，并移除工作区。文件会先进回收站，但这是破坏性操作。',
      riskDisclaimer: '免责声明：因误删造成的损失由操作者承担。建议先创建一次备份。',
      riskAck: '我已阅读并理解，愿意承担风险', optFolder: '同时把工作区文件夹移入回收站',
      optSnapshots: '删除相关快照', optRollback: '先回滚有快照的对话再删除',
      undoConfirm: '撤销这个工作区最近一次新对话？会删掉该对话并还原它改动的文件。',
      noSnapshot: '这个工作区没有可撤销的新对话',
      undoDone: '已撤销新对话并还原文件', deleteDone: '已删除对话', restoreDone: '已还原',
      backupDone: '备份完成', restoredFromBackup: '已从备份还原', failed: '操作失败：{reason}',
      progress: '{phase}（{done}/{total}）', current: '当前：{path}',
      deletingWorkspace: '正在删除工作区…', repairing: '正在让 AI 尝试修复…',
      notice: '提示', readOnlyHint: '这里只显示路径、大小和时间，不读取对话内容。',
      menuDeleteSession: '删除对话…', deleteDialogDesc: '先扫描这个对话创建的东西，确认后再删。文件会先进回收站。',
      deleteDialogWarn: '对话会被停止并从列表移除，它的记录、附件和定时任务会一起清理。',
      childSession: '子对话',
      childrenCount: '{count} 个子对话',
      childOf: '属于《{title}》',
      orphanChildren: '孤立子对话（原父对话已不在列表）',
      orphanChildHint: '原父对话已不在列表',
      childSessionHint: '这是子智能体对话，跟随主对话「{title}」；删除主对话或回滚主对话时会一起消失。',
      childSessionOrphanHint: '这是子智能体对话，但它的原主对话已不在列表里。',
      cascadeChildrenSection: '跟随本对话的子对话',
      cascadeWillDelete: '将同时删除 {count} 个子对话：{titles}',
      cascadeWillDeleteShort: '将同时删除 {count} 个子对话（它们跟随本对话）。',
      cascadeDeleted: '一并删除了 {count} 个子对话',
      cascadeFailed: '子对话删除失败 {count} 项',
      scanningSession: '正在扫描这个对话创建的内容…', recordsCount: '{count} 个记录目录',
      filesCount: '{count} 个文件', noFiles: '没有扫描到需要清理的文件',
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
      restorePreviewTitle: '还原预览',
      restorePreviewLoading: '正在检查这次回滚会做什么…',
      restorePreviewWillRestore: '会补回或恢复 {count} 个文件',
      restorePreviewNothingToRestore: '工作目录已经和快照一致，没有需要补回的文件。',
      restorePreviewExecute: '执行还原',
      restoreWillDeleteConversation: '这份快照对应的对话「{title}」会被删除。',
      createdHeader: '快照之后新建的文件',
      createdNone: '没有发现这次对话新建的文件，默认不会删除任何文件。',
      createdSummary: '这次对话（含子对话）在快照之后新建了 {count} 个文件，共约 {size}。默认全部保留。',
      createdDeleteSummary: '若勾选删除，这 {count} 个文件（约 {size}）会移入回收站，之后可整批还原。',
      createdTopDirs: '主要来自：{list}',
      createdRootDir: '工作目录根',
      createdSampleHint: '前 {count} 个（相对工作目录）：',
      createdOlderKept: '另有 {count} 个跟踪到的文件修改时间早于快照，不会动。',
      createdProtected: '位于已安装插件目录的 {count} 个路径已跳过（不回滚、不删除）。',
      createdUntracked: '工作区里还有约 {count} 个与这次对话无关的文件，不会动。',
      createdDeleteOption: '同时删除这些新建文件（移入回收站，可还原）',
      createdDeleteConfirm: '确认把这 {count} 个新建文件（约 {size}）移入回收站？之后可以在回收站整批还原。',
      createdLimitTitle: '超过单次回滚删除上限',
      createdLimitBody: '这次要删除 {count} 个文件（约 {size}），超过上限（{maxCount} 个 / {maxSize}）。已禁止删除；可以只还原文件，或先到设置里调高上限、手动清理。',
      createdFallbackWarn: '这个会话没有可用的写入记录，只能按修改时间推断哪些文件是新建的，请仔细核对下面的列表。',
      linesCreatedKept: '保留了 {count} 个快照之后新建的文件（未删除）',
      linesProtectedSkipped: '跳过 {count} 个位于已安装插件目录的路径',
      trashNameRestoreBatch: '还原时移走的 {count} 个文件（{size}）',
      trashNameDeleteBatch: '对话新建的 {count} 个文件（{size}）',
      trashTruncated: '还有 {count} 条未显示（只显示最近 {shown} 条）',
      protectedSkipped: '{count} 个位于已安装插件目录的文件已跳过',
      settingsRestoreMaxDelete: '单次回滚最多删除文件数',
      hintRestoreMaxDelete: '回滚时一次最多删除多少个新建文件。超过就拒绝执行，并提示你调高上限或手动清理，避免宿主卡死。默认 300。',
      settingsRestoreMaxDeleteBytes: '单次回滚删除总量上限（MB）',
      hintRestoreMaxDeleteBytes: '一次回滚要删除的总字节数上限。默认 500 MB。',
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
      statusReady: 'Ready', statusPartial: 'Partial', statusFailed: 'Failed', statusRestored: 'Restored', statusUndone: 'Undone',
      restoreConfirm: 'Restore puts missing files back and reverts changed files. Files created after the snapshot are kept by default; they only move to trash if you tick the option in the preview. Continue?',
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
      trashDesc: 'Items here are grouped by conversation: files, session records and projection caches moved out by deleting a conversation, deleting a workspace or restoring a snapshot. Subagent conversations appear as "sub-conversations" under their main conversation and say which conversation they belong to. Restoring a group puts the records and files back together. When one rollback or deletion touches many files, they become a single batch entry that restores the whole directory structure at once. Deleting a snapshot does not use the trash; it is permanent.',
      trashCacheHint: 'Cache of the same conversation; restored together with it',
      trashBatchHint: 'Batch entry: restoring puts every file back with its original directory structure',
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
      riskTitle: 'Delete workspace completely', riskBody: 'Every conversation in this workspace (including archived ones) will be stopped and deleted together with its files and records, then the workspace is removed. Files move to trash first, but this is destructive.',
      riskDisclaimer: 'Disclaimer: losses caused by an accidental deletion are the operator\'s responsibility. Creating a backup first is recommended.',
      riskAck: 'I have read and understood, and accept the risk', optFolder: 'Also move the workspace folder to trash',
      optSnapshots: 'Delete related snapshots', optRollback: 'Restore conversations that have snapshots first',
      undoConfirm: 'Undo the newest conversation of this workspace? It is deleted and its file changes are reverted.',
      noSnapshot: 'No undoable new conversation in this workspace',
      undoDone: 'New conversation undone and files restored', deleteDone: 'Conversation deleted', restoreDone: 'Restored',
      backupDone: 'Backup complete', restoredFromBackup: 'Restored from backup', failed: 'Failed: {reason}',
      progress: '{phase} ({done}/{total})', current: 'Current: {path}',
      deletingWorkspace: 'Deleting workspace…', repairing: 'Asking AI to repair…',
      notice: 'Notice', readOnlyHint: 'Only paths, sizes and times are shown; conversation content is never read.',
      menuDeleteSession: 'Delete conversation…', deleteDialogDesc: 'Scan what this conversation created, confirm, then delete. Files move to trash first.',
      deleteDialogWarn: 'The conversation is stopped and removed from the list; its records, attachments and scheduled tasks are cleaned up too.',
      childSession: 'sub-conversation',
      childrenCount: '{count} sub-conversations',
      childOf: 'belongs to "{title}"',
      orphanChildren: 'Orphan sub-conversations (parent is gone)',
      orphanChildHint: 'parent is gone',
      childSessionHint: 'This is a subagent conversation that follows "{title}"; it disappears when the main conversation is deleted or rolled back.',
      childSessionOrphanHint: 'This is a subagent conversation, but its main conversation is no longer listed.',
      cascadeChildrenSection: 'Sub-conversations following this one',
      cascadeWillDelete: 'This also deletes {count} sub-conversations: {titles}',
      cascadeWillDeleteShort: 'This also deletes {count} sub-conversations that follow it.',
      cascadeDeleted: 'Also deleted {count} sub-conversations',
      cascadeFailed: 'Failed to delete {count} sub-conversations',
      scanningSession: 'Scanning what this conversation created…', recordsCount: '{count} record folders',
      filesCount: '{count} files', noFiles: 'No files found to clean up',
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
      restorePreviewTitle: 'Restore preview',
      restorePreviewLoading: 'Checking what this rollback will do…',
      restorePreviewWillRestore: '{count} files will be put back or reverted',
      restorePreviewNothingToRestore: 'The working directory already matches the snapshot; no file needs restoring.',
      restorePreviewExecute: 'Restore',
      restoreWillDeleteConversation: 'The conversation this snapshot belongs to ("{title}") will be deleted.',
      createdHeader: 'Files created after the snapshot',
      createdNone: 'No file created by this conversation was found; nothing is deleted by default.',
      createdSummary: 'This conversation (including sub-conversations) created {count} files after the snapshot, about {size} in total. All are kept by default.',
      createdDeleteSummary: 'If you tick the option, these {count} files (about {size}) move to the trash and can be restored as a batch.',
      createdTopDirs: 'Mostly from: {list}',
      createdRootDir: 'workspace root',
      createdSampleHint: 'First {count} (relative to the working directory):',
      createdOlderKept: 'Another {count} tracked files are older than the snapshot and are not touched.',
      createdProtected: '{count} paths inside installed plugin directories were skipped (not rolled back, not deleted).',
      createdUntracked: 'About {count} other files in the workspace are unrelated to this conversation and will not be touched.',
      createdDeleteOption: 'Also delete these created files (move to trash, restorable)',
      createdDeleteConfirm: 'Move these {count} created files (about {size}) to the trash? You can restore them as a batch from the trash.',
      createdLimitTitle: 'Over the one-time deletion cap',
      createdLimitBody: 'This would delete {count} files (about {size}), over the cap ({maxCount} files / {maxSize}). Deletion is blocked; restore without deleting, or raise the cap / clean up manually first.',
      createdFallbackWarn: 'This conversation has no usable write records, so created files are inferred from modification time. Check the list carefully.',
      linesCreatedKept: '{count} files created after the snapshot were kept (not deleted)',
      linesProtectedSkipped: 'Skipped {count} paths inside installed plugin directories',
      trashNameRestoreBatch: '{count} files moved by a restore ({size})',
      trashNameDeleteBatch: '{count} files created by the conversation ({size})',
      trashTruncated: '{count} more items not shown (newest {shown} only)',
      protectedSkipped: '{count} files inside installed plugin directories were skipped',
      settingsRestoreMaxDelete: 'Max files a rollback may delete',
      hintRestoreMaxDelete: 'How many created files one rollback may delete. Above it the rollback refuses and asks you to raise the cap or clean up; keeps the host responsive. Default 300.',
      settingsRestoreMaxDeleteBytes: 'Max total size a rollback may delete (MB)',
      hintRestoreMaxDeleteBytes: 'Upper bound for the total bytes a single rollback deletes. Default 500 MB.',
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
@media (prefers-reduced-motion: reduce){.dcs-barFill{transition:none}}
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

    // While any modal/progress overlay is open, background polling pauses so
    // the settings page never competes with a running restore for the host.
    let modalDepth = 0
    function pushModal() { modalDepth += 1 }
    function popModal() { modalDepth = Math.max(0, modalDepth - 1) }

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
        try {
          at = Number(JSON.parse(raw)?.at ?? 0)
        } catch {
          at = Number(raw) || 0
        }
        if (Number.isFinite(at) && at > 0 && Date.now() - at < 60_000) toast(T.restoredReloaded, 'ok')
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

    /** Progress overlay that polls /jobs until no job is running. */
    function openProgress(title) {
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
      pushModal()
      let closed = false
      const timer = setInterval(async () => {
        try {
          const result = await api('/jobs')
          const running = (result.jobs || []).filter(job => job.status === 'running')
          if (closed) return
          if (running.length === 0) {
            line.textContent = T.done
            fill.style.width = '100%'
            return
          }
          const job = running[0]
          const total = job.total > 0 ? job.total : 0
          const percent = total > 0 ? Math.min(100, Math.round((job.done / total) * 100)) : 30
          fill.style.width = `${percent}%`
          line.textContent = format(T.progress, { phase: job.phase || '', done: job.done, total })
          current.textContent = job.current ? format(T.current, { path: job.current }) : ''
        } catch {
          /* host busy or reloading */
        }
      }, 700)
      const close = () => {
        if (closed) return
        closed = true
        clearInterval(timer)
        overlay.remove()
        popModal()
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
        pushModal()
        const finish = (value) => {
          overlay.remove()
          popModal()
          resolve(value)
        }
        cancel.onclick = () => finish(false)
        ok.onclick = () => finish(true)
        overlay.onclick = (event) => { if (event.target === overlay) finish(false) }
      })
    }

    /**
     * Rollback preview dialog: shows what a restore would do, keeps created
     * files unless the user ticks the explicit option (and confirms again),
     * and returns the choice. Nothing is changed while this dialog is open.
     *
     * @param {object} preview `preview` from POST /snapshot/preview
     * @param {object} options { conversationName, children, deleteSession }
     * @returns {Promise<{deleteCreated:boolean}|null>} null when cancelled
     */
    function openRestorePreviewDialog(preview, options = {}) {
      const created = preview?.created ?? {}
      const limits = created?.limits ?? {}
      const children = Array.isArray(options.children) ? options.children : []
      return new Promise((resolve) => {
        ensureStyle()
        const overlay = document.createElement('div')
        overlay.className = 'dcs-overlay'
        overlay.setAttribute('role', 'dialog')
        overlay.setAttribute('aria-modal', 'true')
        const card = document.createElement('div')
        card.className = 'dcs-card'
        card.style.width = 'min(680px, 94vw)'
        const heading = document.createElement('h3')
        heading.textContent = T.restorePreviewTitle
        const sub = document.createElement('div')
        sub.className = 'dcs-muted'
        sub.textContent = typeof options.conversationName === 'string' ? options.conversationName : ''

        const lines = document.createElement('div')
        lines.className = 'dcs-panel'
        const addLine = (text, className) => {
          if (typeof text !== 'string' || text === '') return
          const item = document.createElement('div')
          item.className = className ?? 'dcs-muted'
          item.textContent = text
          lines.appendChild(item)
        }
        const restoreCount = Number(preview?.restoreCount ?? 0) || 0
        addLine(restoreCount > 0
          ? format(T.restorePreviewWillRestore, { count: restoreCount })
          : T.restorePreviewNothingToRestore)
        if (options.deleteSession !== false && typeof options.conversationName === 'string'
          && options.conversationName !== '') {
          addLine(format(T.restoreWillDeleteConversation, { title: options.conversationName }))
        }
        if (children.length > 0) addLine(cascadeLine(children))
        card.append(heading, sub, lines)

        let deleteBox = null
        const section = document.createElement('div')
        section.className = 'dcs-panel'
        const header = document.createElement('strong')
        header.textContent = T.createdHeader
        section.appendChild(header)
        if ((Number(created.count) || 0) <= 0) {
          const none = document.createElement('div')
          none.className = 'dcs-muted'
          none.textContent = T.createdNone
          section.appendChild(none)
        } else {
          const sum = document.createElement('div')
          sum.className = 'dcs-muted'
          sum.textContent = format(T.createdSummary, { count: created.count, size: fmtBytes(created.bytes ?? 0) })
          section.appendChild(sum)
          const deleteLine = document.createElement('div')
          deleteLine.className = 'dcs-hint'
          deleteLine.textContent = format(T.createdDeleteSummary, {
            count: created.count,
            size: fmtBytes(created.bytes ?? 0),
          })
          section.appendChild(deleteLine)
          const dirsText = (Array.isArray(created.topDirs) ? created.topDirs : [])
            .slice(0, 5)
            .map(row => `${row.name === '.' ? T.createdRootDir : `${row.name}/`}（${row.count}）`)
            .join('、')
          if (dirsText !== '') {
            const dirs = document.createElement('div')
            dirs.className = 'dcs-hint'
            dirs.textContent = format(T.createdTopDirs, { list: dirsText })
            section.appendChild(dirs)
          }
          const hint = (text) => {
            if (typeof text !== 'string' || text === '') return
            const item = document.createElement('div')
            item.className = 'dcs-hint'
            item.textContent = text
            section.appendChild(item)
          }
          if ((created.retainedOlder ?? 0) > 0) hint(format(T.createdOlderKept, { count: created.retainedOlder }))
          if ((created.protected ?? 0) > 0) hint(format(T.createdProtected, { count: created.protected }))
          if ((created.untracked ?? 0) > 0) hint(format(T.createdUntracked, { count: created.untracked }))
          if (created.mode === 'time-window') {
            const warn = document.createElement('div')
            warn.className = 'dcs-warn'
            warn.textContent = T.createdFallbackWarn
            section.appendChild(warn)
          }
          const sample = Array.isArray(created.sample) ? created.sample : []
          if (sample.length > 0) {
            hint(format(T.createdSampleHint, { count: sample.length }))
            const list = document.createElement('div')
            list.className = 'dcs-list'
            for (const rel of sample) {
              const row = document.createElement('div')
              row.className = 'dcs-mono'
              row.textContent = rel
              list.appendChild(row)
            }
            section.appendChild(list)
          }
          const option = document.createElement('label')
          option.className = 'dcs-check'
          const box = document.createElement('input')
          box.type = 'checkbox'
          box.checked = false
          const text = document.createElement('span')
          text.textContent = T.createdDeleteOption
          option.append(box, text)
          section.appendChild(option)
          deleteBox = box
          if (limits.exceeds === true) {
            box.disabled = true
            const limitTitle = document.createElement('div')
            limitTitle.className = 'dcs-danger'
            limitTitle.textContent = T.createdLimitTitle
            const limitBody = document.createElement('div')
            limitBody.className = 'dcs-warn'
            limitBody.textContent = format(T.createdLimitBody, {
              count: created.count,
              size: fmtBytes(created.bytes ?? 0),
              maxCount: limits.maxFiles ?? 0,
              maxSize: fmtBytes(limits.maxBytes ?? 0),
            })
            section.append(limitTitle, limitBody)
          }
        }
        card.appendChild(section)

        const actions = document.createElement('div')
        actions.className = 'dcs-cardActions'
        const cancel = document.createElement('button')
        cancel.className = 'dcs-btn'
        cancel.textContent = T.cancel
        const ok = document.createElement('button')
        ok.className = 'dcs-btn dcs-btnPrimary'
        ok.textContent = T.restorePreviewExecute
        actions.append(cancel, ok)
        card.appendChild(actions)
        overlay.appendChild(card)
        document.body.appendChild(overlay)
        pushModal()
        const finish = (value) => {
          window.removeEventListener('keydown', onKey, true)
          overlay.remove()
          popModal()
          resolve(value)
        }
        const onKey = (event) => { if (event.key === 'Escape') finish(null) }
        window.addEventListener('keydown', onKey, true)
        cancel.onclick = () => finish(null)
        overlay.onclick = (event) => { if (event.target === overlay) finish(null) }
        ok.onclick = async () => {
          if (deleteBox !== null && deleteBox.checked === true && limits.exceeds !== true) {
            const confirmed = await confirmDialog(T.confirm, format(T.createdDeleteConfirm, {
              count: created.count,
              size: fmtBytes(created.bytes ?? 0),
            }), T.confirm)
            if (confirmed !== true) return
            finish({ deleteCreated: true })
            return
          }
          finish({ deleteCreated: false })
        }
      })
    }

    /**
     * Fetch the preview for one snapshot and let the user confirm the rollback.
     * Returns null when the user cancels.
     */
    async function previewRollback(snapshotId, options = {}) {
      const progress = openProgress(T.restorePreviewLoading)
      let preview = null
      try {
        const response = await api('/snapshot/preview', { snapshotId })
        preview = response.preview ?? null
      } catch (error) {
        progress.close()
        showFailure(error)
        return null
      }
      progress.close()
      if (preview === null) {
        showFailure(new Error(T.failedTitle))
        return null
      }
      return openRestorePreviewDialog(preview, options)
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
      pushModal()
      const finish = () => {
        window.removeEventListener('keydown', onKey, true)
        overlay.remove()
        popModal()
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

    function restoredLines(result) {
      const counts = result?.counts ?? result?.restore ?? {}
      const lines = [format(T.linesRestored, {
        restored: counts.restored ?? 0,
        deleted: counts.deleted ?? 0,
      })]
      if (result?.verified !== undefined) {
        lines.push(format(T.linesVerify, {
          status: result.verified === true ? T.verifiedOk : T.verifiedBad,
          count: counts.mismatched ?? 0,
        }))
      } else if ((counts.mismatched ?? 0) > 0) {
        lines.push(format(T.linesMismatch, { count: counts.mismatched }))
      }
      if ((counts.errors ?? 0) > 0) lines.push(format(T.linesErrors, { count: counts.errors }))
      const created = result?.created
      if (created !== null && created !== undefined && (Number(created.count) || 0) > 0 && (counts.deleted ?? 0) === 0) {
        lines.push(format(T.linesCreatedKept, { count: created.count }))
      }
      if ((counts.protected ?? 0) > 0) lines.push(format(T.linesProtectedSkipped, { count: counts.protected }))
      const cascadeCount = result?.cascade?.count ?? counts.children ?? 0
      if (cascadeCount > 0) lines.push(format(T.cascadeDeleted, { count: cascadeCount }))
      if ((result?.cascade?.errors ?? 0) > 0) lines.push(format(T.cascadeFailed, { count: result.cascade.errors }))
      return lines
    }

    /** Find the newest undoable snapshot of a workspace and its subagent count. */
    async function undoPreview(workspacePath) {
      try {
        const state = await api('/state')
        const key = normalizePathKey(workspacePath)
        const snapshot = (state.snapshots || []).find(item =>
          !item.undoneAt && (key === '' || normalizePathKey(item.workspacePath) === key))
        if (snapshot === undefined) return { loaded: true, snapshot: null, children: [], title: '' }
        const tree = sessionTree(state.sessions)
        const ids = tree.descendants(snapshot.sessionId)
        const own = (state.sessions || []).find(row => row.id === snapshot.sessionId)
        const title = typeof own?.title === 'string' && own.title !== '' && own.title !== snapshot.sessionId
          ? own.title
          : (typeof snapshot.title === 'string' ? snapshot.title : '')
        return {
          loaded: true,
          snapshot,
          children: ids.map(row => ({ id: row.id, title: row.title })),
          title,
        }
      } catch {
        return { loaded: false, snapshot: null, children: [], title: '' }
      }
    }

    async function undoByWorkspace(workspacePath) {
      const preview = await undoPreview(workspacePath)
      if (preview.loaded && preview.snapshot === null) {
        showResultDialog('info', T.notice, [T.noSnapshot])
        return
      }
      if (preview.snapshot === null || preview.snapshot === undefined) {
        showFailure(new Error(T.noSnapshot))
        return
      }
      // Same preview-first flow as the snapshots tab: no file is deleted
      // unless the user explicitly ticks the option.
      const choice = await previewRollback(preview.snapshot.id, {
        conversationName: preview.title,
        children: preview.children,
        deleteSession: true,
      })
      if (choice === null) return
      const progress = openProgress(T.menuUndo)
      try {
        const result = await api('/undo', {
          snapshotId: preview.snapshot.id,
          confirmed: true,
          deleteCreated: choice.deleteCreated === true,
        })
        showResultDialog('success', T.okUndone, restoredLines(result))
      } catch (error) {
        showFailure(error)
      } finally {
        progress.close()
        try { window.dispatchEvent(new CustomEvent('conversation-snapshot:refresh')) } catch { }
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
        const tree = sessionTree(state.sessions)
        const children = tree.descendants(snapshot.sessionId).map(row => ({ id: row.id, title: row.title }))
        const own = (state.sessions || []).find(row => row.id === snapshot.sessionId)
        const conversationName = typeof own?.title === 'string' && own.title !== '' && own.title !== snapshot.sessionId
          ? own.title
          : (typeof snapshot.title === 'string' ? snapshot.title : '')
        const choice = await previewRollback(snapshot.id, {
          conversationName,
          children,
          deleteSession: true,
        })
        if (choice === null) return
        const progress = openProgress(T.menuUndo)
        try {
          const result = await api('/undo', {
            snapshotId: snapshot.id,
            confirmed: true,
            deleteCreated: choice.deleteCreated === true,
          })
          showResultDialog('success', T.okUndone, restoredLines(result))
        } finally {
          progress.close()
          try { window.dispatchEvent(new CustomEvent('conversation-snapshot:refresh')) } catch { }
        }
      } catch (error) {
        showFailure(error)
      }
    }

    function openWorkspaceDeleteDialog(target) {
      ensureStyle()
      const overlay = document.createElement('div')
      overlay.className = 'dcs-overlay'
      const card = document.createElement('div')
      card.className = 'dcs-card'
      const heading = document.createElement('h3')
      heading.textContent = T.riskTitle
      const sub = document.createElement('div')
      sub.className = 'dcs-muted'
      sub.textContent = target?.displayTitle ?? target?.path ?? ''
      const warn = document.createElement('div')
      warn.className = 'dcs-warn'
      warn.textContent = T.riskBody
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
      card.append(heading, sub, warn, disclaimer, ack.row, fold.row, snaps.row, rollback.row, actions)
      overlay.appendChild(card)
      document.body.appendChild(overlay)
      cancel.onclick = () => overlay.remove()
      overlay.onclick = (event) => { if (event.target === overlay) overlay.remove() }
      ok.onclick = async () => {
        overlay.remove()
        const progress = openProgress(T.deletingWorkspace)
        try {
          const result = await api('/workspace/delete', {
            workspaceId: target?.workspaceId,
            ack: true,
            removeFolder: fold.box.checked === true,
            deleteSnapshots: snaps.box.checked === true,
            rollbackFirst: rollback.box.checked === true,
          })
          const failed = result.report?.errors?.length ?? 0
          const handled = result.report?.sessions?.length ?? 0
          showResultDialog(
            failed === 0 ? 'success' : 'error',
            failed === 0 ? T.okWorkspaceDeleted : T.failedTitle,
            [format(T.linesWorkspace, { sessions: handled, errors: failed })])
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
        const progress = openProgress(T.tabDelete)
        try {
          const response = await api('/delete/execute', {
            sessionId,
            confirmed: true,
            files: [...selection],
            attachments: attachments.box.checked,
            schedules: schedules.box.checked,
          })
          const result = response.result ?? {}
          const residue = result.residue ?? null
          const lines = [format(T.deleteSummary, { removed: result.counts?.removed ?? 0 })]
          if ((result.counts?.protected ?? 0) > 0) lines.push(format(T.protectedSkipped, { count: result.counts.protected }))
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

    function useJobs(paused) {
      const [jobs, setJobs] = React.useState([])
      React.useEffect(() => {
        let alive = true
        const tick = async () => {
          // Pause while a dialog/progress overlay is open or an action runs.
          if (paused === true || modalDepth > 0) return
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
      }, [paused])
      return jobs
    }

    /**
     * Cheap fingerprint of the settings-page payload. When it does not change,
     * a poll tick keeps the previous state object and React skips the render -
     * a huge trash no longer makes the page re-render on every tick.
     */
    function stateFingerprint(state) {
      if (state === null || typeof state !== 'object') return ''
      const trash = Array.isArray(state.trash) ? state.trash : []
      const trashMeta = state.trashMeta ?? {}
      const snapshots = Array.isArray(state.snapshots) ? state.snapshots : []
      const sessions = Array.isArray(state.sessions) ? state.sessions : []
      const snapshotSignature = snapshots
        .map(row => `${row.id}:${row.restoredAt ?? ''}:${row.undoneAt ?? ''}:${row.status ?? ''}`)
        .join(',')
      return [
        Number(trashMeta.total ?? trash.length) || 0,
        trash[0]?.id ?? '',
        snapshots.length,
        snapshotSignature,
        sessions.length,
        Array.isArray(state.cascadeLog) ? state.cascadeLog.length : 0,
        JSON.stringify(state.settings ?? {}),
      ].join('|')
    }

    function SettingsPage() {
      const [tab, setTab] = React.useState('snapshots')
      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const jobs = useJobs(busy)
      const running = jobs.find(job => job.status === 'running')

      const refresh = React.useCallback(async () => {
        try {
          const next = await api('/state')
          setState((current) => (current !== null
            && stateFingerprint(current) === stateFingerprint(next) ? current : next))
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

      const action = async (fn, title, done) => {
        setBusy(true)
        const progress = title === undefined ? null : openProgress(title)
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
                  h('div', { className: 'dcs-mono dcs-muted' }, row.workspacePath)),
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
                      const children = tree.descendants(row.sessionId).map(child => ({ id: child.id, title: child.title }))
                      // Preview first: the rollback never deletes files unless the
                      // user ticks the explicit option and confirms a second time.
                      const choice = await previewRollback(row.id, {
                        conversationName: conversationName(row),
                        children,
                        deleteSession: true,
                      })
                      if (choice === null) return
                      await action(() => api('/snapshot/restore', {
                        snapshotId: row.id,
                        confirmed: true,
                        deleteCreated: choice.deleteCreated === true,
                        deleteSession: true,
                      }), T.restore, (response) => ({
                        title: T.okSnapshotRestored,
                        lines: [
                          ...restoredLines(response),
                          response.sessionDeleted === true ? T.conversationDeleted : '',
                          T.linesSnapshotKept,
                        ].filter(line => line !== ''),
                      }))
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
        await action(async () => {
          const response = await api('/delete/execute', {
            sessionId, confirmed: true, files: selection, attachments: true, schedules: true,
          })
          setResult(response.result)
          return response.result
        }, T.execute, (result) => ({
          title: T.okDeleted,
          lines: [
            format(T.deleteSummary, { removed: result?.counts?.removed ?? 0 }),
            (result?.counts?.protected ?? 0) > 0 ? format(T.protectedSkipped, { count: result.counts.protected }) : '',
            (result?.cascade?.count ?? 0) > 0 ? format(T.cascadeDeleted, { count: result.cascade.count }) : '',
            (result?.cascade?.errors ?? 0) > 0 ? format(T.cascadeFailed, { count: result.cascade.errors }) : '',
            T.linesTrash,
          ].filter(line => line !== ''),
        }))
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
        (plan.totals?.protected ?? 0) > 0 ? h('div', { className: 'dcs-hint' },
          format(T.protectedSkipped, { count: plan.totals.protected })) : null,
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
      const trashMeta = state.trashMeta ?? {}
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
        if (item.kind === 'restore-created-batch' || item.kind === 'delete-created-batch') {
          const count = Number(item.count) || (Array.isArray(item.items) ? item.items.length : 0)
          const size = fmtBytes(Number(item.bytes) || Number(item.size) || 0)
          return format(item.kind === 'restore-created-batch' ? T.trashNameRestoreBatch : T.trashNameDeleteBatch,
            { count, size })
        }
        if (item.kind === 'workspace-folder') return format(T.trashNameWorkspace, { name: baseName(item.origin) })
        if (item.kind === 'created-file') return format(T.trashNameCreatedFile, { name: baseName(item.origin) })
        if (item.kind === 'attachment') return format(T.trashNameAttachment, { name: baseName(item.origin).slice(0, 12) })
        return item.name ?? item.kind
      }
      const kindRank = (item) => (item.kind === 'session-log' ? 0 : item.kind === 'projcache' ? 1 : 2)
      const orderItems = (list) => [...list].sort((a, b) => kindRank(a) - kindRank(b) || atOf(b) - atOf(a))
      const bytesOf = (item) => Number(item.bytes) || Number(item.size) || 0
      const sizeLabel = (item) => (bytesOf(item) > 0 ? fmtBytes(bytesOf(item)) : '—')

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
          for (const item of ordered) {
            try {
              const response = await api('/trash/restore', { id: item.id })
              const count = Number(response?.restored) || Number(item.count) || (Array.isArray(item.items) ? item.items.length : 1)
              restored += count
              if (item.kind === 'session-log' && item.isSubagent !== true) reload = true
            } catch {
              failed += 1
            }
          }
          return { restored, failed, reload }
        }, undefined, null)
        if (result === undefined) return
        if (result.failed > 0) {
          showFailure(new Error(format(T.trashRestorePartial, { failed: result.failed })))
          return
        }
        if (result.reload === true) {
          try { sessionStorage.setItem(RESTORE_FLAG_KEY, JSON.stringify({ at: Date.now() })) } catch { }
          flashAndReload()
          return
        }
        showResultDialog('success', T.okTrashRestored, [format(T.trashRestoredCount, { count: result.restored })])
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
        item.kind === 'projcache' ? h('div', { className: 'dcs-muted' }, T.trashCacheHint) : null,
        item.kind === 'restore-created-batch' || item.kind === 'delete-created-batch'
          ? h('div', { className: 'dcs-muted' }, T.trashBatchHint) : null),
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

      const totalTrash = Number(trashMeta.total)
      const hiddenCount = Number.isFinite(totalTrash) ? Math.max(0, totalTrash - items.length) : 0
      const truncated = trashMeta.truncated === true || hiddenCount > 0
      const truncatedNode = truncated
        ? h('div', { className: 'dcs-hint' }, format(T.trashTruncated, {
          count: hiddenCount,
          shown: items.length,
        }))
        : null

      return h('div', { className: 'dcs-panel' },
        h('div', { className: 'dcs-desc' }, T.trashDesc),
        auditNode,
        h('div', { className: 'dcs-row' },
          h('strong', null, T.tabTrash),
          h('button', {
            className: 'dcs-btn', disabled: busy || (groups.length === 0 && hiddenCount === 0),
            onClick: async () => {
              if (!window.confirm(T.clearTrashConfirm)) return
              await action(() => api('/trash/purge', {}), undefined, { title: T.okTrashCleared })
            },
          }, T.clearTrash)),
        truncatedNode,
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
              h('td', null, backup.name, h('div', { className: 'dcs-mono dcs-muted' }, backup.id)),
              h('td', null, fmtTime(backup.createdAt)),
              h('td', null, backup.files ?? 0),
              h('td', null, fmtBytes(backup.bytesRaw ?? 0)),
              h('td', null, h('div', { className: 'dcs-row' },
                h('button', {
                  className: 'dcs-btn dcs-btnDanger', disabled: busy,
                  onClick: async () => {
                    if (!window.confirm(T.backupConfirm)) return
                    await action(() => api('/backup/restore', { backupId: backup.id, confirmed: true }),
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
        numberField('restoreMaxDelete', T.settingsRestoreMaxDelete, undefined, T.hintRestoreMaxDelete),
        numberField('restoreMaxDeleteBytes', T.settingsRestoreMaxDeleteBytes, 1024 * 1024, T.hintRestoreMaxDeleteBytes),
        checkField('autoDeleteSnapshotAfterRestore', T.settingsAutoDelete, T.hintAutoDelete),
        checkField('aiSuggest', T.settingsAiSuggest, T.hintAiSuggest),
        checkField('aiRepair', T.settingsAiRepair, T.hintAiRepair),
        checkField('hideTitles', T.settingsHideTitles, T.hintHideTitles),
        checkField('timeWindowScan', T.settingsTimeWindow, T.hintTimeWindow),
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
          run: () => { void undoByWorkspace(target?.path ?? '') },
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

    return { name: NS, inject: ['slots', 'contextMenus', 'shortcuts'], apply }
  },
})
