# 2026-10-03 他人 star 页零网络只读网格

## 问题

4.12.0 的只读模式是「保留原生列表 + 就地注入本人标签/备注徽章」，真机确认在工作，但**用户几乎永远看不到东西**：实测 mattn 前 100 个 starred 仓库与本人 21 个带标签/备注的仓库**交集为 0**（本人只给自己的收藏打过标签，随机他人页首页命中率不到 1%）。用户随后要求「用脚本网格」，并给出决定性约束：

> 只获取页面中已有的数据，不拉取，做网格。

此前两版方案分别因「不全量拉取（徽章看不见 / 筛选会说谎 / 分页无处可跳）」与「整表拉取（违反不拉取）」不被采用。目标：在 `{login}?tab=stars` 与 `/stars/{login}` 两条路由上，把页面上已渲染的原生条目投影成脚本自己的卡片网格；**零网络、零存储写入**（页面加载与渲染路径），分页与筛选委派 GitHub 原生控件。

## 分析

### 数据边界与字段可得性

| 项 | 结论 |
|---|---|
| 网络请求 | 0 次（他人页路径全程）。不调用同步、不做归属校验请求、不发语言色请求 |
| 数据来源 | 页面已渲染的原生条目：`div.col-12…tmp-py-4.border-bottom`（profile 标签页）/ `ul.repo-list > li`（`/stars/{login}`） |
| 条目标识 | 条目内 `user-list-menu[data-repository-id]` —— 它就是标签/备注的存储键，无需解析仓库名；登出页没有该菜单时 repoId 退回仓库全名 |
| 星状态 | 不读页面原生星状态（`div.starring-container` 的 `on` 类只表达登录者状态，不能照抄成「我」的状态）。4.13.0 的卡片星按钮状态取本人整表缓存的成员关系；缓存不可用（从未同步）时不建按钮；页内刚写入的状态记在 viewContext 的内存覆盖表 |
| 持久化 | 无：一次「页面 → 内存表」的投影，随导航丢弃；不写任何存储键 |
| 字段缺失 | 留空不猜、不补请求 |
| 分页 | 原生分页器（自带 `after` / `before` 游标）；脚本不下分页器、不下跳页输入 |
| 筛选 | 原生筛选栏（Type/Language/Sort）；脚本不挂筛选栏、不拦截原生搜索 |

实测要点（`src/domRepos.ts` 文件头表格）：

- 两条路由的**条目容器不同、内部四块结构相同**；
- `name` 取 `h3 a[href]` 的 **href**（第三方 utags 脚本会往 `h3` 里插按钮污染文本）；
- `stars` / `forks` 文本含千分位逗号（`1,361`）；
- 时间字段**按前一个文本节点的标签分派**：`Updated` → `updatedAt`，`Starred` → `starredAt`（两条路由同一位置显示的语义不同，实测同一仓库两处值不同 ⇒ 不看标签一律写 `updatedAt` 就是谎报）；
- 不读页面原生星状态：卡片星按钮状态只认本人整表缓存，页内写入用内存覆盖表；原生 `.starring-container.on` 的歧义被绕过。

### 为什么分页与筛选必须委派原生

真机实测 HTML stars 页的 `?page=N` **被忽略**（返回第 1 页内容），真实翻页是 `after` / `before` 游标；而脚本的本地分页器/跳页建立在「整表在手」之上——只有当前页数据时，挂本地分页器等于给出无法兑现的页码。筛选同理：他人页没有脚本筛选栏，套用跨页共享的 `filterState` 会让我方页面残留的筛选把网格莫名变空。

### 不采用的做法

- **4.12.0 的原生列表 + 徽章**：信息密度太低（交集为 0 时脚本完全不可见），用户在 4.13.0 要求改用网格。
- **拉取（按需或整表）**：违反「不拉取」；且匿名额度只有 60/hr、304 仍计数。
- **本地分页 / 筛选 / 搜索**：只有当前页数据，标注「仅本页」也仍是两种语义；委派原生最诚实。
- **在网格上方保留说明行**：首版插了一行 `@login 的 star · 本页 N 个 · 只读`，用户判定为多余的描述文字 ⇒ 移除 `buildInfoRow` / `INFO_CLASS` 及断言口径（现在断言「必须为 0」）。页面标题已说清这是什么，「只有本页数据」由原生分页器仍在原位表达。
- **禁用原生星按钮**：那是 GitHub 给登录者渲染的正当控件；脚本也不改原生分页器/筛选栏/Lists。

