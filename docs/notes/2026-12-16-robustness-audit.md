# 2026-12-16 中断/崩溃鲁棒性审计

## 问题

- 审计对象：`b27c3c7`（4.26.0），工作区 `/home/ysltr/builds/GithubStarManager`。
- 审计范围：所有「进行中」的用户可见操作与后台操作，以及它们的显式取消、关窗/刷新、浏览器强制终止、进程崩溃/断电路径。
- 审计方法：四路只读代码审计（同步 / 写路径 / 存储与导入导出 / UI 与生命周期）交叉核对，并加逐写入点崩溃快照探针（内存 GM 桩，`GM_getValue` / `GM_setValue` 做深拷贝，每次 `GM_setValue` 后记录整库状态）。
- 约束：审计期间不改源码；报告只读，写入的只有这份文档本身。
- 目标：找出「中间状态会不会丢本地权威数据、失败会不会静默、恢复/清理是否依赖不可靠假设」，并给出按包组织的修复建议。触发与后续落地见 [2026-12-22 中断/崩溃鲁棒性加固](2026-12-22-robustness-hardening.md)。

## 分析

### 先确认做对的部分

- 全量同步的**网络阶段**（扫描、嫌疑核对）在任何本地写入之前完成；分页/解析/限流失败整轮放弃，不会留半张表（`src/fullSync.ts:717-727`）。
- 所有**写星标**操作都是「先远端成功，再本地提交」，未发现本地先改、远端后改的顺序（`src/ui/cards.ts:191-201`、`src/restore.ts:62-68`、`src/tombstoneCheck.ts:157-166`）。
- unstar 方向是**先备份（pending）再清缓存/活区**，单次执行内标签与备注至少有备份副本（`src/storage/pendingDelete.ts:136-153`）。
- 恢复/检查都有「写前再确认」或冲突预检；队列有按 key 去重、串行、身份校验（`src/mutationQueue.ts`）。
- 编辑会话期间的重绘挂起、teardown 时的草稿提交、按压收尾已按 [挂起重绘](2026-10-22-defer-rerender-while-editing.md) 与 [编辑器收尾](2026-10-27-inline-edit-teardown.md) 落地。
- 明确未发现的风险点：网络/分页/解析/限流失败不落盘；写操作没有「本地先改、远端后改」；排队期撤销不发请求；单标签页内 unstar 方向备份先于清空；`markRepoTombstone` 幂等、单键；`clearRepoTombstone` 单键；外部取关/新增/元数据写入逐条幂等；标签/备注编辑一次只写一个键；teardown 会 cancel 挂起重绘并 commit 编辑器；旧窗口回调只写各自的游离节点；窄视口/他人页迟到重绘被门挡住；PAT 不写 localStorage；导出不改业务数据。

### 持久化边界

会落盘的状态：

| 存储键 | 内容 | 归属分区 | 写入方 |
|---|---|---|---|
| `stars_repo_cache` | 仓库元数据 + `tombstone` | 不分区（全局） | 全量同步、墓碑标记/清除、卡片星标提交、导入（仅墓碑段） |
| `stars_full_sync_meta` | 逐页 ETag、tailEtag、lastFullSyncAt、count、accountId | 不分区 | 仅全量同步 |
| `stars_pending_delete_<id>` | 24h 宽限期备份（元数据 + `_tags` / `_note` / `unstarredAt`） | 按归属 id | unstar 提交、同步外部取关、导入、恢复、草稿合并、清理 |
| `stars_tags_<id>` / `stars_notes_<id>` | 本地权威标签/备注 | 按归属 id | 编辑器、unstar 清空、恢复还原、导入、星标提交 |
| `stars_account_identity` | token 指纹 → `{id,login}` | 全局（按指纹） | 保存 token 时 |
| `github_pat` | PAT（不镜像到 localStorage） | 全局 | 保存/清除 token |
| `stars_account_banner_dismissed` / `stars_hide_lists` / `stars_lang_colors` | 页面级偏好/缓存 | 全局 | 各自 UI |

每次 `gmSet` 实际是两次写：先 `GM_setValue`，再 localStorage 镜像（`src/gm.ts:94-104`）。单键整值替换是否原子、返回时是否已刷盘，代码都没有验证；审计只把「单次 `gmSet` 完成」当作持久化边界，并列出跨键中间状态。

八个共性事实：

1. **没有任何跨键事务、WAL、版本号或锁**。一次 unstar 提交写 4 个键（pending、cache、tags、notes），一次恢复也写 4 个键；任意两次 `gmSet` 之间都可能被崩溃/强制终止切开。
2. **唯一自动对账是全量同步**，且需要 PAT（`src/fullSync.ts:667-678`），自动探测也先检查 PAT（`:1042-1049`）。没有 Token 就没有自动收敛，而写星标本身可在无 Token 时经网页会话完成（`src/starWrites.ts:293`）。
3. 同步只在两个 `await` 之间读网络（`scanStarred`、`collectStarredChecks`）；之后的 A/B/C 提交段与 meta 写入中间没有 `await`。正常关页/刷新通常不会插进两条写之间；崩溃、断电、渲染进程被杀、整页无响应后强制结束可以。全仓没有 `beforeunload` / `pagehide` / `unload` 收尾。
4. **队列是纯内存**：`queue` / `live` / `active` / `completedKeys` / `lastStartAt` 都是模块级（`src/mutationQueue.ts:48-55`）。刷新/关页/崩溃后，排队项、在途项、勾选集、批量进度全部消失，没有「上次未完成」标记。
5. **整表读-改-写**：`saveTags`、`saveNote`、`savePendingDelete`、`saveRepoCache` 都是「读整个 map → 改一条 → 写回整个 map」。单标签页内因为都在同一个同步任务里而安全，跨标签页没有互斥。
6. 同步的 cache 与 meta 是两个独立键：cache 在提交段写（`src/fullSync.ts:811`），meta 在其后、通知/重绘之后才写（`:846`）。单标签页只会出现「cache 新、meta 旧」，下次同步会因远端变化返回 200 重新收敛；跨标签页交错可能产生「meta 新、cache 旧」。
7. `gmGet` 不是纯读：当 GM 值与默认值相等且 localStorage 有值时，它会迁移写回 GM（`src/gm.ts:62-85`），而迁移判据有缺陷。
8. **失败静默**：`GM_setValue` 异常、localStorage 配额/异常、`getStorageUserId()` 为空导致 `saveTags` / `saveNote` / `savePendingDelete` no-op，都只 `console.*`；调用方拿不到失败，UI 仍可能报「导入完成」「Token 已保存」（`src/gm.ts:45-60,94-104`、`src/storage/tags.ts:71-79`、`src/storage/notes.ts:21-28`）。

