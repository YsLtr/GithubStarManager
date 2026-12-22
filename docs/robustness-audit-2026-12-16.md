# GithubStarManager 中断 / 崩溃鲁棒性审计

- 审计对象：`b27c3c7`（4.26.0 / D41），工作区 `/home/ysltr/builds/GithubStarManager`
- 方法：四路只读代码审计（同步 / 写路径 / 存储与导入导出 / UI 与生命周期）+ 逐写入点崩溃快照探针（内存 GM 桩，get/set 深拷贝，每次 `GM_setValue` 后记录整库状态）
- 范围：所有“进行中”的用户可见操作与后台操作，以及它们的显式取消、关窗/刷新、浏览器强制终止、进程崩溃/断电路径
- 未改任何源码；报告只读，写入的只有这份文档本身
- **实施状态**：本审计的修复已于 4.27.0 落地（用户裁定：pending 优先+并集、清理等成功同步确认、不做跨标签页锁、旧凭据完成、允许 pagehide 自动提交）；决策全文见 `docs/adr/0019-robustness-hardening.md`，残余与未做项见该 ADR 与 `docs/plans/2026-12-22-robustness-hardening.md`。

---

## 0. 结论摘要

**好消息先放在前面**：本项目在“最可能出错”的方向上已经做得比较扎实——

- 全量同步的**网络阶段**（扫描、嫌疑核对）在任何本地写入之前完成；分页/解析/限流失败整轮放弃，不会留半张表（`src/fullSync.ts:717-727`）。
- 所有**写星标**操作都是「先远端成功，再本地提交」；未发现本地先改、远端后改的顺序（`src/ui/cards.ts:191-201`、`src/restore.ts:62-68`、`src/tombstoneCheck.ts:157-166`）。
- unstar 方向是**先备份（pending）再清缓存/活区**，单次执行内标签与备注至少有备份副本（`src/storage/pendingDelete.ts:136-153`）。
- 恢复/检查都有「写前再确认」或冲突预检；队列有按 key 去重、串行、身份校验（`src/mutationQueue.ts`）。
- 编辑会话期间的重绘挂起、teardown 时的草稿提交、按压收尾都已按 D36/D37 落地。

**真正的薄弱面集中在「多键写入的提交顺序 + 没有事务/日志/跨标签页协调 + 恢复只依赖下一次带 Token 的全量同步」**。最重要的 5 个问题：

| 编号 | 严重度 | 问题 | 一句话后果 |
|---|---|---|---|
| R1 | 🔴 | `markRepoStarred` / `prepareResolvedRestore` 写盘顺序是 `cache → tags → note → 删 pending`，且没有任何自愈路径补齐 | 在 cache 已写、tags/note 未写时崩溃：卡片变 `locked-pending` 只读，标签/备注只能只读显示备份（或缺失），**24h 后 pending 被清理，标签/备注永久丢失** |
| R2 | 🔴 | `markRepoUnstarred` 无条件用“当前活区”覆盖已有 pending 备份 | 同步/另一标签页已把仓库搬进宽限期并清空活区后，原卡片的成功回调再执行一次 unstar 提交，就会用**空数组/空串**覆盖备份里的标签/备注，**立刻永久丢失**（无需崩溃即可触发） |
| R3 | 🔴 | `gmGet` 把「GM 值恰好等于默认值 `{}`」当作「GM 无此键」，会用旧 localStorage 镜像回灌；`gmSet` 的 GM 失败又被吞 | 删光最后一个标签/清空最后一个宽限期条目后的断电或镜像写失败，会让**已删除的数据复活**；GM 写失败而镜像成功时，新值永远被旧 GM 值遮蔽 |
| R4 | 🔴 | 无 Token、仅 Cookie 网页端点写星标的用户没有任何对账路径（全量同步与自动同步都要求 PAT） | 任何被打断的写（远端可能已改、本地未提交）**永不收敛**；恢复方向的 pending 备份 24h 后照常被清理，标签/备注永久丢失 |
| R5 | 🟠 | 多标签页无锁：队列、同步守卫、`lastProbeAt` 都是内存；tags/notes/cache/pending 都是整表读-改-写；meta 与 cache 是分离的两个键 | 并发写互相覆盖；最坏情况是 **meta 比 cache 新 → 后续全是 304 → 304 分支每次刷新 `lastFullSyncAt`**，旧 cache 被永久冻结、48h TTL 兜底永远不触发 |

另有 10 余个中等/低等问题，见 §5。完整逐操作分析见 §2，跨操作矩阵见 §3，恢复/清理路径见 §4。

---

## 1. 持久化边界与统一前提

### 1.1 会落盘的状态

| 存储键 | 内容 | 归属分区 | 写入方 |
|---|---|---|---|
| `stars_repo_cache` | 仓库元数据 + `tombstone` | **不分区**（全局） | 全量同步、墓碑标记/清除、卡片星标提交、导入（仅墓碑段） |
| `stars_full_sync_meta` | 逐页 ETag、tailEtag、lastFullSyncAt、count、accountId | 不分区 | 仅全量同步 |
| `stars_pending_delete_<id>` | 24h 宽限期备份（元数据 + `_tags`/`_note`/`unstarredAt`） | 按归属 id | unstar 提交、同步外部取关、导入、恢复、草稿合并、清理 |
| `stars_tags_<id>` / `stars_notes_<id>` | 本地权威标签/备注 | 按归属 id | 编辑器、unstar 清空、恢复还原、导入、星标提交 |
| `stars_account_identity` | token 指纹 → `{id,login}` | 全局（按指纹） | 保存 token 时 |
| `github_pat` | PAT（不镜像到 localStorage） | 全局 | 保存/清除 token |
| `stars_account_banner_dismissed` / `stars_hide_lists` / `stars_lang_colors` | 页面级偏好/缓存 | 全局 | 各自 UI |

每次 `gmSet` 实际是两次写：**先 `GM_setValue`，再 localStorage 镜像**（`src/gm.ts:94-104`）。对每个键的整值替换是否原子、返回时是否已刷盘，代码都没有验证；本报告只把「单次 `gmSet` 完成」当作持久化边界，并把跨键的中间状态全部列出。

### 1.2 不能忘记的八个共性事实

1. **没有任何跨键事务、WAL、版本号或锁**。一次 unstar 提交要写 4 个键（pending、cache、tags、notes），一次恢复也是 4 个键。任意两次 `gmSet` 之间都可能被崩溃/强制终止切开。
2. **唯一自动对账是全量同步**。它需要 PAT（`src/fullSync.ts:667-678`）；自动探测也先检查 PAT（`:1042-1049`）。**没有 Token 就没有任何自动收敛**，而写星标本身可以在无 Token 时经网页会话完成（`src/starWrites.ts:293`）。
3. **同步只在两个 `await` 之间读取网络**（`scanStarred`、`collectStarredChecks`）；之后的 A/B/C 提交段与 meta 写入中间**没有 `await`**。正常关页/刷新通常不会在两条写之间插入；**崩溃、断电、渲染进程被杀、整页无响应后强制结束**可以在任意两条写之间切断。全仓没有 `beforeunload` / `pagehide` / `unload` 收尾。
4. **队列是纯内存**：`queue/live/active/completedKeys/lastStartAt` 都是模块级（`src/mutationQueue.ts:48-55`）。刷新/关页/崩溃后，排队项、在途项、勾选集、批量进度全部消失，**没有“上次未完成”标记**。
5. **整表读-改-写**：`saveTags`、`saveNote`、`savePendingDelete`、`saveRepoCache` 都是“读整个 map → 改一条 → 写回整个 map”。单标签页内因为都在同一个同步任务里而安全，**跨标签页没有互斥**。
6. **同步的 cache 与 meta 是两个独立键**：cache 在提交段写（`src/fullSync.ts:811`），meta 在其后、通知/重绘之后才写（`:846`）。正常单标签页只会出现「cache 新、meta 旧」，下次同步会因远端变化返回 200 重新收敛；**跨标签页交错可能产生「meta 新、cache 旧」**（见 R5）。
7. **`gmGet` 不是纯读**：当 GM 值与默认值相等且 localStorage 有值时，它会迁移写回 GM（`src/gm.ts:62-85`）。迁移判据有缺陷（R3）。
8. **失败静默**：`GM_setValue` 异常、localStorage 配额/异常、`getStorageUserId()` 为空导致 `saveTags`/`saveNote`/`savePendingDelete` no-op，都只 `console.*`；调用方拿不到失败，UI 仍可能报“导入完成”“Token 已保存”。（`src/gm.ts:45-60, 94-104`、`src/storage/tags.ts:71-79`、`src/storage/notes.ts:21-28`）

### 1.3 三条关键状态不变式（当前代码里没有统一收口）

