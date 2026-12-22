# 2026-10-02 分页可跳页与所有同步入口联动头部按钮

## 问题

4.9.2 要处理的三件事：

1. 分页器中间只显示 `N / M` 的静态 `<span>`，点击无任何效果——要求它能被点击、输入目标页并跳转。
2. 脚本有多处 Sync 入口，其中 TM 菜单、进页自动、配置横幅、Token 保存后触发的同步没有可见反馈；头部 Sync 按钮是整按钮变成刷新态。要求**每个刷新都反映到头部按钮**，让按钮前面的图标转起来、文字与几何不变，并删除旧整按钮刷新态。
3. 同时要查清：GitHub 自己有没有分页跳页、页码输入控件该用什么语义、按钮「只转图标」的现有实现与规范。

范围与边界：不改 `runFullSync` 签名与 5 个调用点；不为同步引入队列（整表操作排队无意义，保持「进行中则丢弃」）；不动 `pagination.ts` 里 `a[data-gsm-page]` 的既有拦截；不做移动端 UI（窄视口继续完全惰性，见 [窄视口惰性](2026-10-02-narrow-viewport-lazy.md)）；不碰星按钮写路径与变异队列、恢复菜单、导出导入；不用 SVG SMIL、不用 popover 做跳页、不新增依赖与 `@grant`。版本 4.9.2 → 4.10.0（`@version` 变化，dev 脚本需重装 loader）。

## 分析

### 分页器现状

| 事实 | 证据 |
|---|---|
| 底部（源件）= `buildLocalPager()` 自造：`div.paginate-container.gsm-local-pager` → `div.BtnGroup` → `a[data-gsm-page="prev"]` / `span.btn.BtnGroup-item.gsm-page-info` / `a[data-gsm-page="next"]` | `src/transform.ts:64-88`（span 在 `:94-96`） |
| 顶部 = `cloneNode(true)` 克隆件 + 类 `gsm-top-pager`，插进 `h2.f3-light` 的父行 | `src/transform.ts:115-126`（clone 在 `:124`） |
| 用户给的路径 `.gsm-header-row > div > div > span` 命中的就是顶部那份 `gsm-page-info` | `src/transform.ts:120` |
| 指示器是无 `href` / `tabindex` / `role` / `aria` 的 span ⇒ 不可聚焦 | `src/transform.ts:77-79` |
| 页码文字与 `prev/next` 的 `.disabled` 由 `updateLocalPagers()` 无条件重写，同时命中顶底两份 | `src/filters.ts:318-329`；唯一调用点 `:272` |
| `renderBrowsePage(page)` 权威计算 `totalPages` 并把 `page` 夹取到 `[1,totalPages]`，对 `NaN` 无 `isFinite` 守卫 | `src/filters.ts:244-251` |
| 翻页唯一路径 = `pagination.ts` 的 window-capture 委托：`closest('a[data-gsm-page]')` → `preventDefault` + `stopImmediatePropagation` → 越界/同页 return → `renderBrowsePage` | `src/pagination.ts:19-45`；注册在 `src/index.ts:647` |
| `.disabled` 只是类名，点「已禁用」的 Next 仍进 handler，靠 `page===cur` / 越界 return 兜住 | `src/filters.ts:327-329`、`src/pagination.ts:43` |

关键推论：`cloneNode(true)` **不复制事件监听**，任何挂在底部分页器节点上的监听在顶部克隆件上都不存在。

### 同步入口与旧刷新态

`runFullSync` 的 5 个调用点：

| # | 入口 | 位置 | 4.9.2 的用户可见反馈 |
|---|---|---|---|
| 1 | TM 菜单「🔄 立即全量同步」 | `src/fullSync.ts:732` | 无（只有 console） |
| 2 | 标题行 Sync 按钮 | `src/fullSync.ts:768` | 整按钮转圈（`.gsm-pager-loading` + `aria-busy`，`:764-766`） |
| 3 | 进页自动探测 | `src/fullSync.ts:822`（经 `scheduleProbeSync` / `probeAndSync`） | 无 |
| 4 | 配置横幅「立即同步」 | `src/index.ts:312` | 无 |
| 5 | Token 保存后的自动同步 | `src/index.ts:588-591` | 无（横幅先 `remove()`，同步期间页面零反馈） |

静默返回路径 4 条：重入 `:584`（连 console 都没有）、按钮在途再点 `:764`、auto 无 token `:593-595`、auto 并发 `:809`。失败 `catch` 只有 `console.error`（`:719-723`）；既有失败分类文案在 `src/fullSync.ts:159-165/523-530` 与 `src/starWrites.ts:60-80`。通知栈懒重建（`pushNotice → ensureContainer`，`src/ui/notifications.ts:201,428-429`），窄视口从 TM 菜单触发同步会把通知栈重新建出来。