三条当时没有统一收口的状态不变式：

- **cache 与 pending 不应并存**（`src/cardState.ts:157-158` 的注释即此假设）。实际可由这些路径产生：恢复到一半崩溃、同步外部取关在「备份已写/缓存未删」间崩溃、4.23.0 墓碑导入只查 cache 不查 pending、多标签页交错。
- **cache 存在时，活区标签/备注应等于 pending 里的备份**（或已是更新值）；恢复到一半会打破它。
- **pending 存在的仓库，活区应为空**；unstar 到一半会打破它，且 `cleanupExpiredUnstarred` 只删 pending、不清活区。

### 逐操作关键中断点

#### 全量同步

入口：TM 菜单、标题行 Sync 按钮、Token 保存 handler、导入前无缓存时的预同步（`src/fullSync.ts:660-871`）。

| 阶段 | await | 写盘 |
|---|---|---|
| 读 meta、条件/无条件扫描、ETag/切片（`scanStarred`，`:454-585`） | 是 | 无 |
| 全 304 早退（`:695-709`） | 否 | 只写 meta（刷新 `lastFullSyncAt`） |
| 嫌疑仓库逐条核对（`collectStarredChecks`，`:724-727`） | 是 | 无 |
| A 段：墓碑标记 / 外部取关（`:729-755`） | 否 | 逐条：cache tombstone 或（pending → cache → tags → notes） |
| B 段：恢复 / 新增（`:758-773`） | 否 | 逐条：pending → cache → tags → note → 删 pending（恢复）；或 cache（新增） |
| C 段：交集刷新、清墓碑（`:776-811`） | 否 | 一次整表 `saveRepoCache` |
| 收尾：通知、重绘、meta（`:827-846`） | 否 | 仅 meta |

关键残留：

- 扫描/核对 `await` 中被关页/断网/限流/401 ⇒ 无本地写入；下次桌面 + PAT 进页 2s 后自动重跑，否则手动，没有「上次同步失败/中断」记录。
- A 段 `confirmExternalUnstar` 在 cache 已删、活区未清之间崩溃 ⇒ pending 有备份、cache 已无该条、活区仍有孤儿（R6）。
- A 段在 pending 已写、cache 未删之间崩溃 ⇒ pending + cache + 活区并存；下次同步若远端无星，普通条目会被 `confirmExternalUnstar` 清 cache/活区、保留备份，墓碑条目却被 suspects 排除，可能长期与 pending 并存（R19）。
- B 段恢复到一半（最危险）⇒ cache 已写、tags/note 未写、pending 仍在；B 段因 `cacheBefore` 已有该仓库跳过（`:762`），C 段不读 pending（`:776-802`），24h 清理删备份 → 标签/备注永久丢失（R1）。
- C 段保存后、meta 写前崩溃 ⇒ cache 新、meta 旧；通知未弹。极端情况下远端内容回到旧基线 ETag → 304 早退，把已变的 cache 冻结（R5）。
- 收尾通知/重绘抛错 ⇒ 进入 catch、标 failed，但数据已改；catch 日志「未改动任何数据」（`:851-854`）此时不准确。
- 墓碑一旦写入，除非仓库重新出现在星标列表（C 段清墓碑）或手动检查，不会自动重查。

#### 宽限期到期清理

- 调用点只有两处：Stars 页 `ensureStarsSetup()`（每页一次，`src/index.ts:46-55`）与仓库详情页（`:610-614`）。
- 整表读 → 内存删除 `>24h` 条目 → 一次写回（`src/storage/pendingDelete.ts:313-325`）；长开标签页永远不会自动清理（列表/渲染时按当前时间过滤，所以不显示过期条目）。
- 只删 pending：不清活区（R6）；不判断 cache 是否存在（R1 场景下会删掉唯一备份）；与恢复请求存在跨标签页竞态（R5）。
- 清理只在加载时跑，「过期但尚未被清理」的条目仍可被同步 B 段或手动恢复续命，与「24h 后删除」的承诺不完全一致（R28）。

#### 卡片星标按钮

阶段（`src/ui/cards.ts:129-208`）：点击 → 乐观翻转 → 入全局串行队列（key = `repo:<id>` 或 `name:<owner/repo>`，无 `beforeWrite`）→ 排队中再点 = 撤销、执行中点击忽略 → 队列按 ≥1s 起点间隔执行 `setStarState` → 成功后才本地提交 `markRepoStarred` / `markRepoUnstarred` → 视图覆盖 → `syncCardAfterStarChange`；失败回滚外观 + alert，401 上报，无自动重试。