- **cache 与 pending 不应并存**（`src/cardState.ts:157-158` 的注释明确假设）。实际可由这些路径产生：恢复到一半崩溃、同步外部取关在“备份已写/缓存未删”间崩溃、**4.23.0 墓碑导入只查 cache 不查 pending**、多标签页交错。
- **cache 存在时，活区标签/备注应等于 pending 里的备份**（或已是更新值）。恢复到一半崩溃会打破它。
- **pending 存在的仓库，活区应为空**。unstar 到一半崩溃会打破它，且 `cleanupExpiredUnstarred` 只删 pending、不清活区。

---

## 2. 逐操作审计

> 每节格式：入口与阶段 → 各类中断后的残留 → 恢复/清理路径 → 关联问题。

### 2.1 全量同步（手动 / 进页自动 / 保存 Token 后 / 导入前）

**入口**：TM 菜单、标题行 Sync 按钮、Token 保存 handler、导入前无缓存时的预同步（`await runFullSync`）；`src/fullSync.ts:660-871`。

**阶段与写入**：

| 阶段 | await？ | 写盘 |
|---|---|---|
| 读 meta、条件/无条件扫描、ETag/切片（`scanStarred`，`:454-585`） | 是 | 无 |
| 全 304 早退（`:695-709`） | 否 | 只写 meta（刷新 `lastFullSyncAt`） |
| 嫌疑仓库逐条核对（`collectStarredChecks`，`:724-727`） | 是 | 无 |
| A 段：墓碑标记 / 外部取关（`:729-755`） | 否 | 逐条：cache tombstone 或（pending → cache → tags → notes） |
| B 段：恢复 / 新增（`:758-773`） | 否 | 逐条：pending → cache → tags → note → 删 pending（恢复）；或 cache（新增） |
| C 段：交集刷新、清墓碑（`:776-811`） | 否 | 一次整表 `saveRepoCache` |
| 收尾：通知、重绘、meta（`:827-846`） | 否 | 仅 meta |

**中断后的残留**：

| 中断点 | 已落盘 | 下次打开 |
|---|---|---|
| 扫描/核对 `await` 中（关页、刷新、断网、限流、401） | **无本地写入** | 桌面 + 有 PAT：进页 2s 后自动重跑；否则手动。没有“上次同步失败/中断”记录 |
| 全 304 分支写 meta 时 | 单键，视为原子 | 无痕 |
| A 段部分完成 | 部分外部取关已进 pending、cache 已删；或部分墓碑已写 | 下次扫描：远端确实变了，旧 ETag 返回 200 → 重新 diff。`confirmExternalUnstar` 对已在 pending 的条目不覆盖备份，只清缓存/活区，可自愈。**本轮“取消 star / 异常仓库”的简报与恢复通知丢失**（计数只在内存），但恢复窗口能看到条目 |
| A 段 `confirmExternalUnstar` 在 cache 已删、活区未清之间崩溃 | pending 有备份；cache 已无该条；**活区标签/备注仍在（孤儿）** | **不会有任何自动路径清理它们**（该仓库已不在 cache，不再进 suspects）；24h 后 pending 被删但活区数据还在。详见 R6 |
| A 段在 pending 已写、cache 未删之间崩溃 | pending + cache（原条目仍在，含 tombstone 与否）+ 活区数据 | 下次同步若远端无星：suspects 排除墓碑、包含普通条目；普通条目会被 `confirmExternalUnstar`（existed）清 cache/活区、保留备份；**墓碑条目被 `suspects` 排除**（`:720`），若远端仍未 star，会一直留在 cache 且与 pending 并存（见 R19） |
| B 段恢复到一半（最危险） | cache 已写，tags/note 未写，pending 仍在 | **不自愈**：B 段因 `cacheBefore` 已有该仓库跳过（`:762`），C 段不读 pending（`:776-802`），24h 清理删 backup → **标签/备注永久丢失**。见 R1 |
| B 段新增写 cache 时崩溃 | 该条已写则保留，未写则丢 | 下次重新新增；无数据丢失 |
| C 段保存前崩溃 | A/B 的逐条写已保留，C 的元数据刷新丢失 | 下次以旧 meta 扫描，远端变化 → 200 → 重算 |
| C 段保存后、meta 写前崩溃 | cache 新、meta 旧；通知未弹 | 下次通常 200 重算；本轮简报丢失。极端情况：远端内容回到旧基线 ETag → 304 早退，把已变的 cache 冻结（见 R5） |
| 收尾通知/重绘抛错 | 同上（进入 catch，标 failed，但数据已改） | 同上；`catch` 日志“未改动任何数据”（`:851-854`）此时不准确 |
| 多标签页交错 | 见 R5 | |

**恢复与清理**：
- 自动：下一次成功的全量同步（需 PAT；桌面自动探测需 PAT + 60s 冷却，冷却只在内存）。
- 手动：TM 菜单同步 / 标题按钮。
- 没有“同步进行中”的持久标记；重开页面后状态归零，不会提示上次中断。
- 墓碑一旦写入，除非仓库重新出现在星标列表（C 段清墓碑）或手动检查（D41），不会自动重查。

**关联**：R1（B 段恢复到一半）、R5（多标签页 meta/cache 分裂与 304 冻结）、R6（孤儿活区）、R7（简报丢失）、R19（墓碑卡 unstar 崩溃后的墓碑+pending）。

---

### 2.2 宽限期到期清理（`cleanupExpiredUnstarred`）

- 调用点只有两处：Stars 页 `ensureStarsSetup()`（每个页面一次，`src/index.ts:46-55`）与仓库详情页（`:610-614`）。
- 实现（`src/storage/pendingDelete.ts:313-325`）：整表读 → 内存删除 `>24h` 条目 → **一次写回**。
- 中断：单键写，视为原子；循环中崩溃什么都没写。**长开的标签页永远不会自动清理**（`getPendingInGrace`/`listRestorable` 在渲染时按当前时间过滤，所以不会显示过期条目）。
- 但它**只删 pending**：
  - 不清活区。unstar 提交在 cache 已删、tags/notes 未清之间崩溃时，活区会留下孤儿标签/备注；过了 24h 仍不会被清（R6）。
  - **不判断 cache 是否存在**。R1 场景下，cache 已恢复但 pending 未删的仓库，会被它直接删掉唯一备份 → 永久丢失。
  - 与恢复请求存在跨标签页竞态：另一标签页在 PUT 在途时执行清理，删掉唯一备份；同 ID 恢复提交不校验 pending 存在，仍返回成功（R5）。
- 过期判断在清理时用 `>`、在列表/渲染时用 `<=` 的边界一致，无实际危害。
- 另外：清理只在加载时跑，所以“过期但尚未被清理”的条目仍可被同步 B 段或手动恢复（不检查 `unstarredAt`）续命；与“24h 后删除”的用户承诺不完全一致。

**关联**：R1、R5、R6。

---

### 2.3 卡片星标按钮（unstar / star）

**阶段**（`src/ui/cards.ts:129-208`）：
1. 点击 → 乐观翻转（仅 DOM）。
2. 入全局串行队列（key = `repo:<id>` 或 `name:<owner/repo>`）；无 `beforeWrite`。
3. 排队中再点 = 撤销（请求未发，外观回滚）；**执行中点击忽略**。
4. 队列按 ≥1s 起点间隔执行 → `setStarState`：目标解析（ID 优先）→ 写请求（REST，或 403 后回落网页端点；无 classic token 时直接网页端点）→ 成功判定。
5. 成功后才本地提交：`markRepoStarred`（star）或 `markRepoUnstarred`（unstar）→ 视图覆盖（他人页仅内存）→ `syncCardAfterStarChange`。
6. 失败：回滚外观 + alert；401 上报；无自动重试。

**中断后的残留**：

| 中断点 | 远端 | 本地 | 恢复 |
|---|---|---|---|
| 点击后、请求未发出（排队中撤销 / 关页） | 未变 | 未变（只有 DOM 乐观态，刷新即丢） | 无痕 |
| 请求在途 / 已发出但响应未回（关页/刷新/网络中断/崩溃） | **可能已改，也可能未改** | 未改（缓存、活区、pending 均未动） | 下一次成功同步：unstar 方向 → A 段（仓库可达 200 → 进宽限期保留标签；404/410/451 → 墓碑，标签留在活区）；star 方向 → B 段（远端有、cache 无 → 新增或从 pending 恢复）。**无 Token 时永不收敛**（R4） |
| 本地提交段（`markRepoUnstarred`） | 已改 | 顺序：pending → 删 cache → 清 tags → 清 notes。任一截断只会“备份与活区并存”，不丢数据，但会留下孤儿活区（R6）/duplicate pending | 下次同步 A 段收口；24h 清理会删 pending |
| 本地提交段（`markRepoStarred`） | 已改 | 顺序：cache → tags → note → 删 pending。**在 tags/note 前崩溃会丢数据**（R1） | 仅 24h 内手动再点恢复 |
| 提交成功、卡片收尾失败 | 已改 | 已一致 | 刷新即可 |

