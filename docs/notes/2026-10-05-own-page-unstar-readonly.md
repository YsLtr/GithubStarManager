# 2026-10-05 本人 stars 页 unstar 后只读显示（4.16.2）

## 问题

用户报告：当前 unstar 后，非本人页面的卡片变为只读，但本人页面的卡片却直接不显示 tag 和 note。要求修复：本人页面 unstar 后也变为只读，而不是直接消失。

目标版本 4.16.2。上一批（`src/filters.ts` 的滚动位置修复）已作为 4.16.1 落地（commit `1f9c1ac`，「fix(filters): preserve scroll position when re-rendering the grid」），本批次在干净基线上单独提交。

**根因（已实证，非推测）**：`renderCardTagAndNoteAreas(card, view, viewerCache)` 是标签 / 备注区的唯一分派点（`src/cardAreas.ts:39`），但对两个视图不对称：

| 视图 | 现状 | 位置 |
|---|---|---|
| `'other'` | 逐仓库三态 → 只读时读**宽限期备份**，数据仍显示 | `src/cardAreas.ts:63-64` → `src/cardState.ts:118-124` |
| `'own'` | 无条件调可编辑渲染器，只读**活区** | `src/cardAreas.ts:49-51` |

点卡片星按钮取消 star 时，`markRepoUnstarred()` 会把标签 / 备注搬进 `stars_pending_delete` 备份并清空活区：

```
src/storage/pendingDelete.ts:149  saveTags(repoId, []);
src/storage/pendingDelete.ts:150  saveNote(repoId, '');
src/ui/cards.ts:183               markRepoUnstarred(repoId, data)   // 星按钮成功回调
src/ui/cards.ts:187               syncCardAfterStarChange(repoId, target)
src/starCheck.ts:162              if (isReadOnlyView()) …           // own 页为假
src/starCheck.ts:167              renderCardTagAndNoteAreas(card, 'own')
src/cardAreas.ts:49-51            renderTags / renderNotes          // 只读活区 = 空
```

于是本人页上标签胶囊整行消失、备注只剩「添加备注…」占位；数据其实还在备份里、24h 内点星即可完整恢复。同一份数据他人页显示、本人页不显示——不是两个功能，是同一个概念的两处判据。这与 2026-10-03 修掉的「两处判据不一致」同型（见 [他人页逐仓库可编辑](2026-10-03-other-stars-per-repo-edit.md)），只是漂移轴从 `filters` / `starCheck` 换成了 `own` / `other`。

完成判据：

1. 本人 stars 页点卡片星按钮取消 star 后，该卡片标签与备注**立即变为只读展示**，内容与整页重绘前逐字一致；
2. 同一张卡片上**没有**任何编辑控件（无 `+`、无 `×`、无 `input`、无 `textarea`），点备注区不弹编辑器、不写盘；
3. 24h 内点该卡片星按钮重新 star ⇒ 立即回到可编辑、数据完好（`markRepoStarred` 既有路径）；
4. 24h 过后该卡片若仍在网格里 ⇒ 只读且不再显示备份数据（超期即删，见 [同步简报与恢复](2026-10-01-sync-report-and-restore.md)）；
5. 本人页上未被取消 star 的卡片逐字保持今天的行为（可编辑、`R27` 的备注提交写路径不得回归）；
6. 渲染路径**零新增**存储写入、**零新增**网络请求（[他人页零网络网格](2026-10-03-other-stars-zero-network-grid.md) 的硬不变量）。

明确不做：