- 请求在途/已发出但响应未回（关页、刷新、网络中断、崩溃）⇒ 远端可能已改、也可能未改，本地未改；下一次成功同步 A/B 段收敛。**无 Token 时永不收敛**（R4）。
- `markRepoUnstarred` 本地提交顺序 pending → 删 cache → 清 tags → 清 notes；任一截断只会「备份与活区并存」，不丢数据，但会留下孤儿活区（R6）或重复 pending。
- `markRepoStarred` 顺序 cache → tags → note → 删 pending；在 tags/note 前崩溃会丢数据（R1）。
- `markRepoUnstarred` 无条件覆盖同 repoId 的既有 pending（`_tags: getTags(repoId)`、`_note: getNote(repoId)`，`:132-146`）。即使没有崩溃，同步或另一标签页已先搬进 pending 并清空活区后，本卡片成功回调再跑一次就会用空值覆盖备份（R2）。
- 墓碑卡 unstar（纯本地，不写远端）崩溃点相同；pending 已写/cache 未删之间崩溃后墓碑条目被 suspects 排除，不会自愈（R19）。

#### 恢复（单条 / 批量 / 通知）

入口：恢复窗口单行「☆ 恢复」、「恢复选中」、变更简报/手动取消通知里的「恢复/撤销」。编排（`src/restore.ts:35-68,89-117`）：逐条入队 → `setStarState(wantStar=true)` → `beforeWrite` 时调 `prepareResolvedRestore` 做冲突预检/提交闭包 → 远端成功 → `commit()`（写 cache、tags、note，删 pending）→ `syncCardAfterStarChange`。

- 排队/解析中关页 ⇒ 队列丢失，pending 仍在，恢复窗口可重做。
- PUT 在途关页/崩溃 ⇒ 本地 pending 仍在、cache 无；24h 内可再点（PUT 幂等）或下次同步 B 段恢复；超过 24h 且无成功同步 ⇒ 清理删备份、永久丢失；无 Token 时永不自愈（R4）。
- 本地提交在 cache 已写、tags/note 未写之间崩溃 ⇒ cache 有、pending 仍有、活区空；无自动路径（R1）。卡片显示 `locked-pending` 只读（`src/cardState.ts:146-148`）；24h 后丢失。期间从恢复窗口再点「恢复」会用备份覆盖活区，若活区已被导入/另一标签页写入新内容则会被旧备份覆盖。
- commit 的 cache、tags、note 已写、pending 删除前崩溃 ⇒ 卡片继续只读最多 24h；数据不丢，但窗口期内无法编辑。
- 批量执行中关页/刷新 ⇒ 已完成条目已提交；当前在途可能远端成功、本地 pending 未提交；后续未执行；不持久化批次进度。
- 批量「取消执行」只置 `cancelToken.cancelled`，当前条继续，即使还在全局队列里等 1s 间隔也不会被撤销（`src/restore.ts:96-101`），与检查批次的「未发出可撤销」不一致（R16）。
- 恢复窗口关闭：批量恢复期间禁用关闭（`src/ui/restoreMenu.ts:670-673`），但通过 TM 菜单重新打开会先 `closeDialog()`，它只 abort 检查、不停止恢复批次（`:40-49,72-73`）；旧批次继续在后台写，新窗口可再起一批（R8）。
- 单行恢复进行中关窗不被 `running` 挡住，继续执行；成功只写已移除的 status 节点（无反馈），失败仍弹 alert。
- 通知里的「恢复」在 24h 后点击不检查 pending 是否仍有效，仍会发 PUT（R17）。

#### 异常仓库手动检查与删除

- 检查语义见 [2026-12-16 异常仓库手动检查](2026-12-16-tombstone-manual-check.md)。取消/关闭/中断：点「取消检查」后 `checkTombstone` 立即返回 `cancelled`，排队中 `cancelQueued()`、已发出的写不回滚但结果丢弃；关页/刷新/崩溃同取消，已恢复条目已清墓碑。
- 单行检查进行中点同行「删除」：已发出的加星无法撤回；`clearRepoTombstone` 因条目已删而为 no-op，但检查仍报 recovered 并 `removeAbnormalRow`；下一次同步会把远端星标重新拉回网格，删除（连同标签/备注）的意图落空（R9）。
- 异常删除：`removeTombstones()`（`src/storage/tombstone.ts:77-89`）逐条 `delete cache[id]`，并对每条调用 `saveTags(id, [])`、`saveNote(id, '')`，**最后才** `saveRepoCache`。在 cache 写回之前崩溃 ⇒ 标签/备注已删、灰卡仍在，需再点一次删除（R12）。

#### 导入

流程（`src/ui/exportImportMenu.ts:116-184`）：选文件/拖入 → 窗口立即关闭 → `FileReader.readAsText` → `JSON.parse` → `validateExportPackage`（整包拒绝）→ `window.confirm` → 本机无完整整表缓存时 `await runFullSync('button')`（失败不阻断）→ `applyImportPackage`（同步逐键写）→ alert + 重绘。

写入顺序（`src/storage/exportImport.ts:439-531`）：墓碑一次 `saveRepoCache`；宽限期每条一次 `savePendingDelete`；主循环每条写一次 tags、一次 notes（均为整表写）。

- 任意中断留部分导入（只墓碑、半仓库、标签新备注旧）；**没有完成标记**，只能重导同一文件，且会覆盖期间的新编辑（R15）。
- 写入失败（GM 抛错/配额/归属 id 为空）时静默跳过或只写镜像，`applyToActive` 仍 `tagsWritten++` / `notesApplied++`，UI 弹「导入完成」（R14）。
- 窗口选文件后不可取消；导入没有互斥；第一次导入在 `await runFullSync` 时第二次可重入，第二次预同步被 `syncing` 静默丢弃（`src/fullSync.ts:661-665`），可能在未确认缓存下直接 apply（R18）。
- `validateExportPackage` 用当时的 `getStorageUserId()` 校验 `user.id`（`src/storage/exportImport.ts:342-346`），确认后的 `await` 期间换 token，后续每次 `saveTags` / `saveNote` / `savePendingDelete` 各自重新解析归属 → 包写进新账号，甚至拆包（R13）。
- 墓碑段只查 `localCache[repoId]`，不查 `stars_pending_delete_<owner>`（`:463-466`）；4.17.0 曾论证「导入不写缓存 ⇒ 风险 22 不可能由导入产生」，4.23.0 的墓碑恢复让这个前提对墓碑段失效，本地已有 pending 的仓库导入带墓碑的包会重建「灰卡 + pending」并存（R11）。
- 预同步被 `syncing` 丢弃时，confirm 里承诺的「先同步一次」实际未发生且无提示（R18）。