旧刷新态的真实身份（`git log --all -S gsm-pager-loading`，全历史只有 master）：

```
270ba4d（3.0.8 引入，给翻页链接用）→ fff03cc（3.1.0 Sync 按钮复用）
→ 91be837（4.0.0 删翻页用法、搬到横幅按钮并加 disabled）
→ 5284745（4.0.3 全删）→ 67151c9（4.0.4 恢复标题行按钮，带 loading；横幅不带）
```

`-S 同步中` / `-S gsm-refresh` / `-S 刷新中` / `-S refreshBtn` / `-S "classList.add('loading')"` 全部为空 ⇒ 不存在第二套刷新态实现；用户说的「旧刷新态」就是 `.gsm-pager-loading`（整按钮文字透明 + `::before` 转圈），曾经有翻页链接、横幅按钮、标题行按钮 3 个消费者，现在只剩标题行 Sync 按钮。当前所有者为 `src/fullSync.ts:764/765/775`、`src/styles/base.css:432/416`（相邻注释 `:399-400` 仍写「翻页进行中」）。`aria-busy` 仅 `fullSync.ts:766/776` 写入、无读取者；`@keyframes gsm-spin` 定义在 `base.css:453`，唯一引用 `:427`；全仓库无 `prefers-reduced-motion`。

### 联网调研与实测

1. **GitHub 自身没有「输入页码跳页」**。抓取 `github.com/primer/react/labels?page=2` 原始 HTML：分页块是 `<nav aria-label="Pagination" data-component="Pagination">` + 页码链接（`aria-label="Page N"`、当前页 `aria-current="page"`）+ `Previous`/`Next`（`rel="prev|next"`、`aria-label="Previous Page"/"Next Page"`、octicon chevron 内联），**全页 `<input>` 计数 = 0**。Primer React `Pagination` 的 props 只有 `currentPage` / `pageCount` / `hrefBuilder` / `marginPageCount` / `onPageChange` / `showPages` / `surroundingPageCount` / `renderPage`，无跳页入参；Primer CSS 旧版 `.pagination` 的子元素只有 `a` / `span` / `em`，折叠用 `.gap` 省略号。第三方 nautobot/nautobot #9037「Add a 'Go to page' to the paginator」在 2026-06-01 提出、2026-07-13 由 PR #9206 关闭，说明这是被广泛接受但 GitHub 不用的模式。 <https://github.com/primer/react/blob/main/src/Pagination/Pagination.tsx> <https://github.com/nautobot/nautobot/issues/9037>
2. **`?page=N` 是 1-based，越界不报错**。REST 文档：`per_page` 上限 100，超过自动降到上限；本机 curl 实测网页端 `page=0` / `page=abc` 回落第 1 页，`page=999` 返回 200 + 空结果、不 404。⇒ 越界必须由本地代码兜（本项目本就全本地分页）。 <https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api>
3. **不用 `type="number"`**。MDN 与 APG：`type=number` 的隐式角色是 `spinbutton`，方向键会意外改值，非数字输入没有任何反馈；推荐 `inputmode="numeric"` + `pattern`。 <https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/input/number> <https://www.w3.org/WAI/ARIA/apg/patterns/spinbutton/>
4. **Popover API 属 Baseline 2024（Safari 17+）**，本仓库构建目标含 `cssTarget=safari15` ⇒ 用 popover 须能力检测 + 手写回退。本次跳页不用 popover（顶部是克隆件，overlay 与 `popovertarget` id 会被一起复制），这条自然豁免。 <https://developer.mozilla.org/en-US/docs/Web/API/Popover_API> <https://caniuse.com/mdn-api_htmlelement_popover>
5. **Enter 提交的标准做法是 `<form>` + implicit submission**（配 `enterkeyhint="go"`）；实际实现**手写 `keydown`** 以避开外层可能存在的 `<form>` 嵌套（非法 HTML），并加 `enterkeyhint="go"` 兼顾移动端键盘——这是对 W3C 通用建议的自觉偏离，输入框是瞬态节点，监听随节点销毁。 <https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#implicit-submission>
6. **「只变图标、文字不动」有官方实现可抄**：Primer React `ButtonBase` 在 loading 时保留文字 span、只把 leading/trailing visual 换成 `<Spinner size="small">`，加 `aria-disabled="true"`、摘下 `onClick`、用隐藏 live region 播报；源码注释明说「切 loading 前后若 DOM 不同形，按钮会丢焦点」。Primer 按钮加载态 a11y 四条：不摘节点、不用 `disabled` 属性；用 `aria-disabled="true"`；视觉隐藏的 `aria-live="polite"` 区域且文案只在 loading 期间渲染；出错时把焦点移到错误横幅标题。 <https://github.com/primer/react/blob/main/packages/react/src/Button/ButtonBase.tsx> <https://primer.style/product/components/button/accessibility/>
7. **旋转写法**：抄 Primer `.anim-rotate`（`animation: rotate-keyframes 1s linear infinite` + `transform: rotate(360deg)`），作用在外层 `<svg>`（有布局盒 ⇒ `transform-origin: 50% 50%` 即中心）。**禁止 SVG SMIL**：Primer PR #1251（2021-03-23 合并）记录无限 SMIL 会让后台标签回前台时冻结数秒甚至数分钟——与本脚本既有的「后台标签冻结」观察同源。若转 `<path>` 须加 `transform-box: fill-box`。 <https://github.com/primer/css/blob/main/src/utilities/animations.scss> <https://github.com/primer/css/pull/1251>
8. **`prefers-reduced-motion` 存在规范与实现分歧**：Primer 动效指南要求包媒体查询且「>5s 的动效要可暂停」，但 Primer CSS 的 `.anim-rotate` 自身并未包；以官方指南文字为准（自行包媒体查询），固定按钮文字作为非动画替代（WCAG 2.2.2 Note 4 允许把加载动画视为 essential）。 <https://primer.style/foundations/motion>

