# GithubStarManager 鲁棒性修复方案（待审）

- 对应审计：[`docs/robustness-audit-2026-12-16.md`](robustness-audit-2026-12-16.md)（4.26.0 / `b27c3c7`）
- 本文只给方案，**未改任何源码**；按“修复包”组织，包内再给“最小版 / 推荐版 / 备选 / 验证 / 需裁定”。
- **实施状态（2026-12-22）**：用户已裁定：R4 新清理语义接受、合并 pending 优先 + 并集、不做跨标签页锁/异步化、换 token 用旧凭据完成、允许 pagehide 自动提交。已按这些裁定落地为 4.27.0（决策 `docs/adr/0019`，验证 `docs/plans/2026-12-22-robustness-hardening.md`）；未做项见该 ADR 的“已知残余”。
- 标 🔴/🟠/🟡 沿用审计报告的严重度。修复包的结论是：**优先把“会丢本地权威数据”的问题按不变量修掉，再谈持久化加固与体验边界**。

---

## 0. 设计原则与验收不变式

### 0.1 修复后必须成立的不变式

| 编号 | 不变式 |
|---|---|
| I1 | **删除唯一副本前必须先有副本**：删除 pending 前，其 `_tags`/`_note` 要么已经写回活区（且 cache 已恢复），要么远端已确认“未 star”且已按 24h 规则到期。 |
| I2 | **空不覆盖非空**：任何一次“合并/迁移”都不能用空数组/空串覆盖已有的非空标签/备注；也不能用旧备份覆盖活区里更新的非空值。 |
| I3 | **无稳定并存态**：`cache` 与 `pending` 并存、`cache` 已删而活区仍有数据，都是“待收敛态”，必须在加载、同步、清理时被识别并收敛，不能长期停留。 |
| I4 | **落盘顺序**：unstar 方向先写备份再清空；恢复方向先写回活区/缓存再删备份；任何方向都不得先删唯一副本。 |
| I5 | **恢复依赖可判定**：本地数据转移的自动收敛只在“远端已确认”或“数据已在别处有副本”时发生；不能只凭墙钟或仅凭本地猜测删数据。 |
| I6 | **失败可见**：关键写入（标签/备注/宽限期/cache）失败不能静默继续，也不能向用户报“完成”。 |

### 0.2 约定

- 不改变 D6/D7（远端权威 / 本地权威）、D10（串行队列、不自动重试）、D34（ID 优先）、D38/D41（墓碑/手动检查）的语义。
- 不为修这些问题新增**用户可见的常规 UI**；只增加必要的错误提示/状态文案（F3 例外，见该包）。
- “推荐版”优先使用现有 `@grant` 与 GM 存储；需要平台能力（如 Web Locks）的方案会标注“先验证”。
- 审计完成后又**实测确认了一个与 R5 相邻的现存缺陷**（`buildLocalSlices` 未排除墓碑，hybrid 同步会误清墓碑），已补记在审计报告 §8，由 F4 处理。

---

## 1. 逐问题索引

| 问题 | 推荐方案 | 关键裁定/风险 |
|---|---|---|
| R1 恢复到一半丢标签/备注 | **F1**：写序调整 + 合并规则 + 加载/同步/清理三处收敛 | 合并优先级；是否让 cache+pending 的卡片可编辑 |
| R2 unstar 覆盖已有 pending | **F1**：`markRepoUnstarred` 合并式写入（空不覆盖），保留 `unstarredAt` | 现有活跃数据更新时以谁为准 |
| R3 GM/镜像默认值歧义、失败静默 | **F2**：哨兵默认值 + `dirty` 镜像标记 + `gmSet` 返回结果 | 是否新增 localStorage 的 dirty 标记；失败时 UI 行为 |
| R4 无 Token 无对账 / 清理先于同步 | **F3**：清理只在成功同步后做“已确认删除”；加载时只做无损收敛；过期未确认条目保持可见 | **24h 规则的产品语义变化** |
| R5 多标签/整表 RMW/同步基线分裂 | **F4**：墓碑不进切片 + 提交段跨页锁 + 提交顺序；可选 cache rev | Web Locks 在 TM 沙箱的可用性；异步化范围；锁不可用时的退路 |
| R6 孤儿活区永不清理 | **F1**：加载时把 cache 无、pending 有的活区并入备份后清空 | 并入时“pending 优先” |
| R7 同步中断后简报/通知丢失 | **F8**：可选持久化最近一次未报告摘要 | 是否值得新增一个存储键 |
| R8 重开窗口绕过恢复批次关闭 | **F7**：批次状态提升到模块级；重开时拒绝/取消/接回 | 关闭与取消的产品语义 |
| R9 单行检查 vs 删除竞态 | **F7**：行级 busy，检查中禁删（或等结算） | 是否允许删除时中断检查 |
| R10 名称键 pending 自动恢复盲区 | **F3**：同步 B 段按名称匹配；新条目优先写数字键 | 改名导致的名称不匹配（旧名称键无解，接受） |
| R11 墓碑导入 + 本地 pending 并存 | **F5**：导入规划阶段检查 pending，跳过墓碑；F1 兜底 | 本地 pending 已过期时算不算 |
| R12 删除异常先清标签后删卡 | **F1**（含 `storage/tombstone.ts` 小改）：先删 cache 再清数据（或加删除日志） | 删除语义下残留孤儿数据的取舍 |
| R13 账号中途切换 | **F6**：操作开始捕获 `{token, owner}` 并用显式 owner 写 | 队列中换 token 的行为；是否保留旧账号操作 |
| R14 写入失败静默/假成功 | **F2**：`gmSet` 返回结果；导入/Token/编辑处理失败 | 失败时编辑器是否保持打开 |
| R15 导入非事务无标记 | **F5**：最终 map 一次写 + 导入 marker + 重导提示 | 新存储键；写入顺序 |
| R16 批量恢复取消不撤销已排队 | **F7**：AbortSignal 进 `restoreOne`，排队期 `cancelQueued` | “已发出不回滚”的边界定义 |
| R17 通知恢复不校验宽限期、无 catch | **F7**：入口校验 + catch/finally | 过期但未清理的条目是否允许手动恢复 |
| R18 导入可重入/预同步被跳过 | **F5**：导入互斥 + 等待/拒绝被跳过的预同步 | 是等待还是中止 |
| R19 墓碑卡 unstar 崩溃后墓碑+pending | **F1**：并存态收敛（pending 优先） | 与 R11 同一规则 |
| R20 未失焦草稿丢失 | **F8**：可选；`pagehide` 只在真实卸载时触发（导航/刷新/关页），不覆盖崩溃/断电/Turbo 同帧 | 与 D36/D37 硬口径不冲突，是“未失焦草稿是否隐式提交”的交互决定；ADR 0013 已把跨刷新处理推迟 |
| R21 写请求无超时（已知） | **F8**：AbortController + 超时分类 | 超时后仍可能远端成功 |
| R22 分页输入被重绘失焦 | **F8**：另议（低） | 低优先 |
| R23 单键写入原子性假设 | 平台边界，不在本轮代码修复 | — |
| R24 冷却/在途同步不取消 | 低，可并入 F4 的锁方案 | — |
| R25–R27 通知/账号守卫等低项 | 低，F7/F8 附带 | — |
| R28 过期未清理条目可恢复 | **F3** 下变成正常语义（未确认仍可恢复） | 同 R4 |
| R29 导出结果不可知 | **F8**：接 `onload/onerror`、try/catch | — |
| R30 `accountId` 只写不判 | 不修；R13 修正后该字段才有可信基础 | — |
| 新发现：墓碑切片误清墓碑 | **F4-a**：`buildLocalSlices` 排除 `tombstone` 条目 | 无（纯 bug 修复） |