#### 导出与 Token

- 导出（`src/gm.ts:191-203` 的 `gmDownloadFile`）没有 `onload` / `onerror`；TM 未开启下载或扩展名不在白名单时不抛错、只走 `onerror`，代码未接，仍打印成功日志（`src/ui/exportImportMenu.ts:43-64`）。`doExport` 无 try/catch，构建/序列化异常会以未捕获异常结束（R29）。导出内容不含 `github_pat`、`stars_full_sync_meta`、pending 键本身。
- Token 唯一写入点 `setTokenVerified`（`src/storage/accountIdentity.ts:145-168`）：trim → `GET /user`（无超时/无 Abort，`:90-124`）→ 成功则先 `rememberTokenIdentity`、再 `gmSet(githubPat, tok)`；401 不保存；网络/5xx/403/429/无 id 仍保存 token（`saved-unverified`），只 `console.warn`。
- 身份缓存已写、token 未写 ⇒ 多一条无害指纹；token 写入失败（GM 抛错被吞）⇒ 仍返回 `saved`，UI 报成功、撤横幅并触发同步，实际仍是旧 token（R14）；身份缓存缺失而 token 写成功 ⇒ 本会话归属回退登录者并冻结，期间写的数据「看起来消失」；清除 token 时 GM 写失败 ⇒ 仍返回 `cleared`；清空后旧 localStorage 镜像可能被 `gmGet` 迁移回灌（R3、安全相关）；保存 token 后的自动同步被 `syncing` 丢弃时配置横幅已撤、无提示（R18）。

#### 标签/备注编辑、分页与生命周期

- 草稿只在内存/DOM；标签删除立即 `saveTags`，标签 Enter 或 blur 提交，备注 blur 提交，Escape 取消；提交是同步单键写，随后 DOM 收尾可延到手势之后（[编辑器收尾](2026-10-27-inline-edit-teardown.md)）。
- 关页/刷新/崩溃/Turbo 同帧键盘导航时，未失焦草稿直接丢失、无持久化、无恢复；[挂起重绘](2026-10-22-defer-rerender-while-editing.md) 已把「跨整页刷新持久化草稿」推迟为另行决定（R20）。
- 写盘失败无反馈：`saveTags` / `saveNote` 返回 void，GM 写失败被吞，编辑器仍关闭并重绘；旧 GM 值非默认时看到旧值（R3/R14）。
- 外部取关时 `syncCardAfterStarChange` 先把草稿并入 pending（`mergeDraftIntoGraceBackup`），再刷只读；取不到 pending 时宁可丢草稿也不写不确定位置。
- 重绘挂起是内存单槽：关页即失，teardown 会 cancel 挂起并 commit 编辑器；Turbo 同帧替换不触发 teardown，挂起槽、按压跟踪、编辑器可能跨帧存活。
- 跨账号切换后 blur 会写到新账号命名空间（R13）。
- 分页输入框是瞬态节点，后台重绘搬移底部分页器时可能失焦并被「摘掉即作废」逻辑丢弃（`src/pagination.ts:192-196`）；只是视图态（R22）。`filterState`、标签筛选条、排序、搜索词不落盘（除 URL 参数）。
- TM 菜单打开的恢复/导入窗口不会被 teardown 移除；已移除窗口的旧回调只写自己的游离节点；`syncCardAfterStarChange` 按 `document` 查当前页的同 ID 卡片，可能重画另一页的卡片，但数据/只读性由当前存储与当前视图重新判定。
- 自动探测同步冷却 `lastProbeAt` 只在内存，每次刷新会重新探测（多一次读取请求，R24）；已开始的同步不绑定视图/世代，切页/Turbo 导航不会取消它。

#### 账号归属与多标签页

- `getStorageUserId()` = token 身份（指纹缓存）→ 登录者 → 空，带会话级 `(指纹, 登录者)` memo（`src/storage/tags.ts:43-58`）。操作开始时未固化 owner：`saveTags` / `saveNote` / `savePendingDelete` 每次调用都重新解析；一次多键提交（unstar/恢复/导入）途中换 token/登录者，可能把备份写到 A、清空写到 B。
- 全量同步只在开头读一次 `tok`（`src/fullSync.ts:667`）；提交用当前归属写 tags/pending，cache 与 meta 不分区；`meta.accountId` 在结束时才取（`:843-846`），可能「cache 是旧账号的、accountId 是新账号的」（该字段目前只写不判）。
- 内联编辑器创建时不固化 owner；导出包 `user.id` 在开头采样、数据后续多次读取，跨标签页切换时可能装错账号。
- 多标签页各自独立模块实例：`syncing`、`lastProbeAt`、队列、完成键去重、`getStorageUserId` memo 都不共享；没有 `storage` 事件、`BroadcastChannel`、`navigator.locks` 或 `GM_addValueChangeListener`。同仓库可由两页各发一次写请求；整表 RMW 的五个热点是 tags、notes、pending、cache、identity；同步的 cache/meta 可交错出「meta 新、cache 旧」，之后 304 早退会冻结旧 cache 并不断刷新 `lastFullSyncAt`，让 48h TTL 兜底失效。