- 不改查询 / 分页 / 筛选：已 unstar 的仓库在下一次整页重绘时照旧从网格消失。用户 2026-10-05 确认：「本人页面的只读只是 unstar 后的临时显示态，重渲染 / 刷新后应当不存在，进去宽限区。」
- 不给「没 star、只有导入标签」的卡片加只读。用户 2026-10-05 答：「那应该不显示才对。」核对结果与现有实现一致——本人页卡片只来自本人整表缓存（`for (const repoId in cache)`，`src/filters.ts:106-112`），未 star 的仓库在 unstar 时已被移出缓存，这类卡片在本人页根本不会被渲染。用户原话里的「直接进入宽限区」在**导入路径**上可能与现有实现不同（导入的标签落在未 star 仓库上时，现行行为是留在活区、无 UI 入口），单列为待确认项，默认不做导入期搬迁（24h 后会被永久删除）。
- 不处理「只读卡片没有删除入口」这个既有缺口：用户 2026-10-05 确认，本人页只读是临时态，重渲染 / 刷新后卡片不存在，数据在宽限区内、由 TM 菜单「恢复取消的 star」承接。
- 不动他人页的任何行为（本修复只在 `view === 'own'` 分支内生效）。

## 分析

### 为什么不直接复用三态 `getCardState`

若 own 直接复用 `getCardState(repoId, loadViewerCacheForView())` 的三态，会造成两类回归：

1. **`viewerCache === null` 时 `getCardState` 永不返回 `'editable'`**（`src/cardState.ts:97-100`），而 `loadViewerCacheForView()` 依赖页面 meta `octolytics-actor-id`（`src/cardState.ts:61,91`）。该 meta **无官方契约**（旧 `AGENTS.md` 已知风险 13：`csrf-token` 前例「曾普遍存在、如今完全消失」）。一旦它改名或消失，**本人页全部卡片会失去编辑能力**：用户再也加不了标签、写不了备注，比本缺陷严重得多。
2. **`locked-empty` 会顺带收掉「导入标签落在未 star 仓库上」那些卡片的现有编辑 / 删除入口**（旧 `AGENTS.md` 已知风险 17②；本仓有导入功能，该路径真实存在），属超范围的行为变化。

因此 own 视图只查宽限期备份这一件事：`hasViewerIdentity() && getPendingInGrace(repoId)` 命中即为 `locked-pending`，否则为 `editable`。**不读** `viewerCache`、**不读**整表缓存成员关系。用户 2026-10-05 的确认（这类卡片「应该不显示才对」）与二态收窄一致：两类都不给这类卡片造只读态。差异只在数据生命周期：用户希望数据直接进宽限区，现行行为是数据留在活区、无 UI 入口；该差异只在导入路径上真实存在。

### 判定与取数分离，own / other 共用取数

`readCardDisplayData` 从「自己算 state 再取数」改为接受已算好的 state、只负责取数：

```ts
readCardDisplayData(repoId: string, state: CardState, now = Date.now()): { tags, note }
```

- 活区优先（`getTags` / `getNote`）；
- 活区为空且 state 为 `locked-*` ⇒ 读 `getPendingInGrace(repoId, now)` 的 `_tags` / `_note`；
- 宽限期是单份全局键、当时不按账号分片 ⇒ `hasViewerIdentity()` 这道门保留在取数函数内（未登录访客不得看到上一个登录者的私密数据，4.14.0 审查 P2）。

调用方各自先取 state：other 用 `getCardState(repoId, viewerCache)`，own 用新增的 `getOwnPageCardState(repoId)`。两个具名入口同住 `cardState.ts`，比给 `getCardState` 加 `view` 参数更清楚（后者的 `viewerCache` 语义在 own 下无意义）。

**行为不变式**：own 的 `editable` 分支中活区为空时**仍然返回空**，不得去读备份——本页从没 unstar 过的仓库若恰好命中同一 repoId 的一条陈旧 pending 条目，会凭空显示一份不属于它的数据。

### 只读形态复用既有件

