# 2026-10-27 内联编辑器的收尾排到「按下到松开」之后

## 问题

用户报告（[issue #4](https://github.com/YsLtr/GithubStarManager/issues/4)「退出编辑 -> 新的交互少一步」）：编辑标签或备注、打了字之后**直接点另一处**（另一张卡的备注区、另一张卡的「+」、另一个标签胶囊），那一击被吃掉 —— 草稿提交了，点击本身没生效，效果等同点空白。点上方筛选栏则正常。

## 分析

### 缺陷机制

不在事件监听，在**浏览器怎么决定 `click` 派发给谁**：`click` 派发到「mousedown 与 mouseup 目标的**最近公共祖先**」。若 mousedown 的那个节点在松手前离场，公共祖先就不存在，Chrome **连 `click` 都不派发**。

夹具受信任点击 + `__evlog` 实录（修复前）：

```
pointerdown(card2 .stars-card-notes-text)
mousedown(card2 .stars-card-notes-text)
blur(card1 .stars-tag-input)      ← 提交处理器在这里同步重画
                                   renderTags → renderNotes → applyFilters → renderBrowsePage → replaceChildren
pointerup
mouseup
(nothing)                          ← 没有 click
```

`commit()` 原本在 `blur` 里**同步**做全套重画，而 blur 发生在 mousedown 之后、mouseup 之前 —— 按下的节点于是死在这一段里。备注编辑框还有第二重同样的病因：`min-height:40px`，退出编辑态时卡片高度缩回（实测 208→183），mouseup 落在别的元素上，click 被重定向到共同祖先。

对照组解释了一切：上方筛选栏在 `.stars-grid-container` **之外**，换网格时它本体不动，所以它的 click 一直能落地 —— 这说明不需要改监听，需要改的是**动 DOM 的时机**。

三条初判在实测里都被检查过：

| 初判 | 实测结论 |
|---|---|
| 「监听被某处 `stopPropagation` 吃掉了」 | 否。`__evlog` 里 `pointerdown`/`mousedown`/`pointerup`/`mouseup` 全到，只缺 `click` |
| 「点击落在了被重绘出来的新节点上」 | 否。点击根本没派发 —— `click` 派发给 mousedown/mouseup 目标的最近公共祖先，按下节点离场后公共祖先为空 |
| 「是备注编辑框特有的问题」 | 半对。标签编辑器同样中招（卡片高度不变也照样丢 click）；备注编辑框另有 `min-height:40px` 导致的收缩重定向 |

修复后同一操作的实录：

```
pointerdown:stars-card-notes-text
mousedown:stars-card-notes-text
pointerup:stars-card-notes-text
click:stars-card-notes-text        ← 落在原目标上
```

同一次点击的结果：卡 2 备注编辑框打开且获焦（`card2Draft` = 原备注、`card2Focused` = true）、卡 1 标签输入框已摘除、`stars_tags_998['1']` 已含刚打的 `trusted-draft`。

### 备选做法与取舍

| 做法 | 不采用的原因 |
|---|---|
| 只在 `pointerup` 里再摘节点（不做通用机制） | 两个编辑器各写一遍同样的时序逻辑，第三处新增编辑器必然漏；且「按着没按着」的判断会分裂成两份 |
| 用 `requestAnimationFrame` 代替 `pointerup` | rAF 在 mouseup 之前就可能跑（帧与手势不同源），目标照样离场；后台标签页 rAF 被节流，收尾更不确定 |
| 落盘也推迟 | 这一下点击可能直接导航走，草稿会丢。落盘与 DOM 分离是本方案的核心，不是折中 |
| 抑制 click、提交后在收尾里重放一次 click | 需要猜「用户本来想点哪里」，重放会触发目标自己的导航/星标等副作用，且拿不到原生语义；还给每个目标加一份重放逻辑 |
| 让备注区高度固定（编辑态与文本态同高） | 能消除第二重病因，但所有卡片的备注区要常驻 40px 空白，是全站视觉回退；而它并非必要 —— 根因是「收缩发生在鼠标按着的时候」，把收缩挪到手势之后即解决 |

## 方案

**落盘同步，改 DOM 的收尾推迟到这次手势之后。**

- `saveTags` / `saveNote` 仍在 `blur` 里**同步**执行：这一下点击可能立刻导航走，数据不能等。
- 拆编辑框 / 重画本卡区域 / `applyFilters` 走 `inlineEdit.finishInlineEdit(fn)`：有指针按着就排到 `pointerup` 之后的一拍（`setTimeout 0`，那时 `click` 已派发完），没按着（Tab 失焦、脚本自己 `blur()`）就立即执行 —— 与 4.20.1 的行为一致。
- 「按着没有」的判据只有一份实现：`inlineEdit.isPressInFlight()`（document capture `pointerdown`、window capture `pointerup` / `pointercancel`、window `blur` 四个信号）。`filters.ts` 原先自己维护的 `pointerHeld` 删除，改用它 —— 两处判据不一致就是这一类缺陷的来源。
- 收尾跑完发 `onInlineEditSettled`：挂起重绘可能正等「页面上没有编辑器」，而推迟收尾之后不会再有 blur/keyup 来敲门，不补这一枪网格会停在旧画面（见 [2026-10-22 编辑会话期间挂起重绘](2026-10-22-defer-rerender-while-editing.md)）。
- 监听**只在编辑器被创建时**挂（`armPressTracking()`），不在模块加载时挂（窄视口一行都不碰页面）；两个回滚点（`viewTeardown` / `exitOtherStarsView`）调 `disarmPressTracking()`，它同时复位标志与队列 —— 留一个 `true` 会让此后每次重绘都判成「用户还按着鼠标」而永不兑现；**队列里被推迟的收尾也必须执行**，否则卡区重绘会静默消失。
- 收尾里先查容器 `isConnected`（视图可能已被拆掉）。

### 改动面

| 项 | 文件 | 内容 |
|---|---|---|
| 0a | `src/inlineEdit.ts` | `armPressTracking()` / `disarmPressTracking()` / `isPressInFlight()` / `finishInlineEdit()` / `onInlineEditSettled()`；四个信号（document capture `pointerdown`、window capture `pointerup`/`pointercancel`、window `blur`） |
| 0b | `src/ui/notes.ts` | 追加 textarea 后 `armPressTracking()`；`saveNote` 同步、收尾走 `finishInlineEdit` |
| 0b | `src/ui/tagFilter.ts` | 同上；`added` 决定收尾是重画区域 + `applyFilters({keepPage:true})` 还是仅摘输入框 |
| 0c | `src/viewTeardown.ts`、`src/otherStarsView.ts` | `commitInlineEditors()` 之后 `disarmPressTracking()`（监听也是写入，窄视口不碰） |
| 0d | `src/filters.ts` | 删 `pointerHeld`；`flushPendingRender()` 用 `isPressInFlight()`；订阅 `onInlineEditSettled` |

**不实施**：把备注区做成恒定高度以消除 20px 跳动（全站视觉回退，且根因是收缩发生在按着鼠标的时候，挪走时序即解决）；在收尾里重放一次 `click`（要猜用户意图，还会触发目标自己的导航/星标副作用）；用 `requestAnimationFrame` 代替 `pointerup`（帧与手势不同源，目标仍可能提前离场）；要求落盘也推迟（这一击可能直接导航走）。

## 状态

- **已实施，版本 4.21.0**（2026-10-27）。改动文件：`src/inlineEdit.ts`、`src/ui/notes.ts`、`src/ui/tagFilter.ts`、`src/filters.ts`、`src/viewTeardown.ts`、`src/otherStarsView.ts`。
- **回归锁**：生成器 `tests/diag/gen-edit-click-harness.cjs`（6 仓库单页、每卡预置标签 + 备注、账号 id **998**）→ `.diag/edit-click-harness.html?tab=stars` → `tests/diag/assert-edit-click.js`。跑法：`node tests/diag/gen-edit-click-harness.cjs` → `agent-browser-cli open --focus "file:///<repo>/.diag/edit-click-harness.html?tab=stars"` → `agent-browser-cli exec --tab <id> --file tests/diag/assert-edit-click.js`。断言的是**使缺陷成立/不成立的不变式**，不是「某个 handler 跑过」：从 `pointerdown` 到 `click` 之间，按下的那个目标必须仍在文档里、`getBoundingClientRect()` 不变；同时要求落盘已同步完成。五个场景：
  - **A** 标签编辑中 → 点另一张卡的备注区：目标不离场、`card2` 进编辑态、标签已落盘。
  - **B** 标签编辑中 → 点另一张卡的「+」：目标不离场、`card3` 输入框出现。
  - **C** 备注编辑中 → 点另一个标签胶囊的浮层：浮层打开、`card1` 输入框已摘。
  - **D** 备注编辑中 → 点上方筛选按钮：筛选信息条出现、网格被筛到 1 张（对照组 —— 它在 `.stars-grid-container` 之外，本来就没坏，加它是防止「修一处坏另一处」）。
  - **E** 备注编辑中 → 同卡下方目标：卡片高度变化但目标几何在松手时未变（专治 `min-height` 收缩那条）。
  - **反证**：把 `finishInlineEdit` 改成无条件立即执行、重编重跑 ⇒ **7 条断言变红**，包括 `A：按下的目标在松开前离场`、`A：点卡 2 备注没有进入编辑态（这一击被吃掉了）`、`E：按下到松开之间目标位移 -11.0px`；还原后复绿。
- **验证数字**：
  - `pnpm check` 绿（theme guard 扫 54 个文件）；dist **221.32 kB**，gzip 60.55 kB；`@grant` 恰 5 项；`@version 4.21.0`。
  - 受信任点击端到端（夹具，前台标签 + `Emulation.setFocusEmulationEnabled`）：标签编辑框里打 `trusted-draft` → `agent-browser-cli mouse-click` 真实点击另一张卡的备注区 ⇒ `__evlog` = `pointerdown → mousedown → pointerup → click`（click 落在原目标上），卡 2 备注编辑框打开且获焦（`card2Draft` = `note-2`、`card2Focused = true`），卡 1 输入框已摘，`stars_tags_998['1'] = [..., 'trusted-draft']`。A–E 是合成事件链，只证明逻辑接对了；浏览器真的这么派发，靠的是这一发。
  - edit-click：`errors: []`，`A noteOpened=true cards=6`、`B input3=true cards=6`、`C overlayOpen=true input3Gone=true`、`D filteredCards=1 infoBar=true`、`E noteOpened=true h=214->203`。
  - 挂起守卫无回归：`assert-defer-rerender.js` `errors: []`、`flushVia=blur`、`unstar={"state":"locked-pending","grace":"unstar-…","live":null,"reopened":false,"tagAdd":false}`。
  - 页码守卫无回归：`assert-keep-page.js` `errors: []`、`2/3 ▸ 2/3 ▸ 2/3 ▸ 1/1`，起点 `firstCard tags=[]`（夹具污染修复后）。
- **夹具污染（本轮踩到并修好）**：三个夹具都是 `file://` **同源**，localStorage 镜像共享。本夹具原先用账号 `999` 播种子，写下的镜像键被 `src/gm.ts:66-68` 的迁移路径搬进 jump 夹具的命名空间 ⇒ `assert-keep-page.js` 起点首卡带上了 `["tag-6-a",…,"press-draft-3"]`，而**断言仍全绿**（它只关心页码）。处置：本夹具改用账号 `998`（生成器与断言两处同步），jump 夹具复验恢复 `tags=[]`。**新增夹具必须挑一个没人用的账号 id。**
- **焦点仿真注意**：`Emulation.setFocusEmulationEnabled` 必须在每次 `Page.reload` 之后重设；窗口不在前台时 `document.visibilityState` 是 `hidden`，受信任点击与 `blur` 都会失真 —— 表现恰好是「守卫全绿但 bug 还在」。
- **边界 / 剩余问题**：
  - 仍是 `file://` 夹具结论，未做真机 TM 复验；用合成事件测点击类缺陷只能证明「逻辑接对了」，不能证明「浏览器真的这么派发」，结论须以受信任点击或 `__evlog` 实录为准。
  - 按住鼠标不放期间，编辑框留在屏上（无光标），松手后一拍才收尾。人手按住通常 <1s；这是为了让「松手时目标还在原处」而付的确定代价。
  - 备注编辑态比文本态高约 20px 这「跳一下」仍在（进入编辑态发生在 click 之后，不再抢点击）；要消除它需另做布局决定。
  - 拖选（mousedown 后拖动再松开）属于同一段时序，收尾同样被推迟；未见问题，但没有专门用例。
  - **新增第三种卡片内联编辑器**（与挂起规则的「第五种」是同一件事）：打开时 `armPressTracking()`，收尾走 `finishInlineEdit()`，否则它会把用户的下一击吃掉。
  - `isPressInFlight()` 成为按压状态的**唯一**判据：任何需要「现在能不能换 DOM」的模块都用它，不要再各自记标志。
- **回滚**：`git revert` `7d3966e`（4.21.0）即回到 4.20.1 的「blur 里同步收尾」；会重新出现「点另一处被吃掉」，`src/filters.ts` 也要随之恢复自己的 `pointerHeld`（`isPressInFlight` 随之消失）。
- 相关记录：[2026-10-22 编辑会话期间挂起重绘](2026-10-22-defer-rerender-while-editing.md)（挂起/兑现规则）、[2026-10-20 本地数据编辑保持页码](2026-10-20-keep-page-after-edit.md)（`keepPage` 守卫）。