**墓碑卡 unstar（纯本地，不写远端）**：`markRepoUnstarred` + 视图覆盖 + 通知；崩溃点与 unstar 提交相同；因为 cache 中该条带 tombstone，若在 pending 已写/cache 未删之间崩溃，下次同步的 suspects 会**排除墓碑**，不会自愈（R19）。

**覆盖竞态**：即使没有崩溃，`markRepoUnstarred` 也会无条件覆盖同 repoId 的既有 pending（`_tags: getTags(repoId)`、`_note: getNote(repoId)`，`:132-146`）。若同步或另一标签页已先把它搬进 pending 并清空活区，随后本卡片的成功回调再跑一次，就会用空值覆盖备份 → **标签/备注永久丢失**（R2）。

**关联**：R1、R2、R4、R6、R19。

---

### 2.4 恢复（单条 / 批量 / 通知里的恢复）

**入口**：恢复窗口单行「☆ 恢复」、批量「恢复选中」、变更简报/手动取消通知里的「恢复/撤销」。
**编排**（`src/restore.ts:35-68, 89-117`）：逐条入队 → 在队列里 `setStarState(wantStar=true)` → `beforeWrite` 时（经过 ID 解析后）调 `prepareResolvedRestore` 做冲突预检/提交闭包 → 远端成功 → 再调 `commit()`（写 cache、tags、note，删 pending）→ `syncCardAfterStarChange`。

**中断后的残留**：

| 中断点 | 残留 | 恢复 |
|---|---|---|
| 排队/解析中关页 | 队列丢失；pending 仍在 | 恢复窗口仍有该行；再点即可 |
| PUT 在途关页/崩溃（远端可能已成功） | 本地 pending 仍在、cache 无 | 24h 内：恢复窗口仍列出再点（PUT 幂等）；或下一次成功同步 B 段 `markRepoStarred`。**超过 24h 没有任何一次成功同步 → 清理删备份，标签/备注永久丢失**；无 Token 时永不自愈（R4） |
| 本地提交在 cache 已写、tags/note 未写之间崩溃 | cache 有、pending 仍有、活区空 | **无自动路径**（R1）。卡片显示为 `locked-pending` 只读（`src/cardState.ts:146-148` 只看 pending），标签/备注只能从备份只读显示；24h 后丢失。若期间用户从恢复窗口再点「恢复」，会用备份覆盖活区——如果用户这期间在卡片上新增了标签/备注（卡片只读时不能，但可能通过导入/其他标签页写入），会被旧备份覆盖 |
| commit 的 cache 写后、tags/note 写后、pending 删除前崩溃 | cache+tags+note 均已就绪，pending 残留 | 卡片继续只读最多 24h；24h 清理后恢复可编辑。数据不丢，但窗口期内卡片无法编辑；恢复窗口把它当可恢复项 |
| 批量执行中关页/刷新 | 已完成条目已提交；当前在途可能远端成功、本地 pending 未提交；后续条目未执行 | 当前条目按上一行；后续条目仍可由恢复窗口重做。**不持久化“批次进度”**，用户不知道哪些完成 |
| 批量「取消执行」 | 只置 `cancelToken.cancelled`；**当前条继续**，即使它还在全局队列里等 1s 间隔也不会被撤销（`src/restore.ts:96-101`） | 与文案“已经恢复的不会回滚”一致，但与检查批次的“未发出可撤销”不一致；仅多写 1~N 条 |
| 恢复窗口关闭 | 批量恢复期间禁用关闭（`src/ui/restoreMenu.ts:670-673`）；但**通过 TM 菜单重新打开**会先 `closeDialog()`，它只 abort 检查、**不停止恢复批次**（`src/ui/restoreMenu.ts:40-49, 72-73`） | 旧批次继续在后台写，新窗口可再起一批；同仓库靠队列去重，不同仓库会并发。见 R8 |
| 单行恢复进行中关窗 | 不被 `running` 挡住；继续执行。成功只写已移除的 status 节点（无反馈），失败仍弹 alert | 数据面按上面的提交/同步路径；只是无反馈 |
| 通知里的「恢复」在 24h 后点击 | 不检查 pending 是否仍有效，仍会发 PUT | 见 R17 |

**恢复窗口的取消语义**：
- 批量恢复：取消只停后续；当前条目（包括尚未发出的排队条目）继续。
- 检查批次：取消立即；在途结果丢弃；排队中撤销（见 2.5）。
- 关闭窗口：恢复批次默认禁止；检查批次允许（=取消 + 不显示结果）。

**关联**：R1、R2、R4、R8、R16（取消不撤销排队）、R17（通知恢复/无 catch）、R28（过期仍可恢复）。

---

### 2.5 异常仓库手动检查（单条 / 批量）

**入口**：恢复窗口异常分区每行「检查」、批量「检查选中」；`src/tombstoneCheck.ts:78-244`。
**语义**：经队列调 `setStarState(wantStar=true)`（一次调用同时做可达性检查与写星）；**加星成功才** `clearRepoTombstone`（单键 cache 写）；404/410/451 在解析阶段就失败、不发写；网络/401/403/429/5xx 不改本地。`beforeWrite` 再确认墓碑仍在、未 abort。

**取消 / 关闭 / 中断**：

| 路径 | 行为 | 残留 |
|---|---|---|
| 点「取消检查」 | `AbortController.abort()`；`checkTombstone` 立即 resolve `cancelled`（不等在途）；队列中未发的 `cancelQueued()`；**已发出的请求不回滚，结果被丢弃、不写本地** | 若远端其实已加星而本地墓碑仍在：下一次成功同步 C 段（远端有 + cache 有）会清墓碑；否则需重新检查（PUT 幂等）。无 Token 时只能在窗口里再点「检查」 |
| 关闭 / Esc / 遮罩（检查批次运行中） | `closeDialog()` abort 所有检查并立即移窗；不显示结果、不弹 alert；已完成条目的本地清理已落盘；之后只在需要时 `applyFilters` | 同上 |
| 单行检查中关闭 | 同样被 `activeCheckAbort` abort | 同上 |
| 关页 / 刷新 / 崩溃 | 在途请求结果丢失；已恢复的条目已清墓碑 | 同“取消检查”；可用恢复窗口重检 |
| 单行检查进行中（`running` 未置位）点同行的「删除」 | 已发出的加星无法撤回；`clearRepoTombstone` 因条目已删而为 no-op，但检查仍报 recovered 并 `removeAbnormalRow`；**下一次同步会把远端星标重新拉回网格** | 删除（连同标签/备注）的意图被推翻，且本地标签/备注已被删。见 R9 |
| 单行检查与批量检查重叠 | 同 target 会被队列 `target-busy` 拒绝；否则可能各查一次 | 低 |

**关联**：R9、R4、R19。

---

### 2.6 异常仓库删除（单条 / 批量）

- 纯本地、同步、无网络；`removeTombstones()`（`src/storage/tombstone.ts:77-89`）逐条 `delete cache[id]`，并对每条调用 `saveTags(id, [])`、`saveNote(id, '')`，**最后才** `saveRepoCache`。
- 中断：在 cache 写回之前崩溃 → **已处理条目的标签/备注已删，但灰卡仍在**。UI 打开时仍显示异常行（只是标签/备注空了）；用户需再点一次删除。删除本来不可撤销，所以这属于“半完成、不可逆的部分提前发生”。见 R12。
- 与单行检查并发见 R9。
- 没有任何完成标记或回滚；批量删除逐条写盘（N 个仓库约 2N+1 次写）。

---

### 2.7 导入

**流程**（`src/ui/exportImportMenu.ts:116-184`）：
选文件/拖入 → **窗口立即关闭** → `FileReader.readAsText` → `JSON.parse` → `validateExportPackage`（整包拒绝，不做部分解析）→ `window.confirm` → 若本机无完整整表缓存：`await runFullSync('button')`（失败不阻断）→ `applyImportPackage`（**同步**逐键写）→ alert + 重绘。

**写入顺序**（`src/storage/exportImport.ts:439-531`）：
1. 墓碑：内存合并 → **一次** `saveRepoCache`（仅当有新墓碑）。
2. 宽限期段：本地已有 cache → `applyToActive`（写 tags，再写 notes）；否则 `restorePendingFromExport`（**每条一次** `savePendingDelete`，整表）。
3. 主循环：无 cache → `addPendingFromImport`（每条一次整表写）；有 cache → `applyToActive`（每条 tags 键一次、notes 键一次，均为整表写）。
4. `report.tagRepos = Object.keys(loadAllTags()).length`，返回；UI 弹“导入完成”。

**中断后的残留**（全部代码可证明）：

