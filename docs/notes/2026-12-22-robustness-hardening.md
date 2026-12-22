# 2026-12-22 中断/崩溃鲁棒性加固

## 问题

- 用户要求审计「进行中的操作」在取消、关窗、崩溃/断电下的中间状态与恢复/清理，审计报告与修复建议见 [2026-12-16 中断/崩溃鲁棒性审计](2026-12-16-robustness-audit.md)。
- 审计核心结论：所有存储写入是多个 GM 键的顺序写，没有事务/日志/锁；恢复方向的写序、unstar 的覆盖、默认值回灌、无 Token 无对账、多标签 RMW 是主要风险。最严重的是 R1（恢复在 cache 已写、tags/note 未写之间崩溃会永久丢标签/备注）与 R2（`markRepoUnstarred` 用空活区覆盖已有 pending，无需崩溃即可触发）。
- 2026-12-22 用户要求：
  1. 接受宽限期清理的「24h 到期后等一次成功同步确认才删除」新语义；
  2. 合并按 **pending 优先 + 并集**；
  3. **不做**跨标签页锁/异步化，接受 meta/cache 交错列为已知残余；
  4. 换 token 后已排队/已打开的操作**用旧凭据完成**；
  5. **允许** `pagehide` 自动提交内联草稿。
- 约束：不改变既有的远端权威 / 本地权威、串行队列与不自动重试、ID 优先寻址、墓碑/手动检查语义；不新增常规用户可见 UI，只增加必要的错误提示与状态文案；`@grant` 保持 5 项；敏感键（`github_pat`）永不写 localStorage 镜像。

## 分析

### 修复前的写入顺序与崩溃窗口

- 恢复方向 `markRepoStarred` / `prepareResolvedRestore`：`cache → tags → note → 删 pending`。在 cache 已写、tags/note 未写之间崩溃 ⇒ cache 已有该仓库，B 段因 `cacheBefore` 跳过，C 段不读 pending；24h 清理删备份 ⇒ 标签/备注永久丢失（R1）。
- unstar 方向 `markRepoUnstarred`：用当前活区无条件覆盖已有 pending（`_tags: getTags(repoId)`、`_note: getNote(repoId)`）。同步或另一标签页已把它搬进 pending 并清空活区后，本卡片成功回调再跑一次就会写入空值 ⇒ 立即丢失（R2）。
- unstar 崩溃在 cache 已删、活区未清之间 ⇒ 孤儿活区永远不进 suspects，24h 清理只删 pending（R6）。
- `gmGet` 把「GM 值等于默认 `{}`」当作「GM 缺键」⇒ 已删除的数据被旧镜像复活；GM 写失败又被吞（R3）。无 Token 时没有任何自动对账（R4）；多标签页无锁（R5）。
- 修复后的恢复崩溃窗口（目标）：

| 崩溃点 | 修复后状态 | 收敛结果 |
|---|---|---|
| 活区 tags 已写 | cache 无、pending 有、活区 tags 有 | `reconcilePending` 以 pending 为准，把活区数据并入、清空活区；下一次同步 B 段恢复；不丢 |
| 活区 tags+note 已写 | 同上 | 同上 |
| cache 已写、pending 未删 | cache + pending + 活区齐备 | C 段（远端有）补活区并删 pending；无同步时由重复安全清理在 24h 后删 pending（数据已在 cache+活区）；不丢 |
| pending 已删 | 正常 | — |

unstar 方向同理：无论崩在 pending 写、cache 删、活区清哪一步，备份先于清空、后续合并非空优先。

### 修复后必须成立的不变式

| 编号 | 不变式 |
|---|---|
| I1 | **删除唯一副本前必须先有副本**：删除 pending 前，其 `_tags` / `_note` 要么已经写回活区（且 cache 已恢复），要么远端已确认「未 star」且已按 24h 规则到期。 |
| I2 | **空不覆盖非空**：任何合并/迁移都不能用空数组/空串覆盖已有的非空标签/备注，也不能用旧备份覆盖活区里更新的非空值。 |
| I3 | **无稳定并存态**：cache 与 pending 并存、cache 已删而活区仍有数据，都是「待收敛态」，必须在加载、同步、清理时被识别并收敛，不能长期停留。 |
| I4 | **落盘顺序**：unstar 方向先写备份再清空；恢复方向先写回活区/缓存再删备份；任何方向都不得先删唯一副本。 |
| I5 | **恢复依赖可判定**：本地数据转移的自动收敛只在「远端已确认」或「数据已在别处有副本」时发生，不能只凭墙钟或仅凭本地猜测删数据。 |
| I6 | **失败可见**：关键写入（标签/备注/宽限期/cache）失败不能静默继续，也不能向用户报「完成」。 |

