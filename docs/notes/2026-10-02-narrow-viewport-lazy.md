# 2026-10-02 窄视口完全惰性、旧代码清理与 GM 权限精简

## 问题

4.9.1 的窄视口（`< 768px`）行为是「脚本半死不活」：布局 CSS 全包在媒体查询里（`src/styles/base.css:2` → `:600`、`src/styles/wide.css:2`、`src/styles/persistent.css:9`），但 JS 写入页面的节点、类与内联样式不会随媒体查询失效。目标是让窄视口下脚本等同未安装，并顺手清掉因此暴露的旧代码、冗余兜底与多余授权。

可判定的验收口径：

- **G1 窄视口零痕迹**：`< 768px` 加载 Stars 页后，`document` 内不存在 `.stars-grid-container` / `.gsm-top-pager` / `.gsm-sync-btn` / `.stars-right-sidebar` / `.gsm-setup-banner` / `.gsm-notify-stack`；`<html>` 上无 `gsm-*` 类；无 `.stars-original-hidden` / `.stars-lists-hidden`；无 layout `<style>` 节点；原生 `action-menu` 与 clear-filter 条的 `style.display` 未被写入。
- **G2 运行中双向切换**：宽 → 窄时上述状态成立，被搬走的 `.col-lg-3` 内容回到 `#user-starred-repos .col-lg-3` 内且顺序不变；窄 → 宽时网格、顶部翻页器、同步按钮、右侧栏在 1s 内重建。
- **G3 回滚干净**：teardown 后对比「脚本未启用的同一页面」，脚本自有 class / 节点 / data 标记 / 内联 display 全为零。
- **G4 旧码清理**：删除集全部落地，`rg` 验证被删符号零引用，无「留了注释却仍在跑」的死分支。
- **G5 权限精简**：产物头 `@grant` 恰 5 项：`GM_getValue`、`GM_setValue`、`GM_registerMenuCommand`、`GM_openInTab`、`GM_download`。

## 分析

### 窄视口「残次内容」的机制

| # | 缺陷 | 证据 |
|---|---|---|
| P1 | `ensureStarsSetup()` 在视口判定前执行 ⇒ 窄视口照样注入 persistent + layout 两个 `<style>` | `src/index.ts:482-483` → `transformAndReveal()` → `src/index.ts:194` 才早退 |
| P2 | 无缓存时 `.gsm-setup-banner` 插入 GitHub DOM，其样式在 `base.css:626-679` 且位于 `@media` 之外 ⇒ 手机上完整样式出现 | `src/index.ts:300-303`、`src/styles/base.css:666` 与 `:626` |
| P3 | `applyHideListsGate()` 在 document-start 无条件给 `<html>` 挂 `gsm-hide-lists` | `src/index.ts:558`、`src/dom.ts:221-222` |
| P4 | `turbo:frame-render` 路径无视口门 ⇒ 窄视口导航后仍给 Lists 行写内联 `display:none !important`（内联样式不受媒体查询门控 ⇒ Lists 永久消失） | `src/index.ts:381-407`、`src/dom.ts:265-266` |
| P5 | 全局 `a.issues-reset-query` 拦截无视口门 ⇒ 窄视口点 GitHub 自己的 Clear filter 会把原生 Type/Language/Sort 三个 `action-menu` 设成 `display:none` | `src/index.ts:452-459`、`src/filters.ts:469-488`、`:584-594`、`:441` |
| P6 | `turbo:load` 路径无视口门 | `src/index.ts:432-441` |
| P7 | 宽视口转换后缩窗没有任何 teardown：网格、顶部翻页器、同步按钮、`.stars-original-hidden`、被搬进 `.stars-right-sidebar` 的 Starred topics、`.gsm-header-row` 类全留在页面上 | `src/index.ts:68-79`（`exitStarsView` 只摘隐藏类 + 主样式表）；`.pi/tmp/mobile-path-map.md` §7 |
| P8 | 无句柄的监听/定时器在 teardown 后继续跑：`index.ts:184` 的重试链会重新注入样式表，`index.ts:352` 的 frame-render 会重新 transform | `.pi/tmp/mobile-path-map.md` §5.1/§5.2 |
| P9 | 断点判定用 `window.innerWidth`，与 CSS 媒体查询不是同一口径；Safari/WebKit 的媒体查询宽度等于 `clientWidth`（不含滚动条），错位窗口 = 一个滚动条宽度 | `src/utils.ts:11-12` vs `src/styles/base.css:2`；WebKit bug 52653 至今 OPEN |