| 中断点 | 已落盘 | 下次打开 |
|---|---|---|
| 选文件前、读取中、JSON/校验失败、confirm 取消 | 无 | 无痕 |
| 预同步 `await` 中关页/刷新 | 包内键未写；同步自身的 A/B/C 可能已写 | 导入未发生；需重来 |
| 墓碑缓存写之后、宽限期/主循环之前 | 只有部分墓碑条目 | 灰卡出现但无标签/备注；重导可补齐 |
| 宽限期循环中 | 部分 pending 条目（或 cache 已有者的 tags/备注） | 恢复窗口只有一部分；重导补齐 |
| 主循环中 | 前缀仓库已写；同一仓库可能“标签新、备注旧”（先写 tags 后写 notes） | **无完成标记**；只能重导同一文件。重导会把期间用户新编辑的标签/备注按“包内非空覆盖”规则覆盖掉，**可完成但不无损** |
| 全部 apply 完成、alert 之前 | 全部 | 无提示，但数据完整 |
| 写入期间抛错（如 `GM_getValue` 抛） | 抛错前已写部分 | UI 只弹“导入写入失败”，**不回滚**；不说明已写多少 |
| 写入失败（GM 抛错/配额/归属 id 为空） | 静默跳过或只写镜像 | `applyToActive` 仍 `tagsWritten++`/`notesApplied++`，UI 弹“导入完成”（R14） |

**其他**：
- **窗口不可取消**：选完文件后导入没有进度窗/取消按钮；`FileReader` 无 abort。
- **可重入**：没有“导入进行中”互斥；在第一个导入 `await runFullSync` 期间可从 TM 菜单再开一次导入。第二次的预同步会被 `syncing` 静默丢弃（`src/fullSync.ts:661-665`），可能在没有确认缓存的情况下直接 apply，把仓库全部塞进宽限期。两次 apply 按微任务顺序执行，重叠仓库后写覆盖。
- **归属不复验**：`validateExportPackage` 用当时的 `getStorageUserId()` 校验 `user.id`（`src/storage/exportImport.ts:342-346`），但确认后的 `await` 期间换 token，后续每次 `saveTags`/`saveNote`/`savePendingDelete` 各自重新解析归属 → 包写进新账号；若循环中切换，还会拆包（R13）。
- **墓碑导入与本地 pending**：墓碑段只查 `localCache[repoId]`，不查 `stars_pending_delete_<owner>`（`:463-466`）。4.17.0 曾论证“导入不写缓存 ⇒ 风险 22 不可能由导入产生”，4.23.0 的墓碑恢复让这个前提对墓碑段失效。本地已有 pending 的仓库若导入包含该墓碑：cache 新增墓碑 + pending 保留；之后墓碑卡 unstar 的 `markRepoUnstarred` 会用空活区覆盖备份，或 24h 清理直接删 pending → 标签/备注丢失（R11）。
- 预同步被 `syncing` 丢弃（已有同步在跑）时，confirm 里承诺的“先同步一次”实际未发生且无提示（R18）。

**关联**：R11、R13、R14、R15、R18。

---

### 2.8 导出

- `buildExportPackage` 同步读取 tags/notes/cache/pending，构造 JSON；`gmDownloadFile(blob, filename)` 交给 TM，**没有 onload/onerror**（`src/gm.ts:191-203`）。
- 触发前中断：不写任何业务键（唯一副作用是 `gmGet` 的迁移写，见 R3）。无脚本侧半成品。
- 触发后：脚本立即返回；下载是否真正开始/成功不可知。TM 未开启下载/扩展名不在白名单时**不抛错、只走 onerror**，代码没接，只会打印成功日志（`src/ui/exportImportMenu.ts:43-64`）。页面关闭不影响已经交给 TM 的下载；是否留下临时文件由 TM/浏览器决定（不可从代码判断）。
- `doExport` 无 try/catch：构建/序列化异常会以未捕获异常结束，用户无提示。
- 单标签页内是同一个同步任务，tags/notes/cache/pending 读取不会与本页异步流程交错；跨标签页换 token 时，`user.id` 与后续数据读取可能来自不同账号（R13）。
- 导出内容不含 `github_pat`、`stars_full_sync_meta`、pending 键本身（以 `data.grace` 形式走）——无意外泄露。

**关联**：R29（下载结果不可知）、R13（归属）。

---

### 2.9 Token 保存 / 清除

**唯一写入点**：`setTokenVerified`（`src/storage/accountIdentity.ts:145-168`），三个入口（TM 菜单 prompt、配置面板、内部调用）都走它。

**顺序**：trim → 空前缀校验 → `GET /user`（无超时/无 Abort，`:90-124`）→ 成功则先 `rememberTokenIdentity`（读身份 map → 写回）、再 `gmSet(githubPat, tok)`；401 → 不保存；网络/5xx/403/429/无 id → **仍保存 token**（`saved-unverified`），只有 `console.warn`。

| 中断点 | 残留 | 后果 |
|---|---|---|
| `GET /user` 等待中关页/崩溃 | 无写入 | token 不变；重试即可 |
| 身份缓存已写、token 未写（崩溃/断电） | 多了一条新 token 指纹的身份缓存 | 当前 token 不变；无害（不存明文） |
| token 写入失败（GM 抛错被吞） | 身份可能已写、token 未写 | `setTokenVerified` 仍返回 `saved`，UI 报成功、撤横幅并触发同步；实际仍是旧 token（或无 token）。无提示（R14） |
| 身份缓存写失败/缺失、token 写成功 | token 新、身份无 | `getStorageUserId()` 回退登录者，并在本会话首次解析后**冻结**；本次会话的标签/备注/宽限期写到登录者命名空间（memo 在本会话冻结），下一会话身份缓存命中后才切回 token 账号；期间写的数据“看起来消失”（ADR 0010 已接受的窗口，但保存时只有 console.warn） |
| 清除 token 时 GM 写失败 | 旧 token 仍在 | 函数仍返回 `cleared`，UI 提示已清除并重开配置面板；实际旧 token 继续生效。无提示（R14） |
| 清空后旧 localStorage 镜像遗留 | GM 值为 `''`（默认） | `gmGet` 迁移可能把旧 token 镜像回灌并返回（R3，安全相关） |
| 保存 token 后的自动同步被丢弃 | 已有同步在跑 → `runFullSync` 返回 null | 配置横幅已被撤、无提示；用户以为同步了。旧 token 的在途同步仍会写全局 cache，`meta.accountId` 用结束时的归属（R13/R18） |

**关联**：R3、R13、R14、R18。

---

### 2.10 标签编辑 / 备注编辑（内联）

- 打开编辑框时只创建 DOM 节点；**草稿只在内存/DOM**。标签删除（×）立即 `saveTags`；标签输入 Enter 或 blur 提交；备注 blur 提交；Escape 取消。
- 提交是**同步**单键写（`saveTags` 或 `saveNote`），随后 DOM 收尾可延到手势之后（D37）。一次编辑只写一个键，**不会把 tags 和 notes 写成一半**。
- **关页/刷新/崩溃/Turbo 同帧键盘导航时，未失焦的草稿直接丢失**，无持久化、无恢复（ADR 0013 已把“跨整页刷新持久化草稿”推迟为另行决定）。普通点击别处会先失焦并同步落盘。
- 写盘失败无反馈：`saveTags`/`saveNote` 返回 void；GM 写失败被吞，编辑器仍关闭并重绘；若旧 GM 值非默认，用户看到的是旧值（R3/R14）。
- 外部取关时，`syncCardAfterStarChange` 先把草稿并入 pending（`mergeDraftIntoGraceBackup`），再刷只读；顺序正确（备份先于清空）。取不到 pending 条目时宁可丢草稿也不写不确定位置。
- 重绘挂起（D36）只在内存：关页即失，无残留；teardown 会 cancel 挂起并 commit 编辑器（`src/viewTeardown.ts:34-40`）。
- **Turbo 同帧替换**（点击/键盘导航到另一个 Stars 页）不触发 teardown；挂起槽、按压跟踪、编辑器可能跨帧存活（ADR 0013 残余风险 2 已记）。普通导航非 Stars 目的地会 teardown。
- 多标签页同时编辑不同仓库：整表 RMW 丢更新（R5）。
- 跨账号切换后 blur：写到新账号命名空间（R13）。

**关联**：R5、R13、R14、R20（草稿与 Turbo 边界）、R22。

---

### 2.11 分页跳页 / 筛选 / 排序 / 视图态

- `filterState`（tags/langs/types/sort/page/search）只存在内存；刷新/关页即回到 URL 初始化值。无持久化、无恢复必要。
- 分页输入框是瞬态节点，Enter/Escape/失焦提交；后台重绘搬移底部分页器时可能失焦并被“摘掉即作废”逻辑丢弃（`src/pagination.ts:192-196`）；不影响数据。见 R22（低）。
- 重绘挂起是内存单槽；teardown/他人页退出会 cancel（`src/viewTeardown.ts:34`、`src/otherStarsView.ts:166`）。不存在关闭页面后的迟到重绘。
- 标签筛选条、排序、搜索词本身**不落盘**（除 URL 参数）；不算“中间状态”。
- **偏好与派生缓存**：`stars_hide_lists`（`src/ui/hideListsMenu.ts:45`）、`stars_account_banner_dismissed`（`src/ui/accountBanner.ts:150`）、`stars_lang_colors`（`src/langColors.ts:118-127`）都是单键写。中断只可能留旧值/新值，无跨键中间态；写失败静默时表现为“下次加载偏好回退/重新取色表”。语言色表是派生缓存，可重取（20s 超时、冷却、单飞）；无数据风险。