### 合并规则与计时（用户要求：pending 优先 + 并集）

- 标签：去重保序并集，pending 在前；备注：一方为空取另一方，一方包含另一方取超集，两个不同的非空文本用空行连接。合并实现集中在 `mergeTagLists()` / `mergeNoteTexts()`。
- 审计的建议在恢复方向先按「只补空」写下（是否取并集列为待定项，以免把用户在备份里删掉的旧标签带回来）；2026-12-22 用户要求改为并集，宁可产生带空行的多段备注也不丢文本。因此 `markRepoStarred` 现在也是「先并集补活区」，而不是「只补空」。
- `unstarredAt` 不因合并重置：已有未过期备份时取**最早**的 `unstarredAt`；已有备份全部过期或没有活条目时按新 unstar 重新计时。这样合并不会给旧备份续命，也不会把刚取消的 star 记成已经过期。
- 空值不覆盖非空：入参为空时保留原 pending 的标签/备注；写入顺序为 pending（含合并结果）→ 删 cache → 清活区，任一步失败就停下，数据仍在 pending。
- 名称键：B/C 段按数字键或可确认的 `fullName` 查找 pending（`findPendingKey` / `findPendingKeys`），不按名称去匹配另一个数字 ID；`markRepoStarred` 在可确认目标时把源键并入数字键并清源活区/源 pending。改名后无法匹配的旧名称键不自动删除。

### 24h 清理语义

- 审计建议的 Option A：**24h 到期 ≠ 立即删除**。要有一次成功同步确认「远端仍未 star」才真正删备份；没有同步能力（无 Token）或同步失败时保留，过期条目继续可见并标注「已到期，待同步确认」。
- Option B（保留墙钟删除，只把清理挪到自动同步尝试之后）不采用：无 Token 的过期条目会既不被删也不可见，数据只留在存储里，除非同时改可见性，所以仍会走到 Option A 的一部分。
- **全 304 不算确认**：304 只能证明远端列表与上次基线一致，在本地 cache 被改过或存在历史脏状态时无法证明某个 pending 仓库不在远端。保守做法是「不删除，等下一次有内容变化的同步」；定向核对版需要额外 GET，本轮未做。
- 加载时只做「重复安全」清理：cache 存在且非墓碑时，先并集写回活区再删 pending；cache 缺失一律不删。完整删除只在成功且内容有变化的同步之后调用 `cleanupExpiredUnstarred({ confirmed: true, owner })`。
- 名称键 pending 不参与自动删除（无法用数字 ID 证明远端未 star，可能只是改名没匹配上），保留在窗口里等用户处理。
- 与导出包的边界：`restorePendingFromExport` 与 `buildGrace` 仍按 [2026-10-27 墓碑与宽限期随导出包走](2026-10-27-export-tombstones-and-grace.md) 只处理未过期条目；本机过期未确认条目的本地可见性不改变导出包格式。

### GM 存储层

- 默认值歧义：用专用哨兵判断 GM 是否缺键（不再比较「值 == 默认值」），合法存着 `{}` 不会被旧镜像复活。
- 脏镜像：审计建议用单独的 localStorage `dirty` 键；最终实现改为**每键信封** `{ __gsmMirror: 1, dirty, value }`——`dirty` 与值写在同一个 LS 键，消除「先写镜像、再写 dirty 标记」的崩溃窗。
- 写序：先写新值 dirty 镜像 → 写 GM → GM 成功清 dirty。崩溃在「镜像已写、GM 未写」时下次读取会补写 GM；崩溃在「GM 已写、dirty 未清」时两者同值，无害。GM+LS 双失败保留旧镜像（可能才是上一份最新副本），不再误删。
- `GM_getValue` 抛错时不用 LS 覆盖 GM（只读回退）；GM 真正缺键才迁移 LS。敏感键永不读/写镜像，历史镜像一律清除；GM 失败即为失败。
- `gmSet` 返回 `{ ok, gm, ls }`；`saveTags` / `saveNote` / `savePendingDelete` / `saveRepoCache` / `saveAll*` 透传。关键调用方据此处理失败（编辑器保持编辑态、导入不报成功、Token 保存/清除返回失败、导入/删除异常中止或提示）。
- 写请求与 `/user` 身份查询原先没有 deadline；挂死会永久占住串行队列或身份单飞 Promise。本轮为写请求加 20s deadline（覆盖响应体），`/user` 身份查询同样 20s（覆盖 JSON 响应体）。