- 渲染器：`readonly.ts` 的 `renderTagsReadOnly` / `renderNotesReadOnly`（4.14.0 已改为接受调用方传入的数据，正为这种场景准备）；
- 文案：`CARDS_TITLE_PENDING`（「已取消 star：标签与备注保留 24 小时，期间不可编辑」）挂在节点原生 `title` 上，不做可见说明行 / 横幅 / 恢复按钮（用户 2026-10-03 与 4.14.0 两次要求，见 [他人页逐仓库可编辑](2026-10-03-other-stars-per-repo-edit.md)）；
- 恢复入口：卡片上已变成未加星外观、可再点的星按钮（`markRepoStarred` 还原活区 + 缓存 ⇒ 本次会话内立即恢复可编辑）；
- 必须调 `disposeNotesEditor(notesContainer)`（既有防线，`src/cardAreas.ts:74`）：备注编辑监听挂在被复用的容器上，`innerHTML = ''` 摘不掉；不调就会「只读卡片点一下仍能写盘」。

### 24h 宽限期是取舍，不是行业共识

联网调研（`.pi/tmp/research-unstar-local-metadata.md`，Verdict = Compose）：GitHub 官方零撤销、零宽限期（`DELETE /user/starred/{owner}/{repo}` 文档全文无 undo / grace 字样），本地兜底是唯一可恢复路径。生态已有同类先例：`izumi0uu/better-github-stars-manager`（231★，2026-10-01）unstar 后保留 tags / notes 不删、`po4yka/ratatoskr-vault`（2026-10-01）用固定 grace window + tombstone；命名有权威背书（vocab.design 的 holding place、NN/g #3 的 undo、Trust-over-IP 的 tombstone 规范）。反例 `astralapp/astral`（3585★）是立即删除——所以本脚本的宽限期是取舍而非行业共识，但「期间数据继续可见」与既有机制一致，无需改机制，只改呈现分派。

### 只读形态只在「不改动列表的路径」上成立

`markRepoUnstarred` 会 `delete cache[repoId]`（`src/storage/pendingDelete.ts:147-148`），所以下一次整页重绘（有激活筛选时的 `applyFilters({keepPage:true})`、同步后重渲染、翻页、导入后重绘）时 `queryRepos()` 不再产出该仓库，卡片从网格消失。**不**把 pending 条目注入查询结果：那会让已 unstar 的仓库继续出现在 stars 列表里，与 unstar 语义冲突，且要给查询管线（`src/filters.ts:98-105`，两条来源）新增第三条半来源，牵动分页计数与筛选 facet。用户可观察的语义：点取消 star 那一刻起，这张卡片进入「只读 + 数据仍在」；换页 / 重绘后它就不在列表里（数据仍可在 TM 菜单「恢复取消的 star」里找回，24h 内）。用户 2026-10-05 确认，这项由待确认的取舍转为已确认的设计。

### `data-gsm-card-state` 会在 own 页出现

own 的 `locked-pending` 卡片同样写 `data-gsm-card-state='locked-pending'`（写入点仍是唯一分派点），于是 `src/styles/base.css:362-364` 的 `cursor: default` 在本人页自动生效——不可编辑的备注区不该有「这里能打字」的光标。必须同时改正三处失真措辞：

| 位置 | 原措辞（失真） |
|---|---|
| `src/cardAreas.ts:16-17` | 「`'own'`：…永远可编辑…包括不写 `data-gsm-card-state`」 |
| `src/styles/base.css:358-361` | 「它只存在于他人页…⇒ 自有页观感一字不变」 |
| 2026-10-03 他人页只读网格记录 | 同上款表述 |

另需同步 `src/filters.ts:301`、`src/starCheck.ts:150`、旧 `DEVELOPER.md:113-116`、旧 `AGENTS.md` 里 [他人页零网络网格](2026-10-03-other-stars-zero-network-grid.md) 与 [他人页逐仓库可编辑](2026-10-03-other-stars-per-repo-edit.md) 两条的措辞（新增条目记账），以及 `src/readonly.ts:100` 里那句「那正是 4.13.0『unstar 后标签立刻消失』的成因」的语境补充。

### 零网络 / 渲染路径零写入不变量不变

修复只增加读：`getPendingInGrace` = `loadPendingDelete()` = `gmGet`（`src/storage/pendingDelete.ts:62-71`）。不新增 `GM_setValue`、不新增 `fetch`。`cardState.ts` 头注释的「不写存储」纪律继续成立。

