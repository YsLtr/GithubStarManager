# 2026-10-20 本地数据编辑保持页码

## 问题

在第 N（N > 1）页给卡片增删标签后，网格回到第 1 页。操作是本地数据编辑（`src/ui/tagFilter.ts` 的标签删除与提交），页面明明没有改筛选条件，页码却被重置。

## 分析

- **根因**：`src/ui/tagFilter.ts` 的**删除**与**提交**两个处理器调用 `applyFilters()` 时未传 `keepPage`，走默认分支渲染第 1 页。这违反既有不变式（重绘不改变筛选条件时保持当前页；当时的实现说明在 旧 `DEVELOPER.md` §7，现并入 [docs 总览](../README.md)）。
- 这条不变式当时写在新设计文档 §4.2（现为 [2026-09-23 筛选排序与本地化](2026-09-23-filters-sort-localization.md) §4.2），调用点名单见 [docs 总览](../README.md) 的实现说明。
- **复现与守卫**：`tests/diag/assert-keep-page.js`（手工注入式，与 `tests/diag/selectors.js` 同约定，不随 `pnpm check` 运行）。生成器 `tests/diag/gen-keep-page-harness.cjs` 已入库（70 仓库 / 3 页，内联当前 `dist`，产物写入被忽略的 `.diag/jump-harness.html`）。守卫从第 2 页开始，逐项读 `page2=2/3`、`afterAdd=2/3`、`afterDelete=2/3`、`afterPillClick=1/1`、`cleanup=2/3`。
- **反证**：撤掉两处修复、重编重跑 ⇒ 读数变成 `1/3`，且首卡从 `owner41/repo41` 变成 `owner27/repo27`；装回后复绿。这证明守卫咬得住「页码被重置」这个缺陷本身。
- **4.20.0 的口径变化**：4.20.0（2026-10-22）把「编辑会话期间整条 `applyFilters` 挂起」上线后，原先把页码保持单独成条的那份规则整条删除，页码语义并入挂起规则（见 [2026-10-22 编辑会话期间挂起重绘](2026-10-22-defer-rerender-while-editing.md)）。现行判据：重绘不改变筛选条件时必须显式传 `applyFilters({ keepPage: true })`；筛选/排序条件变更不传；挂起槽的合并规则是「任一方要求回第 1 页则以它为准」；越界由 `renderBrowsePage` 夹取；完整的「哪种重绘传 `keepPage`」表见 [docs 总览](../README.md)。
- **审查遗留**（4.19.1 收尾四轮代理审查 static / tests / adversarial / real 后逐条接受，未修）：
  1. ~~当时 旧 `DEVELOPER.md` §7 前件「筛选条件未变的重绘」字面上包含**仅改排序**的重绘，与同段「排序条件的变更不传」矛盾~~ —— **4.20.0 已修**：换成「哪种重绘传 `keepPage`」的表，前件不再包含排序（`src/filters.ts` 的排序 handler 确实不传；现见 [docs 总览](../README.md)）。
  2. 守卫缺起点断言：`tests/diag/assert-keep-page.js` 只把起点首卡与标签写进 `steps`，不写 `errors`；向 localStorage 镜像注入 `probe-leak` 后重载，起点读数异常而 `errors` 仍为空 ⇒「夹具封闭」这一性质没有断言守护。
  3. 夹具镜像清理按前缀全清，含 `stars_lang_colors`（`src/constants.ts:45`，不在 `SENSITIVE_KEYS` 内），每次运行会令 `src/langColors.ts:39` 缓存未命中并触发一次 linguist 请求。
  4. 该清理失败被 `catch {}` 静默吞掉，无 console 痕迹。
  5. `tests/smoke/fixture.html` 自带的 GM stub 块在生成器注入 head 覆盖后成为死代码（既有问题）。
  6. 本守卫的结论仍只在 `file://` 夹具上（4.20.0 的挂起重绘已在真机复验，见 2026-10-22 日志）。

## 方案

- `src/ui/tagFilter.ts` 的删除与提交两个处理器都改为 `applyFilters({ keepPage: true })`，两处改动保持同一形式。
- 不变式落在 [2026-09-23 筛选排序与本地化](2026-09-23-filters-sort-localization.md) §4.2，调用点名单见 [docs 总览](../README.md)；页码保持从 4.20.0 起并入编辑挂起规则，不再单独成条。
- 回归守卫不随快速构建期运行，跑法：

  ```bash
  pnpm build
  node tests/diag/gen-keep-page-harness.cjs
  agent-browser-cli open --focus "file:///<repo>/.diag/jump-harness.html?tab=stars"
  agent-browser-cli exec --tab <id> --file tests/diag/assert-keep-page.js
  ```

  夹具开局清掉 `github-star-manager::` 前缀的全部 localStorage 镜像键，使 `src/gm.ts:66-68` 的镜像迁移不会把上次的 `probe-*` 标签带进本次运行。

## 状态

- **已实施，版本 4.19.1**（2026-10-20）。改动文件：`src/ui/tagFilter.ts` 两处；新增 `tests/diag/gen-keep-page-harness.cjs`（入库）；验证件 `tests/diag/assert-keep-page.js`（既有约定，不随 `pnpm check` 跑）；[2026-09-23 筛选排序与本地化](2026-09-23-filters-sort-localization.md) §4.2 登记不变式。
- **验证**：守卫全绿 —— `page2=2/3`、`afterAdd=2/3`、`afterDelete=2/3`、`afterPillClick=1/1`、`cleanup=2/3`，`errors` 为空；反证为撤掉两处修复重编重跑得到 `1/3`、首卡 `owner41/repo41 → owner27/repo27`。`pnpm check` 通过，dist **210.44 kB**，`@grant` 恰 5 项。
- **后续版本的状态**：
  - 4.20.0（2026-10-22）：编辑会话期间整条 `applyFilters` 挂起；页码保持的规则并入挂起槽的合并规则，原先单独的页码规则整条删除。`assert-keep-page.js` 无回归（`2/3 ▸ 2/3 ▸ 2/3 ▸ 1/1`）。
  - 4.20.1（2026-10-22）：同一守卫无回归（`2/3 ▸ 2/3 ▸ 2/3 ▸ 1/1`）。
  - 4.21.0（2026-10-27）：keep-page 守卫 `errors: []`、`2/3 ▸ 2/3 ▸ 2/3 ▸ 1/1`，起点 `firstCard tags=[]`（夹具污染修复后，见 [2026-10-27 内联编辑收尾](2026-10-27-inline-edit-teardown.md)）。
- **边界**：`tests/smoke/` 不随快速构建期运行；真机 TM 复验未执行。守卫只在可见标签页可信（后台节流下 `setTimeout(60)` 实测 661ms）。
- **剩余问题**：见「分析 · 审查遗留」②–⑥；① 已由 4.20.0 解决。真机确认仍待做（在真实 github.com 第 2 页加/删标签确认页码不变）。
- **回滚**：把 `src/ui/tagFilter.ts` 两处 `{ keepPage: true }` 去掉（或 `git revert` 修复提交 `77b1a0b`），行为回到第 1 页；4.20.0 起页码保持已并入挂起规则，单独回滚会与 [docs 总览](../README.md) 的判据表不符。