### 同步与多标签页

- `buildLocalSlices` 原先未过滤墓碑，hybrid 同步会把墓碑当远端条目并误清（R5 相邻缺陷，见审计补记）；本轮在切片前过滤 `entry.tombstone`。
- 旧版本可能留下名称键 cache；新写入已阻断（卡片成功提交改用远端解析出的数字 ID），`markRepoStarred` / `markRepoUnstarred` 写路径把名称键 cache/pending 并入数字键；整表同步不自动归一旧名称键 cache，列为残余。
- meta 原先在通知/重绘之后才写；本轮让 meta 紧贴 cache 写入，先于通知/重绘，减少「数据已变、基线未写」。
- 跨标签页：`navigator.locks` / 异步化方案改动面大且用户明确不做，因此本轮不引入锁，接受 meta/cache 交错、整表 RMW 丢更新、清理与恢复竞态等残余；`syncing` 仍只在本标签页。
- 归属在同步期间切换时，不再发旧账号的同步简报/恢复通知、不重画网格（数据已写入发起账号；缓存是全局的，重画会串标签）。

### 导入 / 导出

- 审计建议「最终 map + 导入 marker」：先在内存规划出 tags / notes / pending / cache 四张最终 map，每键只写一次，把窗口从 O(仓库数) 降到最多 4 个键；写前落 `stars_import_state` 标记，全部成功后清空；失败保留标记，下次 Stars 页加载提示重导。写入顺序为 pending → tags → notes → cache（数据先、墓碑缓存后）。
- 不设 marker 只做「每键一次写」的方案不采用：能缩小窗口，但中断后仍无法发现已写范围。
- 导入墓碑前检查本地 pending（数字键或可确认名称键）；有 pending 则跳过墓碑，避免 [墓碑导出/导入](2026-10-27-export-tombstones-and-grace.md) 的规则重新造出「缓存 + 宽限期」并存。
- 导入互斥与预同步：审计发现第二次导入会被第一次的 `await runFullSync` 打开可重入窗口，且 `syncing` 会让预同步静默跳过。本轮加模块级 `importBusy`，无缓存预同步先等 `waitForCurrentSync()`；确认导入时捕获 `pkg.user.id` 与 token，预同步也用这组值，避免拿 B 的星标列表决定 A 的数据去向。
- 导出：`GM_download` 原先没接 `onerror`，TM 未开启下载时可能只打印成功日志；本轮接 `onerror` 并给导出整体加 try/catch。导出开始时固定 owner。
- 审计提到的「被跳过的预同步是等待还是中止」：本轮选等待在途同步（`waitForCurrentSync`）；仍然失败则中止导入，不写入。

### 账号归属与旧凭据完成

- 审计的 R13：操作开始未固化 owner，`await` 期间换 token / 登出会让多键提交拆到两个账号；同步的 `meta.accountId` 还可能记成新账号。
- 本轮方案选择：**操作开始捕获 `{ token, owner }`，之后即使换 token 仍用旧凭据/旧归属完成**（用户要求），而不是「发现变化就放弃」；这样用户已经点击的意图不会因另一个标签页切 token 而丢失，也不会把数据写错账号。
- 存储函数（`loadAllTags` / `saveTags` / `loadAllNotes` / `saveNote` / `loadPendingDelete` / `savePendingDelete` 等）接受可选 owner；不传则保持当前归属。同步捕获 token 与 owner；`prepareResolvedRestore` 显式 owner 时不再因当前 token 变化而拒绝；没有显式 owner 时仍保留「当前归属已变则拒绝」的旧保护。
- 旧操作完成后的重画（卡片、编辑器提交、恢复窗口检查/删除、同步简报/重绘）先比较 `owner === getStorageUserId()`；不同则不拿当前账号数据重画旧视图。编辑器重建自己的卡片时使用渲染时捕获的 owner。
- 导入的成员关系判据仍是**共享的整表 cache**（风险 14）；预同步已按导入账号捕获 token/owner 执行，但预同步失败或 cache 属于另一账号时，数据去向仍可能按旧 cache，列为残余。