### 问题清单（按严重度）

#### 高

- **R1 · 恢复方向的本地提交顺序不安全，且无自愈**：`markRepoStarred` / `prepareResolvedRestore` 写序为 `cache → tags → note → 删 pending`（`src/storage/pendingDelete.ts:157-181,186-219`）；B 段只在 cache 不存在时触发（`src/fullSync.ts:758-773`），C 段不读 pending（`:776-802`）；24h 清理会删备份（`pendingDelete.ts:313-325`）。崩溃在 cache 已写、tags/note 未写之间 ⇒ 卡片 `locked-pending` 只读，标签/备注只能只读显示备份（或缺失），24h 后永久丢失。探针实证：第 1 次写后 `cache=[r1]、pending={r1:{tags:[t1],note:n1}}、activeTags={}、activeNotes={}`、`restorable=[r1]`，`getOwnPageCardState` 为 `locked-pending`。
- **R2 · `markRepoUnstarred` 无条件覆盖已有 pending**：`_tags` / `_note` 直接赋给 `pending[repoId]`（`pendingDelete.ts:129-146`）。触发：卡片 unstar 在途时同步先判成外部取关并搬进 pending、清空活区，随后卡片成功回调再跑一次；或两个标签页对同一仓库各 unstar 一次。探针实证：pending `{_tags:['t1'],_note:'n1'}`、活区为空，再调 `markRepoUnstarred` → pending 变成 `{_tags:[],_note:''}`，标签/备注永久丢失；无需崩溃即可触发。
- **R3 · localStorage 镜像的默认值歧义 + GM 写失败静默**：`gmGet` 在 GM 值等于默认值 `{}` 且镜像存在时迁移回灌（`src/gm.ts:62-85`）；`gmSet` 的 GM 失败只日志、仍写镜像（`:94-104`），镜像失败也只日志（`:45-60`）。清空成 `{}` 后镜像未更新（断电在两次写之间/镜像写失败）⇒ 下次读取把旧标签/备注/宽限期/偏好/历史 token 复活；反向：GM 写失败且旧值非默认 ⇒ 读永远返回旧 GM，新值只在镜像里、永远不被读回、无迁移纠正。探针实证：GM 存 `{}`、镜像 `{r1:['old']}` → `gmGet` 返回 `{r1:['old']}` 并把 GM 改回旧值。
- **R4 · 无 Token 时没有对账路径**：全量同步与自动探测都要求 PAT（`src/fullSync.ts:667-678,1042-1049`），而写星标可在无 Token 时经网页会话完成（`src/starWrites.ts:293`）。仅靠 Cookie 写星标的用户，写操作与本地提交之间被打断后没有任何自动收敛；恢复方向的 pending 备份 24h 后照常被清理，标签/备注永久丢失。
- **R5 · 多标签页 / 并发**：`syncing` / `lastProbeAt` 在内存（`src/fullSync.ts:77-79`）；cache 与 meta 分开写（`:811` / `:846`）；tags/notes/pending 整表 RMW（`src/storage/tags.ts:67-88`、`notes.ts:14-37`、`pendingDelete.ts:27-41`）；无 `storage` 事件/BroadcastChannel/locks。两页并发同步可能留下「meta 比 cache 新」，之后条件扫描全 304 → 早退、不再比对 cache、每次刷新 `lastFullSyncAt` → 48h TTL 永远不触发 ⇒ 旧 cache 被冻结；清理整表写可覆盖另一页的新 pending，恢复 PUT 在途时另一页清理可删掉唯一备份。

#### 中