---

## 2. F1 · 本地权威数据交接的一致性收敛

**覆盖**：R1、R2、R6、R19（并缓解 R11/R12）。这是“崩溃后会不会丢标签/备注”的核心。

### 2.1 现状回顾（一句话）

- restore 写序 `cache → tags → note → 删 pending`，崩溃在中间时 `cache` 已有 → B 段跳过、C 段不看 pending → 24h 后备份被删（R1）。
- unstar 用当前活区**无条件覆盖**已有 pending（R2）。
- unstar 崩溃在 cache 已删、活区未清时，留下的活区在 24h 清理后仍然存在（R6）。
- `cache` 存在与否和 `pending` 的语义没有统一的“收敛函数”。

### 2.2 推荐方案（核心是“收敛函数 + 合并规则 + 写序”，不是加锁）

#### (a) 写序与“最后删备份”

- `markRepoStarred(repoId, resolvedName?)`、`prepareResolvedRestore` 的本地提交改为：
  1. **补齐活区**：仅当活区标签为空时写回 `entry._tags`；仅当备注为空时写回 `entry._note`（I2：不清空已有非空值）；写回后立即用**最新**的 pending（重新读）核对一次。
  2. 写 cache（含 `name` 等）。
  3. **最后**删除 pending（先重新 `loadPendingDelete()`，只删当前仍存在的 `repoId`，避免另一标签页的新增被旧快照覆盖）。
- `markRepoUnstarred` / `confirmExternalUnstar`：
  - `pending` 已存在且未过期：保留原 `unstarredAt`；`_tags`/`_note` 仅在**入参非空**时替换，空则保留旧值；`name` 用入参/旧值补空。
  - `pending` 已存在但已过期：按“不存在”建新条目（新 `unstarredAt`），数据仍按上一条规则合并（避免把过期条目里的用户数据直接丢）。
  - `confirmExternalUnstar` 在清空活区前，**先把当前活区并入 pending**（同样非空才覆盖），再删 cache、清空活区。
- 结果：
  - 恢复方向每个崩溃点：活区/缓存/备份至少有一处保有数据；备份总是最后删除。
  - unstar 方向每个崩溃点：备份先于清空，且之后的合并不会用空值覆盖。

#### (b) 新增 `reconcilePending()`（唯一收敛实现）

放在 `src/storage/pendingDelete.ts`（或新 `storage/reconcile.ts`，但必须只有一个实现）。按 `pending` 的每个 `key`：

| 状态 | 动作 |
|---|---|
| `cache[key]` 存在、非墓碑 | **cache 表示本地已 star**：从 pending 补活区（仅补空），**保留 pending**，等远端确认后再删（交给同步 C / cleanup） |
| `cache[key]` 存在、是墓碑（R19/R11） | 视为“pending 优先”：删除 cache 墓碑条目、保留 pending、活区按“cache 不存在”规则处理（见下）——待确认是否采纳，见裁定点 |
| `cache[key]` 不存在 | **pending 是唯一权威**：只把活区中“pending 为空”的字段并入 pending，然后清空活区（R6）；不动非空的 pending 字段 |

调用点：
1. `ensureStarsSetup()`（或等价的每次页面初始化）——同步前先做“无损收敛”（不删 pending）。
2. `fullSync` 的 **C 段**：对 `remoteMap` 里确认存在的仓库，如果对应 `pending` 存在 → 补活区、删 pending（R1 的自愈；ID 与名称键都要匹配，见 F3）。
3. `fullSync` 的 **A 段**：`confirmExternalUnstar` 的合并规则已覆盖；不再重复。
4. `cleanupExpiredUnstarred()` 删除前调用（见 F3 的删除条件）。
5. 任何 `markRepoStarred`/`prepareResolvedRestore` 开始处也可调用（幂等、便宜）。

> 不建议把 reconcile 做成“每个入口各写一遍”；否则规则会再次漂移。README/DEVELOPER 里对应的“唯一实现”位置要写清。

#### (c) `prepareResolvedRestore` 的名称键提前归一到数字键

- 在 `beforeWrite` 通过占用预检后、真正发写请求前：把 pending 条目从 `sourceKey`（名称）搬到 `target.repoId`（更新 `name`），一次 `savePendingDelete`。
- 之后的提交直接走数字键 `markRepoStarred`；每次重试/自愈都面对数字键（R10 的自动恢复盲区消失）。
- 提交时不再需要“第二次 inspect 必须全空”的严格检查；改成“目标若已有数据，只有与本次 pending 快照同源/相同才允许继续完成，否则保留备份并报冲突”。这一点是名称键路径的关键放宽，需谨慎实现。
- 若迁移 pending 后进程崩溃：数字键 pending 仍在（无 cache），下次同步 B 段/恢复窗口都能处理；不会丢数据。
- 不做迁移的版本：B 段在拿到远端 `repoId + full_name` 后按名称找到 pending，再调用数字恢复路径（至少要覆盖 `full_name` 匹配；仓库改名后旧名称键仍无解）。