### 旧代码与冗余兜底

逐条清单见 `.pi/tmp/deadcode-fallback-inventory.md`（A/B/C 三段，每条带 `文件:行号`）：

- 零引用符号 4 个：`WIDE_BREAKPOINT`（`constants.ts:6`）、`queuedMutationCount`（`mutationQueue.ts:95`）、`getRepoData`（`storage/repoCache.ts:43`）、`getAllUniqueTags`（`storage/tags.ts:39`）。
- 仅本文件使用的多余 `export` 约 35 处。
- 三处「上一代 GitHub DOM」退路：`getStarsMainColumn` 的 `div[class*="col-lg-9"]`（`dom.ts:23-24`）、`getNativeFilterRow` 的双代类名长链（`dom.ts:67-75`）、`getNativeFilterBar` 的 `.issues-reset-query` 回溯（`dom.ts:80-90`）；外加 `base.css:131-132` 的上一代 `.my-3` CSS-only 兜底。
- 一次性历史清理：`LEGACY_STORAGE_KEYS`（`constants.ts:55` + `index.ts:435`）。
- 只写不读的兼容字段：`FullSyncMeta.etag`（单数）（`types.ts:61`、写入 `fullSync.ts:722`，全仓无读取点；基线一律用 `etags` 逐页数组）。
- 两处 4s 白屏兜底（`boot.ts:21/55` 与 `index.ts:101-113`）不是重复：前者只解 `gsm-boot-hidden`，后者还覆盖 `.gsm-turbo-hidden`，保留并在注释写明分工。

### GM 权限

`@grant` 的 8 项全部「有声明 + 有调用 + 在 grant 内」，所以「完全没用」的项不存在；但其中 3 项可以换成不依赖授权的方式，而 TM 的能力徽标是按 `@grant` 数组生成的（不做调用分析，TM 5.4.1 源码）——删掉它们才能让用户看到的权限清单真的变短：

| 授权 | 唯一调用点 | 替代方式 |
|---|---|---|
| `GM_xmlhttpRequest` | `langColors.ts:75`（GET linguist `languages.yml`） | 原生 `fetch` + `AbortController` 超时；实测该域返回 `ACAO:*` + `CORP:cross-origin`，简单 GET 无预检 |
| `GM_unregisterMenuCommand` | `hideListsMenu.ts:42`（`{id}` 更新失败时的回退） | `GM_registerMenuCommand(name, fn, { id })` 原地更新；官方 changelog 自 v5.0 起支持（不是 4.20） |
| `GM_deleteValue` | `index.ts:435`（历史死键清理） | 与 `LEGACY_STORAGE_KEYS` 一起删除 |

### 断点与生命周期