---

### 2.12 页面生命周期 / 视图 teardown / 窄视口 / 他人页

- `teardownStarsView`（`src/viewTeardown.ts`）：cancel 挂起重绘 → commit 内联编辑器 → disarm 按压跟踪 → 还原 topics/样式/节点 → 退出他人页视图。幂等。
- **不会停止**正在跑的全量同步、批量/单行恢复、检查、通知里的恢复、导入、队列中的写；这些都会继续运行并按当前账号写存储。数据面通常幂等/可自愈，账号切换时例外（R13）。
- TM 菜单打开的恢复/导入窗口不会被 teardown 移除（TM 菜单项在任何视口都注册，D18 有意如此）；收窄到窄视口后弹窗仍在、批次仍能继续。
- 已移除窗口的旧回调只写自己的游离节点，未发现破坏新窗口的路径；`syncCardAfterStarChange` 按 `document` 查当前页的同 ID 卡片，可能重画另一页的卡片，但数据/只读性由当前存储与当前视图重新判定。
- 全仓没有 `beforeunload`/`pagehide`：关页时没有“落盘草稿 / 标记中断”动作。唯一的 `visibilitychange` 只做账号复评与通知位置重算。
- Turbo 同帧替换不 teardown（见 2.10）。

---

### 2.13 自动探测同步调度

- `scheduleProbeSync()`：2s 定时器 + 世代守卫 + 窄视口门（`src/fullSync.ts:1024-1039`）；`probeAndSync` 再查 `syncing`、60s 冷却、PAT（`:1045-1051`）。
- 冷却 `lastProbeAt` 只在内存：每次刷新页面都会重新探测（多一次读取请求，低）。
- 已开始的同步不绑定视图/世代：切到别的页面/Turbo 导航不会取消它；它仍会写存储并可能在新页面弹通知。数据面无风险。
- 关页/崩溃：定时器与在途请求消失；同步的已落盘部分按 §2.1。

---

### 2.14 Token 归属校验与账号切换

- `getStorageUserId()` = token 身份（指纹缓存）→ 登录者 → 空；带会话级 `(指纹, 登录者)` memo（`src/storage/tags.ts:43-58`）。
- 操作开始时未固化 owner：`saveTags`/`saveNote`/`savePendingDelete` 每次调用都重新解析；一次多键提交（unstar/恢复/导入）途中换 token/登录者，可能把备份写到 A、清空写到 B（跨标签页时序）。
- 全量同步只在开头读一次 `tok`（`src/fullSync.ts:667`）；提交用当前归属写 tags/pending，cache 与 meta 不分区的；`meta.accountId` 在结束时才取（`:843-846`）→ 可能“cache 是旧账号的、accountId 是新账号的”（该字段目前只写不判）。
- 保存 token 的 `saved-unverified`、组合 B（有 token 无登录会话 + 身份从未确认）会导致本会话归属回退登录者或为空；后者该会话无法通过 `accountGuard` 补身份（`accountGuard` 无登录者早退）。ADR 0010 已接受，但导入/导出会因此被拒（`src/storage/exportImport.ts:128-130, 342-346`）。
- 内联编辑器在创建时不固化 owner：切 token 后 blur 写到新账号。
- 导出包 `user.id` 在开头采样，数据后续多次读取，跨标签页切换时可能装错账号。

**关联**：R13、R18。

---

### 2.15 多标签页（横切）

- 每个标签页有独立的模块实例：`syncing`、`lastProbeAt`、队列、完成键去重、`getStorageUserId` memo 都不共享。同仓库可由两页各发一次写请求（远端幂等，本地提交两次）。
- 没有 `storage` 事件、`BroadcastChannel`、`navigator.locks`、`GM_addValueChangeListener`（@grant 5 项）。一个标签页的写入不会让另一个页面的网格/恢复窗口刷新。
- 整表 RMW 的五个热点：tags、notes、pending、cache、identity。丢更新场景见 R5。
- 同步的 cache/meta 两个键可以交错出“meta 新、cache 旧”；后续 304 早退会冻结旧 cache 且不断刷新 `lastFullSyncAt`，让 TTL 兜底失效（R5）。
- 宽限期清理（整表写）会覆盖另一页并发新增/恢复/草稿合并的条目；恢复 PUT 在途时另一页清理可删掉唯一备份（R5）。
- 两页同时进入页面自动同步，请求与配额翻倍；冷却与 `syncing` 都不共享。

---

### 2.16 GM / localStorage 存储层（横切）

- 写顺序：`GM_setValue` → `localStorage.setItem`。读：GM 可用时读 GM；若 GM 值 `JSON.stringify` 等于默认值且镜像存在 → 迁移回 GM 并返回镜像；GM 不可用 → 读镜像。
- **R3**：默认值 `{}` 是标签/备注/宽限期/空 cache 的合法新值。新值恰好为默认值时，若镜像还没更新（两次写之间断电、镜像写失败、另一页读到中间态），下次读取会把旧镜像回灌并返回 → 已删除数据复活；`stars_hide_lists` 从 false 切回 true 同理；历史 token 镜像同理。
- **失败方向相反**：GM 写失败且 GM 仍有非默认旧值 → 读永远返回旧 GM，新写入（已进镜像）永远不被采纳，无迁移会纠正。
- **`gmSet` 无返回值**：调用方无法知道失败。导入/保存 token/清空 token 仍报成功（R14）。
- localStorage 镜像 JSON 损坏 → `lsRead` 返回 undefined（不迁移）；GM 侧读取无形状校验（`loadRepoCache` 直接返回），若 TM 写入撕裂可能直接抛错或异常渲染（平台层假设）。
- 敏感键只有 `github_pat`：不写镜像并在写时清历史镜像。其余（标签/备注/宽限期/私有仓库缓存）都明文进 localStorage；属于接受面而非可靠性缺陷。

---

## 3. 中断 × 操作总表

| 操作 | 显式取消 | 关窗/刷新/关页 | 崩溃/断电 | 自动恢复路径 |
|---|---|---|---|---|
| 全量同步 | 无取消入口 | 在 `await` 阶段→无写入；同步提交段正常会跑完；强制终止可留 cache/meta 半状态 | 任意两次写之间可切开（A 段逐条、B 段逐条、C 段整表、meta） | 下一次成功同步重算（需 PAT）；跨标签页 meta/cache 分裂时可能冻结 |
| 宽限期清理 | 不可取消 | 单键；无残留 | 单键；无残留 | 无（只清理，不修复） |
| 卡片 star/unstar | 排队中可撤销；执行中不可 | 队列丢失；远端可能已改；本地不动 | 远端成功 + 本地多键提交窗口；unstar 方向备份先写，star 方向 R1 | 下一次同步 A/B；**无 Token 无**；R1 窗口不自愈 |
| 恢复单条/批量 | 批量只停后续（当前继续）；单条无取消 | 当前在途可能远端成功、本地 pending 未提交；后续未执行 | R1 窗口（cache 已写/标签备注未写）；pending 残留可让卡片最多 24h 只读 | 24h 内窗口重试；下一次同步 B；无 Token 无；R1 不自愈 |
| 异常检查单条/批量 | 立即中止、在途结果丢弃（D41） | 同取消；关窗不显示结果 | 已恢复条目已清墓碑；在途成功可能被丢 | 下一次同步 C 清墓碑；或重检（PUT 幂等）；无 Token 无 |
| 异常删除单条/批量 | 无 | 同步完成；崩溃可能半完成 | 标签/备注先删、cache 后删 → 半完成 | 重删剩余；无回滚 |
| 导入 | 选文件后无取消 | 预同步阶段→未导入；apply 是同步块 | apply 中强制终止→部分导入 | 无标记；重导同一文件（可能覆盖新编辑） |
| 导出 | 无 | 无本地残留 | 无本地残留 | — |
| 保存/清除 Token | 无 | 在途 GET 丢；已写前缀保留 | 身份缓存已写/token 未写；失败静默 | 重设；身份失败回退登录者，需下一会话 |
| 标签/备注编辑 | Esc 丢弃草稿；失焦已落盘 | 未失焦草稿丢失 | 同上（已落盘的单键无半写） | 无（ADR 0013 已推迟持久化草稿） |
| 分页/筛选/视图态 | — | 内存态丢失，回默认/URL | 同上 | 无必要 |
| 自动探测 | — | 定时器/冷却丢失 | — | 下次进页重试 |
| 多标签页并发 | — | — | 整表 RMW 丢更新；meta/cache 分裂 | 无；无锁/无版本号 |