未查证项：GitHub 是否有更冷门页面存在跳页输入（反向证明不能穷尽）；Primer `Spinner` 内部是否自行处理 reduced motion；Safari 15/16 上的 popover 降级未实测（本次不使用，影响面为零）。

### 不采用的做法

- 不用 `window.prompt`（有阻塞主线程的实测事故）、不用 popover（克隆件 id 冲突 + Safari 15 目标面）。
- 不把跳页控件放进 `a[data-gsm-page]` 后代（拦截器只看 `click`，输入框按键不受影响，无需改事件注册）。
- 不给同步引入队列；仍直接丢弃并发请求，但丢弃与失败要有可见痕迹。
- 不换图标节点、不换文字节点——DOM 形状变化会丢焦点。
- 不顺手给既有其他动画补 reduced-motion 门（只作用于本次新增规则，控制 diff）。
- 状态不按按钮各自维护，收敛到 `fullSync.ts` 一处。

## 方案

### 分页跳页

- 指示器改为 `<button type="button" class="btn BtnGroup-item gsm-page-info">` + `title` / `aria-label`（中文，说明「点击输入页码」与当前/总页数）。
- 点击后**同一单元格内原位**换成 `<input>`：`type="text"` + `inputmode="numeric"` + `pattern="[0-9]*"` + `enterkeyhint="go"`；`aria-label` 说明「输入页码，回车跳转，共 N 页」；打开时 `focus()` + `select()`。`Enter` 提交、`Escape` 取消（`preventDefault` + 不冒泡，避免触发 Turbo）、`blur` 提交；IME 组成中的 Enter 不提交。
- 输入框宽度与字体度量在进入编辑态时**按被顶替按钮的实测值写内联**（计划里的固定 `3.5em` 实测会让整条分页器横向跳动 21px）。提交后退出即销毁输入节点、恢复按钮文本。
- 跳页逻辑住在 `src/pagination.ts`，由 window-capture 委托监听 `closest('button.gsm-page-info')` 承担（顶部是克隆件，不能挂节点监听）。
- 唯一提交函数 `navigateToLocalPage(raw: unknown)`：`Number.isFinite` → 夹取 `[1,totalPages]` → 同页早退 → `renderBrowsePage(page)`；`Previous`/`Next` 与新输入态都只调它；`-1` / `0` 按越界夹到第 1 页、`999` 到末页、超长数字串按越界夹取；非数字/越界静默处理，不弹提示、不发请求。
- `updateLocalPagers()` 只对「当前处于输入态的那一份」跳过写入（判据是该单元格里现在是 `input` 而不是按钮）；`prev` / `next` 的禁用态仍照常更新。
- `blur` 提交延后一拍再判 `isConnected`：`renderBrowsePage` 会 `remove()` 底部 pager 再插回，摘掉含焦点的子树本身触发 blur，若在渲染内部嵌套再调一次 `renderBrowsePage`，外层用自己的 start 覆盖网格 ⇒ 页码文字与网格内容不一致。

### 同步状态与按钮