### 卡片星按钮与只读备注观感（4.13.0 同轮追加）

- **卡片星按钮状态只认本人缓存**。首版按「页面内零写入口」不建按钮，用户要求加上。但真机实测他人页**原生**星按钮显示的是**页面主人**的状态：`mattn?tab=stars`（30 条）原生 30 条全 `Starred` + `/unstar` 表单，而本人缓存里 0 条（`GET /user/starred/…` 全 404）。照抄原生 DOM 会把「对方收藏了」当成「我收藏了」（点一下发出 unstar）。故状态一律取本人整表缓存的成员关系；缓存不可用（从未同步）时不建按钮（宁缺勿假）。夹具 `other-starstate` 咬合实测：把状态改成恒 `starred` ⇒ 未收藏的 beta/two 显示为已加星、点击发出 `POST /beta/two/unstar`。
- **已 star 的实心星常驻可见**。旧 CSS 只给 `.unstarred` 写 `opacity:1`，`.starred` 仅靠 `.stars-grid-card:hover` 现身 ⇒ 他人页上「有的卡右上角有星、有的什么都没有」，而看不见的恰恰是已加星的那些。先写成全局规则后，用户要求**只作用于只读网格** ⇒ 只读网格容器多挂标记类 `gsm-other-stars`（`otherStarsView.ts` 的 `RO_GRID_CLASS`，随网格节点一起建/删），规则改为 `.stars-grid-container.gsm-other-stars .stars-star-btn.starred { opacity: 1 }`，放在 `base.css` 紧挨通用 `.stars-star-btn` 块（不放按需注入的 `readonly.css`）。真机对照：他人只读网格 `stars-grid-container gsm-other-stars`、`opacity=1`；本方自己的页 `stars-grid-container`、`opacity=0`（悬停才现身）。断言 R16（`R16_gridMarker=true` + `R16_alphaOpacity=1`）与 R7（`R7_gridMarker=false` + `R7_starredOpacity=0`）两向锁住；咬合实测：删掉作用域规则 ⇒ 只读网格的 `alphaOpacity` 由 1 变 0。
- **本页写入过的状态要记住**。在他人页给一个自己没 star 过的仓库加星，`markRepoStarred()` 是 no-op（待删除区没有该条目——不污染整表缓存是刻意的），于是任何一次重渲染都会退回未加星外观。`viewContext` 因此加一张内存覆盖表（`setViewStarOverride` / `getViewStarOverride`），`resetViewContext()` 时清空。
- **只读备注与自己卡片的备注同款**。曾自加「备注：」`::before` 前缀与左侧 `border-left` 竖线，用户两轮都判为多余 ⇒ 改为直接复用自己卡片的 `.stars-card-notes-text`，`readonly.css` 里不再有 `.gsm-ro-notes` 的任何声明（同一个类，两者不可能漂移）。夹具断言 R5 锁住 `borderLeftWidth=0`、`paddingLeft=0`、`marginTop=0`、`::before content=none`；咬合实测：旧样式加回来 ⇒ 分别读到 2px / 8px / 6px / `"BITE-PREFIX"`。

### 4.13.0 发布前的真机修正

首版按「只藏条目、不接管布局」实现，`pnpm check` 与 8 组仿真断言全绿，用户真机打开 `/mattn?tab=stars` 报「网格没有应用」。真机排查出两个独立缺陷，根因都在仿真保真度：

