# 0019 · 中断/崩溃鲁棒性加固：数据先有副本、失败可见、清理等同步确认

- 状态：已采纳（4.27.0，2026-12-22）
- 相关：`0015`（墓碑）、`0016`（导出包里的墓碑/宽限期）、`0018`（手动检查）、`0001`（导入合并）、`0010`（归属账号）、`0003`（恢复/24h 宽限期）、`src/storage/pendingDelete.ts`、`src/storage/exportImport.ts`、`src/gm.ts`、`src/fullSync.ts`、`src/restore.ts`、`src/ui/restoreMenu.ts`
- 触发：用户要求对「进行中的操作」在取消、关窗、崩溃/断电下的中间状态与恢复/清理做全面审计；随后对修复方案的裁定（2026-12-22）：
  1. 接受宽限期清理的「等待一次成功同步确认后再删除」新语义；
  2. 合并按 **pending 优先 + 并集**；
  3. **不做**跨标签页锁/异步化（接受 meta/cache 交错列为已知残余）；
  4. 换 token 后已排队/已打开的操作**继续用旧凭据完成**；
  5. **允许** `pagehide` 自动提交内联草稿。

## 背景

审计（`docs/robustness-audit-2026-12-16.md`）发现：写入是多个 GM 键的同步顺序写，没有事务/日志/锁；恢复方向 `cache → tags → note → 删 pending` 在 cache 已写、标签未写之间崩溃会丢标签；unstar 方向会无条件用活区覆盖已有 pending；`gmGet` 把“GM 值等于默认 `{}`”误判成“GM 缺键”并用旧镜像回灌；无 Token 时没有对账路径；多标签页整表读改写无协调；等等。修复方案见 `docs/robustness-fix-proposals-2026-12-16.md`。

## 决策

### 1. 本地权威数据交接（D42 核心）

`src/storage/pendingDelete.ts` 是合并/收敛规则的**唯一实现**：

1. **写序**：恢复 = 先并集补齐活区 → 写 cache → 最后删 pending；unstar = 写 pending（含合并）→ 删 cache → 清活区；任何方向不先删唯一副本。
2. **合并**（用户裁定 pending 优先 + 并集）：标签去重并集，pending 在前；备注并集，一方为空取另一方，一方包含另一方取超集，两个不同非空文本用空行连接；`unstarredAt` 不因合并重置（已过期按新 unstar 计时）。
3. **`reconcilePending()`**：加载时收敛；同步 C 段与清理路径复用同一套合并规则就地收敛，不额外重复整表扫描——
   - cache 有（非墓碑）+ pending：把 pending 并集补进活区，**保留 pending** 等远端确认；
   - cache 是墓碑 + pending：**pending 优先**，删灰卡、保留 pending；
   - cache 无 + pending：pending 为唯一权威，把活区并集进去后清空活区（消除孤儿）。
4. **同步自愈**：B 段对远端出现的仓库按数字 ID 或可确认的全名找到 pending 并 `markRepoStarred`；C 段对“cache 已有且远端仍存在”的仓库同样补活区并删 pending；`markRepoStarred` 不覆盖 cache 已有元数据，只清旧墓碑、刷新名称。
5. **名称键**：B/C 按 fullName 匹配非数字键；`markRepoStarred` 在可确认目标时把源键并入数字键并清源活区/源 pending。旧名（改名后）无法匹配的名称键**不自动删除**（见清理规则）。

### 2. 宽限期清理（改写 `0003` 的“到期即删”）

- **到期 ≠ 立即删除**：`listRestorable` / `getPendingInGrace` 不再按墙钟隐藏过期项，过期条目显示“已到期，待同步确认”，仍可手动恢复。
- 加载/详情页：`cleanupExpiredUnstarred()` 只做**重复安全**清理——cache 有且非墓碑，先把 pending 并集写回活区再删 pending；cache 缺失一律不删。
- 只有**成功且内容有变化的同步之后**才 `cleanupExpiredUnstarred({ confirmed: true })` 删除剩余过期 pending；**全 304 不算确认**（只做重复安全清理）。无 Token/同步失败 ⇒ 过期备份保留。
- 名称键（合法的 `owner/repo`）不参与自动删除（无法用数字 ID 证明远端未 star，可能只是改名没匹配上）；保留在窗口里等用户处理。
- `cleanupExpiredUnstarred()` 返回是否真的删除了 pending/补了活区；同步在清理后把它计入重绘条件（否则卡片可能停在“只读待清理”直到下一次交互）。
- 导出包 `data.grace` 仍按 `0016` 只导出未过期条目；`restorePendingFromExport` 仍丢弃已过期包内条目（`0016` 未改）。