### UI 批次、取消与收尾

- 恢复批次状态提升到 `restoreMenu.ts` 模块级：批次运行中 TM 菜单重开窗口直接拒绝（避免绕过「禁止关闭」再起一批）；批次结束/异常都复位。
- 单行检查加行级 busy：检查在途时同一行禁删（批量删除/批量检查也一样）；检查取消/结束复位。批量检查与单行检查互斥（同一套 `activeRowChecks`）。
- 批量恢复取消接入 `AbortSignal`：排队中条目 `cancelQueued`（已发出的写不回滚），批量循环遇到 cancelled 停止后续；`restoreOne` 开始确认 pending 仍在；队列内部异常不再伪装成「已取消排队」（否则批量会静默停住）。
- 恢复/单条恢复补 `.catch` / `finally`；窗口关闭后不拿游离节点当反馈；通知动作执行期间暂停 3s 计时。
- `pagehide` 自动提交内联草稿（用户要求）：只在编辑器存在期间注册监听，遵守 [窄视口惰性](2026-10-02-narrow-viewport-lazy.md)；`pagehide` 只在真实卸载时触发，**不覆盖崩溃/断电/Turbo 同帧导航**，不能当崩溃保险。审计曾把 `pagehide` 与 [挂起重绘](2026-10-22-defer-rerender-while-editing.md) 的「不抢救式提交」放在一起讨论：后者针对重绘前 flush，`pagehide` 针对真实卸载，与之不冲突。
- 墓碑卡本地 unstar 失败时回滚乐观星标外观；检查在「远端加星成功但本地清墓碑写盘失败」时不再报 recovered/移出行，而是保留行并提示重试。
- 导入 marker 在当前归属为空且 marker 属于某账号时不消费（避免 A 的线索在无归属会话里被清掉）。
- 恢复等待过期项时文案写「已到期，待同步确认」；删除异常失败有提示；批量删除检查行级 busy。

## 方案

### 逐项改动面