1. **原生条目根本没被藏住**（标记与 inline style 全写对，computed 仍是 `block`）。`div.col-12` 条目带 Primer utility 类 `col-12 d-block width-full`，`.d-block{display:block!important}` 压过不带 important 的内联 `display:none`。实测：30 个条目的 `data-gsm-hidden` 与 `style="display: none"` 全部写对，`getComputedStyle(el).display` 仍是 `block`，条目仍占布局空间 ⇒ 网格插在列表上方、原生 30 条照旧跟在下面，页面高达 **7441px**。自己的页没踩到是因为隐藏原生列表用的是类 + CSS（`.stars-original-hidden{display:none!important}`）。修法：`hideNativeNode` 一律 `setProperty('display','none','important')`；夹具补上 `.d-block{!important}` 规则；断言 `R3_visibleNativeItems` 从「属性探测」改为真实可见性探测（`offsetParent` + 高度）。咬合实测：把 `hideNativeNode` 改回不带 important ⇒ 该断言由 0 变 2；改回后重新为 0。
2. **卡片/网格的样式根本没注入**。卡片与网格样式全在布局主表（`base.css` 的 `.stars-grid-container` / `.stars-grid-card` / 卡片内部 + `wide.css` 的三栏宽度），首版跳过 `ensureStyles()` ⇒ 卡片无边框、网格 `gridDisplay: 'block'`、`grid-template-columns: none`、`gap: normal`，屏幕上是「一堆没有样式的行」。修法：把样式生命周期从 `index.ts` 抽成 `src/layoutStyles.ts`（`ensureLayoutStyles` / `removeLayoutStyles`），两条展示路径共用。

审查/排查中有一条测量教训：**冻结的后台标签页会返回过期的 computed style**。排查缺陷 2 时一度得出「注入的样式不生效」（连 inline `!important` 都改不动 computed width），真相是该页 `visibilityState === 'hidden'`、布局从未重算；`Page.bringToFront` + `allowFocus` 与 `Page.setWebLifecycleState('active')` 都不一定能让它变 visible。可靠做法是 `agent-browser-cli open --focus` 新开标签页，先回读 `document.visibilityState === 'visible'` 再测量；同一 URL 在可见标签页上是 `352px ×3 列 / 侧栏 180px`，与冻结页的「单列 / 296px」完全相反。

### 呈现层与自己的页一致（4.13.0）

注入布局表意味着「收窄左栏」等规则一并生效，用户选择**观感与自己的页完全一致**：

- 注入 `base + wide`（左栏收窄到 180px、≥1200px 三栏、网格满宽 3–4 列）；
- 把对方的 Starred topics 搬进脚本右栏，原生 `.col-lg-3` 由 `base.css` 隐藏（内容不丢、不留空列）；`.Layout.Layout--sidebarPosition-start` 缺失的 `/stars/{login}` 路由搬不动，topics 留在原处（无害）；
- 搬运/归还实现上移到 `dom.ts`（`moveTopicsToRightSidebar` / `restoreTopicsFromRightSidebar`），本方页、他人页、`viewTeardown` 三处共用；
- 当时仍不做：标签/备注编辑入口、脚本分页器/跳页、脚本筛选栏与搜索拦截、头部同步按钮、配置横幅与归属横幅、任何 API 请求、任何存储写入（同一版本后段按用户要求加了卡片星按钮，状态只认本人缓存；4.14.0 起逐仓库编辑，见 [逐仓库可编辑](2026-10-03-other-stars-per-repo-edit.md)）。

### 同轮修正与真机事故