#### (d) 卡片状态与 24h 只读的取舍

- 收敛后，`cache` 有、`pending` 有的状态会由同步 C（有 Token 时进页自动同步）或 F3 的“重复安全清理”解决；卡片最多只读一小段时间（有 Token）或到 24h 清理（无 Token）。
- **可选**：把 `getOwnPageCardState()` 改成“cache 存在则优先可编辑”，不再因 pending 存在而锁定。前提是 (a) 的合并规则生效（编辑会在 unstar 时并入备份）与 (c) 的收敛生效；否则会在外部取关时丢编辑。此项属于行为变化，建议**单独裁定**，不放进 F1 的最小版本。

### 2.3 修复后的崩溃窗口（恢复方向）

| 崩溃点 | 修复后状态 | 加载/同步/清理后的结果 |
|---|---|---|
| 活区 tags 已写 | cache 无、pending 有、活区 tags 有 | reconcile 以 pending 为准，把活区 tags 并入（若 pending 已有则不覆盖）并清空活区；下一次同步 B 恢复；**不丢** |
| 活区 tags+note 已写 | 同上 | 同上 |
| cache 已写、pending 未删 | cache+pending+活区已满 | C 段（远端有）补活区并删 pending；无同步时由 F3 的“重复安全清理”在 24h 后删 pending（数据已在 cache+活区）；**不丢** |
| pending 已删 | 正常 | — |

unstar 方向同理：无论崩在 pending 写、cache 删、活区清哪一步，备份先于清空、后续合并非空优先，I1/I2 恒成立。

### 2.4 验证与回归锁

- 现有 `tests/exportImport` 内存 GM 桩（`tests/exportImport/run.cjs:6-10`）已能加载 pendingDelete；新增一个“按 GM 写入点截断”的测试模块：
  - 对 `markRepoStarred`（4 个写点）、`markRepoUnstarred`（4 个）、`prepareResolvedRestore`、`confirmExternalUnstar`：每个前缀快照都跑 `reconcilePending()` + 模拟远端分支（A/C），断言 `pending`/活跃区的标签与备注从未同时为空。
  - 断言 `markRepoUnstarred` 在 pending 已有非空数据且活区为空时不改变 `_tags`/`_note`/`unstarredAt`。
  - 断言“cache 存在时 cleanup 不删除唯一副本”。
- 现有 `tests/api` 的墓碑/混合模式夹具继续跑；F3 的 name-key 匹配另加用例。
- 人工/夹具验证 `getOwnPageCardState` 在 cache+pending 下的只读行为（若采纳 (d) 则改断言）。

### 2.5 备选方案与不选原因

| 备选 | 评价 |
|---|---|
| **写前日志（WAL）**：恢复成功后写 `{op:'restore', entry}`，本地提交完再删；加载时重放 | 能覆盖所有本地提交崩溃，规则集中；但仍是多一次写，且“远端成功、还没写日志”的窗口依然要靠同步。复杂度显著高于 (a)+(b)，建议留作将来。 |
| **把 tags/notes/pending/cache 合成一个键** | 单键原子，最彻底；但存储形状、所有读取点、导出包、测试全部要改，且单键巨大；不推荐短期做。 |
| **在 `beforeWrite` 阶段就先写回活区/缓存** | 远端还没成功就改了本地，会造成“本地有星、远端无星”的伪恢复，违反 D6/D7；不可取。 |
| **只做写序调整，不做 reconcile** | 覆盖不了“cache 已写、活区未写”的崩溃（R1 仍丢数据），也覆盖不了 R2/R6；不推荐单独采用。 |

### 2.6 需要裁定的点

1. `cache` 有、`pending` 有、活区为空时，恢复合并采用“**只补空**”还是“取并集”（并集会带回用户在备份里删掉的旧标签，不建议）。
2. `cache` 墓碑 + `pending`：按“pending 优先（删灰卡、保留宽限期）”处理是否可接受？
3. 是否采纳 (d) 让 `cache` 存在的卡片在 pending 未清时仍可编辑。
4. R12 的删除顺序：先删 cache 再清数据（本方案倾向）还是先清数据再删卡？前者失败时留下隐形的孤儿标签/备注，后者失败时留下“灰卡无数据”。若不接受任一，需要给 `removeTombstones` 加删除日志/标记（更复杂）。

---

## 3. F2 · GM / localStorage 存储层

**覆盖**：R3、R14（并支撑 F5 的“导入失败即停”）。

### 3.1 方案 1（推荐）：哨兵默认值 + 脏镜像标记 + 写入结果

1. **默认值歧义**：`gmGet` 调 `GM_getValue(key, MISSING)`，`MISSING` 是专用哨兵（如 `'\u0000__gsm_missing__'`）。只有 GM 返回**这个哨兵**才视为“GM 无此键”；GM 存着 `{}` 就是 `{}`，不再触发迁移。类型上保证当前所有写入值都不是该字符串。
2. **脏镜像标记**（localStorage，不新增 GM 键）：`github-star-manager::__gm_dirty__` 记录“GM 未写入成功、localStorage 有更新值”的 key 列表。
   - `gmSet`：先写 GM；若 GM 可用且成功 → 清掉该 key 的 dirty 标记；若 GM 不可用或失败 → 写 LS 并标记 dirty（敏感键无镜像，只报失败）。
   - `gmGet`：GM 可用且该 key dirty → 读 LS；尝试把它写回 GM；成功则清 dirty，失败则**返回 LS 值**（不再是旧 GM 值）。GM 可用且不 dirty → 返回 GM（缺失才回退 LS/默认）。
   - LS 写失败：只删该 key 的镜像（防止将来 GM 缺席时读到错误旧值），不再标记 dirty；GM 是权威。
3. **返回值**：`gmSet` 返回 `{ ok, via }`（至少 `boolean`）；`saveTags`/`saveNote`/`savePendingDelete`/`saveRepoCache` 透传结果。关键调用方处理：
   - 编辑器：保存失败时保持编辑态 + 可见提示（不再静默关闭）。
   - 导入：任一关键键失败即视为导入失败，保留 marker（F5），不报“导入完成”。
   - Token 保存/清除：失败时不要返回 `saved`/`cleared`，不要撤横幅。
   - unstar/restore：任何一步关键写失败 → 停止后续清空/删备份（F1 的写序天然保证数据还有副本），并提示。