| 文件 | 改动 |
|---|---|
| `src/storage/pendingDelete.ts` | 唯一的交接合并/收敛实现：`mergeTagLists` / `mergeNoteTexts`；`findPendingKey(s)` 支持数字键、名称键、源键；`markRepoStarred` 改为「先并集补活区 → 写 cache → 最后删 pending」，不覆盖 cache 元数据、清旧墓碑、归一名称键和名称键 cache；`markRepoUnstarred` 合并式写 pending（不重置未过期计时、空不覆盖非空、pending 优先并集），可带 `extraCacheKeys` 清除名称键缓存/活区；`reconcilePending()`；`prepareResolvedRestore` 接收显式 owner；`cleanupExpiredUnstarred({ confirmed, owner })` 新语义；`listRestorable` 包含过期项并带 `expired`；`getPendingInGrace` 不再按墙钟隐藏，且正常路径不再逐卡读整表缓存（只有存在非数字键 pending 时才读）；`save*` 透传写入结果 |
| `src/starCheck.ts` | `confirmExternalUnstar` 复用 `markRepoUnstarred`（不再手写一套覆盖式写序）；`applyExternalUnstar` 接受 owner；归属切换时不重画旧卡片 |
| `src/fullSync.ts` | 操作级捕获 owner/token；B/C 用 `findPendingKey`（含名称键）；C 段对 cache 已有 + pending 的仓库补活区并删 pending；`saveRepoData` / `saveRepoCache` / meta 失败即抛错；meta 紧贴 cache 写入（先于通知/重绘）；成功且内容有变化的同步后 `cleanupExpiredUnstarred({ confirmed: true, owner })`；304 分支只做重复安全清理；`buildLocalSlices` 排除墓碑；导出 `isSyncRunning` / `waitForCurrentSync`；catch 文案不再声称「未改动任何数据」；归属切换时不发旧账号简报/不重画；清理删除 pending 后补重绘 |
| `src/storage/exportImport.ts` | 导入改为「最终 map 一次写」：先在内存规划 tags/notes/pending/cache，再每键写一次；新增 `stars_import_state` marker（全部成功后清空；无归属会话不消费别人的 marker）；墓碑段检查本地 pending；导入返回失败时抛错；owner 显式参数；导出固定 owner；`consumeImportIncompleteMarker` |
| `src/ui/exportImportMenu.ts` | 导入互斥（`importBusy`）；无缓存预同步先等待在途同步；确认时捕获 `pkg.user.id` 与 token，预同步也按它；应用时传 `pkg.user.id`；失败提示「可能已部分写入」；24h 文案改为「成功同步确认后才删除」；导出接 `GM_download.onerror`、整体 try/catch |
| `src/gm.ts` | 哨兵默认值判断 GM 缺键；LS 镜像改为每键信封 `{__gsmMirror,dirty,value}`（GM 失败/缺席写 dirty，读取优先 dirty 并补写；GM 成功清 dirty；双失败保留旧镜像；GM 读失败不用 LS 覆盖 GM）；敏感键永不读/写镜像；`gmSet` 返回 `{ok,gm,ls}`；`GM_download` 接 `onerror` |
| `src/storage/tags.ts` / `notes.ts` / `repoCache.ts` | `save*` 返回写入结果；owner 可选参数；新增 `saveAllTags` / `saveAllNotes` 供导入每键一次写 |
| `src/storage/tombstone.ts` | `markRepoTombstone` / `clearRepoTombstone` 返回实际写盘结果；`removeTombstones` 先删 cache 并落盘，再清标签/备注；owner 可选参数 |
| `src/storage/accountIdentity.ts` | `rememberTokenIdentity` 返回结果；身份缓存写失败按 `unknown`；Token 保存/清除检查 `gmSet` 结果并新增 `save-failed`；`/user` 查询 20s deadline（覆盖 JSON 响应体） |
| `src/restore.ts` | `restoreOne` 接受 `{signal, credential, owner}`；排队期 abort 触发 `cancelQueued`；写前再查 abort；`RestoreOutcome.cancelled`；`restoreMany` 取消时停后续；开始前确认 pending 仍在；commit 失败文案；归属切换不重画旧卡；队列内部异常不再伪装成取消；通知创建时捕获凭据/归属 |
| `src/ui/cards.ts` | 点击时捕获 token/owner；队列/提交用捕获值，本地提交用远端解析出的数字 ID（名称键卡片不再新建名称键 cache）；本地提交失败可见（alert）；墓碑卡纯本地失败回滚乐观星标；归属切换不重画旧卡 |
| `src/ui/restoreMenu.ts` | 恢复批次状态提升到模块级（重开窗口被拒绝）；单行检查行级 busy 并禁删，批量检查不与单行检查并发；批量恢复传 AbortSignal；批量删除检查行级 busy；删除异常失败提示；恢复等待过期项文案「已到期」；列表按窗口打开时的 owner 读取；窗口打开捕获 token/owner；旧操作引起的 `applyFilters` 先判 owner 是否仍为当前 |
| `src/ui/notes.ts` / `src/ui/tagFilter.ts` | 编辑器按渲染时 owner 读/写/重画；保存失败保持编辑态 + alert；标签删除失败不变更 DOM；整表/单仓保存传 owner；归属切换后不重画整张网格 |
| `src/tombstoneCheck.ts` | 可选 `credential` / `owner`（检查用窗口/批次捕获的 token）；清墓碑写盘失败时保留行并提示 |
| `src/inlineEdit.ts` | 草稿合并按卡片 repoName 找名称键 pending；保存失败日志；`pagehide` 自动 `commitInlineEditors()`（只在编辑器存在期间注册） |
| `src/starWrites.ts` | 变异请求 20s deadline（覆盖响应体，防止正文停滞占死队列） |
| `src/ui/notifications.ts` | 动作执行期间暂停 3s 自动消失计时；完成后恢复 |
| `src/index.ts` | setup 时 `reconcilePending()` + 安全清理；消费未完成导入 marker 并提示；详情页同样收敛 |
| `src/constants.ts` | 新增 `stars_import_state` |
| `package.json` | 版本 4.26.0 → 4.27.0 |

### 本地权威数据交接（审计 R1、R2、R6、R19）