- **R6 · 孤儿活区标签/备注永远不会被清理**：unstar（手动或同步外部取关）在 cache 已删、tags/notes 未清之间崩溃，之后 cache 已无该仓库，不再进 suspects；24h 清理只删 pending。探针实证：第 2 次写后崩溃 + 25h 后清理 ⇒ `pending={}`，`activeTags={r1:['t1']}`、`activeNotes={r1:'n1'}` 仍在；下次再 star 该仓库时旧标签/备注会重新出现。
- **R7 · 同步中断后「本轮简报/恢复通知」丢失且不可发现**：外部取关/新增/墓碑计数与逐条恢复通知只在内存（`src/fullSync.ts:626-645,827-846`、`src/restore.ts:133-157`）；无「上次同步中断」标记；已被搬进 pending 的外部取关仍可在恢复窗口看到，墓碑在异常分区。
- **R8 · 通过 TM 菜单重开恢复窗口绕过「恢复批次禁止关闭」**：`closeDialog` 只 abort 检查（`src/ui/restoreMenu.ts:40-49`），重开先关旧（`:72-73`），旧恢复批次继续在后台运行、新窗口可再起一批、旧批次 token 随闭包不可达。
- **R9 · 单行检查不占 `running`，可与删除并发**：删除只判 `running`（`restoreMenu.ts:520-527`），单行检查只禁自己（`:536-542`），批量才置 `running`（`:614`）；检查写已发出时删除 ⇒ 远端被重新加星、本地条目与标签/备注被删，下一次同步又把它当新 star 加回。
- **R10 · 名称键 pending 的自动恢复盲区**：B 段只查 `pending[it.repoId]`（`src/fullSync.ts:758-767`），远端 key 是数字 ID；`src/domRepos.ts:107` 的 DOM 缺 `data-repository-id` 时会退回名称，当前版本也能产生名称键；24h 后备份被删、标签/备注丢失，同时远端仓库会按「新增 star」建条目。
- **R11 · 墓碑导入不检查本地 pending**：墓碑段只查 `localCache[repoId]`（`src/storage/exportImport.ts:463-466`）。本地已有 pending 的仓库导入带墓碑的包 ⇒ 灰卡 + pending 并存；墓碑卡 unstar 用空活区覆盖备份，或 24h 清理删备份。
- **R12 · 墓碑删除先清标签/备注、后删 cache**：`removeTombstones()` 先 `delete cache[id]`，再逐条 `saveTags(id, [])`、`saveNote(id, '')`，最后才 `saveRepoCache`（`src/storage/tombstone.ts:77-89`）。在 cache 写回前崩溃 ⇒ 已处理条目的标签/备注已删、灰卡仍在；删除不可撤销，无法区分「已删一半」与「本来就没有」。
- **R13 · 账号归属在操作中途可变**：`getStorageUserId()` 的 memo 键 = 指纹+登录者（`src/storage/tags.ts:43-58`），`savePendingDelete` 每次调用取归属（`pendingDelete.ts:34-41`）；导入 `await` 窗口、`fullSync.ts:667` / `:843-846`、编辑器提交时才解析归属。后果：跨 `await` 写入落到新账号或空归属；一次多键提交拆到两个账号；进行中的同步用旧 token 拉的数据写全局 cache、`meta.accountId` 记新账号；导出包可能混入两个账号。
- **R14 · 写入失败静默，导入/Token 仍报成功**：`gmSet` 无返回值（`src/gm.ts:94-104`）；`applyToActive` 无条件累加计数（`src/storage/exportImport.ts:380-398`）；UI 成功提示（`src/ui/exportImportMenu.ts:179-181`）；`setTokenVerified` 返回 `saved`/`cleared` 不看写盘结果（`src/storage/accountIdentity.ts:147-157`）。
- **R15 · 导入非事务、无完成标记**：`applyImportPackage` 逐条整表写（`src/storage/exportImport.ts:439-531`）；任意中断留部分导入（只墓碑、半仓库、标签新备注旧）；无法发现已写范围，重导可收敛但会覆盖期间新编辑。
- **R16 · 批量恢复取消不撤销「当前已排队未发出」的条目**：`src/restore.ts:96-101` 只在每条开始前检查 token；`restoreOne` 不接收 token/cancelQueued（`:35-51`）。取消后当前条目若还在队列里等 1s 间隔仍会发出。
- **R17 · 通知里的「恢复」不校验宽限期；单行恢复/通知恢复失败路径无 catch**：`src/restore.ts:35-69` 不检查 `getPendingInGrace`；`src/ui/restoreMenu.ts:451-466` 单行恢复无 `.catch`/overlay 守卫，`:696-718` 批量 `.then` 无 `.catch`。后果：24h 后通知仍可把仓库加星；意外 reject 时 `running` 卡在 true、窗口无法关闭；单行恢复关窗后成功无反馈。

#### 低 / 已知边界

- **R18** 导入可重入；预同步被 `syncing` 静默跳过；两次 apply 顺序不定（`src/ui/exportImportMenu.ts:116-184`、`src/fullSync.ts:661-665`）。
- **R19** 墓碑卡 unstar 在 pending 已写/cache 未删之间崩溃：墓碑仍在 cache，被 suspects 排除（`src/fullSync.ts:720`），不会自愈；pending + 墓碑 + 活区并存，直到手动删除/恢复或 24h 清理。此时若用户从恢复窗口点「删除异常」，`removeTombstones` 会连同活区标签/备注一起删掉，而 pending 备份仍在（成为唯一副本）；若之后没有恢复且 24h 到期被清理，标签/备注丢失。
- **R20** 内联草稿在刷新/关页/崩溃/Turbo 同帧导航时丢失；[挂起重绘](2026-10-22-defer-rerender-while-editing.md) 已把跨刷新持久化草稿列为另行决定。
- **R21** 写入 fetch 无超时（[ID 优先寻址](2026-10-06-id-first-targets.md) 已记录）；挂死时占用串行队列，只能刷新。
- **R22** 分页输入被排除在编辑判据外：后台重绘搬底部分页器时失焦并丢弃提交（`src/pagination.ts:192-196`、`src/inlineEdit.ts:16-18`）；只是视图态。
- **R23** 单键写入的持久化原子性/撕裂没有代码防线；GM 读取无形状校验（平台层假设）。
- **R24** 自动探测冷却只在内存；每次刷新多一次请求；Turbo 导航不取消在途同步。
- **R25** 身份查询 `GET /user` 无超时，单飞 Promise 挂死会冻结本会话的归属求值；换 token 时可能短暂显示旧 verdict。
- **R26** 首次同步 cache 写入后、meta 写入前崩溃：重开显示配置面板（需再同步一次），无数据丢失。
- **R27** 通知动作的 3s 计时不暂停，慢恢复成功后通知已消失、无反馈；`liveNotices` 不清理（`src/restore.ts:120-157`、`src/ui/notifications.ts`）。
- **R28** 过期但未清理的 pending 仍可被恢复/续命（同步 B 段与恢复窗口打开后的旧行不检查过期；清理只在加载时）。与「24h 后删除」承诺不完全一致，属产品规则确认项。
- **R29** 导出结果不可知（`GM_download` 的 `onerror` 未接）、构建/序列化异常未捕获。
- **R30** 导出/同步的 `accountId` 只是「只写不判」；将来若据此告警，必须解决 R13 的捕获问题。

### 补记：新确认的同步缺陷（2026-12-16 整理修复方案时）

`buildLocalSlices`（`src/fullSync.ts:358-378`）对 `Object.entries(cache)` 全量排序切片，没有过滤 `entry.tombstone`；`:528` 在 hybrid 模式用它给 304 页补内容。墓碑按定义不在远端星标列表里，却被当作本地缓存切片混入 `items`；C 段对 `remoteMap` 无条件 `delete entry.tombstone`（`:783`），而 `remoteMap` 包含切片条目 ⇒ 墓碑被清掉、灰卡恢复成正常卡，`total/count` 也可能错位。