- **侧栏头像选择器过宽**：既有规则 `.Layout-sidebar .avatar-user, .Layout-sidebar a[href*="avatars"] img` 把 Sponsors 小头像一起设成 `120px !important`。真机 mattn 页侧栏共 54 张 `img`：页主头像 1 张、Sponsors 13 张（`img.avatar-user`，链接指向 `/user`）、成就徽章 16 张、组织头像 24 张；13 张赞助头像在 `.d-flex.flex-wrap` 里放不下，被迫竖排且和页主一样大。本方页没暴露是因为侧栏里没有别的头像。修法：尺寸选择器收窄为 `.Layout-sidebar .avatar-user.width-full` 与 `.Layout-sidebar a[href*="avatars"] img`（各命中 1 个）；`persistent.css` 同族 transition 选择器一并收窄。真机对照：同一用户 Overview 页（脚本不生效）的赞助头像也是 35px，现在与原生一致；页主头像 296px → 120px 是脚本既有意图。
- **顶部快捷翻页器**：原生分页器只挂在页面底部，用户要求也在标题行右侧放一份。抽 `src/topPager.ts` 的 `mountTopPager(scope, source)`，两条展示路径共用（本方页的 `source` 是脚本自造的 `.gsm-local-pager`，他人页是原生 `.paginate-container`，克隆件保留原生 `after` / `before` 游标 href）。克隆前摘掉 `id`；`cloneNode(true)` 不复制事件监听；底部那份原样不动。真机 `/mattn?tab=stars`：克隆件在标题行右侧（x=1305，行右边界 1456），文本 `PreviousNext`、Next 指向真实游标 URL；点击顶部 Next → 第 2 页 30 个条目渲染，克隆件随帧重渲染重新挂上并带上「Previous」，无重复节点，原生底部那份 `display:block` 未被标记。
- **两代页面骨架**：同一个 `?tab=stars` 有旧代（`mattn`：`.col-lg-9` + `.col-lg-3`，标题「Starred repositories」）与新代（`Kuddev`：只有 `.col-lg-12`，没有 topics 列，标题「Stars」，搜索框 placeholder「Search stars」）。页面有没有原生分页器不能当判据（3 个 star 单页本来就没有）。脚本对两代用同一套退路：`getStarsMainColumn()` 取 `.col-lg-9`，取不到退到 `#user-starred-repos` / `main`；topics 搬运与 `.col-lg-3` 隐藏在无该列的新代自然跳过；新代呈现为「GitHub 自己的全宽单列 + 我们的卡片网格」（实测新代 3 列 ×341px）。`/stars/{login}` 是第三种骨架（`main > ul.repo-list`，无 `#user-starred-repos`）。
- **克隆件竖向对齐**：新代把 GitHub 筛选栏放进标题行，包装节点带 `tmp-mt-3 mb-n1`（margin-top 16px / margin-bottom −4px）；`.gsm-header-row` 是 `align-items: center`，flex 对齐外边距盒，克隆件比同行的筛选控件高出 10px（实测克隆件 y=156、筛选控件 y=166、delta −10）。做法：`mountTopPager` 找标题行内除 h2 之外的第一个兄弟元素，把其 `marginTop` / `marginBottom` 计算值写到克隆件的内联样式（修正后 y 都为 207、delta 0）。只写自己的节点；旧代标题行只有 h2（无筛选栏）⇒ 找不到兄弟节点、行为不变。副作用（已知并接受）：`.gsm-header-row` 的 flex 把新代「标题一行 / 筛选栏一行」并成一行（行高 74→64、标题 1056→166、筛选栏挤到 707px）。
- **未登录也接管**：原先 `enterOtherStarsView()` 首行 `if (!getViewerId() || !ownerLogin) return false`，以「没有登录者 ⇒ 标签/备注无从归属」为由整体放弃；用户要求继续兼容未登录的 stars 页后改为网格照建，只是三个缺省：无徽章（命名空间为空）、无星按钮（`hasApiData() && getViewerId()` 两者缺一不可）、不触发任何同步。真机（`body.logged-out`）三路由卡片数 30 / 30 / 10，星按钮、徽章、编辑控件、读请求、存储写入全为 0，原生条目全隐藏。登出页条目没有 `user-list-menu[data-repository-id]`（30 条 `h3 a` 齐全而它 0 个）⇒ `repoId` 退回仓库全名；`li` 路线改用 `a[href$="/stargazers"]`（`/topics/{name}` 也是 `h3 a` 的 owner/repo 形状）。
- **Starred topics 跑到 header 上**：登出的 profile 页有两个 `.Layout.Layout--sidebarPosition-start`（#0 页头 y96 / 高 192，左栏头像 + 右栏标签栏；#1 内容 y289 / 高 2320，`#user-starred-repos` 在它里面）。`moveTopicsToRightSidebar()` 用 `document.querySelector` 取「文档里第一个」⇒ 右栏落进页头（`hasSidebar:true / hasGrid:false`）。修法：`colLg3.closest('.Layout.Layout--sidebarPosition-start')`，找不到就不搬。修后右栏 `layoutIndex=1`、x1480、与内容同顶；页头布局仍 2 个子节点。夹具场景 `other-twolayout` + 断言 R18 锁住（把 `closest` 换回 `document.querySelector` ⇒ `R18_sidebarInHeaderLayout` 由 false 变 true、`headerLayoutChildren` 由 2 变 3）。
- **隐藏原生列改绑「搬运成功」标记**：`base.css` 原为 `turbo-frame#user-starred-repos .col-lg-3{display:none!important}`（无条件）⇒ 搬不动时 topics 既没搬走又被藏起来 = 凭空消失。现改为 `.col-lg-3[data-gsm-topics-src]`（搬运成功才打出处标记），语义是「搬走了才藏」。
- **布局接管改为认标记**：布局样式表原按骨架类 `.Layout.Layout--sidebarPosition-start` / `.Layout-sidebar` / `.Layout-main` 选元素。登录态下 profile 页只有一个 `.Layout--sidebarPosition-start`（`layoutCount=1`），看不出问题；登出页有两个 ⇒ 页头被一起改写（咬合实测：`<html>` 被标记、页头 `grid-template-columns` 变成 `180px 1fr 220px`、页头头像 460→120px）。做法：新增标记类 `gsm-stars-layout`（`constants.STARS_LAYOUT_CLASS`）+ `dom.ts` 的 `findStarsLayout()` / `markStarsLayout()` / `unmarkStarsLayout()`；从**我们一定会插进去的位置**往上找（`.stars-grid-container` → `#user-starred-repos` → 主列 → 任一原生条目，再 `.closest('.Layout')`），不用 `document.querySelector('...--sidebarPosition-start')`；找不到布局 ⇒ 不标记，布局规则整体不生效（失败方向是「少做」）；`ensureLayoutStyles()` 注入时标记、`removeLayoutStyles()` 撤表时摘标记，调用留在 `!isDesktop()` 早退之后。CSS 侧所有布局/侧栏规则改前缀（`.Layout.gsm-stars-layout`、`.gsm-stars-layout .Layout-sidebar`、`.gsm-stars-layout .Layout-main`），相对特异性顺序刻意保持不变（后代规则各多一个类，是单向棘轮；刻意不用 `.Layout--sidebarPosition-start.gsm-stars-layout` 那种 0,3,0 写法，以免与 `wide.css` 三栏规则、`html.gsm-anim-prepare` 过渡起点规则特异性相等）。
- **transition 不能认标记**（审查轮 P1）：把 `persistent.css` 的 transition 规则也改成认标记后，`exitStarsView → removeLayoutStyles()` 在同一同步任务里先撤尺寸规则再摘标记，after-change style 里已无 transition 声明 ⇒ 退出时的回弹过渡永远不播。当时自己的断言全绿，因为夹具没有任何 transition 观测量。修法：transition 规则恢复原样（不认标记），尺寸规则继续认标记；`persistent.css` 与改动前的差异只剩「赞助头像选择器」一条。新增与视口无关的观测量 R19（退出后痕迹清零且 `sidebarTr=1 / avatarTr=1`；钳合实测 transition 认标记时为 0 / 0）与 R20（人为摘掉标记后派发 `turbo:frame-render` 重进 ⇒ 标记自愈）。同时简化：`findStarsLayout()` 由四跳锚点链收为两跳（后两跳不可达）、收回模块内不 export、`markStarsLayout()` 返回 `void`；`moveTopicsToRightSidebar()` 复用 `findStarsLayout()`。
- **`scripts/verify-css.cjs` 缺陷**：① 只用打包器生成的变量名 `base_default` 定位 CSS，CSS 导入搬家后被常量折叠进 `gmAddStyle("...")`，脚本直接崩；② 永远 `EXIT 0`（只打印差异、不设退出码），且比较前不抹平「源码有注释换行 / 产物压缩过 / 压缩器合并同选择器规则、`::before` 写成 `:before`、四条定位展开成 `inset`、补 `-webkit-` 前缀」等形变。现在抽取不依赖变量名 + 归一化后按单个选择器聚合属性名集合比对 + 差异即失败 + 关键标记哨兵（防「抽到的更少 ⇒ 差异更少 ⇒ 假绿」）。咬合实测：源里多写一条属性而产物未重建 ⇒ EXIT 1；恢复 ⇒ EXIT 0。
- **真实内容测量**：真机两条路由（可见标签页）——`/{login}?tab=stars` 网格 `display:grid` 3 列 × 352px、30 张卡片 `display:flex` 1px 描边、原生条目可见 0、筛选栏可用、分页器未打标记、侧栏 180px 且 topics 已搬入右栏；`/stars/{login}` 网格 2 列 × 355px、10 张卡片、仓库列表 10 条全隐藏（同页第二个 `ul.repo-list` 是 topics 列表、未动）、无筛选栏（该路由不提供）、无 `.Layout` 结构 ⇒ 不搬。两条路由在该次测量时（卡片星按钮追加前）都是星按钮 0、输入框 0、脚本分页器 0、同步按钮 0、无 `/user/starred`、无 `languages.yml`。自己的 stars 页同步回归：3 列网格 / 30 卡片 / 30 星按钮 / 上下两个本地分页器 / 顶部同步按钮 / 侧栏 180px / topics 在右栏 / 无只读徽章与说明行 / 控制台无错误。