- 写序：恢复 = 先并集补齐活区 → 写 cache → 最后删 pending；unstar = 写 pending（含合并）→ 删 cache → 清活区；任何方向不先删唯一副本。
- `reconcilePending()` 是合并/收敛规则的唯一实现：加载时收敛、同步 C 段与清理路径复用同一套规则就地收敛，不额外重复整表扫描：
  - cache 有（非墓碑）+ pending：把 pending 并集补进活区，**保留 pending** 等远端确认；
  - cache 是墓碑 + pending：**pending 优先**，删灰卡、保留 pending；
  - cache 无 + pending：pending 为唯一权威，把活区并集进去后清空活区（消除孤儿）。
- 同步自愈：B 段对远端出现的仓库按数字 ID 或可确认的全名找到 pending 并 `markRepoStarred`；C 段对「cache 已有且远端仍存在」的仓库同样补活区并删 pending；`markRepoStarred` 不覆盖 cache 已有元数据，只清旧墓碑、刷新名称。
- `markRepoStarred` 最后删 pending 前重新读取 pending，只删仍存在的键，避免用旧快照覆盖并发新增。
- `markRepoUnstarred` 的合并规则：标签并集、pending 在前；备注并集；`unstarredAt` 取未过期条目中最早的时刻，全部过期或没有活条目时用 `now`；`tombstone` 字段在搬入 pending 时剔除（用户主动取消后恢复不应还是灰卡）。
- 卡片提交使用远端解析出的数字 ID；`markRepoUnstarred` 可带 `extraCacheKeys` 清源缓存/活区；`prepareResolvedRestore` 支持旧凭据/归属，并在提交时按源键/全名找 pending。

### 宽限期清理（审计 R4、R10、R28）

- `listRestorable` / `getPendingInGrace` 不再按墙钟隐藏过期项；过期条目显示「已到期，待同步确认」，仍可手动恢复。
- 加载/详情页：`cleanupExpiredUnstarred()` 只做重复安全清理（cache 有且非墓碑时先把 pending 并集写回活区再删 pending；cache 缺失一律不删）。
- 只有成功且内容有变化的同步之后才 `cleanupExpiredUnstarred({ confirmed: true })` 删除剩余过期 pending；全 304 不算确认；无 Token/同步失败 ⇒ 过期备份保留。
- 名称键（合法的 `owner/repo`）不参与自动删除，保留在窗口里等用户处理。
- 清理后把「是否真的删了 pending/补了活区」计入同步重绘条件（否则卡片可能停在「只读待清理」直到下一次交互）。
- 导出包 `data.grace` 仍只导出未过期条目；`restorePendingFromExport` 仍丢弃已过期包内条目。

### GM 存储层（审计 R3、R14）

- `gmGet` 用专用哨兵判断 GM 缺键（合法 `{}` 不再被旧镜像复活）。
- LS 镜像改为每键信封 `{__gsmMirror:1, dirty, value}`；dirty 与值同一个 LS 键，不再有「先镜像后标记」的崩溃窗。
- GM 写失败/缺席时写 dirty 镜像，读取优先 dirty 并回写；GM 成功时清除 dirty（崩溃在 GM 成功与清 dirty 之间时两者同值，无害）；GM+LS 双失败保留旧镜像；GM 读失败时不拿 LS 覆盖 GM；敏感键永不读写镜像。
- `gmSet` 返回 `{ok, gm, ls}`；编辑器/导入/Token 保存失败可见（编辑器 `save-failed`、保持编辑态；导入不报成功/保留 marker；Token 保存/清除返回失败）。
- 写入请求 20s deadline（`starWrites`）覆盖响应体；`/user` 身份查询 20s deadline 覆盖 JSON 响应体；`GM_getValue` 异常回退 LS；`GM_download.onerror` 接入。

### 同步（审计 R5、R10、R26）

- `buildLocalSlices` 排除墓碑（修复 hybrid 304 误清墓碑、计数错位；已用 API 夹具实测复现并修复）。
- meta 紧贴 cache 写入（同一同步任务内，先于通知/重绘）。
- 提交失败抛错、不再谎称「未改动任何数据」；`isSyncRunning` / `waitForCurrentSync` 供导入协调；owner 在同步开始时捕获。
- 归属中途切换时不发旧账号的简报/恢复通知、不重画网格；清理删除 pending 时补一次重绘。
- 跨标签页锁/cache rev 未做（用户要求不做）；`syncing` 仍只在本标签页；meta/cache 仍可能交错。