### 夹具缺口

现状对「own 页 unstar」零覆盖：own 相关 scenario 只有 `own`（R7 / R27）、`own-nocache`、`own-deadfields`（R28）；唯一 unstar 往返是他人页的 `other-starstate`（R16）。本修复必须补夹具。

## 方案

### 改动清单

| # | 文件 | 改动 |
|---|---|---|
| 1 | `src/cardState.ts` | 新增 `getOwnPageCardState(repoId, now?)`；`readCardDisplayData` 改签名（state 由调用方传入）；更新头注释（own 视图语义 + 取数不变式） |
| 2 | `src/cardAreas.ts` | own 分支改为「先取 own state → 判 pending → 只读渲染器 / 可编辑渲染器」；更新头注释的「永远可编辑」与「不写状态属性」表述 |
| 3 | `src/styles/base.css` | 更新 `:354-364` 的注释（该属性现在也存在于本人页的 pending 卡片上）；**规则本身不动** |
| 4 | 2026-10-03 他人页只读网格记录 | 追加本人页 unstar 后的只读显示（含二态收窄的取舍与理由） |
| 5 | 旧 `DEVELOPER.md` | `cardState.ts` / `cardAreas.ts` 两行说明补 own 分支的二态收窄 |
| 6 | 旧 `AGENTS.md` | 新增条目（连同上节两份 2026-10-03 记录的交叉引用修正）+ 已知风险与后续事项记录 |
| 7 | `.diag/gen-otherstars-harness.cjs` | 新增夹具场景 `own-unstar` |
| 8 | `.diag/assert-otherstars.js` | 新增断言组 R29 |
| 9 | `package.json` | `version` 4.16.1 → **4.16.2** |

明确不改：`src/filters.ts` 的 `queryRepos` / 分页 / 筛选；`src/storage/pendingDelete.ts` 的任何写路径；`src/readonly.ts` 的渲染器与文案；他人页任何行为。

### 不采用的做法

- own 复用三态 `getCardState`（引入 `locked-empty`）：meta 失效会让本人页全页只读；这类卡片在本人页本就不会被渲染，给它造只读态是空转。用户 2026-10-05 也确认「应该不显示才对」。
- unstar 时不清空活区、让标签留在活区自然显示：与宽限期语义冲突；pending 超期清理后活区数据永久残留且卡片仍可编辑。
- 把 pending 条目并入 `queryRepos()` 让卡片常驻：与 unstar 语义冲突、要给查询管线加第三条半来源；用户 2026-10-05 确认「重渲染 / 刷新后应当不存在」。
- **导入时**把未 star 仓库的标签 / 备注直接搬进 24h 宽限期：宽限期到期即永久删除（`cleanupExpiredUnstarred`，`src/storage/pendingDelete.ts:274-288`）⇒ 导入进来的数据会在 24h 后被静默删掉；导入导出的语义是数据搬运，不该顺带触发删除倒计时。
- unstar 后强制整页重绘让卡片立刻消失：与「要只读，不要消失」的诉求相反。
- 给只读卡片加可见提示条 / 「去恢复」按钮：用户两次要求卡片不要多余描述文字；恢复入口已存在（星按钮 / TM 菜单）。
- 给只读卡片加 `aria-readonly` / `inert` / 主动播报：4.14.0 已逐条评估后不采用（`aria-readonly` 只对 9 个 widget role 有效；无 WCAG 条款要求「控件消失必须播报」）。
- 顺带给只读卡片加删除标签入口：与「只读卡片不渲染任何编辑控件」冲突，属独立 UI 议题。
- 用 `gmFetchText` / 任何网络请求判断仓库是否已 unstar：零网络硬约束。

### 验证

静态：