### 3. GM 存储层

- `gmGet` 用专用哨兵判断 GM 是否**缺键**（不再比较“值 == 默认值”），合法存着 `{}` 不会被旧镜像复活。
- localStorage 镜像改为**每键信封** `{ __gsmMirror: 1, dirty, value }`：dirty 与值写在同一个 LS 键，不再有“先写镜像、再写 dirty 标记”的崩溃窗。GM 写失败/API 缺席时写 dirty 镜像；下次读取优先 dirty 镜像并尽量补写 GM，成功后清 dirty。
- 写入顺序：先写新值 dirty 镜像 → 写 GM → GM 成功清 dirty；崩溃在“镜像已写、GM 未写”时下次读取会补写 GM（等于完成这次写），崩溃在“GM 已写、dirty 未清”时两者同值，无害。GM+LS 双失败**保留旧镜像**（可能才是上一份最新副本），不再误删。
- `GM_getValue` 抛错时不用 LS 覆盖 GM（只读回退）；GM 真正缺键才迁移 LS。`GM_setValue` / `download` 等失败结果透传给关键调用方；本轮还让**写请求与 `/user` 身份查询的 20s deadline 覆盖响应体**（原先只覆盖响应头，正文停滞会永久占住变异队列 / 身份单飞）。
- 敏感键（`github_pat`）永不读/写镜像，历史镜像一律清除；GM 失败即为失败。
- `gmSet` 返回 `{ ok, gm, ls }`；`saveTags/saveNote/savePendingDelete/saveRepoCache/saveAll*` 透传。编辑器/导入/Token 保存等关键路径失败时可见（alert/保持编辑态/不报成功/中止导入）。
- 写入请求加 20s deadline（`starWrites`）；GM 读取 `GM_getValue` 异常回退 LS；`/user` 身份查询也加 20s deadline。

### 4. 同步

- `buildLocalSlices` **排除墓碑条目**（墓碑不在远端列表里，混入 304 切片会被当成远端条目并误清墓碑；已用 API 夹具实测复现并修复）。
- 旧版本可能留下“名称键 cache”条目；本轮阻断新写入（卡片成功提交改用解析出的数字 ID）并在 `markRepoStarred`/`markRepoUnstarred` 的写路径把名称键 cache/pending 并入数字键；**整表同步不自动归一旧名称键 cache**，列为残余。
- meta 写入紧贴 cache 写入（同一同步任务内，先于通知/重绘），减少“数据已变、基线未写”。
- 归属在同步期间切换时，不发旧账号的同步简报/恢复通知、不重画网格（数据已写入发起账号；缓存是全局的，重画会串标签）。
- **未做**跨标签页锁/cache rev（用户裁定不做）：两个标签页仍可能交错出 meta 新/cache 旧；`syncing` 仍只在本标签页。README/AGENTS 将此列为已知残余。
- 同步开始时捕获 token 与 owner；提交/清理/accountId 使用捕获的 owner。

### 5. 导入 / 导出

- `applyImportPackage` 先在内存规划出 tags/notes/pending/cache 四张最终 map，**每键只写一次**；写前落 `stars_import_state` 标记，全部成功后清空；失败保留标记，下次 Stars 页加载提示重导。写入顺序：pending → tags → notes → cache（数据先、墓碑缓存后）。
- 导入墓碑前检查本地 pending（数字键或可确认名称键）；有 pending 则跳过墓碑（避免 `0016` 导入重新造出“缓存+宽限期”并存）。
- 导入互斥；无缓存时的预同步若已有同步在跑，先等它结束（`isSyncRunning` + `waitForCurrentSync`）。确认导入时捕获 `pkg.user.id` 与 token；预同步（包括确认后换 token 的情况）也用这组值，避免拿 B 的星标列表决定 A 的数据去向。
- 导入捕获 `pkg.user.id` 作为归属并显式传给所有写；导出开始时固定 owner。
- `GM_download` 接 `onerror`；`doExport` 用 try/catch。
- 保留 `0016` 的“包内已过期宽限期直接丢弃”；本机过期未确认条目的本地可见性不改变导出包格式。

### 6. 账号/凭据捕获（改写 `0010` 的“只按当前归属”）