---

## 4. 恢复与清理路径汇总

### 4.1 能自动恢复的

- 任何**远端成功、本地未提交**的写：下一次成功的全量同步 A/B/C 收敛（需 PAT，桌面自动或手动）。**无 Token 时不存在自动路径**。
- 外部取关在“备份已写、cache 未删”崩溃：下次同步 A 段（非墓碑条目）自愈；备份保留、活区清空。
- 宽限期条目在远端重新 star：下一次同步 B 段 `markRepoStarred` 恢复（**仅数字 ID 键**；名称键见 R10）。
- 由手动检查恢复的墓碑：下一次同步 C 段清墓碑（远端已变，ETag 会变，不走 304）。
- 新增 star/元数据刷新/star 时间回填：下次同步重算。
- 单键写入（墓碑标记、清墓碑、hideLists 等）：视为原子。

### 4.2 只能手动恢复/清理的

- **R1**：恢复到一半（cache 已写、tags/note 未写）→ 24h 内从恢复窗口再点「恢复」能补回；过期即丢。
- **R2**：pending 被空值覆盖 → 无自动路径；若原标签/备注在导出包或别处有副本才可找回。
- **R6**：孤儿活区标签/备注（cache 已删）→ 无清理入口；只能手工清除存储或等下次同仓库 re-star 时显示出来。
- **R8**：批量恢复被重开窗口绕过 → 只能刷新页面硬停。
- **R9**：单行检查 vs 删除竞态 → 下一次同步会把已删仓库重新拉回（如果远端加星成功），标签/备注已不可恢复。
- **R12**：墓碑删除半完成（cache 未删、标签/备注已删）→ 再点删除收尾。
- **R11**：墓碑导入 + 本地 pending 并存 → 用恢复窗口先处理；无自动合并。
- **导入半成品** → 重导同一文件；无法定位已写/未写。
- **R14**：Token 保存/清除失败静默 → 重新保存/清除并检查。
- **R3**：镜像回灌/遮蔽 → 无 UI 入口；需修代码或手工清存储。

### 4.3 恢复不了的

- 未失焦的内联草稿（关页/崩溃/Turbo 同帧键盘导航）——ADR 0013 已明确列为另行决定的边界。
- 在 R1 窗口内过期、且没有手动重试的标签/备注。
- 在 R2 竞态中被空值覆盖的 pending 备份。
- 在 R4 无 Token 场景下、24h 内未再手动恢复而清理掉的备份。
- 通过 R5 多标签页丢更新/清理竞态丢掉的条目（如有导出/别处副本才可找回）。
- 本轮同步的简报/计数与“待恢复通知”（仅内存）。

---

## 5. 问题清单（按严重度）

> 证据均为当前 HEAD 实读；行号见引用。修复方向只是最小建议，不代表设计裁定。

### 🔴 高

#### R1 · 恢复方向的本地提交顺序不安全，且无自愈

- 证据：`src/storage/pendingDelete.ts:157-181`（cache → tags → note → 删 pending）、`:186-219`（`prepareResolvedRestore` 同样顺序）；`src/fullSync.ts:758-773`（B 段只在 cache 不存在时触发）、`:776-802`（C 段不读 pending）；`src/storage/pendingDelete.ts:313-325`（24h 清理）；`src/cardState.ts:146-148`（pending 存在即 `locked-pending`）、`:171-178`（活区优先，活区空才读备份）；`src/ui/cards.ts:195-198`。
- 后果：在 cache 已写、tags/note 未写之间崩溃：卡片显示已 star 但只读、标签栏显示备份（或备注缺失）；没有任何自动路径把 `_tags`/`_note` 搬回活区；24h 后备份被删 → 标签/备注永久丢失。若用户在这期间又点 unstar（`markRepoUnstarred`），会用空活区覆盖备份，提前丢失（R2）。
- 实证（内存 GM 桩逐写入点快照，`markRepoStarred`）：第 1 次写后 `cache=[r1]、pending={r1:{tags:[t1],note:n1}}、activeTags={}、activeNotes={}`、`restorable=[r1]`；`getOwnPageCardState` 为 `locked-pending`。
- 最小修复方向：
  - 调整写序为「写回活区 tags/note → 写 cache → 删 pending」（备份最后删）；和/或在 `fullSync` C 段与 `cleanupExpiredUnstarred` 增加“cache + pending 并存”的收敛：远端确认已 star 时把 pending 的 `_tags`/`_note` 补回活区（不覆盖非空活区）后再删 pending；清理时若 cache 已有该仓库，禁止直接删 backup。
  - 让 `markRepoStarred` 对“活区已有非空值”采取“空不覆盖非空”，避免覆盖用户在崩溃后新增的编辑。

#### R2 · `markRepoUnstarred` 无条件覆盖已有 pending 备份

- 证据：`src/storage/pendingDelete.ts:129-146`（`_tags: tags`、`_note: note` 直接赋给 `pending[repoId]`）；`src/ui/cards.ts:159-169`（卡片入队无 `beforeWrite`）、`:191-203`；`src/starCheck.ts:108-135`（同步的 `confirmExternalUnstar`）；`src/fullSync.ts:717-755`。
- 触发（无需崩溃）：① 卡片 unstar 在途时同步先把它判成外部取关并搬进 pending、清空活区；随后卡片成功回调再跑 `markRepoUnstarred(repoId, data)` → 用空的 `getTags`/`getNote` 覆盖备份。② 两个标签页对同一仓库各 unstar 一次。③ 同步已写入 pending 后旧卡片回调才到。
- 实证：pending `{_tags:['t1'],_note:'n1'}`、active 为空，再调 `markRepoUnstarred(r1, seed)` → pending 变成 `{_tags:[],_note:''}`；标签/备注永久丢失。
- 最小修复方向：`markRepoUnstarred` 对已有 pending 条目采取“包内/入参非空才覆盖，空则保留原 `_tags`/`_note`；`unstarredAt` 不重置”（与导入路径同一纪律）；卡片/队列与同步提交之间加互斥，或给卡片路径传“点击时捕获的标签/备注快照”；补一条“同步先到 + 卡片回调后到”的回归锁。

#### R3 · localStorage 镜像的默认值歧义 + GM 写失败静默

- 证据：`src/gm.ts:62-85`（GM 值 == 默认值 + 镜像存在 → 迁移回灌并返回）、`:94-104`（GM 失败只日志，仍写镜像）、`:45-60`（镜像失败只日志）。
- 后果：`saveTags`/`saveNote`/`savePendingDelete` 清空成 `{}` 后、镜像未更新（断电在两次写之间 / 镜像写失败）→ 下次读取把旧数据复活（删掉的标签/备注/宽限期条目重现；`stars_hide_lists` true 回灌 false；历史 `github_pat` 镜像回灌旧 token）。反方向：GM 写失败且旧值非默认 → 读永远返回旧 GM，新值只在镜像里、永远不被采纳、无迁移纠正。
- 实证：GM 存 `{}`、镜像 `{r1:['old']}` → `gmGet` 返回 `{r1:['old']}` 并把 GM 改回旧值。
- 最小修复方向：用哨兵默认值/显式存在性判断（如 `GM_getValue(key, SENTINEL)` 或 `null` 作为缺失）替代“与默认值 JSON 相等”；`gmSet` 返回各通道的成功/失败，至少让调用方知道；迁移只在 GM 真正缺键时发生；敏感键禁迁移。

#### R4 · 无 Token 时没有对账路径

- 证据：`src/fullSync.ts:667-678`（无 token 直接失败）、`:1042-1049`（自动探测先查 PAT）；`src/starWrites.ts:293`（无 token + 登录会话 → 网页端点写）；`src/storage/pendingDelete.ts:313-325`。
- 后果：仅靠 Cookie 写星标的用户（例如 fine-grained/未配 token，但登录态仍在）写操作与本地提交之间被打断：远端可能已改、本地未提交，之后**没有任何自动同步能收敛**；恢复方向的 pending 备份会在 24h 后被清理，标签/备注永久丢失。
- 最小修复方向：无 Token 时要么禁止会转移本地权威数据的自动/半自动路径，要么把宽限期清理改为“至少成功同步过一次后才允许删除”，并在 UI 明示风险；长期可考虑用网页会话做只读对账（成本较高）。

#### R5 · 多标签页 / 并发：整表 RMW、meta/cache 分裂、清理竞态