### 3.2 备选：值信封（带写入时间戳/版本）

- 所有值改成 `{v, w}`，`gmGet` 按 `w` 取新；彻底解决“GM 缺席期间写入”与默认值问题，但会改变所有值的形状、导出/导入、测试桩，代价大；不推荐本轮做。

### 3.3 修复后效果

- GM 为 `{}`、镜像是旧非空值：读取返回 `{}`（旧值不再复活）。
- GM 写失败、镜像成功：标记 dirty；下次读取优先 LS 并重试写回 GM；旧 GM 不再遮蔽新值。
- GM 曾整体缺席、后来恢复：脏标记会在恢复后把 LS 值迁回 GM（保留原有“环境转移”能力，但判据不再是“值等于默认值”）。
- Token 等敏感键没有 LS 镜像：GM 失败直接上报，不会假装成功。

### 3.4 验证

- 用现有 GM/lib 桩新增用例：
  - GM 缺失 + LS 有值 → 迁移；GM 有 `{}` + LS 旧值 → 返回 `{}`；GM 写抛错 + LS 成功 → 读回 LS 新值，且在 GM 恢复后写回。
  - LS 写抛错 + GM 成功 → GM 正常；LS 键被移除；之后 GM 完整时不被旧镜像污染。
  - 初始化/清除 token 的失败路径不返回成功。
- 断言现有 `tests/exportImport` 的“身份先于 token”写序用例不被破坏。

### 3.5 需裁定

- 是否接受 localStorage 的 dirty 标记新键（不涉及 GM、不涉及 @grant）。
- 编辑器写失败时是“保持编辑态 + alert”还是“关闭但通知”；前者更安全。
- 是否要把 `stars_repo_cache`/标签/备注也纳入敏感键（隐私边界，非本次修复必需）。

---

## 4. F3 · 宽限期清理与“无 Token”的恢复语义

**覆盖**：R4、R10、R28（并依赖 F1）。这一包会**改变 24h 规则的用户可见语义**，建议先裁定。

### 4.1 现状的三个问题

1. `ensureStarsSetup` 在进页自动同步**之前**就执行 `cleanupExpiredUnstarred()`（`src/index.ts:46-55, 191, 217`）——用户 25h 后打开页面时，备份可能在同步确认远端已 star 之前就被删。
2. 全量同步 / 自动同步都要求 PAT（`src/fullSync.ts:667-678, 1042-1049`）；仅用 Cookie 写星标的用户没有对账路径。
3. 清理只删 pending、不检查 cache/活跃区；`cleanupExpiredUnstarred` 是整表读改写，独立于同步。

### 4.2 推荐语义（Option A）

> **24h 到期后，要等一次成功同步确认“远端仍未 star”，才真正删除备份；没有同步能力（无 Token）或同步失败时，备份保留，过期条目继续可见（标注“已到期，待同步确认”）。**

- 加载时：只做 F1 的“重复安全清理”——`cache` 存在且数据已（经补齐）存在于活区时，才可删除过期 pending；**cache 不存在时一律不删**。
- 同步成功后：调用 `cleanupExpiredUnstarred({ afterSync: true })`。此时 A/B/C 已处理远端存在的条目；剩余过期 pending 即为“远端确认未 star”，按 24h 规则删除。
- **全 304（unchanged）不算“确认”**：304 只能证明远端列表与上次基线一致，而在本地 cache 被改过、或存在历史脏状态时无法证明某个 pending 仓库不在远端（这是 R5 要修的另一半）。两种安全处理，二选一：
  - **保守版（推荐先做）**：不删除，过期 pending 继续保留/可见，等下一次有内容变化的同步再确认；
  - **定向核对版**：若存在已过期 pending，对这几个仓库做一次受限的 `checkRepoStarred`（数量很小、复用现有 401/限流处理）：远端已 star → 走恢复；确认未 star → 删除；无法判定/无 Token → 保留。该核对不依赖“cache 即远端”的假设，代价是极端情况下多几次 GET。
- 无 Token / 同步失败：不删除 pending；`listRestorable` 仍展示（`remainingMs ≤ 0`，文案改为“已到期，待同步确认”）；`getPendingInGrace` 仍返回（卡片/恢复窗口可读）；`buildGrace` 是否导出这类条目见裁定。
- 细节页的清理：保留“重复安全清理”，不做破坏性删除；完整清理只在成功同步后。
- 修复 `cleanupExpiredUnstarred` 调用顺序：删除 `ensureStarsSetup` 里的无条件调用，改为 F1 的收敛；在 `runFullSync` 成功收尾时调用完整清理。
- 长期不打开 Stars 页/没有 Token 的用户：pending 会一直存在（可见）。这是“数据安全 > 存储整洁”的取舍；可另给手动清理入口（恢复窗口删除行）——当前 UI 没有，需裁定是否新增。

### 4.3 备选（Option B，最小改动，不推荐）

- 保留 24h 按墙钟删除，但把清理挪到“进页自动同步尝试之后”，并在无 Token/同步失败时跳过删除。这样无 Token 的过期条目会**既不被删也不可见**（`listRestorable`/`getPendingInGrace`/`buildGrace` 都按过期过滤），数据只留在存储里——不可接受，除非同时改可见性；所以仍会走到 Option A 的一部分。不推荐。

### 4.4 名称键 pending（R10）

- 全量同步 B 段：对远端存在、cache 不存在的条目，除了 `pending[repoId]`，还要按 `pending` 中的 `name`/`_name` 与 `it.path`（full_name）精确匹配；匹配后走 F1 的“归一到数字键 + markRepoStarred”路径。
- 新写入的 pending：**优先数字 ID**。他人页 `domRepos.ts:107` 的 `repoId = ... || name` 回退会让当前版本产生名称键；若 `viewerCache` 能按 name 找到数字 ID，就用数字 ID；找不到时是否继续允许写名称键（历史兼容）需裁定。
- `getPendingInGrace(repoId)` / 列表匹配：按数字键与 name 双查（或先归一），保证卡片状态与窗口一致。
- 改名后的旧名称键：没有数字 ID 时无法自动匹配，仍可能 24h 后丢失；接受为遗留边界，除非让名称键条目永不自动删除（更保守，但会累积）。

### 4.5 验证