### 导入 / 导出（审计 R11、R15、R18、R29）

- 导入先在内存规划四张最终 map、每键只写一次；新增 `stars_import_state` marker（成功清空、失败保留并在下次 Stars 页提示重导；当前归属为空时不消费别人的 marker）。
- 墓碑段遇本地 pending 跳过；导入互斥、预同步等待在途同步；确认导入时捕获 `pkg.user.id` 与 token，预同步也用它；导入/导出按 `pkg.user.id`；导出固定 owner；导出整体 try/catch，`GM_download.onerror` 已接。
- 保留「包内已过期宽限期直接丢弃」；本机过期未确认条目的本地可见性不改变导出包格式。

### 凭据 / 归属（审计 R13）

- 卡片、恢复窗口/逐条/批量、通知恢复、异常检查、导入、同步、编辑器、删除异常均捕获 `{token, owner}`；写回发起账号。
- 归属切换不重画旧卡片/网格（卡片、编辑器、恢复窗口的检查/删除、同步简报与重绘都有 owner 守卫）。
- 导入 marker 在当前归属为空且属于某账号时不消费；导入的成员关系判据仍是共享整表 cache。

### UI 批次与收尾（审计 R8、R9、R16、R17、R25、R27）

- 恢复批次状态提升到模块级；单行检查行级 busy 并禁删；批量检查与单行检查互斥；批量恢复 `AbortSignal` 撤销排队项；`restoreOne` 开始确认 pending 仍在。
- 恢复链路补 catch/finally；墓碑卡本地失败时回滚乐观星标；通知动作暂停 3s 计时；`pagehide` 提交内联草稿（随编辑器生命周期注册）。
- 窗口关闭后不拿游离节点当反馈；检查批次可关闭且不显示结果（既有语义）；恢复批次仍禁用关闭。

### 不采用的做法及原因

- **跨标签页 Web Locks + 异步化**：改动面大，且 2026-12-22 用户明确要求不做；接受 meta/cache 交错为已知残余。
- **cache/meta 合成一个键、`cacheRev` / digest**：未做；列为将来。
- **每仓库写前日志（WAL）/ 把 tags/notes/pending/cache 合成一个键**：复杂，未做。
- **恢复写前就把 pending 提前归一到数字键**：改为在提交时归一 + 按 fullName/源键匹配，保留现有冲突检查测试。
- **24h 到期即删**：改为等一次成功同步确认。
- **持久化内联草稿到 sessionStorage**：未做；仅允许 `pagehide` 自动提交。
- **缓存存在即允许编辑（`cache+pending` 卡片不再只读）**：未做；卡片在收敛前仍只读。
- **同步 B 段对名称键做全量归一、整表同步归一旧名称键 cache**：未做；新写入已阻断，卡片写/恢复路径可自愈。
- **对过期 pending 做定向 `checkRepoStarred` 核对**：未做；采用保守的「等下一次有内容变化的同步」。
- **无 Token 时用网页会话做只读对账**：未做。
- **`beforeunload` 草稿持久化、分页输入纳入编辑判据（R22）、自动探测冷却持久化（R24）、同步简报持久化（R7）**：未做。

## 状态

- 已实施，版本 **4.27.0**（2026-12-22）；分支 `master`。
- 构建与守卫：`npm run check` 通过（tsc + `scripts/verify-theme-tokens.cjs` + build）；`@grant` 仍为 5 项；dist **276.63 kB**（gzip 73.20 kB）；无新增颜色字面量。
- 纯逻辑 / API 测试：
  - `npm run test:exportimport` → **240 通过 / 0 失败**。新增：
    - `[18]` 恢复/unstar 的 pending 优先并集、空不覆盖、时间不重置、R2 竞态、R6 reconcile、恢复半途崩溃态的远端确认；
    - `[19]` 过期 pending 的可见性、加载时不删、确认删除、名称键不自动删、cache 有时的重复安全清理；
    - `[20]` 墓碑导入 + 本地 pending 跳过、显式 owner 写 111、marker 清空；
    - `[21]` GM 默认 `{}` 不回灌旧镜像、GM 失败/LS 成功返回 ok 并回读、敏感键忽略 LS；
    - `[22]` 未完成导入 marker 的归属匹配与消费、当前归属为空不消费非空归属的 marker；
    - 另补 `[18]` 名称键 cache/pending 归一到数字键（含无 pending 的 star 成功路径）、`[21]` 信封 dirty、双失败保留旧镜像、GM 读失败不覆盖 GM。
  - `npm run test:api` → **47 通过**。新增/调整：
    - hybrid 304 切片排除墓碑（墓碑保留、条目不增不减、count 正确）；
    - 同步 B 按名称键恢复 pending 并归一到数字键；
    - 全 304 不删除过期 pending；有内容变化的同步确认后才删除；
    - 批量恢复测试为 R17 的 pending 存在性检查补种子；
    - 写请求响应体停滞、`/user` 身份 JSON 正文停滞的 20s deadline（两条新回归）；
    - 排队中的恢复被 `AbortSignal` 取消时不会发出请求（新回归）。
