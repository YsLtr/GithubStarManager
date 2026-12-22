# 2026-10-27 导出包带墓碑与宽限期

## 问题

4.22.0 之后，「卸载 star」这件事有三条去向，而旧导出包只覆盖第一条：

| 状态 | 数据在哪 | 旧导出包 |
|---|---|---|
| 正常 star | 活区标签/备注 + `stars_repo_cache` | ✅ `tags` / `notes` / `repoNames` |
| 墓碑（仓库已不可访问） | 活区标签/备注 + `stars_repo_cache` + `tombstone` | 标签备注 ✅，**元数据与墓碑标记 ✗** |
| 宽限期（24h 内取消 star） | `stars_pending_delete_*` 的 `_tags` / `_note`（活区已清空） | **全 ✗** |

这两类恰好**没有任何别的重建路径**：墓碑的定义就是「不在远端星标列表里」，宽限期条目同理 —— 同步永远拉不回来。旧包里它们等于凭空消失：墓碑退化成一张普通卡片（描述/语言/star 数全丢），宽限期条目的标签与备注则**直接蒸发且没有任何提示**。

## 分析

- 导出包新增两段**可选**载荷，`schemaVersion` 仍为 1（只是多了可选字段，旧包与旧解析器都不受影响）；两段都**只在非空时写入**，因此「没有墓碑也没有宽限期」的包形状与 4.22.0 完全一致。

  ```jsonc
  "tombstones": { "<repoId>": { name, desc, lang, stars, forks, updatedAt, starredAt, private, fork, isTemplate, mirror, at, status } },
  "grace":      { "<repoId>": { name, tags, note, unstarredAt } }
  ```

- **墓碑段**：带足以复现卡片的字段（名称 / 描述 / 语言 / star / fork / 两个时间 / 四个 Type 标志）+ 判定本身（`at` / `status`）。标签与备注**不重复带** —— 它们在活区，已经在 `tags` / `notes` 里。
- **宽限期段**：带 `_tags` / `_note` 与**原始 `unstarredAt`**。剩余时间原样搬过去，不续命；已超期条目**不导出**（按既有规则本来就当已删除）。
- **导入顺序不可换（墓碑 → 宽限期 → 标签/备注主循环）**：墓碑先进缓存，主循环才会把它的标签/备注写进**活区**，而不是判成「本地没有」丢进宽限期。
  1. 墓碑：本地缓存**已有**该仓库 ⇒ 跳过（本地权威 —— 可能已 re-star 或已重新同步，不拿旧快照覆盖）；没有 ⇒ 建条目并写 `tombstone`；随后主循环看到「条目已在缓存里」，把标签/备注写进活区 ⇒ 灰卡完整复现。
  2. 宽限期：本地已 star（缓存在）⇒ 标签/备注**直接写活区**；否则 `restorePendingFromExport()` 按包里的 `unstarredAt` 重建；**已超时 ⇒ 丢弃**（不建、不续命）。与既有导入共用三条纪律：空不覆盖非空、非空整体替换、不续命（与已有活条目合并时取**较早**的 `unstarredAt`）。
  3. 同一 `repoId` 同时出现在 `grace` 段与 `tags`/`notes` 段时以**宽限期段为准**（主循环跳过它），避免同一仓库被两套规则各写一次。
- 写活区的规则抽成 `applyToActive()` 一份实现：普通分派与「宽限期但本地已 star」都走它 —— 风险 23 的成因正是同一条胜负规则存在两份实现。
- **校验**：`validateTombstones()` / `validateGrace()` 逐字段类型校验，任一项错整包拒绝（`lang` 是渲染路径唯一会 `.trim()` 的字段，与 `validateRepoCache` 同一条理由）。
- **不采用**的几条：
  - 升 `schemaVersion`：新增字段全部可选，旧包/旧解析器不受影响。
  - 把 `stars_pending_delete_*` 整个键搬过去（仍是一次性搬运，不在目标机保留同名键）。
  - 导入已 star 的宽限期仓库时探测远端可达性：判据仍是「本地整表缓存里有没有它」，与既有导入分派判据相同。
  - 导出前加「有 N 个墓碑/宽限期条目」确认框（TM 导出本来就是一步到位的下载）。