## 方案

### 分层

```
入口分派 (index.ts)             ← 他人 star 列表页 + 桌面视口
  └ 投影  src/domRepos.ts       ← 纯函数：DOM 条目 → RepoData[]（缺字段留空）
  └ 来源  src/viewContext.ts    ← mode / readOnly / pageRepos（仅内存）/ ownerLogin / 星状态覆盖
      └ 渲染 filters.ts（复用） ← queryRepos 按来源取表；renderBrowsePage 带只读开关
          ├ 卡片 ui/cards.ts（复用）                 ← 纯 DOM、零监听
          └ 只读标签/备注 readonly.ts + styles/readonly.css ← 复用 4.12.0 的 builder 与 .gsm-ro-* 样式
  └ 接管 otherStarsView.ts / transform.ts ← 宿主适配两条路线；只藏原生条目
  └ 布局 layoutStyles.ts + topPager.ts    ← 两条展示路径共用
  └ 回滚 viewTeardown.ts                  ← 登记网格与说明行（说明行已移除）；原生条目走既有隐藏标记项
```

### 现行规则

- **数据只来自 DOM**（`src/domRepos.ts`）：不调 API、不预取、不做条件请求、不做归属校验请求、不落盘。连带取消：他人缓存键、额度/ETag 模型、`fullSync` 扫描引擎泛化（前一版最大的回归面）。
- **只存内存**（`src/viewContext.ts`）：一次「页面 → 内存表」的投影，随导航丢弃；不写任何存储键。标签/备注从本人命名空间读（4.18.0 起归属 token 账号，见 [归属账号](2026-10-06-ownership-account-token.md)）。`viewContext` 是模块态，Turbo 换 DOM 冲不掉它 ⇒ 必须靠 `exitOtherStarsViewIfActive()` 复位；工装 `roundtrip` 场景抓到的真实缺陷（从他人页回自己页会把别人的列表画在自己页上）就是漏了这一步。
- **只读渲染复用**：`renderBrowsePage` 的只读分支按 `canShowStar = !readOnly || (hasApiData() && !!getViewerId())` 建或不建星按钮（星状态只认本人缓存）；标签/备注走只读渲染器、不挂脚本分页器；`cards.ts` 与 `ui/tagFilter.ts` / `ui/notes.ts` 的构建逻辑一字未改（后者直接绑 `saveTags` / `saveNote`，属「我自己的页」的写路径，故只共享卡片容器而不共享渲染器）。只读网格挂 `gsm-other-stars` 标记，实心星常驻只在该网格生效；只读备注复用 `.stars-card-notes-text`。
- **分页与筛选委派原生控件**：只藏原生条目，原生分页器/筛选栏/Lists 一律不动。
- **不接管的情形**：取不到页面主人、条目数为 0、宿主两条路线都认不出——一律什么都不做（GitHub 自己的空态/错误态比我们造一个更合适）。4.13.0 起未登录访客也接管（无徽章、无星按钮、不触发同步）。
- **零网络的实现细节**：卡片渲染会经 `getLangColor()` 在色表未命中时顺手发一次 linguist 请求——这条间接路径同样违反零网络（工装实测：不设闸时 `fetchLog` 恰有一条 `languages.yml`）。在 `langColors.ts` 的唯一出口 `fetchLangColors()` 设闸（`setLangColorFetchEnabled`），进入他人页关闭、退出恢复；关掉后「已缓存色表照用、未命中则灰点」，正是「只用缓存」。
- **隐藏与回滚**：`hideNativeNode` 写 `display:none !important`；只藏原生条目；不改 GitHub 原生控件的 `display`，故回滚不需要 `data-gsm-*` 标记；网格与自造节点随 viewTeardown 清理（`.gsm-top-pager` 第 2 项、`.gsm-header-row` 第 4 项，`exitOtherStarsView` 另收一次）。
- **布局接管认标记**：`.gsm-stars-layout` + 尺寸规则（base/wide）认标记、transition 不认标记；`layoutStyles.ts` 共用注入/撤表；`topPager.ts` 克隆原生分页器；`styles/readonly.css` 按需注入。

