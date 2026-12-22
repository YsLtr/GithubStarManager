# 2026-10-22 编辑会话期间挂起重绘

## 问题

用户报告：「刷新后重渲染页面会让用户从编辑（tag/note）状态退出并丢掉内容」。

最典型的触发是**进页自动同步**：`transformAndReveal` 成功后 2s 发 `runFullSync('auto')`，只要任意可见元数据变化（`refreshed` 计入任一字段）就重绘整张网格 —— 恰好落在「刚刷新完、正在改备注」的那几秒，而且这条路径**没有任何用户手势**。任何其它重绘同理：用户正在卡片里编辑标签或备注时，网格重绘会把编辑框连同卡片一起换掉。

约束：页面不得出现空网格（`renderBrowsePage` 是唯一拆建点，必须分片建好再一次 `replaceChildren`）；页码在无筛选变化的重绘中保持（见 [2026-10-20 本地数据编辑保持页码](2026-10-20-keep-page-after-edit.md)）。

## 分析

### 缺陷机制（初判被实测改写过的三条）

1. **编辑态一定退出**。`renderBrowsePage` 用分片 + `replaceChildren` 整批换卡，旧卡片上的输入框无处可留。
2. **草稿在屏上没了，但存储里可能已经有**。分片是在 `replaceChildren` **之前**按当时的存储值建好的；重绘其间发生的提交只写存储，而此后没有第二次渲染 ⇒ 新卡片停在旧值。夹具 A/B（关掉挂起门）实测：`stored: 'draft-y'`、`onCard: '添加备注…'` —— 数据落了盘，用户看到的却是「字没了」，要等下一次无关重绘才莫名冒出来。
3. **不能靠 blur 收尾**。Chromium 实测在移除聚焦元素时**会补发** `blur`（夹具 `premise_blurOnRemove=true`），所以提交本身能跑；但此时事件目标已在文档外，`blur` / `focusout` **传播不到 document**，任何挂在 document 上的收尾逻辑都收不到。第一版实现挂在 `focusout` 上，挂起之后永远等不到「编辑结束」，网格一直停在旧画面 —— 夹具当场抓到。现改为 document **捕获**相位的 `blur`。

因此不依赖 blur、不抢在拆节点时提交，只**推迟**。

### 4.20.1 追加的实测：blur 在摘除之前派发

用户提问引出：编辑中卡片被 unstar 后，卡片确实变只读，但点一下又能进编辑态。

在捕获相位拦截那次 blur，读到 `{isConnected: true, parentIsNull: false, ownerDocHas: true}` —— Chromium 在把聚焦元素**摘出 DOM 之前**就派发 blur，三个「已离场」判据全都不成立。于是从可编辑翻只读的那次重绘里，编辑器把它当用户提交：

1. 草稿被写回**活区**（外部取关后活区该为空 ⇒ 孤儿数据，re-star 时被备份覆盖）；
2. `commit` 末尾的 `renderNotes()` 又把「点击进编辑」的监听**重新绑上** ⇒ 只读卡片又能点开、又能写字 —— 正是用户看到的那一幕。

所以 `isConnected` 守卫挡不住「脚本重绘摘掉编辑器」，判据只能是「这次重绘是谁发起的」。

### 备选做法与取舍

| 做法 | 不采用的原因 |
|---|---|
| 重绘前强制 flush 提交 | 仍会退出编辑态；半截输入被当提交（「rea」变成真标签）；提交跑在拆节点时，写进的是旧容器/活区，屏上依旧是旧值（见「缺陷机制」第 2、3 条） |
| 快照 + 重绘后重开编辑器 | 要新建一套编辑会话登记表、重建焦点/选区/滚动、还要处理「卡片已离场/转只读」的降级；且 IME 组合期被销毁无法快照。收益只是「少退出一次编辑态」，成本与风险都远高于挂起 |
| keyed 增量渲染（按 repoId 复用卡片节点） | 根治且顺带解决滚动/焦点，但等于重写渲染层，且要重新证明空网格约束 —— 留作长期方向，不在本轮 |
| 跨整页刷新持久化草稿（sessionStorage） | 挂起只保内存；F5 / Turbo 换帧仍需持久化。属另一个交互问题（「刷新后自动重开编辑器」），本轮只做挂起 |

## 方案

用户要求采用**挂起重绘**：**卡片里有未提交的编辑会话时，不重绘，改挂起；编辑结束后再原样补跑一次。** 重绘前强制 flush、快照 + 重开编辑器、keyed 增量渲染都不做（理由见「分析 · 备选做法与取舍」）。