- **断点单一真相**：`isDesktop()` 改为 `window.matchMedia('(min-width: 768px)').matches`，媒体查询文本由 `constants.MOBILE_BREAKPOINT` 拼出（CSS 仍写死 768，`base.css` 顶部注释写明必须同步改）。理由不是「更现代」，而是构造性一致：只要 JS 与 CSS 用同一个媒体查询，就不存在「JS 认为桌面、CSS 认为手机」的错位窗口（P9）。`matchMedia` 在 document-start 阶段已可用（实测）。
- 生命周期层要解决 P8：受管监听/定时器/rAF + 每次 transform / teardown 递增的世代号；所有异步回调动手前比对世代号，过期静默丢弃。依据与 `src/mutationQueue.ts` 的「`.then` 里必须做 handle 身份校验」同源——没有世代号，teardown 会被自己排队的回调撤销。
- teardown 的资产清单共 19 类（见下节）。**标记驱动**：一律按脚本留下的痕迹回滚——脚本自有 class（`gsm-*` / `stars-*`）、`data-gsm-hidden` 标记、搬移前的容器句柄；禁止启发式猜「这个 inline display 大概是我们设的」。
- 不做：teardown 不清空原生搜索框的 `value`（用户输入）；不碰 GM/localStorage 数据。persistent 样式表**不移除**（规则全在 `@media (min-width:768px)` 内，窄视口天然失效；移除会破坏离开 Stars 时的回弹过渡）。

### 审查发现的 4 项真缺陷

独立审查轮（2 个 reviewer 并行、按互不重叠范围切分）复现并修掉：

| # | 级别 | 问题 | 根因 | 修法 |
|---|---|---|---|---|
| R1 | 🔴 | 桌面收窄后原生搜索被吞，输入后回车/点搜索无反应，`data-gsm-search-bound` 残留在原生节点上 | 用 `data-*` 标记串防重复挂载——防得住重复，摘不掉监听；而 `activateSearch → applyFilters` 已被视口门挡住 | 两个监听改由 `lifecycle` 作用域持有（`searchScope`）+ 回调内复判 `isDesktop()`；teardown 第 10 项 `disposeSearchInterception()` |
| R2 | 🔴 | 「桌面打开 → 2s 内收窄」后页面已退回原生视图，仍在拉整表 `/user/starred` | `scheduleProbeSync` 只在排队时判视口，2s 定时器无世代号 | `ifCurrent(gen)` + 回调内复判 `isDesktop()` |
| R3 | 🔴 | 离开 Stars 去别的 profile 标签后，Lists 与开关状态相反地冒出来 | teardown 无条件清 `gsm-hide-lists` + Lists 标记，而那是页面级偏好（document-start 即挂，选择器指向非 Stars 专属节点） | 两步清理只在 `!isDesktop()` 时执行 |
| R4 | 🟡 | 首次安装路径（无缓存 → 配置横幅）Lists 标题行（54px）外露在横幅上方 | `.my-3` CSS-only 兜底被删，而该分支不跑 transform ⇒ `hideListsSection()` 一次都没执行 | 在 `transformAndReveal` 的 `!hasApiData()` 分支补 `hideListsSection()` |

附带修正：`gm.ts` 把 `options.id` 写成「TM 4.20+」实为 5.0（4.20 引入的是 `options` 对象本身），已改正并附官方文档 URL；`hideListsMenu.ts` 对「拿不到 id」的退化描述改为「老版 TM 累积重复菜单项（忽略 `{ id }` 但照旧返回 id）」；清理 `constants.ts` 悬空 JSDoc、`FullSyncMeta` 注释里的 `etag`、`wide.css` 对已删 `WIDE_BREAKPOINT` 的引用；`lifecycle.ts` 的 `interval` / `clearTimer` 零消费者（`ifCurrent` / `currentGeneration` 在审查后给 R2 的 2s 定时器补上消费者）⇒ 前者删除，`dispose()` 里的 `clearInterval` 改 `clearTimeout`。R8 在 `teardownStarsView()` 开头补一行 `console.log`（排查「网格消失但控制台没有原因行」需要它）。R6：teardown 回填 Starred topics 时只判 `colLg3.isConnected`，挡不住 Turbo 原位重渲染 `#user-starred-repos` 换出一个新的 `.col-lg-3`——会把右栏里的陈旧内容倒进新 frame 的原生列变成重复的 topics；改为给搬运源节点打 `GSM_TOPICS_SRC_ATTR`，teardown 只还回带该标记的节点（无标记 = 不是我们搬的那一个 ⇒ 丢弃右栏内容）。