触发条件：cache 中已有墓碑（4.22.0 之后常见状态），且某次同步是 hybrid（至少一页 304、至少一页 200）。实测（基于 `tests/api` 夹具的临时用例）：cache 放 150 条远端条目 + 1 条最新 `starredAt` 的墓碑；meta 两页；本次 page1=304、page2=200（仅元数据变化）、tail 200 空。结果 `result.total=150`、`tombstoneStillThere=false`、`id101InCache=true`（A 段救回了被切片漏掉的真实条目）。

### 验证方式与局限

- 四路独立代码审计（同步 / 写路径 / 存储与导入导出 / UI 与生命周期）交叉核对，结论均带 `file:line`。
- 崩溃快照探针（临时脚本，未入库）：把 `tests/exportImport/.build` 的存储模块用内存 GM 桩加载，`GM_getValue` / `GM_setValue` 做深拷贝，记录每次 `GM_setValue` 后的整库快照，用来验证 R1、R2、R6 以及 `removeTombstones` 的半完成状态。
- 未做：真实 GitHub 页面上的时序复现（多标签页交错、真实断网/杀进程）、TM 单键写入的撕裂/刷盘行为、浏览器关闭标签页是否等待当前同步任务；相关结论已标为平台假设/推测。
- 测试缺口：`tests/exportImport/run.cjs` 用内存 Map stub（`tests/exportImport/run.cjs:6-10`），没有故障注入/中断测试；`tests/api` 覆盖队列与写路径，但没有「崩溃在两条 GM 写之间」的断言。

## 方案

### 审计结论

1. **先保证本地权威数据不丢**，再谈持久化加固与体验边界。根本薄弱面是「多键写入的提交顺序 + 没有事务/日志/跨标签页协调 + 恢复只依赖下一次带 Token 的全量同步」。
2. 以下方向只是审计的最小建议，不是最终设计；分组后的实施、未做项与验证见 [2026-12-22 中断/崩溃鲁棒性加固](2026-12-22-robustness-hardening.md)。
3. 不改既有效义：远端权威 / 本地权威、串行队列与不自动重试、ID 优先寻址、墓碑/手动检查均保持；不为这些问题新增用户可见的常规 UI，只增加必要的错误提示/状态文案。

### 最小修复方向

- **数据安全（R1、R2、R6、R12、R19）**：恢复方向调整写序，让活区/缓存先有数据、备份最后删；`markRepoUnstarred` 改成非空才覆盖、保留 `unstarredAt` 的合并写；在加载、同步 C 段与清理处增加「cache + pending 并存」的收敛（远端确认已 star 时把 pending 的标签/备注补回活区，再删 pending；cache 缺失时不得直接删备份；`cache` 墓碑 + `pending` 按同一规则收敛，具体优先级另行确定）；`removeTombstones` 先删 cache 再清标签/备注。审计建议的「只补空」与「取并集」作为合并优先级问题另行确定。
- **失败可见与存储层（R3、R14、R23）**：用哨兵或显式存在性判断 GM 是否缺键，替代「与默认值 JSON 相等」；`gmSet` 返回各通道成功/失败，至少让调用方知道；迁移只在 GM 真正缺键时发生，敏感键禁迁移；导入/Token/编辑器对失败做可见处理；单键写入的原子性属平台假设。
- **清理与无 Token（R4、R10、R28）**：无 Token 时不要按墙钟清理唯一备份；把清理改为「至少成功同步过一次后才允许删除」，并让过期未确认条目可见；名称键 pending 在 B 段按数字 ID 与名称匹配，启动时或提交时归一到数字键；长期可考虑用网页会话做只读对账（成本较高）。
- **同步基线与并发（R5）**：给 cache/meta 加版本号（meta 记录对应 cacheRev），304 早退前校验同源，不同源则强制整表；`lastFullSyncAt` 只在同源时刷新；用 `navigator.locks` 或带过期时间的 GM 租约让「同步提交 + 本地 map 写」跨标签页串行；恢复提交时校验 pending 仍在（或使用发起前快照）；`buildLocalSlices` 必须先过滤 `tombstone`。
- **导入/导出（R11、R15、R18、R29）**：先在内存构造每个键的最终 map，逐键各写一次（把窗口从 O(仓库数) 降到 O(4)）；写导入 marker/摘要并在下次加载提示重导；墓碑段同时检查 pending；模块级导入互斥与预同步等待（或明确中止）；导出接 `onerror` 并整体 try/catch。
- **归属稳定性（R13）**：操作开始时捕获 owner，所有写前复核；`runFullSync` 捕获 token + owner，提交前发现变化则处理；导入在 `await` 后、apply 前复验 `pkg.user.id`；编辑器创建时捕获 owner。
- **UI 竞态（R8、R9、R16、R17、R25、R27）**：批次状态提升到模块级，重开时拒绝/接回/取消；单行检查行级 busy，检查中禁删；`AbortSignal` 进 `restoreOne`，排队期 `cancelQueued`；恢复入口校验宽限期并补 catch/finally；通知动作暂停 3s；身份查询加超时。
- **低优先（R7、R20、R21、R22、R24、R30）**：可持久化同步摘要；`pagehide` 自动提交草稿或 sessionStorage 草稿；写请求加超时；分页输入纳入编辑判据；冷却持久化；`accountId` 在归属捕获修好后才有可信基础。

### 测试与验证建议

- `tests/exportImport` 的内存 Map stub 没有故障注入/中断测试；`tests/api` 覆盖队列与写路径，但没有「崩溃在两条 GM 写之间」的断言。建议至少为 R1、R2、R11 加「按写入点截断」的纯逻辑回归锁。
- 多标签页交错、真实断网/杀进程、TM 单键写入撕裂与刷盘、浏览器关闭标签页是否等待同步任务，均未在本次审计中做端到端复现；相关结论已标为平台假设/推测。

