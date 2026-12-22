# 2026-10-27 墓碑：仓库不可访问与手动取消 star 分开

## 问题

整表同步发现「本地缓存有、远端星标列表没有」时，旧实现一律当成**用户手动取消 star**：把条目搬进 24h 宽限期、清空活区标签/备注。但同一个现象还有另一种成因 —— **仓库本身已消失或不可访问**（删除、DMCA 下线、改私有且 token 无权读取）。

两种情况的用户动作完全不同：

- 手动取消 star：用户是主动的，可能后悔 → 24h 恢复期是对的；
- 仓库异常：用户没有做任何事，仓库已经回不来 → 恢复按钮没有意义，但元数据、标签、备注不该跟着消失。

触发项：[issue #5](https://github.com/YsLtr/GithubStarManager/issues/5)「再检测仓库状态判断 unstar 原因」。

## 分析

同步对每个「远端列表里消失」的缓存条目先探测仓库本身是否可达，再决定去向：

| 探测结果 | 判定 | 去向 |
|---|---|---|
| 仓库可达（200） | 手动取消 star | 既有 `applyExternalUnstar` → 24h 宽限期 |
| 404 / 410 / 451 | 仓库异常 | 留在整表缓存并打 `tombstone: { at, status }`，卡片变灰 |
| 网络 / 限流 / 401 / 403 | 证据不足 | 本轮不动（不搬数据、不写墓碑） |

- 全正文整表模式只需**存在性**核对（星标成员关系已由整表证明），比切片模式少一发 `/user/starred`：`collectStarredChecks(..., { existenceOnly: true })`（当前源码写作 `existenceOnly: !scan.hybrid`）。
- 已在墓碑上的条目**不重复探测**：它本来就不在远端列表里，每轮都发请求只是浪费额度（`suspects` 过滤 `!cacheBefore[id].tombstone`）。
- 仓库重新出现在星标列表（re-star 或恢复公开）⇒ 交集分支清墓碑，灰卡变回正常卡。
- 墓碑卡片的标签/备注仍在**活区**（不是宽限期备份），所以照常可编辑、可筛选、随导出包走；`stars_repo_cache` 本来就是 GM 存储（并镜像到 localStorage），元数据不因墓碑而删除。
- 对墓碑卡片再点一次 unstar：**不发写请求**（必然 404），直接走 `markRepoUnstarred` → 24h 宽限期；搬进备份时剔除 `tombstone` 字段，恢复后不会继续是灰的。
- 恢复窗口的异常分区只提供删除时，删除必须**连同标签与备注一起清掉**，否则会留下没有任何入口的孤儿数据（却仍随导出包走），所以删除是不可撤销的本地删除、UI 要明示。
- **不采用**的几条：
  - 把墓碑写进 `stars_pending_delete_*`：那会让它 24h 后自动消失，与「保留元数据」冲突。
  - 把 403 当墓碑：403 无法与权限/限流区分，宁可不判定。
  - 不改导出包 schema（墓碑条目仍在 `stars_repo_cache`，`data.repoNames` 与标签/备注照常随包；描述性元数据跨设备搬运仍由同步承载，见 [2026-09-25 导出导入格式](2026-09-25-export-import.md)）。
  - 不做「重新检测 / 手动标回正常」按钮：仓库重新出现在星标列表时同步会自动清墓碑（4.26.0 才另加手动检查并重新加星，见 [2026-12-16 异常仓库手动检查](2026-12-16-tombstone-manual-check.md)）。
- **已知代价 / 边界**：
  - classic token 无 `repo` scope 时，私有仓库的探测也是 404 → 会落成墓碑而不是「取消 star」。这是有意选的降级方向：墓碑保住了元数据与标签，仓库恢复可访问后自动清墓碑；旧的误判会直接清标签。
  - 全正文模式下每个嫌疑条目新增 1–2 次请求；额度余量不足时整轮同步放弃（与切片核对的既有红线一致），不会带着半份判断落盘。
  - 只在 mock 网络层与纯逻辑验证，未在真实 GitHub 上构造「已删除仓库」做端到端。

## 方案

- **同步 A 段**（`src/fullSync.ts`，当前源码约 750–780 行）：对 `!remoteMap.has(id) && !cacheBefore[id].tombstone` 的嫌疑条目先 `collectStarredChecks()` 探测仓库本身 —— `!ok` 且 `isGoneStatus(result.status)`（404 / 410 / 451）⇒ `markRepoTombstone(repoId, result.status)`；`!ok` 的其它状态（网络 / 403 / 限流等）⇒ 本轮不动；`ok` 且切片混合模式 `gone === true`（仓库可达、星标已无）⇒ `applyExternalUnstar`；`ok` 且切片混合模式 `gone === false`（仍 star，切片平局误报）⇒ 保留；全正文模式 `gone` 恒为 false，`ok` 即 `applyExternalUnstar`。本轮新确认的墓碑数记入 `tombstoned`，同步简报里出现「异常仓库 N」；`applyExternalUnstar` / 交集分支清墓碑（`clearRepoTombstone`）。
- **墓碑数据**：`RepoData.tombstone = { at, status }`，条目**留在** `stars_repo_cache`；`src/storage/tombstone.ts` 提供 `markRepoTombstone()`（幂等，已有墓碑/缓存无条目 ⇒ false）、`clearRepoTombstone()`、`listTombstones()`（异常分区列表，带 `at` / `status` / 标签 / 是否有备注）、`removeTombstones()`（删除，连带标签与备注）。
- **墓碑卡**：`src/ui/cards.ts` 的 `buildCardFromCache` 加 `.stars-grid-card-tombstone` + 标题提示 `仓库已无法访问（HTTP …），已标记为异常 Star`；`src/styles/base.css` 把背景 / 边框 / 名称 / 描述 / 标签 / 语言点 / 星标 / 备注与标签输入框边框 / 各种 hover 压到 muted 灰。
- **再次 unstar**：墓碑卡点击不发写请求，直接 `markRepoUnstarred` → 24h 宽限期；搬备份时剔除 `tombstone`。
- **恢复窗口**（`src/ui/restoreMenu.ts`）：TM 菜单改为「♻️ 取消/异常的 Star 仓库」，两个分区 —— 已取消的可单条/批量恢复；异常的只能删除（单条或「删除全部异常」），删除连同标签与备注一起清掉，不可撤销。后续 4.26.0 在这一分区追加「检查」：可达即重新加星、写成功才清墓碑，并拆出「删除选中」批量动作；4.26.0 把 `isGoneStatus()` 上移到 `src/api/repositories.ts`，与整表同步共用。
- **版本**：`package.json` → 4.22.0。

**不实施**：导出包 schema 变更（见「分析 · 不采用」；4.23.0 才把墓碑与宽限期作为可选载荷加入，见 [2026-10-27 导出包带墓碑与宽限期](2026-10-27-export-tombstones-and-grace.md)）；「重新检测 / 手动标回正常」按钮（同步自动清墓碑，手动检查见 2026-12-16 日志）；把 403 当墓碑。

## 状态

- **已实施，版本 4.22.0**（2026-10-27 18:40 +0800）。改动文件：`src/fullSync.ts`、`src/storage/tombstone.ts`、`src/ui/cards.ts`、`src/ui/restoreMenu.ts`、`src/styles/base.css`（以及对应测试）。
- **验证**：
  - `pnpm check` 绿（theme guard + build）。
  - `pnpm test:api` **37 通过**，新增 5 组：切片模式元数据 404 → 墓碑（缓存/标签保留、不进宽限期）、全正文模式仓库消失 → 墓碑 / 仓库可达 → 普通 unstar（进宽限期）、已墓碑不重复探测（只发列表请求）/ 仓库回归 → 清墓碑、`tombstone.ts` 的 list / remove（删除连带标签与备注）。
  - `pnpm test:exportimport` **153 通过**（语义未改动，回归确认）。
  - 产物：`@version 4.22.0`、dist **229.59 kB**、`@grant` 恰 5 项、`verify-css` EXIT 0。
- **剩余问题**：
  - 只在 mock 网络层与纯逻辑验证，未在真实 GitHub 上构造「已删除仓库」做端到端；真机验证需一次完整同步 + 一个被删除/下线的 star。
  - classic token 无 `repo` scope 时私有仓库 404 会落成墓碑（有意，见「分析」）。
  - 全正文模式每个嫌疑条目新增 1–2 次请求；额度不足按既有红线整轮放弃。
  - 删除墓碑是不可撤销的本地删除，UI 已提示（含标签/备注）。
  - 4.26.0 追加了手动检查（重新加星，写成功才清墓碑）与「检查选中」按钮；其边界见 [2026-12-16 异常仓库手动检查](2026-12-16-tombstone-manual-check.md)。
- **回滚**：回退 4.22.0 的代码提交（`2ced8e5`，含文档）即回到「本地有、远端无 ⇒ 一律按手动取消」；会重新出现 issue #5 的误判（不可访问仓库的标签/备注被清空）。已写入 `stars_repo_cache` 的 `tombstone` 字段会被旧代码忽略，下一次同步按旧规则处理。
- 相关记录：[2026-10-27 导出包带墓碑与宽限期](2026-10-27-export-tombstones-and-grace.md)（4.23.0 把墓碑带进导出包）、[2026-10-06 ID 优先寻址](2026-10-06-id-first-targets.md)（探测按数字 ID 解析）、[2026-10-01 同步简报与恢复](2026-10-01-sync-report-and-restore.md)（24h 宽限期与恢复窗口的既有规则）。