审查提出但未改：R7 `hideNativeNode` 未保存被覆盖前的 inline `display` 原值（实测三个原生 action-menu 与 clear-filter 条都不带 inline display，仅理论风险）；R9 `isDesktop()` 每次新建 `MediaQueryList`（热路径可缓存单例）；R10 `disposeNotificationStack` 的 `for...of` 等价 `items.clear()`；R11 开着对话框收窄时模态会留在窄视口（用户自开模态，影响小）。

审查另证实：删掉的三条选择器退路经真机 DOM dump 核对，与被删退路命中同一节点；`FullSyncMeta.etag` 唯一读取点就是写入它的那处；`raw.githubusercontent.com` 实测 `ACAO: *` + `CORP: cross-origin` 且在 `github.com` CSP `connect-src` 白名单内，真机双向验证 `cache:'no-cache'` 不触发 CORS 预检（0 个 OPTIONS、2 个 200 GET）；`gm.ts` 注释「菜单有 8 项」经复核是对的（同步 1 + Token 3 + 导入导出 2 + Hide Lists 1 + 恢复 1）。

## 方案

### 断点与视口订阅

- `utils.isDesktop()` 改用 `matchMedia('(min-width: 768px)')`；新增 `subscribeBreakpointChange()`（150ms debounce）；删除 `WIDE_BREAKPOINT`；`src/styles/base.css` / `wide.css` / `persistent.css` 顶部注释写明与 `constants.MOBILE_BREAKPOINT` 同步。
- 断点变化接线：`matchMedia('(min-width:768px)')` 的 `change`（±150ms debounce）——变窄且当前是「已转换」态 ⇒ `teardownStarsView('跨断点收窄')`；变宽且在 Stars 页 ⇒ `transformAndReveal(false)`。`transformStarsView()` / `teardownStarsView()` 用 `state.view: 'idle' | 'active'` 做门保证幂等（重复 teardown 无副作用，重复 transform 命中 `.stars-grid-container` 早退）。

### 生命周期层 `src/lifecycle.ts`

新增最小模块：`track.addListener(target, type, handler, opts)`、`track.timeout(fn, ms)`、`track.raf(fn)` 登记即受管、返回可单独取消的句柄；`disposeScope(scope)` 统一 `removeEventListener` / `clearTimeout` / `cancelAnimationFrame`。另提供 `createScope`、`beginGeneration` / `currentGeneration` / `guardedTimeout` / `ifCurrent`。`transformStarsView()` 与 `teardownStarsView()` 各递增一次世代号；所有异步回调（重试链、`turbo:*` 的 100/200ms 延迟、`scheduleProbeSync` 的 2s、`search` 的 50ms）真正动手前比对世代号。`index.ts` 的 9 个导航监听与全部延迟回调、`notifications.ts` 的 3 个全局位置监听迁入；`search.ts` 的两个监听由 `searchScope` 持有。

### teardown 资产清单（`src/viewTeardown.ts`，幂等）