- 挂起的是 `applyFilters` **整条**（常驻控件原位刷新 + 网格 + 筛选信息条），不是只拦 `renderBrowsePage`：挂起期间不碰任何 DOM，因此不存在「控件刷新了、网格没换」这种半应用中间态。
- 判据只有一个：页面上存在 `.stars-card-notes-edit` / `.stars-tag-input`（`src/inlineEdit.ts` 的 `hasInlineEditor`）。这两个编辑器都是按需节点（点开才建、提交/取消即摘），**存在 ≡ 有未提交草稿**。刻意不用 `document.activeElement`：窗口失焦后节点与草稿都还在，焦点却已经不是它。
- 挂起槽只有一个（模块级单例），多次请求并成一次：只要有一次要求「回第 1 页」（筛选条件变了）就以它为准，全部 `keepPage` 才保持当前页。
- 编辑结束的三个信号（缺一不可，全部由 `filters.ts` 持有，随挂起态一起装卸）：
  1. `blur`（document **捕获**相位）：点击别处、窗口失焦。必须是捕获相位 —— 提交处理器会就地摘掉编辑器，摘掉之后的 `focusout` 目标已在文档外、传播不到 document。
  2. `keyup`：Enter / Escape 提交是在 keydown 里摘节点，keyup 落到 body，靠它补。
  3. `pointerup` / 窗口 `blur`：指针没松开就不重绘（换掉 mousedown 目标会让 `click` 被改派到共同祖先 ⇒ 那一下点击静默失效），松手后再排一拍。
- 兑现排在 `setTimeout(0)`：提交处理器（`saveTags` / `saveNote` + 局部重画）与这次手势的 `click` 都要先走完。
- 撤除时机：`viewTeardown`（跨断点收窄 / 离开 Stars）与 `exitOtherStarsView` 都调 `cancelDeferredApply()` —— 迟到的重绘会往已还原的原生筛选行里插控件、或对着上一张视图渲染。
- 视图销毁路径**按失焦语义提交草稿**（`commitInlineEditors()`）：那条路直接把节点删掉，删节点时派发的 blur 不能依赖（不同引擎时机不同，且那一刻视图已在半拆状态、`renderNotes()` 会往游离容器里画）。主动提交一次是确定的。
- 单卡重绘（`syncCardAfterStarChange`）走同一判据：正在编辑的卡片不重画标签/备注区（星标外观照常改），有激活筛选时挂一次整表重绘。
- **唯一例外：外部取关**。此时卡片即将转只读，挂起不成立 —— 数据归属已移到 24h 宽限期备份，让编辑器继续开着等失焦提交，写进的是活区孤儿数据（只读渲染读备份，看不见它；re-star 时还会被备份值覆盖）。故先把草稿**并进备份**（`mergeDraftIntoGraceBackup`），再刷只读。
- 编辑器的提交加一条 `isConnected` 守卫：节点已离场就不落盘。它挡住的是「异步移除 / 卡片整体销毁」之后才到的 blur；挡不住「脚本重绘摘掉编辑器」（见 4.20.1 条目）。
- **4.20.1**：`src/inlineEdit.ts` 新增 `suppressInlineCommit(fn)` / `isInlineCommitSuppressed()`（深度计数，同步作用域）；`ui/notes.ts`、`ui/tagFilter.ts`、`readonly.ts` 在清空容器处把自己包进去，由此产生的 blur 一律不算提交；两个编辑器另加 `finished` 一次性闸（同一次编辑只提交一次），标签的 `Escape` 先落闸再摘节点。**`commitInlineEditors()` 不做抑制** —— 销毁路径要的就是提交。
- 留痕：挂起时 `console.log('卡片正在编辑：本次重绘推迟到编辑结束后')`，兑现时 `console.log('编辑已结束：补跑挂起的重绘')`（源码文案末尾带旧编号，本日志按规范省略）；真机排查时能对上。

### 改动面

| 文件 | 改动 |
|---|---|
| `src/inlineEdit.ts` | 新增。`hasInlineEditor()` 单一判据 + `mergeDraftIntoGraceBackup()`（外部取关时草稿并入宽限期备份）+ `commitInlineEditors()`（视图销毁前按失焦语义提交）；4.20.1 加 `suppressInlineCommit` / `isInlineCommitSuppressed` |
| `src/filters.ts` | `applyFilters` 开头的挂起门 + 挂起槽 / 合并规则 / 三个结束信号 / `deferApply` / `renderBrowsePageDeferred` / `cancelDeferredApply` |
| `src/starCheck.ts` | `syncCardAfterStarChange`：正在编辑的卡片不重画区域；外部取关先并备份再刷只读 |
| `src/ui/notes.ts` / `src/ui/tagFilter.ts` | 提交加 `isConnected` 守卫（节点已离场不落盘，避免外部取关后写进活区）；4.20.1 加 `suppressInlineCommit` 包裹与 `finished` 闸 |
| `src/readonly.ts` | 4.20.1：清空容器处包 `suppressInlineCommit` |
| `src/viewTeardown.ts` / `src/otherStarsView.ts` | 撤挂起态 + 销毁前提交草稿 |
| `src/index.ts` | 导入后的他人页重绘改走 `renderBrowsePageDeferred` |
| `src/fullSync.ts` | 注释口径改为「重绘让位于编辑会话」（行为不变，仍是 `applyFilters({keepPage: true})`） |
| `tests/diag/gen-defer-rerender-harness.cjs` / `tests/diag/assert-defer-rerender.js` | 新增回归守卫（生成器入库） |