- 夹具/单元：
  - 无 Token、`unstarredAt = now-25h`、无同步 → pending 不被删且列表/窗口可见；有 Token、同步成功且远端无该仓库 → 被删；远端有该仓库 → B 恢复、pending 删除。
  - 进页顺序：触发 auto 同步时，先同步后清理（断言清理前 B/C 已执行）。
  - 名称键 pending + 远端有同名仓库 → 恢复成功。
  - 清理与恢复的跨标签页竞态（可在 F4 的锁下验证）。
- 注意：现有 `tests/exportImport` 的“已超时直接丢弃”与 `restorePendingFromExport` 语义不应被改动；只改**本机清理/可见性**。是否把“过期但未确认”的条目写入导出包需单独决定。

### 4.6 需裁定（重要）

1. 是否接受“24h 后还要等一次成功同步才删除”的新语义（Option A）。
2. 无 Token 用户的过期 pending 是否继续展示/允许恢复；是否新增“永久保留”的提示/手动清理入口。
3. `buildGrace` 是否导出“过期未确认”条目（若导出，导入侧当前会丢弃，需要一并对齐）。
4. 名称键的长期策略：只读兼容，还是阻止新写入。

---

## 5. F4 · 同步基线与多标签页

**覆盖**：R5；并修复审计后新确认的“墓碑进入 304 切片”缺陷（见审计报告 §8）。

### 5.1 先修确定的 bug：`buildLocalSlices` 必须排除墓碑

- 位置：`src/fullSync.ts:358-378`（切片），以及 `:528` 的调用。
- 改动：`buildLocalSlices` 的 entries 先 `filter(([, e]) => !e.tombstone)`；只对纳入切片的条目要求 `starredAt`。空集返回 null（走整表兜底）。
- 原因：墓碑按定义不在远端星标列表里，却被按 `starredAt` 混进本地切片；hybrid 同步的 304 页会把它当成远端条目。C 段对 `remoteMap` 无条件 `delete entry.tombstone`（`:783`），于是墓碑被错误清除；同时 `total/count` 会错位，并漏掉真正的远端条目（A 段会多一次核对把它保住）。
- 已实测（临时用例，基于现有 API 夹具）：cache 有 150 条远端 + 1 条最新墓碑，基线 2 页；本次 page1=304、page2=200（仅元数据变化）。结果：`tombstoneStillThere=false`、`total=150`。修复后应保留墓碑且 `total=150`。
- 回归锁：在 `tests/api` 加“hybrid 同步 + cache 墓碑”用例，断言墓碑仍在、cache 条目不增不减、count 与远端一致；另外覆盖“墓碑在 304 页中”的变体。

### 5.2 meta 与 cache 的一致性 / 跨标签页

**问题**：`runFullSync` 先写 cache（`:811`）再写 meta（`:846`），中间还有通知/重绘；两个标签页的同步提交可以交错成“meta 新、cache 旧”。之后 304 早退（`:695-709`）且刷新 `lastFullSyncAt`，旧 cache 被冻结、48h TTL 永不触发。

**方案 A（推荐，改动可控）**：把“同步提交 + 所有 cache/pending 写”放进同一个跨标签页锁；同步的 cache 与 meta 相邻写入。

1. 用 `navigator.locks.request('gsm-data', fn)` 包住：
   - `runFullSync` 的提交段（A/B/C + cache + meta + 清理），至少把 C 段整表 `saveRepoCache` 与 `gmSet(meta)` 包进同一个临界区；建议 A/B 的逐条写也一起包，避免与另一页的局部提交交错。
   - `markRepoUnstarred`/`markRepoStarred`/`confirmExternalUnstar`/`clearRepoTombstone`/`markRepoTombstone`/`removeTombstones`/`applyImportPackage`/`cleanupExpiredUnstarred` 的外部入口。
2. 这些操作大多是同步函数；做法是外层加一个 `withDataLock(fn)`（异步获取锁后执行同步 `fn`），调用点改成 `await`/`.then`。**这会触及较广**：卡片 `.then`、恢复提交、窗口行删除/检查、导入 apply、加载清理、同步提交。需要一次有计划的异步化改造。
3. 同页锁不可重入：`runFullSync` 内部已经持有锁时，A/B 里再调用 `markRepo*` 不要再取同一把锁；实现上把“带锁的入口”和“内部不带锁的纯函数”分开，或使用可重入包装。**必须避免嵌套死锁**。
4. 同步的 meta 写入提前到 cache 写之后立即执行（仍在锁内），再去做简报/重绘；这样即使报告阶段抛错，cache/meta 也是一致的，错误不会留下“数据已变但基线没写”的半状态。
5. 锁不可用（`navigator.locks` 在 TM 沙箱中未验证）：降级为当前行为，并在报告/文档中标注“跨标签页一致性降级”；也可先在开发机真机上验证可用性再决定。

**方案 B（备用，不依赖 Web Locks）**：在 meta 中记录 `cacheRev`/`cacheDigest`（对非墓碑 cache 求摘要），每次 `saveRepoCache` 后由新键 `stars_cache_rev` 递增；扫描时若 meta.cacheRev 与当前 cacheRev 不一致 → 放弃 304，无条件整表；`lastFullSyncAt` 只在一致时刷新。保证正确性，但**任何本地 cache 修改都会让下一次同步整表拉取**（配额代价），或需让局部写入也更新 meta（复杂且重新引入交错）。不推荐首轮做，除非 Web Locks 不可用。

**方案 C**：把 cache 与 meta 合成一个 GM 键（真正单键原子）。最彻底，但所有读取点/导出/测试都要改；不推荐本轮。

### 5.3 清理与恢复的竞态

- F3 把清理移到“成功同步后”，并配 F1 的“重复安全/确认后删除”；覆盖大多数竞态。
- 加锁（5.2）后，清理与恢复提交序列化；恢复前对 pending 做快照，提交时若 pending 已不在，按快照继续或按 F1 的收敛处理（优先保留用户数据，不误报成功）。
- 建议在 `restoreOne` 的 `beforeWrite` 阶段就把 `entry` 快照保存在闭包里，`markRepoStarred` 使用快照而非重新读取 pending（F1 的合并规则同样适用）。

### 5.4 验证