### 版本与文件

版本 4.13.0（含 4.12.0 只读模式的完整收口）。新增：`src/domRepos.ts`、`src/viewContext.ts`、`src/pageScope.ts`（4.12.0）、`src/readonly.ts`、`src/otherStarsView.ts`、`src/layoutStyles.ts`、`src/topPager.ts`、`src/styles/readonly.css`；改 `src/index.ts`、`src/filters.ts`、`src/transform.ts`、`src/dom.ts`、`src/styles/base.css`、`src/styles/wide.css`、`src/styles/persistent.css`、`src/viewTeardown.ts`、`src/langColors.ts`、`src/constants.ts`、`src/storage/tags.ts` / `notes.ts` / `exportImport.ts`、`scripts/verify-css.cjs`。

## 状态

已实施，版本 4.13.0（4.12.0 的只读模式随本提交收口）。验证：`pnpm check` 绿；`scripts/verify-css.cjs` exit 0；`pnpm test:exportimport` 51 通过 0 失败；dist `@grant` 恰 5 项、`@version` 4.13.0；夹具 **13 组场景**（`other-profile`、`other-newroute`、`other-newgen`、`other-notags`、`other-twolayout`、`other-teardown`、`other-starstate`、`other-nocache`、`own`、`unknown`、`logout`、`roundtrip`、`#narrow`）全绿，`__errors` 全空，他人页 `fetch=0` / `writes=0`，窄视口零痕迹（含标记）；归属判定 21/21；真机登录态两端均 `marked=1` / `cols=180px 1088px 220px` / 侧栏 180 / 页主头像 120 / 30 卡 3 列 352px / 零错误；两轮独立审查的发现（含上述 transition 回归）已全部修掉并补了行为级断言 R19 / R20 与各自的钳合实测。