**不实施**：重绘前 flush 提交、快照 + 重开编辑器、keyed 增量渲染、跨整页刷新的草稿持久化（理由见「分析 · 备选做法与取舍」）。Turbo 换帧（用户点导航）不覆盖：节点由 Turbo 删除，脚本收不到信号。

**新增直调 `renderBrowsePage` 的入口必须先确认自己不可能发生在编辑会话期间**（当前三个：翻页、他人页首帧、导入后的他人页重绘 —— 最后一个已改走 `renderBrowsePageDeferred`）。

## 状态

- **已实施，版本 4.20.0**（2026-10-22 10:40 +0800）；同日 4.20.1（11:45）修正「blur 在摘除之前派发」那一条。
- **夹具验证**（70 仓库 / 3 页，内联当前 `dist`；跑法：`node tests/diag/gen-defer-rerender-harness.cjs` → `agent-browser-cli open --focus "file:///<repo>/.diag/defer-rerender-harness.html?tab=stars"` → `agent-browser-cli exec --tab <id> --file tests/diag/assert-defer-rerender.js`；`errors: []`）：`premise_blurOnRemove=true`、`page2={"page":2,"total":3}`、`seeded=true`；编辑态 `editing={"repoId":"41","focused":true,"value":"draft-mvixkoks"}`（第 2 页首卡开备注编辑框）；无手势触发整表重绘后 `held={"sameCardNode":true,"stillEditing":true,"value":"draft-mvixkoks","focused":true,"page":{"page":2,"total":3}}`；`localRerender=已发生`（标签 × 的局部重画照常，只有整表重绘被挂起）；blur 后 `flushed={"rebuilt":true,"noteShown":"draft-mvixkoks","stored":"draft-mvixkoks","page":{"page":2,"total":3},"editors":0}`；收窄回滚前 `teardown={"saved":"teardown-mvixkpnh","gsmNodesLeft":0,"editor":false}`；`cleanup={"page":1,"total":3} tags=0`。断言链：① 前提探针（只记录）② 编辑态 ③ 无手势整表重绘后编辑框仍在、值不变、网格节点**未被换**、页码仍第 2 页 ④ blur 后补跑一次、草稿落盘且显示、页码仍第 2 页、无残留编辑器 ⑤ 全程网格子节点数从未为 0 ⑥ 收窄回滚前草稿已提交、脚本节点全清。
- **反证（4.20.0）**：`deferApply` 改成 `if (true) return false;` 重编重跑 ⇒ 5 条断言变红（编辑框被摘、草稿 `null`、焦点丢、网格被重建），`held={"sameCardNode":false,"stillEditing":false,"value":null,"focused":false}`；还原后复绿。
- **既有守卫无回归**：`assert-keep-page.js` 全绿（`page2=2 / 3`、`afterAdd=2 / 3`、`afterDelete=2 / 3`、`afterPillClick=1 / 1`、`cleanup=2 / 3`）。
- **静态**：`pnpm check` 绿（tsc + 内联 UI 配色守卫 + build），dist **218.50 kB**，`@grant` 恰 5 项。
- **真机复验**（4.20.0 收尾补做，`https://github.com/YsLtr?tab=stars`，30 张真实卡片、19 页；GM stub + 内联当前 `dist` 注入真实页面，临时工装 `.diag/gen-real-defer.cjs` 不入库）：`grid=30`、`editing={"id":"1216634387","focused":true}`、`held={"sameCardNode":true,"editor":true,"value":"draft-real-…","focused":true,"page":"1 / 1"}`、`flushed={"rebuilt":true,"page":"1 / 1","editors":0,"firstCard":"1137066830"}`（排序方向真的翻了，网格兑现后重建一次）、`emptyGridHits=0`、`deferLog=1 / flushLog=1`。重绘源是真实入口：点 `#stars-custom-dir-button`（`filters.ts` 里那个 `applyFilters()` 无 `keepPage` 的排序 handler），不是夹具里的标签 ×。**零数据污染**：结束编辑用 `Escape`（`notes.ts` 的取消分支，不写盘），随后 `keyup` 兑现挂起；事后回读 `stars_notes_130123551` / `stars_tags_130123551`：`polluted=false`，被测仓库的原始备注仍在，71 条备注 / 85 条标签数量不变。**一处偏离**：注入时把 `matchMedia('(min-width: 768px)')` 答成 `true`（当时浏览器窗口只有 604px 宽，按窄视口规则脚本会完全惰性、连网格都不建）；被验证的是挂起/兑现逻辑（与视口宽度无关），布局观感不在本次验证范围内。
- **4.20.1 验证**：`assert-defer-rerender.js` 新增步骤 ⑦（编辑中点星 → 写桩 → 断言 `state=locked-pending`、`grace=草稿`、`live` 为空、`reopened=false`、`tagAdd=false`）。守卫全绿，`unstar={"state":"locked-pending","grace":"unstar-…","live":null,"reopened":false,"tagAdd":false}`；`assert-keep-page.js` 无回归。**反证**：撤掉两处 `suppressInlineCommit` 包裹重编重跑 ⇒ `live="unstar-…"` + `reopened=true` 两条变红，装回复绿。另在 `own-unstar` 场景手验正常编辑路径未被抑制误伤：备注 blur 落盘、Escape 取消不落盘、标签 Enter 入库、标签 Escape 不落库。`pnpm check` 绿、dist **219.11 kB**、`@grant` 恰 5 项。
- **工装环境注意（4.20.0 收尾）**：版本号提到 4.20.0 后重跑守卫，先在**不可见**标签页上跑出一片假红。`visibilityState: hidden` 时 `ta.blur()` 不派发 blur ⇒ 前提探针变 `premise_blurOnRemove=false`；固定 `wait(60)` 在后台标签页被钳到 661ms ⇒ 进第 2 页失败。已给守卫加 `until(fn, 3000)` 轮询，并在 ④ 先试 `blur`、1.5s 内没兑现就退到 document `keyup` 并把走哪条记进 `flushVia`。看到红之前先回读 `premise_blurOnRemove` 与 `visibilityState`，两者为 `false`/`hidden` 时是「标签页没有前台焦点」，不是实现坏了；`open --focus` 只把标签页置为 active，窗口仍可能最小化/被遮挡 —— 判据只看页面内回读的 `visibilityState === 'visible'` 与 `document.hasFocus() === true`。
- **遗留 / 未覆盖**：
  - 进页自动同步那条真实链路（2s 后 `runFullSync('auto')`）没有在真机上端到端跑：需要真实 token 与一次会写远端的真同步；夹具用「另一张卡的标签 ×」、真机探针用「排序方向按钮」作为等效的无手势重绘源，覆盖的是同一条挂起门。
  - 单卡路径（`syncCardAfterStarChange` 正在编辑 / 外部取关并备份）在 4.20.0 无夹具覆盖；4.20.1 已用写桩补上夹具步骤 ⑦，但写桩只到「HTTP 204 成功」这一层，未走真实网络。
  - Turbo 换帧（用户点导航）不覆盖：节点由 Turbo 删除，脚本收不到信号；鼠标点击会先失焦提交，键盘导航（如 Alt+←）例外。
  - 编辑器挂着不动（用户把窗口丢在那儿）时挂起不会自愈，网格一直停在旧画面；下次任何失焦/按键即兑现。
  - 挂起判据是「页面上有编辑器」这一 DOM 事实；将来新增第五种卡片内联编辑控件时必须把它的类名加进 `src/inlineEdit.ts` 的选择器，否则它不受保护。若它直接改 `innerHTML` 而不经 `suppressInlineCommit()`，会重演 4.20.1 那个缺陷。
  - 判据覆盖不到分页器的页码输入框（有意排除：分页器节点被整体搬进分片、重绘后会原样带回）。
  - 挂起期间网格会短暂陈旧（同步简报已弹出、网格却还是旧画面，直到用户结束编辑）—— 这是挂起方案的明确代价。挂起与 IME 天然相容：挂起期间不碰 DOM，输入法组合不会被打断。
  - 挂起期间到达的新请求按合并规则覆盖，不会排队堆积；用户结束后看到的永远是「当前条件下的正确画面」。
- **回滚**：`git revert` 4.20.0/4.20.1 的代码提交（`3c68623`）即回到 4.19.3 的「同步后立即重绘」；会重新出现编辑被重绘打断、只读卡片又可编辑的缺陷，且需同时回退 `tests/diag/` 的守卫与文档口径。
- 相关记录：[2026-10-27 内联编辑收尾](2026-10-27-inline-edit-teardown.md)（接续本日志的挂起/兑现，补上「收尾排到手势之后」）。