- 单元：`buildLocalSlices` 墓碑排除；hybrid + 墓碑 API 夹具；meta/cache 交错（若实现锁，用两个模拟上下文或可注入锁测试）。
- 真机（未验证）：`navigator.locks` 在 TM 沙箱可得性、两标签页并发同步/卡片操作/恢复的观测。
- `runFullSync` 把 meta 提前后，断言报告/重绘抛错时 cache/meta 仍一致。

### 5.5 需裁定

- 是否做异步化 + Web Locks（改动面大），还是先只做 5.1 + 5.3，把 5.2 的“meta 新/cache 旧”列为已知残余？
- 若做锁：锁粒度（仅提交段 vs 整个网络扫描）、是否也阻止双标签页同时同步。
- 若不做锁：是否接受方案 B 的整表拉取代价。

---

## 6. F5 · 导入与导出

**覆盖**：R11、R15、R18（并调用 F2/F6 的接口）。

### 6.1 导入事务（R15）

推荐“**最终 map + 导入 marker**”：

1. 在 `applyImportPackage` 内先做**规划**：按现有规则（墓碑 → 宽限期 → 主循环）在内存里算出最终的 `pending`、`tags`、`notes`、`cache` 四个 map（以及 report）。规则保持不变，避免语义漂移。
2. 写一个 `stars_import_state` 标记（新键，或先放 `README` 裁定）：`{ owner, startedAt, pkgHash, counts }`。标记写失败 → 不开始写入。
3. 依次写**一次** `pending`、`tags`、`notes`、`cache`（顺序建议数据先、cache 后；具体见下）。每个键只写一次，把窗口从 O(仓库数) 降到最多 4 个键。
4. 全部成功 → 清 marker；任何失败/异常 → 保留 marker，返回“可能已部分写入”的结果，UI 提示重导同一文件。
5. 下次加载发现 marker：弹出一次提示“上次导入未完成，建议重新导入同一文件”；不自动回滚（回滚可能需要保存包/快照，代价大）。
6. 如果决定不新增 marker，至少做“每键一次写”和“失败报告”，并在用户可见文案里明确“中断后可能部分导入”。

- 关于写入顺序：数据先（pending/tags/notes）、cache 后。这样导入墓碑时不会先出现“灰卡但没有标签”；最坏是活区已有数据而 cache 尚未写入（可被 marker 发现，重导修复）。需裁定。
- 规划阶段要处理 F1 的合并规则（本地已有待导入仓库时的空/非空），以及 F3/F5 的 pending 检查。

### 6.2 墓碑与本地 pending（R11）

- 规划时，如果本地 `pending` 存在（live）且包内有该仓库墓碑 → **跳过墓碑**；该仓库的标签/备注按“无 cache”路线进入 pending（`addPendingFromImport` 规则）。如果包内没有该仓库的 grace/tags/notes，则什么都不做。
- 若本地 pending 已过期：按“不存在”处理（与导入当前规则一致），可以写墓碑。
- 配合 F1 的 reconcile：即使被外部状态造出并存，也会收敛。
- 回归锁：本地 pending + 包带墓碑 → 不产生 cache 墓碑；本地 pending + 包带墓碑+grace → grace 合并、不写 cache。

### 6.3 可重入与预同步被跳过（R18）

- 模块级 `importBusy` 句柄：导入开始（选文件后）即置位，在 `FileReader`/`confirm`/`await runFullSync`/`apply` 全程有效；第二次打开时直接提示“已有导入在进行，请等它结束”。
- `runFullSync` 被 `syncing` 丢弃时：导入 UI 需要区分“跳过”和“失败”。建议让 `runFullSync` 暴露当前在途 Promise（或新增 `getSyncInFlight()`），导入在无缓存时 `await` 在途同步；若仍无缓存，**中止导入**并明确提示“未执行确认同步，未写入任何数据”，而不是照旧把全部仓库塞进 pending。若已经有 `hasApiData()`，则无需预同步，直接导入。
- 注意：中止导入时不要关闭窗口/丢弃错误信息。

### 6.4 导出与下载结果（R29）

- `doExport` 包 try/catch；给 `GM_download` 传 `onload/onerror`（`gm.ts:191-203`）并把失败通过 alert/通知告诉用户；不改变“只用 GM_download”的决定。
- 导出不修改业务数据；不新增本地半成品。

### 6.5 验证

- 复用 `tests/exportImport` 的纯逻辑测试，新增：
  - 按写入点截断 + marker 存在性；同一 package 重导后的幂等；
  - 本地 pending + 包墓碑（R11）；
  - 归属在 `await` 后变化（F6）时中止且不写；
  - “每键只写一次”的写入次数断言（现在同一仓库会多次写整表）。
- 预同步在途/被跳过时的 UI 流程需用浏览器夹具或人工验证（纯逻辑不可测）。

### 6.6 需裁定

- 是否新增 `stars_import_state` 键（GM 存储，会随导出吗？建议不随导出）。
- 导入 marker 的“发现后提示”是否要阻止正常使用，还是仅提示。
- 导入中“被跳过的预同步”是等待还是中止（推荐等待；实在等不到则中止）。
- 写入顺序与“数据先/cache 后”的取舍。

---

## 7. F6 · 账号归属在操作中的稳定性

**覆盖**：R13（并支撑 F5）。这是“在 `await` 期间换 token / 登出”导致的错属问题。

### 7.1 推荐方案：操作级捕获 `{ token, owner }`，显式传递

1. 存储函数增加可选 owner 参数（`loadAllTags(owner?)`、`saveTags(repoId, tags, owner?)`、`loadPendingDelete(owner?)`、`savePendingDelete(map, owner?)`、`saveNote(...)`、`markRepoStarred/Unstarred(..., owner?)` 等）。默认仍是 `getStorageUserId()`，保持调用兼容。
2. 异步操作在**开始时**捕获：
   - `restoreOne` / 恢复窗口：打开窗口（或点击行）时捕获 token+owner；写请求用捕获的 token，本地提交用捕获的 owner；改 token 后旧窗口仍把数据还给原账号。
   - `restoreMany` 继承同一捕获。
   - 卡片点击：捕获 token+owner；队列执行时使用捕获的 token，而不是执行时的 `getToken()`；成功提交用捕获的 owner。**这是行为变化**：用户排队后换 token，旧卡片操作仍走旧账号。
   - 检查：tombstone cache 是全局的；若检查用到标签/备注（当前不写），仍应捕获 owner 以保持一致。
   - 同步：开头捕获 token 与 owner（owner 可由 token 身份解析）；如果提交前发现当前 token 已变，**放弃本地提交**（避免把旧账号列表写进全局 cache），并提示/记录；不要用新账号身份写 tags/pending。
   - 导入：校验时 owner 固化，`await` 后 `apply` 前复验；apply 用 explicit owner 写；owner 不符 → 拒绝并保留 marker/不写。
   - 导出：开头捕获 owner，所有读取都用它；跨标签页切换不会混包。
   - 编辑器：创建时捕获 owner；提交时用捕获的 owner（否则 blur 到新账号）。若用户已经换账号，界面上的卡片可能已变，但草稿属于旧账号的数据；需要 UI 提示与否可另定。