1. layout 样式表（base+wide）——`layoutStyleEl.remove()`（已有 `deactivateStars`）。
2. persistent 样式表——不移除（规则全在 `@media` 内；移除会破坏离开 Stars 的回弹过渡）。
3. `<html>.gsm-boot-hidden` + `#gsm-boot-hide-style`——`revealBootHide()`。
4. `.gsm-turbo-hidden`（可能挂在 frame 上）——`revealTurboHide()`。
5. `<html>.gsm-anim-prepare` / `.gsm-turbo-entry`——摘类。
6. `<html>.gsm-hide-lists`——摘类并同步开关状态。
7. Lists 行/容器/空态：`.stars-lists-hidden` + 内联 `display:none !important`——`clearListsHiddenMarks()`（teardown 显式调用）。
8. 原始条目 + 原生分页器：`.stars-original-hidden`——`querySelectorAll('.stars-original-hidden')` 摘类。
9. `.stars-grid-container`（含 `.gsm-local-pager`、`.stars-grid-card*`）——整容器 `remove()`。
10. 原生标题行上的 `.gsm-header-row` 类 + `.gsm-top-pager`（克隆分页器）+ `.gsm-sync-btn`——摘类并移除两个节点。
11. `.stars-right-sidebar` 里被搬走的 `.col-lg-3` 内容——按 `GSM_TOPICS_SRC_ATTR` 标记还回带标记的节点（保序）；右栏节点保留复用；无标记（不是我们搬的）则丢弃右栏内容。
12. 脚本筛选控件 `.gsm-type-filter` / `.gsm-lang-filter` / `.gsm-sort-filter` / `.stars-tag-filter`——`remove()`。
13. 原生 3 个 `action-menu` 的 `style.display='none'`——写入时打 `data-gsm-hidden`，teardown 按标记 `removeProperty('display')` + 删标记。
14. 原生 clear-filter 条 `style.display`——同上补标记。
15. `.stars-tag-info-bar`——`remove()`（teardown 兜一次）。
16. 原生搜索表单的 `submit` / `keydown` 监听——由 lifecycle 作用域释放（`disposeSearchInterception()`）。
17. `.gsm-setup-banner`——`remove()`。
18. `.gsm-notify-stack` + 3 个全局位置监听——`remove()` + lifecycle 释放。
19. 导入/恢复 overlay——各自 `closeDialog()`。

### 入口门与双向切换

以下 8 处加视口门：`ensureStyles()` / `ensureStarsSetup()`（不注入任何 `<style>`）；`showSetupBanner()`（不显示配置横幅）；document-start 的 `applyHideListsGate()`（窄视口不挂类，断点变化时按新视口重算）；`hideListsSection()` 及全部调用点（覆盖 `turbo:frame-render`，窄视口改走 `clearListsHiddenMarks()`）；`turbo:load` 回调；`a.issues-reset-query` 拦截（窄视口交回 GitHub 原生 Clear filter）；`scheduleProbeSync()`（窄视口不发起自动同步）；`applyFilters`。`interceptPagination()` 的 window 监听保持「加载时注册、回调内判 `isDesktop()`」的形态。

`filters.ts` 的 3 处裸 `style.display` 写入改为 `hideNativeNode` / `showNativeNode`（带 `GSM_HIDDEN_ATTR` 标记）；`transform.ts` 搬运 Starred topics 时给源节点打 `GSM_TOPICS_SRC_ATTR`，不再只判 `colLg3.isConnected`（Turbo 原位重渲染会换出新的 `.col-lg-3`，旧判据会把陈旧内容倒进新 frame 的原生列）。

### 清理与权限

- 删除 4 个零引用符号、3 处旧选择器退路、上一代 `.my-3` CSS 兜底、`LEGACY_STORAGE_KEYS` 清理、`FullSyncMeta.etag`、约 35 处多余 `export`。
- `gmFetchText` 从 `gm.ts` 删除；语言色改用 `fetch(url, { cache: 'no-cache', signal })` + 手动 `AbortController` + `setTimeout(20000)`（不用 `AbortSignal.timeout`：`vite.config.ts` 的 `cssTarget` 含 `safari15`）。保留单飞、30s 失败冷却、解析为空 fail-closed。
- `hideListsMenu` 只走 `GM_registerMenuCommand(name, fn, { id })`，保留「拿不到 id 时仍能注册成功」的判断，不再有 `GM_unregisterMenuCommand` 分支。
- `vite.config.ts` 的 `@grant` 8 → 5；逐项回归菜单、存储、Token 深链、导出；`gm.ts` 里 `GM_addStyle` 的注释残留一并删。
- 保留集及理由：`getRepoItems` 的 `:has()` 退路（`cssTarget` 含 `safari15`，`:has()` 需 15.4+）；`transformAndReveal` 的 12×150ms 重试（Turbo frame 渲染时机不可控，耗尽会回退原生页）；`armNavFailsafe` 与 `installBootHide` 的双 4s 兜底（覆盖对象不同）；`gm.ts` 的 GM↔localStorage 镜像层（含敏感键保护）；`tags`/`notes` 旧键迁移；`starWrites` 的两段式与 `fullSync` 的完整性阀门。