- 浏览器夹具（`file://`，Chrome + agent-browser-cli）全部 `errors: []`：
  - `assert-tombstone-check.js`：批量检查/取消/关闭/删除/恢复（原有行为）。
  - `assert-restore-links.js`：恢复窗口行内直链（4 行 + fallback + 关闭）。
  - `assert-keep-page.js`：第 2 页标签增删后页码保持。
  - `assert-defer-rerender.js`：编辑会话挂起重绘 + 兑现 + teardown + unstar 只读。
  - `assert-edit-click.js`：A–E 五个受信任/合成点击场景。**必须前台聚焦**：`document.hasFocus() === false` 时 E 会假失败（textarea 不获焦），需先 `Page.bringToFront`（`allowFocus: true`）再跑；这与既有文档的「后台标签页失真」一致。
- 残余风险与边界：
  - 未在真实 `github.com` 页面端到端复验；夹具均为 `file://`；未做多标签页并发（Web Locks 明确不做）、断电/杀进程真机、浏览器扩展存储撕裂。
  - **跨标签页无锁**：整表读写仍可能丢更新；同步 meta/cache 仍可能交错；`syncing` / 冷却仍只在本标签页；恢复 PUT 在途时另一页清理的竞态没有锁保护。
  - UI 新竞态修复（恢复批次重开、行级 busy、取消排队）无新的浏览器回归用例（纯逻辑部分有 API 测试覆盖取消信号；UI 行为未自动化）。
  - 导入仍按既有规则丢弃已过期宽限期条目（包内与本机过期条目）；本机过期条目在导入时仍按「不存在」参与合并；`buildGrace` 仍不导出过期条目。
  - 名称键 pending 若仓库改名且从未手动恢复，不会自动匹配/删除，会一直留在窗口；**旧版本留下的名称键 cache 不会被整表同步自动归一**（新写入已阻断；卡片写/恢复路径可自愈）。
  - 卡片 `cache+pending` 在自动收敛前仍可能短暂只读。
  - 无 Token / 无成功同步时过期 pending 长期保留（可见）；这是数据安全优先的取舍。
  - 导入仍以共享 cache 的成员关系为判据（风险 14）；预同步失败或 cache 属于别的账号时，数据去向仍可能按旧 cache。
  - 单键 `GM_setValue` 的原子性/刷盘时机仍是平台假设；GM 与 LS 仍是两个持久通道（信封消除了标记窗口，极端双通道/跨标签页竞态仍不是事务）。
  - 退出/关页 `pagehide` 自动提交草稿未在真机验证；崩溃/断电/Turbo 同帧仍可能丢未失焦草稿。
  - 真实 `GM_download` 的 `onerror` 回调未在 TM 侧真机触发验证；`/user` 与写请求的 20s deadline 只在 mock 网络层验证。
  - R7（同步简报持久化）、R22（分页输入纳入编辑判据）、R24（探测冷却持久化）未做；R23（单键原子性）为平台边界；R30（`accountId` 只写不判）未改。
  - R27 只做了通知动作期间暂停 3s 计时；`liveNotices` 的清理未做。
  - 合并备注可能产生空行连接的多段文本；编辑器的 owner 是渲染时捕获而非点击时。
- 回滚：本轮新增 `stars_import_state` GM 键与 localStorage 每键信封，未改 GM 侧主数据的结构；旧版本无法识别 LS 信封与 `stars_import_state`，回滚代码前应清理 `github-star-manager::` 前缀的 localStorage 镜像键，GM 侧主数据不受影响。回滚未做端到端实测。