3. `setTokenVerified` 的顺序（身份先、token 后）和“失败仍保存 token”的取舍保持不变；只把失败结果真正返回。
4. `getStorageUserId()` 的 memo 保留；显式 owner 仅用于跨 `await` 的操作。

### 7.2 更小的替代方案（若不想全面异步化）

- 只对“跨 `await` 的写路径”做捕获：导入、同步、恢复、卡片写；编辑器与导出先不动（风险低）。
- 在每次本地提交前校验 `getStorageUserId() === capturedOwner`，不符则**不写**并向用户提示。代价是远端已成功时本地不提交，需要下次同步/重试；但不会错属到别的账号。

### 7.3 验证

- 纯逻辑：`setTokenVerified` 换 token 的 await 窗口 + 导入 apply，断言不写新账号；恢复排队中换 token，断言写回原 owner。
- 现有 `tests/exportImport` 的归属/分区测试继续跑；增加的 owner 参数需保持默认值兼容。
- 真机不强制；可用夹具模拟 token 在不同阶段变化（GM 桩读 `github_pat`）。

### 7.4 需裁定

- 换 token 后，队列中已点击的旧账号操作是“继续用旧 token 完成”还是“放弃并提示”？推荐前者（用户意图在点击时已确定）。
- 编辑器草稿跨账号时是“写回旧账号”还是“放弃并提示”？前者数据不丢，但用户可能意外；需 UI 文案。
- 是否让 `getStorageUserId()` 在异步操作内可注入 owner（全局 pin）？不推荐（并发操作会串）。

---

## 8. F7 · 恢复窗口 / 异常检查的 UI 竞态

**覆盖**：R8、R9、R16、R17（及 R25–R27 的小项）。

### 8.1 批次状态模块化（R8）

- 把 `running`、`cancelToken`、`batchAbort`、`activeCheckAborts`、窗口句柄提升到 `restoreMenu.ts` 模块级；窗口关闭/重开只操作一套状态。
- `openRestoreDialog()`：
  - 若恢复批次在运行：不 `closeDialog()` 旧窗口；若旧 overlay 仍在，聚焦/滚动到它；若已被 Turbo 移除，弹提示“上一批恢复仍在执行”，并提供**取消执行**入口（模块级 cancel），或拒绝打开。
  - 若检查批次在运行：保持现有“关闭=取消”语义，但重开时要 abort 旧检查（现有 `closeDialog` 已做）。
- `closeDialog()` 对恢复批次仍不取消（保持“已发出不回滚、后续不再发”）；重新打开不绕过。
- 建议加“批次结束/失败”的状态提示；避免旧批次的 `alert` 在新窗口上突兀弹出（可用通知替代或仅在窗口仍连接时 alert）。

### 8.2 行级 busy 与删除互斥（R9）

- 单行检查开始时登记 `busyRow(repoId)`；在该行检查完成/取消前：
  - 该行「删除」禁用；
  - 批量删除/检查选中跳过或整体禁用；
  - 若用户强制关闭窗口（已有 abort 语义），关闭时 abort 检查；in-flight 结果丢弃；删除仍不允许发生在“检查已开始”到“检查已结束”之间。
- 不需要把单行检查塞进 `running`（那会改变关闭语义）；用独立的 `busyChecks` 集合即可。
- 回归锁：检查在途时点删除 → 删除按钮禁用/被忽略；检查取消后删除可用。

### 8.3 批量恢复取消进 `restoreOne`（R16）

- 用 `AbortSignal` 替换/扩展 `cancelToken`：
  - 入队前检查已 abort → 直接返回 cancelled；
  - 入队后挂 abort 监听：`handle.cancelQueued()`；若已开始，`beforeWrite` 里再查一次 abort，返回 false（不发写），让该条以 cancelled 结束；已发出的写不回滚，照常等结果并提交。
- `restoreMany` 在当前条被取消后停止后续；`cancel` 不再出现“当前排队项仍发出”的不一致。
- 保持“已发出请求的本地提交照常完成”（与恢复语义一致），仅取消未发出的。
- 测试：当前条在队列中时取消 → 不发 PUT；运行中取消 → 当前完成、后续不发；`restoreOne` 仍可独立使用。

### 8.4 恢复入口的宽限期校验与错误处理（R17）

- `restoreOne` 开头校验 pending 条目仍在有效窗口；已过期的通知/行不发送 PUT，返回“已过期”失败。若 F3 采用“过期未确认仍可恢复”，则以 F3 的判定为准（不要两处判据漂移）。
- 批量恢复的 `.then` 加 `.catch` 与 `finally` 复位 `running`/按钮；单行恢复同样加 catch；关窗后成功不再弹 `alert`，失败用通知/console（或只在窗口仍连接时 alert）。
- 通知栈：动作点击后暂停/重置 3s 计时（与恢复动作一致）；成功后清理 `liveNotices`。
- 账本/取消按钮文案保持。

### 8.5 验证

- 现有 `tests/diag/assert-tombstone-check.js` 夹具可扩展：单行检查+删除互斥；重开窗口；取消排队项；批量恢复错误路径（人为注入 reject）。
- 真机/夹具验证 `activeRestore` 状态在 Turbo 导航后仍能取消。

### 8.6 需裁定

- 恢复批次运行中重开窗口：拒绝打开 / 接回旧窗口 / 取消旧批次，选哪种。
- 已过期的备份是否允许从旧通知/旧窗口再恢复（与 F3 的 24h 语义绑定）。
- 单行检查在途时是否允许删除（本方案禁用；若想允许，需接受删除被远端加星推翻）。

---

## 9. F8 · 低优先 / 已接受边界