- 证据：`src/fullSync.ts:77-79`（`syncing`/`lastProbeAt` 内存）、`:454-459`（TTL 基线）、`:695-709`（304 分支刷新 `lastFullSyncAt`）、`:811`/`:846`（cache 与 meta 分开写）；`src/storage/tags.ts:67-88`、`notes.ts:14-37`、`pendingDelete.ts:27-41`（整表 RMW）；全仓无 `storage` 事件/BroadcastChannel/locks。
- 后果：
  - 标签/备注/缓存/宽限期/身份缓存丢更新（两页同时编辑不同仓库即可）。
  - 两页并发同步，最终可能 meta 比 cache 新；之后条件扫描全是 304 → 早退，不再比对 cache，且每次刷新 `lastFullSyncAt` → 48h TTL 永远不触发 → **旧 cache 被冻结**，外部取关不再检测、新 star 不可见。没有强制整表或重置 meta 的 UI。
  - 宽限期清理的整表写可覆盖另一页刚写入的 pending；恢复 PUT 在途时另一页清理可删掉唯一备份，同 ID 恢复提交不校验 pending，仍报成功 → 远端有星、本地标签/备注丢失。
- 最小修复方向：给 cache/meta 加版本号（meta 记录对应 cacheRev），304 早退前校验同源，不同源则强制整表；`lastFullSyncAt` 只在同源时刷新；用 `navigator.locks` 或带过期时间的 GM 租约让“同步提交 + 本地 map 写”跨标签页串行；恢复提交时校验 pending 仍在（或使用发起前快照）。

#### R6 · 孤儿活区标签/备注永远不会被清理

- 证据：`src/storage/pendingDelete.ts:148-153`（删 cache 后清 tags/note）、`src/starCheck.ts:121-126`（同样的顺序）、`:313-325`（清理只删 pending）。
- 触发：unstar（手动或同步外部取关）在 cache 已删、tags/notes 未清之间崩溃；之后 cache 里已无该仓库 → 永远不会再进 suspects → 活区残留；24h 后 pending 被删但活区数据还在。下次再 star 该仓库时，这些标签/备注会重新出现（若 `markRepoStarred` 没有用备份覆盖）。
- 实证：第 2 次写后崩溃 + 25h 后清理：`pending={}`，`activeTags={r1:['t1']}`、`activeNotes={r1:'n1'}` 仍在。
- 最小修复方向：启动/清理时做一次一致性修复：对 pending 存在但 cache 不存在的仓库，清空其活区（或把活区并入备份后清空）；`cleanupExpiredUnstarred` 删除 pending 前确认活区已清；给 `saveTags([])` 失败加日志/重试。

### 🟠 中

#### R7 · 同步中断后“本轮简报/恢复通知”丢失且不可发现

- 本轮外部取关/新增/墓碑计数与逐条恢复通知只在内存；崩溃/关页后不再重报（已被搬进 pending 的外部取关仍可在恢复窗口看到；墓碑在异常分区）。
- 无“上次同步中断”标记；用户不知道同步是否完成。证据：`src/fullSync.ts:626-645, 827-846`、`src/restore.ts:133-157`。
- 方向：持久化一个很小的“待报告清单”或至少把中断标记写盘；非必须。

#### R8 · 通过 TM 菜单重开恢复窗口绕过“恢复批次禁止关闭”

- 证据：`src/ui/restoreMenu.ts:40-49`（`closeDialog` 只 abort 检查）、`:72-73`（重开先关旧）、`:166-173`、`:670-673`、`:690-718`。
- 后果：旧恢复批次继续在后台运行；新窗口可以再起一批；旧批次的 alert/通知仍会弹；用户无法再取消旧批次（token 随旧窗口闭包不可达）。
- 方向：把 `running`/批次句柄提到模块级；重开时要么拒绝、要么让 `closeDialog` 同时取消恢复批次；至少一个 Alert 提示“上一批仍在执行”。

#### R9 · 单行检查不占 `running`，可与删除并发

- 证据：`src/ui/restoreMenu.ts:520-527`（删除只判 `running`）、`:536-542`（单行检查只禁用自己）、`:614`（批量才置 `running`）；`src/tombstoneCheck.ts:99-113, 157-166`。
- 后果：单行检查写已发出时删除 → 远端被重新加星，本地条目和标签/备注被删；下一次同步把它当新 star 加回（删除被推翻）。
- 方向：单行检查也进入互斥（行级 busy），删除前 abort 该行检查并等结算，或检查中的行禁删。

#### R10 · 名称键 pending 的自动恢复盲区

- 证据：`src/fullSync.ts:758-767`（B 段只查 `pending[it.repoId]`，远端 key 是数字 ID）；`src/storage/pendingDelete.ts:186-220`（名称键恢复支持）；`src/domRepos.ts:107`（他人页 DOM 缺 `data-repository-id` 时 `repoId` 退回名称 → 当前版本也能产生名称键）；`src/cardState.ts` 的 `getPendingInGrace(repoId)` 也按传入键查。
- 后果：名称键 pending 在同步发现远端已 star 时不会走 `markRepoStarred`；24h 后备份被删、标签/备注丢失；同时远端仓库会按“新增 star”建条目。
- 方向：B 段同时按数字 ID 与名称（或 `cacheBefore` 的 name/远端 fullName）匹配 pending；启动时把名称键规范化；`cardState` 的 pending 判定也按名称匹配。

#### R11 · 墓碑导入不检查本地 pending，重建“缓存 + 宽限期”并存（D39 回归）

- 证据：`src/storage/exportImport.ts:463-466`（只检查 `localCache`）；`src/storage/pendingDelete.ts:129-146`（后续 unstar 覆盖）；`src/fullSync.ts:761-773`（B 段因 cache 存在跳过）；`src/storage/pendingDelete.ts:313-325`。
- 后果：本地有 pending 的仓库导入带墓碑的包 → 灰卡 + pending 并存；墓碑卡 unstar 用空活区覆盖备份，或 24h 清理删备份 → 标签/备注丢失。
- 方向：墓碑段同时检查 pending；有 live pending 时跳过墓碑，或明确合并策略并补回归测试。

#### R12 · 墓碑删除先清标签/备注、后删 cache，崩溃留“半完成”

- 证据：`src/storage/tombstone.ts:77-89`。
- 后果：灰卡仍在但标签/备注已被删；用户需再点一次删除；删除不可撤销，因此无法区分“已删一半”与“本来就没有”。
- 方向：先保存删除后的 cache（或写一条删除标记），再清 tags/notes；批量删除可先算完整后写。

#### R13 · 账号归属在操作中途可变

- 证据：`src/storage/tags.ts:43-58`（memo 键 = 指纹+登录者）、`src/storage/pendingDelete.ts:34-41`（每次调用时取归属）、`src/ui/exportImport.ts` 的 await 窗口、`src/fullSync.ts:667`/`:843-846`、`src/ui/notes.ts`/`tagFilter.ts` 提交时才解析归属。
- 后果：在 `await`（导入预同步、网络写、token 身份请求）期间换 token/登出，后续写入落到新账号或空归属；一次多键提交可能拆到两个账号；进行中的同步用旧 token 拉的数据写全局 cache，`meta.accountId` 记新账号；导出包可能混入两个账号。ADR 0010 已接受“不迁移”，但“同一次操作内部错属”不是已接受的窗口。
- 方向：操作开始时捕获 owner，所有写前复核；`runFullSync` 捕获 token+owner，提交前发现变化就丢弃结果；导入在 `await` 后、apply 前复验 `pkg.user.id`；编辑器创建时捕获 owner。

#### R14 · 写入失败静默，导入/Token 仍报成功；UI 无反馈

- 证据：`src/gm.ts:94-104`、`src/ui/exportImport.ts` 的 `applyToActive` 无条件累加计数（`src/storage/exportImport.ts:380-398`）、UI 成功提示（`src/ui/exportImportMenu.ts:179-181`）、`src/storage/accountIdentity.ts:147-157`。
- 后果：存储失败（GM 抛错/配额/无归属 id）时用户看到“导入完成/Token 已保存”，实际没落盘；编辑器也会关闭且显示旧值。
- 方向：`gmSet` / `save*` 返回结果；失败即提示并保留编辑态/中止后续；导入报告以实际写入结果为准。

#### R15 · 导入非事务、无完成标记

- 证据：`src/storage/exportImport.ts:439-531`；`src/ui/exportImportMenu.ts:158-181`；ADR 0001 明确“不自动备份”。
- 后果：任意中断留部分导入（只墓碑、半仓库、标签新备注旧）；无法发现哪些已写；重导可收敛但会覆盖期间的新编辑。
- 方向：先在内存构造每个键的最终 map，逐键各写一次（把窗口从 O(仓库数) 降到 O(4)）；写一个导入 marker/摘要，下次加载可识别并提示重导；或写前快照受影响键。

#### R16 · 批量恢复取消不撤销“当前已排队未发出”的条目

- 证据：`src/restore.ts:96-101`（只在每条开始前检查 token）、`:35-51`（restoreOne 不接收 token/cancelQueued）。
- 后果：点“取消执行”后，当前条目若还在队列里等 1s 间隔仍会发出；与检查批次（`cancelQueued`）不一致。
- 方向：给 restoreOne 传取消 token，在 `beforeWrite`/入队等待处检查并 `cancelQueued`。