- **已知代价 / 边界**：
  - **包会变大**：墓碑段带完整元数据；只影响有墓碑的包（一般个位数条目），且是一次性文件。
  - **跨账号仍被拒**：`user.id` 校验不变，两段不改变归属语义。
  - **宽限期条目跨机器后可能立刻过期**：这是「保留原始 `unstarredAt`」的必然结果，也是要求的行为（否则一次「导出→隔天导入」就能让本该死亡的备份重新活 24h）；两端系统时钟差很大时剩余时间会偏。
  - 墓碑段不校验 `desc`/`stars` 的语义正确性，只校验类型；包里写什么就是什么（包是用户自己的文件）。
  - 导入**已 star** 的宽限期仓库时不做可达性探测：判断依据只有「本地整表缓存里有没有它」，因此本地缓存陈旧（其实已 unstar）时会把标签写进活区 —— 下一次同步按正常规则收口（远端无 ⇒ 进宽限期），数据不会丢。
  - 未做真机端到端（构造墓碑 + 取消 star 再导出/导入需要真实账号与已删除仓库）。

## 方案

- **导出**（`src/storage/exportImport.ts`）：`data.tombstones`（元数据 + `at`/`status`）与 `data.grace`（`tags`/`note` + 原始 `unstarredAt`），两段都只在非空时写入；已超期的宽限期条目不进包；导出控制台补上两段条数。
- **导入**（顺序固定：墓碑 → 宽限期 → `tags`/`notes` 主循环）：
  - 墓碑：本地缓存已有 ⇒ 跳过；没有 ⇒ 建条目 + `tombstone`，标签备注随后进活区。
  - 宽限期：本地已 star ⇒ 标签/备注直接写活区（`applyToActive()`）；否则 `src/storage/pendingDelete.ts` 的 `restorePendingFromExport()` 按原 `unstarredAt` 重建，已超时丢弃。同一 `repoId` 两段都有 ⇒ 以宽限期段为准。
  - `applyToActive()`：写活区的唯一实现（普通分派与「宽限期但已 star」共用）。
  - `validateTombstones()` / `validateGrace()`：类型错整包拒绝。
- **UI**（`src/ui/exportImportMenu.ts`）：导入 `confirm` 增加两段的说明；完成提示补上 `tombstonesRestored` / `graceRestored` / `graceExpired` / `graceAppliedActive`；导出控制台补两段条数。
- **版本**：`package.json` → 4.23.0；`schemaVersion` 保持 1。

**不实施**：升 `schemaVersion`、整键搬运 `stars_pending_delete_*`、导入已 star 条目时的远端探测、导出前的条目数确认框（理由见「分析 · 不采用」）。

## 状态

- **已实施，版本 4.23.0**（2026-10-27 19:30 +0800）。改动文件：`src/storage/exportImport.ts`、`src/storage/pendingDelete.ts`（新增 `restorePendingFromExport()`）、`src/ui/exportImportMenu.ts`（确认与完成提示）、对应测试；`package.json`。
- **验证**：
  - `pnpm test:exportimport` **183 通过**（新增组 `[17]`，30 条断言：两段导出内容与超期筛选、空机器导入重建、本地已有条目不覆盖、超时丢弃、本地已 star 直接写活区、两段类型错误整包拒绝）；`pnpm test:api` **37 通过**（墓碑链路未改动）。
  - `pnpm check` 绿、dist **236.79 kB**、`@version 4.23.0`、`@grant` 恰 5 项。
- **剩余问题**：见「分析 · 已知代价 / 边界」—— 时钟差异、无远端探测的缓存陈旧窗口、未做真机端到端。
- **回滚**：回退 4.23.0 的代码提交（`6057a16`，含文档）；旧包里的 `tombstones` / `grace` 两段会被旧解析器忽略（`schemaVersion` 仍 1），但墓碑元数据与宽限期标签/备注将重新无法跨设备。
- 相关记录：[2026-10-27 墓碑](2026-10-27-tombstone.md)（4.22.0 的墓碑与异常分区）、[2026-09-25 导出导入格式](2026-09-25-export-import.md)（`schemaVersion` 与 `user.id` 校验的初始形态）、[2026-10-05 导入分派与 repoNames](2026-10-05-import-dispatch-and-repo-names.md)（4.17.0 的导入分派规则）。