- 卡片点击、恢复窗口打开、逐条恢复、批量恢复、通知里的恢复、异常检查、导入、同步、编辑器、导出/删除异常：**操作开始捕获 `{ token, owner }`**，之后即使换 token 仍用旧凭据/旧归属完成（用户裁定）。
- 存储函数（`loadAllTags/saveTags/loadAllNotes/saveNote/loadPendingDelete/savePendingDelete/...`）接受可选 owner；不传则保持当前归属。同步捕获 owner 后用于 pending/tags/accountId；`prepareResolvedRestore` 显式 owner 时不再因当前 token 变化而拒绝。
- 旧操作完成后的重画（卡片、编辑器提交、恢复窗口的检查/删除、同步简报/重绘）先比较 `owner === getStorageUserId()`；不同则不拿当前账号数据重画旧视图。编辑器重建自己的卡片时使用渲染时捕获的 owner。
- 归属切换后不拿当前账号数据重画旧卡片（`syncCardAfterStarChange` 仅在 owner 仍为当前时执行）；数据已写回发起账号，下次进页/同步对齐。

### 7. UI 批次与收尾

- 恢复批次状态提升到 `restoreMenu` 模块级：批次运行中 TM 菜单重开窗口直接拒绝（避免绕过“禁止关闭”再起一批）；批次结束/异常都复位。
- 单行检查加行级 busy：检查在途时同一行禁删（批量删除/批量检查也一样）；检查取消/结束复位。
- 批量恢复取消：`AbortSignal` 进入 `restoreOne`，排队中条目 `cancelQueued`（已发出不回滚），批量循环遇到 cancelled 停止后续。
- `restoreOne` 开始确认 pending 仍在（旧通知/旧窗口不再对已清理条目发远端加星）；过期但未确认条目仍允许手动恢复（与清理规则一致）。队列内部异常不再伪装成“已取消排队”（否则批量会静默停住）。
- 批量检查与单行检查互斥（单行检查在途时批量检查拒绝），与行级删保护同一套 `activeRowChecks`。
- 恢复/单条恢复补 `.catch`/`finally`；窗口关闭后不拿游离节点当反馈。
- 通知动作执行期间暂停 3s 计时；`pagehide` 时 `commitInlineEditors()`（只在编辑器存在期间注册，遵守 D18）。
- 墓碑卡本地 unstar 失败时回滚乐观星标外观；墓碑检查在“远端加星成功但本地清墓碑写盘失败”时不再报 recovered/移出行，而是保留行并提示重试。
- 导入 marker 在当前归属为空且 marker 属于某账号时不消费（避免 A 的线索在无归属会话里被清掉）。
- 导出整体 try/catch（`buildExportPackage`/Blob/下载抛错都提示且不下载）。
- 仍不做：`beforeunload` 草稿持久化（sessionStorage）、分页输入纳入编辑判据（R22）、自动探测冷却持久化（R24）。

## 后果 / 已知残余

- 无 Token 且没有成功同步时，过期 pending 会长期保留（可见）；这是数据安全优先的取舍。
- 导入仍按 `0016` 丢弃已过期宽限期条目（包内与本机过期条目）；本机过期条目在导入时仍按“不存在”参与合并（既有 D39 规则未改）。
- 跨标签页无锁：整表读写仍可能丢更新；同步 meta/cache 仍可能交错（用户裁定接受）。
- 导入的成员关系判据仍是**共享的整表 cache**（风险 14）；预同步已按导入账号捕获 token/owner 执行，但若预同步失败、或 cache 属于另一账号，导入仍可能按旧 cache 的成员关系决定标签写活区还是进宽限期。
- 单键 `GM_setValue` 的原子性/刷盘时机仍是平台假设。
- 合并备注可能产生空行连接的多段文本；卡片在“cache+pending”自动收敛前仍可能短暂只读（清理/同步会收口）。
- 名称键 pending 若仓库改名且从未手动恢复，不会自动匹配/删除，会一直留在窗口（不丢数据）。
- `syncing`/锁只在单标签页；双标签页仍可能各自发一次读同步/写操作。
- 真实 GitHub 页面/多标签页/断电中断未端到端复验；验证见 `docs/plans/2026-12-22-robustness-hardening.md`。

## 被否决/未采纳的备选

- 跨标签页 Web Locks + 异步化（用户裁定不做）。
- cache/meta 合并为一个键、cacheRev/digest（未做；列为将来）。
- 每仓库的写前日志（WAL）/把 tags/notes/pending/cache 合成一个键（复杂，未做）。
- 恢复写前就把 pending 提前归一到数字键（改为在提交时归一 + 按 fullName/源键匹配，保留现有冲突检查测试）。
- 24h 到期即删（旧 `0003` 行为）：放弃；改为等到一次成功同步确认。
- 持久化内联草稿到 sessionStorage（未做；仅允许 `pagehide` 自动提交）。