### 窄视口下的默认口径

- 不显示配置横幅（窄视口仍可从 TM 菜单配置 Token）；跳过进页自动同步，TM 菜单「🔄 立即全量同步」手动入口保留；全部 6 个 TM 菜单项照常注册（菜单不写页面 DOM）；已弹出的通知栈清空并移除容器（含 3 个全局位置监听）；删除 4.0.10 的历史死键一次性清理（该清理已跨 9 个版本）；旧选择器兜底按删除集执行；脚本文档 description 写明「窄视口完全惰性」。断点切换实时双向（导航时判定等于没修，reload 会丢滚动与筛选状态）。

### 版本与交付

版本 4.9.2（`package.json` 单一版本源）。新增 `src/lifecycle.ts`、`src/viewTeardown.ts`；改 `src/index.ts`、`utils.ts`、`filters.ts`、`search.ts`、`notifications.ts`、`gm.ts`、`hideListsMenu.ts`、`langColors.ts`、`dom.ts`、`transform.ts`、`constants.ts`、`types.ts`、三份样式表、`vite.config.ts`。

## 状态

已实施，版本 4.9.2。静态验证：`pnpm check`（tsc + build）通过；`pnpm test:exportimport` 51/51；`node scripts/verify-css.cjs` exit 0；dist 头部 `@grant` 恰 5 项；三个被删授权的调用点全仓为 0；被删符号在产物中计数 0。

真浏览器仿真页（真浏览器 + 仿真 GitHub DOM + 内联 dist，工装在 `.pi/tmp/`）实测：窄视口载入零痕迹；桌面载入网格/翻页器/同步按钮/右栏照旧；运行中收窄 → 全部回滚且 layout 样式表归零、原生菜单 display 复原、Starred topics 回到原生列；再拖回桌面 → 网格重建无重复节点；收窄后挂机 10s 无新 `<style>` 注入；语言色经原生 fetch 拿到 694 语言（TypeScript `#3178c6` / Rust `#dea584`）。

审查修复后复验：

| 场景 | 结果 |
|---|---|
| 桌面→收窄 | 收窄前 `enterPrevented/submitPrevented = true` → 收窄后双双 false；`data-gsm-search-bound` = 0 |
| `#autoshrink`（700ms 收窄） | 收窄前 grid=1，此后至 t=6.7s 抓包数恒为 1（仅 linguist 色表），无 `api.github.com`；修复前同场景实测有 `2120ms → /user/starred?...` |
| 离开 Stars 视图 | 门控类与 Lists 标记原样保留；再收窄才双双清零 |
| `#nocache` | 横幅出现、标记 2、标题行 `display:none` 高度 0（修复前 `flex` / 54px） |
| 两轮「窄↔宽」循环 | `grid/topPager/rightSidebar` 恒为 1、topics 只被搬走一次、搜索拦截每轮恢复、`__errors` 为空 |

边界：`pnpm test:exportimport` 的 51 项仍通过（它覆盖 `constants.ts` 的编译闭包）；真 github.com + 真 TM 上的窄窗口观感、Turbo 导航路径、安装面板授权清单是否恰 5 项、导出触发 `GM_download`、TM 菜单项齐全（实测 8 处注册）未验；仿真页 URL 必须带 `?tab=stars`（否则 `isStarsPage()` 为假、`grid: 0` 会被误读成窄视口全绿）；把 bundle 内联进夹具必须用函数形式 `html.replace(needle, () => text)`（产物里有 `$&` 字面量）。回滚：改动集中在 `src/` 与 `vite.config.ts`，整体 `git revert` 即可；除删除 `FullSyncMeta.etag` 单数字段的写入外无数据格式变更（旧数据里的该字段被忽略）。