边界：

- 标签/备注只在「我也给那个仓库打过标签/写过备注」时出现（数据的性质，不是缺陷）；编辑入口仍只在自己的 stars 页（4.14.0 起本人已 star 的卡片可在他人页编辑）。
- 单页条目数上限：数据只有这一页（30 条左右），翻页靠原生分页器；跨页筛选/搜索不存在。
- 字段缺失即降级（例如 `/stars/{login}` 路由的描述实测恒为空 ⇒ 卡片显示「No description」）。
- 依赖 GitHub 的条目结构：改版 ⇒ 退化为「不接管」（功能消失，但不破坏页面、不留残次网格）。
- `/stars/{login}` 路由没有 `.Layout` 元素（真机 `querySelectorAll('.Layout').length === 0`）⇒ 从不进入三栏接管（既有行为）；`.container-xl{max-width:1600px}` 作用于布局的祖先，无法用后代标记限定。
- 私有仓库在他人 stars 页是否出现、结构是否一致未实证；取不到标识符就跳过。
- 逐卡存储读取次数约 5 次 `GM_getValue` / 卡（30 条约 150+ 次同步 IPC）是 4.14.0 的观察项；要省下来需给存储模块加读缓存，会改动全脚本共用的新鲜度语义，未做。
- 后续变化：4.14.0 逐仓库可编辑（见 [逐仓库可编辑](2026-10-03-other-stars-per-repo-edit.md)）；4.16.2 本人页 unstar 后的只读显示（见 [本人页取消 star 后的只读显示](2026-10-05-own-page-unstar-readonly.md)）；4.17.0 导入按缓存成员关系分派（见 [导入分派](2026-10-05-import-dispatch-and-repo-names.md)）；4.18.0 归属账号改为 token 账号（见 [归属账号](2026-10-06-ownership-account-token.md)）。同步后立即重渲染的旧口径只适用于本方自己的 stars 页，4.20.0 起被编辑会话挂起重绘的规则替换（见 [编辑时挂起重绘](2026-10-22-defer-rerender-while-editing.md)）。
- 回滚：删掉投影 + 内存来源 + 只读开关 + 宿主适配四处并复位 `viewContext` 即退回「他人页零痕迹、自己的页照常」；不触碰同步引擎（本方案最大优势）。