#### R17 · 通知里的“恢复”不校验宽限期；单行恢复/通知恢复失败路径无 catch

- 证据：`src/restore.ts:35-69`（不检查 `getPendingInGrace`）、`:133-157`；`src/ui/restoreMenu.ts:451-466`（单行恢复无 `.catch`/overlay 守卫）、`:696-718`（批量 `.then` 无 `.catch`）。
- 后果：24h 后通知仍可把仓库加星（PUT 幂等但不一定符合用户意愿）；意外 reject 时 `running` 卡在 true、窗口无法关闭；单行恢复关窗后成功无反馈。
- 方向：恢复入口校验宽限期；给恢复链路加 `.catch/.finally`；单行/通知成功也走通知反馈。

### 🟡 低 / 已知边界

- **R18** 导入可重入；预同步被 `syncing` 静默跳过；两次 apply 顺序不定（`src/ui/exportImportMenu.ts:116-184`、`src/fullSync.ts:661-665`）。方向：模块级导入互斥 + 明确提示“未执行预同步”。
- **R19** 墓碑卡 unstar 在 pending 已写/cache 未删之间崩溃：墓碑仍在 cache，被 suspects 排除，不会自愈；pending + 墓碑 + 活区并存，直到手动删除/恢复或 24h 清理（`src/cardState.ts` 只读、`src/fullSync.ts:720`）。注意此时若用户从恢复窗口点「删除异常」，`removeTombstones` 会连同活区标签/备注一起删掉，而 pending 备份仍在（成为唯一副本）；若之后没有恢复且 24h 到期被清理，标签/备注丢失。方向：同 R1 的并存收敛；此类条目应禁止“删除异常”或先提示 pending。
- **R20** 内联草稿在刷新/关页/崩溃/Turbo 同帧导航时丢失（ADR 0013 已把“跨刷新持久化草稿”列为另行决定）。如需改：`pagehide`/`visibilityhidden` 同步 `commitInlineEditors()`（落盘是同步的），或 sessionStorage 草稿 + 恢复；注意 D36 反对“抢救式提交”是针对重绘，不是页面卸载，需单独裁定。
- **R21** 写入 fetch 无超时（ADR 0011 已记录）；挂死时占用串行队列，只能刷新。方向：`AbortController` + deadline。
- **R22** 分页输入被排除在编辑判据外：后台重绘搬底部分页器时失焦并丢弃提交（`src/pagination.ts:192-196`、`src/inlineEdit.ts:16-18`）；只是视图态。方向：单独挂起或搬移前提交。
- **R23** 单键写入的持久化原子性/撕裂没有代码防线；GM 读取无形状校验（平台层假设）。
- **R24** 自动探测冷却只在内存；每次刷新多一次请求；Turbo 导航不取消在途同步。
- **R25** `accountGuard` 的 `GET /user` 无超时、单飞 Promise 挂死会冻结本会话的归属求值（`src/accountGuard.ts:93-137`）；换 token 时可能短暂显示旧 verdict。
- **R26** 首次同步 cache 写入后、meta 写入前崩溃：重开显示配置面板（需再同步一次），无数据丢失。
- **R27** 通知动作的 3s 计时不暂停，慢恢复成功后通知已消失、无反馈；`liveNotices` 不清理（`src/restore.ts:120-157`、`src/ui/notifications.ts`）。
- **R28** 过期但未清理的 pending 仍可被恢复/续命（同步 B 段与恢复窗口打开后的旧行都不检查过期；清理只在加载时）。与“24h 后删除”承诺不完全一致，属产品规则确认项。
- **R29** 导出结果不可知（GM_download 的 onerror 未接）、构建/序列化异常未捕获。
- **R30** 导出/同步的 `accountId` 只是“只写不判”；将来若据此告警，必须解决 R13 的捕获问题。

---

## 6. 明确未发现风险的点（避免误报）

- 网络/分页/解析/限流失败时同步不落盘（完整性红线成立）；不存在“半张表被当作整表”导致的大规模误取关。
- 写操作未发现“本地先改、远端后改”的顺序；三处本地提交都在 `outcome.ok` 之后。
- 队列排队期撤销确实不发请求；卡片 `inflight` 身份校验正确。
- 单一标签页内，unstar 方向（手动或同步外部取关）是“备份先于清空”，不会两份都丢；`confirmExternalUnstar` 对已存在 pending 的 `existed` 保护正确。
- `markRepoTombstone` 幂等、单键；`clearRepoTombstone` 单键；检查的 `beforeWrite` 二次确认覆盖了“排队期间被删”。
- 外部取关/新增/元数据写入逐条幂等；B 段 pending 快照与 markRepoStarred 的竞态只影响已过期备份（跨标签页）。
- 标签/备注编辑一次只写一个键；不会出现同一次编辑 tags/notes 各写一半。
- teardown 会 cancel 挂起重绘并 commit 编辑器；旧窗口回调只写各自游离节点（未发现串窗）；按压跟踪复位完整。
- 窄视口/他人页下的迟到重绘被 `isDesktop()`/`isReadOnlyView()` 门挡住。
- 当前版本不会把 PAT 明文写入 localStorage；`SENSITIVE_KEYS` 有效。
- 导出不改任何业务数据、不带 PAT/同步元数据。

---

## 7. 验证方式与局限

- **四路独立代码审计**（同步 / 写路径 / 存储与导入导出 / UI 与生命周期）交叉核对，结论均带 `file:line`。
- **崩溃快照探针**（本轮临时脚本，未入库）：把 `tests/exportImport/.build` 的存储模块用内存 GM 桩加载，`GM_getValue`/`GM_setValue` 做深拷贝，记录每次 `GM_setValue` 后的整库快照，用来验证 R1、R2、R6 以及 `removeTombstones` 的半完成状态。探针结果已引在各问题下。
- **未做**：真实 GitHub 页面上的时序复现（多标签页交错、真实断网/杀进程）、TM 单键写入的撕裂/刷盘行为、浏览器关闭标签页是否等待当前同步任务。相关结论中涉及这些的已标为“平台假设/推测”。
- **测试缺口**：`tests/exportImport/run.cjs` 用内存 Map stub（`tests/exportImport/run.cjs:6-10`），没有故障注入/中断测试；`tests/api` 覆盖队列与写路径，但没有“崩溃在两条 GM 写之间”的断言。建议至少为 R1/R2/R11 加上“按写入点截断”的纯逻辑回归锁。

---

## 8. 补记（整理修复方案时新增，2026-12-16）

下面一条不是“中断残留”，是推演 R5（meta/cache 同源）修复时确认的**现存同步缺陷**，与 R5 相邻，已同步纳入修复方案 F4。

### 8.1 `buildLocalSlices` 未排除墓碑 → hybrid 同步可能误清墓碑、污染成员与计数

- 证据：`src/fullSync.ts:358-378` 的 `buildLocalSlices` 对 `Object.entries(cache)` **全量**排序切片，没有过滤 `entry.tombstone`；`:528` 在 hybrid 模式用它给 304 页补内容。墓碑按定义不在远端星标列表里，却被当作本地缓存切片混入 `items`；C 段对 `remoteMap` 无条件 `delete entry.tombstone`（`:783`），而 `remoteMap` 包含切片条目 → **墓碑被清掉**，灰卡恢复成正常卡，且 `total/count` 可能错位（切片多出墓碑、少一个真实远端条目；A 段随后会多一次嫌疑核对）。
- 触发条件：cache 中已有墓碑（4.22.0 之后常见状态），同时某次同步是 hybrid（至少一页 304、至少一页 200）。例如：基线两页，本次仅第二页某仓库元数据变化（page2=200）、第一页 304；若墓碑排在缓存排序的前 100 条，它就会进入 page1 的切片。
- 实测（基于 `tests/api` 夹具的临时用例，跑完已删除）：cache 放 150 条远端条目 + 1 条最新 `starredAt` 的墓碑；meta 两页；本次 page1=304、page2=200（仅元数据变化）、tail 200 空。结果：`result.total=150`、`tombstoneStillThere=false`（墓碑被清）、`id101InCache=true`（A 段救回了被切片漏掉的真实条目）。修复（切片排除墓碑）后应保持墓碑、`total=150`、无成员错位。
- 影响：不仅丢失“异常仓库”的判定，还会把已删除仓库当正常星标展示；长此以往会在下次全量正文同步前污染缓存成员与 `count`。与中断无关，但属于“cache 与 meta 不同源时 304 切片被当作权威”的同一族问题。
- 修复方向（已写入修复方案 F4-a）：`buildLocalSlices` 先过滤 `entry.tombstone`，只对参与切片的条目校验 `starredAt`；补 hybrid + 墓碑的 API 回归锁。此项纯 bug 修复，不依赖其他裁定。