```bash
pnpm check                # tsc --noEmit + build
node scripts/verify-css.cjs   # 动过 CSS 注释 → 产物 CSS 与源 CSS 等价（EXIT 0）
pnpm test:exportimport        # 导入导出纯逻辑断言（项数以实际输出为准）
grep -c '@grant' dist/github-star-manager.user.js   # 仍恰 5 项
```

夹具（行为层主证据）：`node .diag/gen-otherstars-harness.cjs`（改 `src/` 后必须重新生成——夹具内联 dist）。新增场景 `own-unstar`：沿用默认身份（actor-id=999 = dimension-user_id=999 ⇒ 判 own），种子 `stars_repo_cache` 含 `123` 与 `456`；`stars_tags_999` 为 `{ '123': ['我的标签','重要'], '456': ['幽灵标签'] }`、`stars_notes_999` 同上两条；`stars_pending_delete` 为 `{ '456': { name:'beta/two', …, unstarredAt: Date.now()-3600*1000, _tags:['缓冲标签'], _note:'缓冲备注' } }`（模拟 1 小时前取消 star，数据已搬进备份、活区已清空）。期望：123 可编辑；456 只读且显示 `缓冲标签` / `缓冲备注`（不是 `幽灵标签`）。

断言组 R29：

| 断言 | 期望 | 说明 |
|---|---|---|
| `R29_grid` / `R29_cards` | 网格存在、卡片数 = 2 | 夹具不生效会「断言全绿」，先锁存在性 |
| `R29_alphaState` | `'editable'` | 同页对照：不得过度修复成一律只读 |
| `R29_alphaControls` | `> 0` | 可编辑卡片仍有 `+` / `×` |
| `R29_betaState` | `'locked-pending'` | 缺陷的正断言 |
| `R29_betaTagTexts` | `['缓冲标签']` | 数据来自备份，且不含活区残留 |
| `R29_betaNoteText` | `'缓冲备注'` | 同上 |
| `R29_betaControls` | `0` | 无 `input` / `textarea` / `.stars-tag-add` / `.stars-tag-del` |
| `R29_betaRoTitle` | 含「保留 24 小时」 | 只读提示按状态分叉 |
| `R29_betaNotesCursor` | `'default'`（宽视口下） | 状态属性在本人页生效 |
| `R29_clickLockedNote` | 编辑器 0 **且** `__gmWrites` 增量 0 | 动态断言（静态快照抓不到「点了才发作」） |
| `R29_gridMarker` | `false` | 本人页网格不带 `gsm-other-stars` |
| `R29_starredOpacity` | `'0'` | 本人页观感不变（R7 基线） |
| `R29_writesBefore` / `R29_fetchTotal` | 渲染后 `__gmWrites` 无新增、`apiReqs()` 为 0 | 零写入 / 零网络硬断言 |
| `R29_errors` | `[]` | 恒成立 |

A/B 反证：把 `cardAreas.ts` 的 own 分支临时回退成「无条件可编辑渲染」，`R29_betaState` / `R29_betaTagTexts` / `R29_betaNoteText` 必须变红（否则断言空转）。回归基线不得回归：`R7_*`（own 场景种子 `stars_pending_delete: {}`，天然满足「R29 之后本人页在 pending 状态下会出现 `.gsm-ro-*`」）、`R27_*`（备注提交写路径）、`R28_*`（读路径不写盘）、`R2_*` / `R5_*` / `R16_*` / `R21_*` / `R25_*` / `R26_*`。跑法：`file://…/?tab=stars&scenario=own-unstar` → 按 `document.title`（`GSM harness: own-unstar…`）找 tab id → `agent-browser-cli exec --tab <id> --file .diag/assert-otherstars.js`；量测前先 `document.getAnimations().forEach(a => a.finish())` 并回读 `document.visibilityState === 'visible'`。

真机（只剩观感）：① 本人 stars 页取消带标签 / 备注的卡片 star ⇒ 标签与备注仍在、只读、光标不再提示可打字；② 24h 内点同一张卡片星按钮 ⇒ 立即回到可编辑、数据完好；③ 打开 TM 菜单「恢复取消的 star」⇒ 该条目在列；④ DevTools Network 全程零 `api.github.com` 请求（取消 star 那一次除外）；⑤ 有激活标签筛选时取消 star ⇒ 卡片随整页重绘消失（已确认预期）；⑥ TM 安装页授权清单仍恰 5 项。