| 项 | 方案 | 说明 |
|---|---|---|
| R7 同步简报丢失 | 可选：成功收尾前把本轮摘要/未报告清单写一个小键，下次加载提示/展示 | 用户仍可从恢复窗口/卡片看到最终状态；非必须 |
| R20 草稿丢失 | 在编辑器首次打开时注册并持有 `pagehide`（以及可选 `visibilitychange hidden`）监听，**只保存数据**（不要调用会做 DOM 收尾的 `commitInlineEditors()`）；或在 sessionStorage 存草稿并在下次加载恢复编辑器 | 与 D36/D37 硬口径不冲突：D36 的“不做抢救式提交”针对**重绘前** flush，ADR 0013 否掉的是“刷新后持久化草稿并重开编辑器”。真正变化是把关闭/刷新/导航从“丢弃未提交草稿”改为“隐式提交”，与当前只有 blur/Enter 提交、Esc 取消的语义不同；`pagehide` 只在真实卸载触发，**不覆盖崩溃/断电/Turbo 同帧导航**，不能当崩溃保险。监听须随编辑器生命周期装卸（D18） |
| R21 写请求无超时 | `restWrite`/`webWrite` 加 AbortController + 20s deadline；超时归 `network`（或新 reason），本地不提交，交给下次同步 | ADR 0011 已记“未加显式 deadline”；超时可能在服务端已执行，仍按“不确定”处理，不能本地回滚 |
| R22 分页输入 | 后台重绘前如果分页输入框有未提交值，先提交或暂不移动该节点；或将 `.gsm-page-input` 纳入独立的“挂起重绘”判据 | 低优先；D36 目前有意排除分页输入 |
| R24 自动同步冷却 | 将冷却写入 sessionStorage/GM（可选）；Turbo 导航不取消在途同步可接受（只是后台写入/通知） | 低 |
| R25 账号守卫 `/user` 无超时 | 加超时/Abort；`inflight` 以 token 指纹为键，换 token 即作废 | 低 |
| R26 首次同步 cache/meta 分裂 | 接受（重开需再点一次同步）；F4 提升 meta 写入时机后风险更小 | 低 |
| R27 通知 3s 计时 | 动作点击时暂停/重置计时；完成后按需补通知；清理 `liveNotices` | 低 |
| R29 导出 onerror | 见 F5.4 | 低 |
| R30 accountId 只写不判 | 不处理；F6 后 `accountId` 的写入才可靠 | 低 |

---

## 10. 推荐落地顺序与工作量判断

### 10.1 建议分三轮

**第 1 轮（数据安全，改动集中）**
- F1（R1/R2/R6/R19）：写序 + 合并 + `reconcilePending` + fullSync C 收敛 + cleanup 条件。
- F4-a（新发现墓碑切片）：1 个函数过滤 + API 回归锁。
- F2（R3/R14）：哨兵 + dirty + 写入结果；先把“假成功/数据复活”堵住。
- 测试：崩溃点截断测试、hybrid+墓碑、gm 默认值/dirty。

**第 2 轮（规则与边界）**
- F3（R4/R10/R28）：需先裁定 24h 语义、无 Token 可见性；实现清理顺序/成功后清理/名称键匹配。
- F5（R11/R15/R18）：最终 map + marker + 待定预同步 + 墓碑/pending 检查。
- F6（R13）：捕获 owner，先覆盖导入/同步/恢复/卡片。

**第 3 轮（结构加固与体验）**
- F4-b/c（R5 的锁/一致性）：Web Locks 验证、异步化；可选 cache rev。
- F7（R8/R9/R16/R17）：UI 竞态。
- F8（低优先项）。

### 10.2 工作量与风险粗判

| 包 | 改动面 | 回归风险 | 不确定点 |
|---|---|---|---|
| F1 | pendingDelete / fullSync / cardState 少量 | 中（合并语义/清理） | 合并优先级；tombstone+pending |
| F2 | gm.ts / 所有 save 调用方 | 中（失败路径/编辑器） | dirty 标记设计；UI 失败反馈 |
| F3 | cleanup 调用点 / pendingDelete / fullSync B / UI | 中高（24h 规则） | 产品裁定；无 Token 可见性 |
| F4-a | fullSync 1 个函数 + 测试 | 低 | 无 |
| F4-b/c | fullSync / 所有 cache 写入口 / 异步化 | 高（锁/死锁/异步） | Web Locks 可用性；锁粒度 |
| F5 | exportImport / UI 导入 | 中 | 新键；写入顺序；预同步策略 |
| F6 | storage 函数签名 / 多处调用 | 中高（大范围） | token 切换语义；编辑器 |
| F7 | restoreMenu / restore / tombstoneCheck | 中 | 重开/关闭产品语义 |
| F8 | 各处小改 | 低 | 草稿 pagehide 需裁定 |

### 10.3 我认为本轮最值得先做的三件事

1. **F1 的写序 + 合并 + 收敛**：直接消灭 R1/R2/R6/R19 的永久丢失路径，且不新增存储键。
2. **F4-a**：一个函数过滤墓碑，修掉一个实测可复现的同步数据错误（会误清墓碑、污染 count/成员）。
3. **F2 的哨兵默认值**：低风险堵住“删掉的数据复活”；dirty 标记与失败返回可随之做。

其余可以按上面三轮推进。需要你裁定的重点见 §11。

---

## 11. 需要你拍板的事项（汇总）

1. F3 的 24h 语义：是否接受“等一次成功同步确认后才删除”；无 Token 的过期 pending 是否继续展示并可恢复。
2. F1：`cache` 墓碑 + `pending` 的收敛规则（pending 优先 / 墓碑优先）；活区与备份的合并优先级（只补空 / 取并集）。
3. F1(d)：`cache` 存在、pending 未清时，卡片是否允许编辑。
4. F4-b：是否做“跨标签页锁 + 异步化”；若不做，是否接受把 meta/cache 交错列为已知残余。
5. F5：是否新增导入 marker 键；导入写入顺序；被跳过的预同步是等待还是中止。
6. F6：换 token 后，已排队的旧账号操作是继续用旧凭据完成，还是放弃；编辑器草稿归属。
7. F8：是否允许 `pagehide` 自动提交内联草稿（会改变“未失焦不落盘”的既有语义）。
8. F7：恢复批次进行中重开窗口的期望行为（拒绝 / 接回 / 取消旧批）。