## 状态

- 审计已完成（2026-12-16，只读，未改源码）。
- 修复状态（截至 **4.27.0**，2026-12-22；详细实施与验证见 [2026-12-22 中断/崩溃鲁棒性加固](2026-12-22-robustness-hardening.md)）：

| 问题 | 状态 | 说明 |
|---|---|---|
| R1 | 已修复 | 恢复改为先并集补活区 → 写 cache → 最后删 pending；C 段/清理复用 `reconcilePending()` 收敛。 |
| R2 | 已修复 | `markRepoUnstarred` 合并式写 pending（pending 优先并集、空不覆盖非空、不重置未过期计时）。 |
| R3 | 已修复 | GM 缺键改用哨兵判断；localStorage 镜像改为每键信封 `{__gsmMirror:1, dirty, value}`；GM 读失败不拿 LS 覆盖 GM；敏感键不镜像。 |
| R4 | 部分修复 | 清理改为等一次成功且内容有变化的同步确认后才删，无 Token/全 304 不删、过期项可见；未做网页会话对账。 |
| R5 | 部分修复 | `buildLocalSlices` 排除墓碑、meta 紧贴 cache 写入；跨标签页锁/异步化未做（2026-12-22 方案选择不做），meta/cache 仍可能交错。 |
| R6 | 已修复 | 加载/同步收敛：cache 无 + pending 有 ⇒ pending 权威、活区并入后清空。 |
| R7 | 未做 | 同步简报仍只在内存。 |
| R8 | 已修复 | 恢复批次状态提升到模块级，批次运行中重开窗口被拒绝。 |
| R9 | 已修复 | 单行检查行级 busy，检查中禁删；批量检查不与单行检查并发。 |
| R10 | 部分修复 | B/C 用 `findPendingKey` 支持数字键与名称键，`markRepoStarred` 归一名称键；旧版遗留的名称键 cache 不会被整表同步自动归一。 |
| R11 | 已修复 | 导入规划阶段检查本地 pending，有则跳过墓碑。 |
| R12 | 已修复 | `removeTombstones` 先删 cache 并落盘，再清标签/备注。 |
| R13 | 已修复（有残余） | 操作开始捕获 `{token, owner}` 并显式传递；预同步/导入按捕获账号写入；导入成员关系判据仍是共享整表 cache（风险 14）。 |
| R14 | 已修复 | `gmSet` 返回结果，`save*` 透传；编辑器保存失败保持编辑态；导入/Token 失败不再报成功。 |
| R15 | 已修复 | 导入先规划四张最终 map、每键只写一次，新增 `stars_import_state` 标记；失败保留并在下次 Stars 页提示重导。 |
| R16 | 已修复 | `restoreOne` 接受 `{signal, credential, owner}`，排队期 abort 触发 `cancelQueued`。 |
| R17 | 已修复 | `restoreOne` 开始确认 pending 仍在；恢复链补 `.catch`/`finally`；通知动作暂停 3s 计时。 |
| R18 | 已修复 | 导入互斥 `importBusy`；无缓存预同步先等 `waitForCurrentSync`；确认时捕获账号与 token。 |
| R19 | 已修复 | `reconcilePending` 对 cache 墓碑 + pending 按 pending 优先处理；墓碑卡本地 unstar 失败回滚乐观 UI。 |
| R20 | 部分修复 | 允许 `pagehide` 自动提交内联草稿（仅编辑器存在期间注册）；崩溃/断电/Turbo 同帧仍不覆盖。 |
| R21 | 已修复 | 写请求 20s deadline 覆盖响应体；`/user` 身份查询 20s deadline 覆盖 JSON 响应体。 |
| R22 | 未做 | 分页输入仍未纳入编辑判据。 |
| R23 | 未做 | 平台层假设，非代码可修。 |
| R24 | 未做 | 自动探测冷却仍只在内存。 |
| R25 | 已修复 | 身份查询加 20s deadline，避免单飞 Promise 挂死归属求值。 |
| R26 | 接受 | 首次同步 cache/meta 分裂无数据丢失；meta 写入已紧贴 cache，风险更小。 |
| R27 | 部分修复 | 通知动作执行期间暂停 3s 自动消失计时；`liveNotices` 的清理未做。 |
| R28 | 语义改变 | 过期未确认条目保持可见并可手动恢复；完整删除只在成功同步确认后发生。 |
| R29 | 已修复 | `GM_download` 接 `onerror`；导出整体 try/catch。 |
| R30 | 未做 | `accountId` 仍只写不判。 |
| 新发现：墓碑切片 | 已修复 | `buildLocalSlices` 排除墓碑，hybrid 同步不再误清墓碑、count 不漂移。 |

- 4.27.0 验证数字：`npm run check` 绿（tsc + 主题守卫 + build）；dist **276.63 kB**（gzip 73.20 kB）；`@grant` 恰 5 项；`npm run test:api` **47 通过**；`npm run test:exportimport` **240 通过 / 0 失败**；浏览器夹具 `assert-tombstone-check` / `assert-restore-links` / `assert-keep-page` / `assert-defer-rerender` / `assert-edit-click` 全部 `errors: []`（`edit-click` 需前台聚焦，否则 E 会假失败）。
- 未在真实 `github.com` 页面、多标签页并发、断电/杀进程真机上端到端复验；`GM_download.onerror`、`pagehide` 自动提交草稿未在 TM 侧真机触发验证；UI 新竞态（恢复批次重开、行级 busy、取消排队）没有新的浏览器回归用例。
- 完整残余风险见 [2026-12-22 中断/崩溃鲁棒性加固](2026-12-22-robustness-hardening.md) 的「状态」。