风险与缓解：修复把本人页改成「一律只读」→ 二态收窄 + `alphaState='editable'` 同页对照 + R27 回归；`octolytics-actor-id` 失效 → own 判定不依赖 `viewerCache`，最坏退化成今天的行为（标签仍消失），不会让本人页失去编辑能力；只读卡片点后仍能写盘 → 唯一分派点已调 `disposeNotesEditor()`，R29 用动态断言；own 的 `editable` 分支误读备份 → 取数不变式 + 断言锁 `alphaState` 与 `betaTagTexts`；夹具静默失效 → 先锁 `R29_cards === 2`，必做 A/B；24h 宽限期是取舍 → 机制不变，只改呈现分派。

## 状态

- **已实施，4.16.2**（提交 `a85a82f`「fix(cards): show tags and notes read-only after unstar on own stars page」；`package.json` 4.16.1 → 4.16.2）。在 `src/cardState.ts` 新增 `getOwnPageCardState`、`readCardDisplayData` 改收 state；`src/cardAreas.ts` 的 own 分支接上 pending 判定与只读渲染器；`src/styles/base.css` 只改注释；`src/filters.ts` / `src/starCheck.ts` / `src/readonly.ts` / `src/ui/exportImportMenu.ts` 有随附的小幅配套改动（合计 12 个文件，+749 / −74，含文档与计划）。
- **验证**：两轮独立审查（代码 / 夹具文档）+ 静态与夹具全绿。夹具场景 `own-unstar` + 断言组 R29；18 个场景重跑 `__errors` 全空，窄视口 `R10_*` 全 0。A/B 反证：回退后 `R29_betaTagTexts` 变 `[]`、`R29_betaEditorAfterClick` 变 `1`；审查员用「加载 `scenario=own` 后改写 `__gsmScenario='own-unstar'` 再跑」做独立空转反证，R29 有 8 条观测量变红。自查抓到并修掉一处回归：重写时曾把 `data-gsm-card-state` 挪进只读分支 ⇒ 他人页可编辑卡片不再写该属性（`R2_editableCards` 0、`R16_betaAreaAfterStar` `null`），已改回两态都写。静态门：`pnpm check` 绿、`verify-css` EXIT 0、`test:exportimport` 全过（项数以实际输出为准）、`@grant` 恰 5 项。随后 4.17.0 的夹具复跑中 `R29_*` 仍通过（`locked-pending` 显示 `缓冲标签` / `缓冲备注`、控件 0、点后写入 0；当时 18 组，最终 19 组）。
- **剩余问题**：发布时已知的两条局限——① `stars_pending_delete` 是全局单键且不记归属 ⇒ 多账号浏览器下本人页可能读到上一个账号的备份（登出场景不受影响；4.18.0 改为按归属 id 分区，见 [归属账号 = token 账号](2026-10-06-ownership-account-token.md)）；② 导入造成「缓存与 pending 并存」时，点一次星按钮会抹掉已有的宽限期备份（4.17.0 消除前提，见 [风险 22 与导入分派](2026-10-05-risk22-import-pending.md)）。另外：只读卡片没有删除入口（临时态，重绘 / 刷新后不存在）；`octolytics-actor-id` 无官方契约，失效时 pending 判定最坏退回旧行为；4.16.2 只覆盖 own 分支，他人页任何行为未动；夹具 `own-unstar` 直接种存储模拟终态，不驱动真实点击链（点星 → 写请求 → `markRepoUnstarred` → own 分派），那条链的结论来自代码层，真机确认不可省。
- **回滚**：本批次是单次提交，可整体 `git revert`；不涉及存储格式变更。当前实现说明见 [docs/README.md](../README.md)。