- `fullSync.ts` 新增 `SyncState`：`{ phase: 'idle'; lastSummary?; lastTitle? } | { phase: 'running' } | { phase: 'failed'; reason }`，`runFullSync` 在开始与 `try/finally` 边界广播；新增 `subscribeSyncState(cb) → unsubscribe`。`runFullSync(source)` 签名与 5 个调用点不变，联动完全靠订阅。
- `mountSyncButton` 是状态唯一视图，建完立即按当前状态渲染一次（Token 保存路径下按钮是在同步之后才挂载）。同步态只切 `aria-busy` / `aria-disabled` / `title`：running 时 `aria-busy="true"` + `aria-disabled="true"` + `.octicon-sync` 旋转；idle 时移除两个 aria；failed 时按钮 title 写「上次同步失败：<原因>」（下次同步开始清除）并短暂 error 视觉。文字与几何不变，不换图标/文字节点。
- 旋转规则：`.gsm-sync-btn[aria-busy="true"] .octicon-sync`（作用在 `<svg>` 上，`1s linear infinite`），包在嵌套 `@media (prefers-reduced-motion: no-preference)` 内（本仓库首个动效门）；`SYNC_SVG` 已带 `class="octicon octicon-sync"`（`src/constants.ts:120`）；复用既有 `@keyframes gsm-spin`。
- 可点性：同步中用 `aria-disabled="true"`（aria 属性，不是 `disabled` 属性，保留可聚焦与 title）+ `pointer-events: none` + `cursor: progress`。
- 加载态播报：加 `aria-live="polite"` 的视觉隐藏播报区，文案只在进行中渲染；该区域惰性创建并加入 `viewTeardown` 清理清单。
- 订阅取消函数随按钮持有；`viewTeardown` 第 2 项删 `.gsm-sync-btn` 处显式调用 `unmountSyncButton()`，不用 `isConnected` 兜底。
- 失败（catch / 无 token / 被并发丢弃）也广播终态；文案复用既有失败分类，不新造；成功仍走已有的变化简报通道（见 [同步简报与恢复](2026-10-01-sync-report-and-restore.md)），不新增通知。
- `pushNotice` 的容器入口加 `isDesktop()` 早退：窄视口不建通知栈（同步在窄视口仍留 console）。

### 清理与验证

- 删除 `src/styles/base.css:431-451` 的「翻页进行中」注释与 `.gsm-pager-loading` / `::before` 两个块；删除 `src/fullSync.ts:764` 的 `classList.contains('gsm-pager-loading')` 判据、`:765` 的 `add`、`:775` 的 `remove`；保留 `@keyframes gsm-spin` 供新规则复用。
- 版本 4.10.0；改 `src/pagination.ts`、`transform.ts`、`filters.ts`、`fullSync.ts`、`viewTeardown.ts`、`styles/base.css`、`ui/notifications.ts`、`src/constants.ts`，并同步当时的实现说明与交接文档（现整理为 [docs 总览](../README.md)）。

### 发布前独立审查修复

1. **P0**：`renderBrowsePage` 摘掉含焦点的 pager 触发 blur，嵌套重入 `renderBrowsePage` 导致页码与网格不一致（与用户操作无关的触发路径）⇒ `blur` 延后一拍再判 `isConnected`。
2. **P1**：去掉 `updateLocalPagers()` 那道过粗的跳过门（编辑态下 prev/next 也要更新）；关闭输入后焦点还给按钮；`-1` 按越界夹取。
3. **P2**：清掉重复/陈旧注释、无消费者的 export、`getSyncState` 返回可变引用、超长数字串按越界夹取、IME 组成中的 Enter 不提交。

## 状态

已实施，版本 4.10.0。验证：`pnpm check` 绿；`node scripts/verify-css.cjs` exit 0；`pnpm test:exportimport` 51/0；仿真页 **8 组断言**（A/B/E/F/G/H/I + D）全绿，覆盖跳页语义零网络、编辑态与内容一致、顶底两份都由委托驱动、其他入口驱动按钮、并发丢弃、失败可见、窄视口零残留与无 live 区、订阅不泄漏（计数回零）、跨断点 3 轮幂等、`prefers-reduced-motion: reduce` 下旋转被抑制、产物与 DOM 中无 `<animate>` / `<animateTransform>`。

边界：未在真实 `github.com` + 真 TM 上复验手感（输入框宽度、按钮文字在同步前后是否完全不动、安装页授权清单是否仍恰 5 项、dev loader 重装）；窄视口仍完全惰性；不新增通知；不涉及存储结构与 `dataRev`，回滚为整提交 `git revert`。计划期文档提到的根目录调研残件已按仓库惯例并入本日志，不留在仓库根目录。
