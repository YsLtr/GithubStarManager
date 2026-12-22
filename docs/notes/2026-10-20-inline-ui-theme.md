# 2026-10-20 内联 UI 的配色从页面现场解析

## 问题

脚本从 TM 菜单打开的三个内联 UI —— 恢复窗口（`ui/restoreMenu.ts`）、导入大窗（`ui/exportImportMenu.ts`）、通知栈（`ui/notifications.ts`）—— 必须能在**任意 github.com 页面**出现，因此不依赖 Stars 视图注入的样式表，颜色全写在元素 `style` 上。此前写法是两段式：

```js
theme = 'var(--color-canvas-default, #ffffff)'   // 语义 token + 浅色兜底
```

触发项：[issue #1](https://github.com/YsLtr/GithubStarManager/issues/1)「恢复已取消的 star 弹出菜单暗黑模式不兼容 —— 无法和网页内容一样转变为暗黑模式」。

GitHub 已把整代 `--color-*` 变量改名成 `--bgColor-*` / `--fgColor-*` / `--borderColor-*` 等新命名。真机（暗色 stars 页，`colorScheme: dark`，页面底色 `rgb(13,17,23)`）实测：`--color-canvas-default` / `--color-fg-default` / `--color-border-default` 在 `:root` 上**全部为空**。于是每个 `var()` 都命中硬编码浅色兜底 ⇒ 暗色主题下弹窗白底黑字。

用户随后提出两条要求：用 `agent-browser-cli` 到真实浏览器验证（不接受只在 `file://` 夹具上自证）；theme **从原始页面获取，禁止自己写**。

范围之外：`confirm()` / `alert()` 是浏览器原生对话框，主题由浏览器决定，脚本无法着色；页面内**非内联**的脚本 UI（卡片、筛选栏、归属横幅）走 `src/styles/*.css`，跟随页面 token，本次不动。

## 分析

### 根因

**兜底值本身就是缺陷**。任何「取不到就用浅色」的写法，在暗色主题下都必然错；这与变量名叫得对不对无关。

同一根因、同一解析器覆盖的三个位置：

| 位置 | 症状 |
|---|---|
| `ui/restoreMenu.ts` 恢复窗口 | 弹窗底板、遮罩、标题、提示、列表行、元信息、复选框、两个按钮 |
| `ui/exportImportMenu.ts` 导入大窗 | 底板、虚线描边、标题、提示、关闭按钮、pick 按钮、拖拽高亮 |
| `ui/notifications.ts` 通知栈 | 四种语义色的底色 / 描边 / 图标色、卡片投影、动作按钮三态 |

### 真机实测（stars 页，同一页面、同一份 DOM 路径）

修复前 = 白底黑字，issue #1 复现。

| 指标 | 修复前（`.diag/prefix.user.js`） | 修复后（4.19.3） |
|---|---|---|
| `boxBg` | `rgb(255,255,255)` | `rgb(1,4,9)` |
| `boxFg` | `rgb(31,35,40)` | `rgb(240,246,252)` |
| `boxBorder` | `rgb(208,215,222)` | `rgba(61,68,77,0.7)` |
| `boxShadow` | 默认 | `rgb(61,68,77) 0 0 0 1px, rgb(1,4,9) 0 24px 48px 0` |
| `overlayBg` | `rgba(0,0,0,0.55)` | `rgba(33,40,48,0.4)` |
| `checkboxAccent` | `auto` | `rgb(31,111,235)` |
| `plainBtn` | 浅色 | `rgb(33,40,48)` / `rgb(240,246,252)` / `rgb(61,68,77)` |
| `primaryBtn` | 浅绿 | `rgb(35,134,54)` / `rgb(255,255,255)` |
| `hintFg` / `rowMetaFg` | 灰（浅色系） | `rgb(145,152,161)` |

同一页面强制切 light（证明是跟随、不是写死了一套暗色）：`document.documentElement.setAttribute('data-color-mode','light')` 后重开 ⇒ `boxBg` `rgb(255,255,255)`、`boxFg` `rgb(31,35,40)`、边框 `rgba(209,217,224,0.5)`、遮罩 `rgba(200,209,218,0.4)`、`checkboxAccent` `rgb(9,105,218)`、plain btn `rgb(246,248,250)` / `rgb(37,41,46)`、primary `rgb(31,136,61)`；导入窗口同步翻面（`boxBg rgb(255,255,255)`、虚线描边 `rgba(209,217,224,0.5)`）。

通知栈（真实触发 `pushNotice`，不是构造节点）：清掉 `stars_full_sync_meta` 与 localStorage 镜像后走导入（`needSync` 为真 ⇒ 先 `pushNotice('导入前先同步一次…', 'info')`），导出包 `user.id` 用页面真实 actor id（否则归属校验拒绝、表现为「什么都没有」）。

| 指标 | dark | light |
|---|---|---|
| `bg` | `rgba(56,139,253,0.1)` | `rgb(221,244,255)` |
| `border` | `rgba(56,139,253,0.4)` | `rgba(84,174,255,0.4)` |
| `fg` | `rgb(240,246,252)` | `rgb(31,35,40)` |
| `iconColor` | `rgb(68,147,248)` | `rgb(9,105,218)` |
| `shadow` | `rgba(1,4,9,0.6) 0 1px 1px 0, …` | `rgba(31,35,40,0.04) 0 1px 1px 0, …` |

截图（均在 stars 页）：`.diag/stars-before-dark.png`（白底弹窗）、`.diag/stars-after-dark.png`、`.diag/stars-after-light.png`。

### 验证页与工装

方法：把整份 `dist` + GM stub 内联成一个 `.diag/*.js`，`agent-browser-cli exec --tab <id> --file` 注入（扩展上下文，绕过 CSP，等价于 TM 注入）。页面选 **`https://github.com/YsLtr?tab=stars`**（用户实际打开这两个菜单的地方；脚本在本页会接管网格，内联弹窗与页面原生样式共存，是最真实的场景）。

第一轮把验证页选成了 issue 详情页：主题解析的结论不受影响（token 与原生节点采样在整站同源），但 stars 页才是这些菜单真正被点开的位置，也是唯一能同时看到网格与弹窗的地方 —— **验证页要选用户会用的那一页**。

### 备选做法与取舍

- **静态 `UI_COLORS` 常量表**（把 GitHub 的 token 抄成常量）：不采用。GitHub 下次改配色或改变量名时会再次静默失效，且失效形态仍是「白底」；用户要求 theme 从页面取。
- **缓存解析结果**：不采用。用户可能在两次打开之间切换主题（`data-color-mode` 变了就要跟着变），所以每次打开那一刻现场解析；**通知是每条解析一次**，主题在两条通知之间被切换时栈里会出现两种底色（有意接受：宁可各自正确，不要整栈用旧主题）。
- **取不到就回退浅色**：不采用（见根因）。
- **整页样式表一起改**：不在本次范围。`src/styles/` 里**没有** `@media (prefers-color-scheme)`，而且那几份样式表自己仍带着浅色兜底（`var(--borderColor-default, #d0d7de)` / `var(--bgColor-attention-muted, #fff8c5)` 等）—— 属于同一类写法，只是失效形态是「网格边框用错色」而不是白底弹窗；要彻底清除需另立一条。
- **`confirm()` / `alert()` 换成页面内弹窗**：不做。它们是浏览器原生对话框，主题由浏览器决定；若 issue 要求「整窗一致」需另立一条，会引入新的焦点管理与无障碍责任。

### 失效方向与开销

- **失效方向**：解析失败 ⇒ 该属性**不写**。`background` 不是可继承属性，跳过它得到的是**透明面板** —— 一层透明底 + `currentColor` 描边 + 仍然 `inset:0` 拦点击的遮罩，用户看到的是「自己页面上的两层文字叠在一起、页面点不动、只能 Esc 关掉」。唯一例外是 `canvas`：采样链末尾补了 `body`（页面画布色），最差形态是「一块页面画布色的实心面板」而不是透明。这是「不编颜色」逼出来的形态，比「白底压深色页面」好，但不是「优雅继承」；不接受的是「取不到就兜浅色」。
- **开销**：`resolveUiTheme()` 每次**只取一次** `getComputedStyle(document.documentElement)` 并全程复用（审查前曾累计约 48 次 root 读）；其余是若干处原生节点采样（各 `querySelectorAll` + 逐元素遍历，跳过脚本自己的节点）。真机实测一次开窗（含整窗 DOM 构建）约 **3ms**，且都在开窗路径上、不在滚动或渲染热路径，因此不做缓存。理论最坏情况是某个采样台阶全程落空、要把 `a[href]` 这类大集合走完（stars 页实测 **234 个** `<a>`），但那要求 token 缺失 —— github.com 上不会发生。

### 实现中发现并修掉的问题

这些是采样级约束的依据，修法与规则见「方案」：

1. **跨弹窗自采样**（真 bug）：两个弹窗的关闭函数只删各自的遮罩，所以「导入窗开着时开恢复窗」会让后者的 `[role="dialog"]` 采样命中前者的盒子，拿到**上一个主题的颜色**（issue #1 现象复活）。
2. **`a[href]` 采到跳过导航链接**（真 bug）：实机量到第一个 `<a>` 是 `show-on-focus js-skip-to-content`，前景 `rgb(255,255,255)`；拿它当强调色会造出白勾选框压白面板、白描边。
3. **`.btn` 首个命中可能是主/危险按钮**：需排除 `.btn-primary` / `.btn-danger`。
4. **`borderTopColor` 对无边框元素返回 `currentColor`**：采样前要查 `border-style !== none` 且宽度 > 0，否则得到一道文本色粗线。
5. **`sample()` 曾按选择器推进**（首个命中透明就整级作废）：改成 `querySelectorAll` 逐元素遍历，跳过透明 / 无边框 / 脚本自有节点。
6. **拖拽高亮的 `''` 语义错**（`exportImportMenu.ts` 的 `highlight()`）：用「取不到就不写」会让 `highlight(true)` 的强调色永久粘住；改成无条件写（空串 = 撤销 longhand = 回到创建时 shorthand 的值）。这是全仓唯一一处「先写过再恢复」的双态开关。
7. **导入窗没设 `color`，文字靠继承**：中途切主题会「深底深字」（实机复现 `bg=rgb(1,4,9)` 配 `fg=rgb(31,35,40)`）；修成面板自己写 `color: theme.fg`，复测 `fg=rgb(240,246,252)`。
8. **语义色是半透明**：暗色 `--bgColor-*-muted` 与 `--bgColor-accent-muted` 的 token 原值都是 8 位带 alpha 的十六进制（`#388bfd1a`=10% / `#2ea04326`=15% / `#bb800926`=15% / `#f851491a`=10%），亮色反而全不透明。直接铺 alpha 色会让 `position:fixed` 通知与全屏导入窗透出底下页面（旧实现不透明 ⇒ 对比度回退）；统一用 `tintOver(base, tint)`。实机：通知暗色 `bg=rgb(1,4,9)` + `linear-gradient(rgba(56,139,253,.1), …)`、亮色 `bg=rgb(255,255,255)` + `#ddf4ff`；导入窗拖拽中 `bg` 保持 `rgb(1,4,9)` 不透明、`backgroundImage` 才出现强调色，`dragleave` 后回到 `none`；亮色拖拽 `bg=rgb(255,255,255)` + `linear-gradient(rgb(221,244,255), …)`。
9. **`token()` 接受 `transparent` / `none` / `auto`**（`sample()` 却拒绝）：高对比度主题里 `box-shadow: none`、`accent-color: auto` 会被当成有效值；统一 `NULL_VALUES`。
10. **`OWN_UI` 少了 `.stars-tag-filter`**：该容器里脚本自建了一个 `class="Overlay"` 的浮层（`ui/tagFilter.ts:85`），会命中 `NATIVE.dialog`；收录判据写进规则后才补上。
11. **`canvas` 采样链没有页面级兜底**：三级（`--overlay-bgColor` → `--bgColor-default` → `NATIVE.dialog`）全落空时会得到透明面板；补 `body` 作为第四级（页面画布色，实测暗色 `rgb(13,17,23)`）。

## 方案

1. **新增 `src/ui/theme.ts`** —— `resolveUiTheme()` 在打开那一刻现场解析，**不缓存**，三级降级：
   - ① 读 `getComputedStyle(document.documentElement)` 上**当前一代** token（`--bgColor-*` / `--fgColor-*` / `--borderColor-*` / `--button-*-*` / `--overlay-*` / `--shadow-*` / `--borderRadius-*` / `--control-checked-bgColor-rest`）；
   - ② 该 token 为空 ⇒ **采样 GitHub 原生节点**的 computed style，只覆盖 8 个位置（面板底 `canvas`、描边 `border`、强调前景 `accentFg`、次要按钮底/边 `btnBg` / `btnBorder`、主按钮底 `btnPrimaryBg`、勾选框 `checked`、遮罩 `backdrop`）；其余字段是「token → 同级 token」或「token → 留空」，**不走采样** ——「降级到采样原生节点」不是全局保证；
   - ③ 都取不到 ⇒ 返回空串，调用方**跳过该属性**，不编颜色。
   导出 `UiTheme`（canvas / fg / fgMuted / border / accent* / btn* / checked / backdrop / shadow* / radius* / `notice[4 tone]`）与 `borderCss(width, color, style)`。
2. **采样级硬约束**：
   - 只采**页面原生**节点，`OWN_UI` 里的脚本节点（两个弹窗 / 通知栈 / 两个横幅 / 标签筛选浮层 / 三个筛选浮层）整棵子树跳过；收录判据 = 「脚本自建**且**会命中 `NATIVE` 某个选择器」（给原生节点补类名不在此列，那些值仍来自页面样式表）。**已知缺口**：脚本在网格里自建的 `<a href>`（卡片标题、`.Link--muted` 计数、分页 `prev`/`next`）会命中 `accentText` 第二级；不排除整个网格，因为网格里也有原生节点；走到那级需要 `--fgColor-accent` 与全部 `.Link` 同时消失，后果仅是强调色不够强调（只用于拖拽描边）。
   - **跨域配对**：主按钮的底与前景必须同域。底退到 `btnBg`（默认面）时 `btnPrimaryFg` 整个留空（继承页面前景色），不能只约束 `--fgColor-onEmphasis` 那一级 —— 只缺 `--button-primary-bgColor-rest` 而 `--button-primary-fgColor-rest` 还在时，会得到白字压近白底（约 1.05:1），比 issue #1 更难发现（按钮看起来没坏，只是读不出来）。
   - **逐元素**推进，不是逐选择器推进：首个命中透明/无边框就继续看下一个元素。
   - 采描边时要求 `border-style !== none` 且宽度 > 0。
   - **不做跨域兜底**：文本色不拿面板底色兜、底色不拿文本色兜；`checked` 与 `btnPrimaryFg` 取不到就留空（交给浏览器默认）。
   - `a[href]` 的首命中是跳过导航链接 ⇒ 强调色以 `.Link` 优先并排除跳过链接；`.btn` 排除 `.btn-primary` / `.btn-danger`。
3. **语义色不当底色**：`tintOver(base, tint)` —— `background` = 页面 `canvas`（不透明），`backgroundImage` = 语义色的一层渐变。两处调用点（通知底、拖拽高亮）都不许退回直接写 `background`。
4. **不写任何颜色字面量**：`borderCss(width, color, style)` 在 color 为空时退回 CSS 关键字 `currentColor`（关键字不是自造颜色）；唯一自造值是两档圆角（`12px` / `6px`）—— 几何值不是配色，且 `--borderRadius-*` 在 GitHub 上恒命中，只是理论上不可达的兜底。`--borderRadius-*` 也改成读 token，token 缺失时先采样原生弹层/按钮的 `borderTopLeftRadius`，两级都取不到才退到两档常用值。
5. **判据自动化**：`scripts/verify-theme-tokens.cjs`，接入 `pnpm check` —— 拦两种写法：旧一代 `--color-*` 变量（**默认拒绝 + 白名单放行**：枚举必然漏，`topic-tag` / `diff-blob` / `select-menu` / `state` / `markdown` / `label` / `pr-state` / `avatar` / `alert` / `counter` / `tabnav` 共 11 个前缀都曾漏过；白名单只保留实测仍活在 `:root` 上的 62 个变量所属的组，如 ansi / prettylights / marketing / project / workflow-card，全都没有弹窗配色用途）、`src/ui/**` 里的颜色字面量（十六进制四档长度 3/4/6/8、`#${` 模板拼接、`rgb(` / `hsl(`、常见具名色）。唯一豁免 `src/ui/theme.ts`（只做读取，不产生颜色）。注释剥离是**引号感知**的（`'a // b --color-x'` 不再假阴性、`'https://…'` 不再被切断），扫描后缀含 `.tsx/.js/.jsx/.mjs/.cjs`。**守卫只证明「没有字面量」，证明不了「采到对的元素」**：运行期 `'#' + hex` 拼出的颜色、CSS 系统色（`CanvasText` / `AccentColor`）、`src/ui` 之外的颜色常量，以及「值合法但语义错」的采样，仍只能靠真机量测。
6. **调用方**：`ui/restoreMenu.ts` / `ui/exportImportMenu.ts` / `ui/notifications.ts` 改用它；`notifications.ts` 的 `KIND_STYLE` 拆成 `KIND_ICON`（只留图标 path），`BTN_SHADOW` / `CARD_SHADOW` 常量删除（改 `theme.btnShadow` / `theme.restingShadow`）。`ui/theme.ts` 成为内联 UI 的唯一取色入口：新增语义色时扩 `UiTheme` 与解析链，不要在调用点就地写值。
7. **导入窗虚线描边**：`borderCss('2px', theme.border, 'dashed')` —— 把 `dashed` 拼进宽度参数会产出**非法简写** `border: 2px dashed solid <c>`，浏览器**丢弃整条声明**，结果是**没有边框**（`border-style` 回到初始值 `none`），不是退回某个颜色；所以 `style` 必须作为第三个参数。
8. **版本**：`package.json` 4.19.2 → 4.19.3。

**不实施**：`confirm()` / `alert()` 着色；`src/styles/*.css` 的浅色兜底清理；降级路径（token 全缺 → 采样原生节点）的单独构造用例 —— 把 token 置无效会同时打断 GitHub 自己的整页配色（body 变透明、前景变黑），页面已经不是「另一套命名的正常页面」，断言只能得到无意义的黑底，该轮已从工装里删除并留注释。

## 状态

- **已实施，版本 4.19.3**（2026-10-20）。改动文件：`src/ui/theme.ts`（新）、`ui/restoreMenu.ts`、`ui/exportImportMenu.ts`、`ui/notifications.ts`、`scripts/verify-theme-tokens.cjs`（新）、`package.json`。
- **验证**（真实 <https://github.com/YsLtr?tab=stars>，`agent-browser-cli exec` 注入真实 `dist`，`.diag/` 内工装不入库）：
  - 暗色修复前 `boxBg=rgb(255,255,255)` / `boxFg=rgb(31,35,40)`；修复后 `boxBg=rgb(1,4,9)` / `boxFg=rgb(240,246,252)`，普通按钮 `rgb(33,40,48)`、主按钮 `rgb(35,134,54)`、checkbox accent `rgb(31,111,235)`、遮罩 `rgba(33,40,48,.4)`。
  - 同页强制切 light ⇒ 全部回到 `#fff` / `#f6f8fa` / `#0969da`。
  - 通知栈 info：暗色 `rgba(56,139,253,.1)` + 图标 `rgb(68,147,248)`，亮色 `rgb(221,244,255)` + `rgb(9,105,218)`。
  - 截图 `.diag/stars-{before,after}-dark.png` / `stars-after-light.png`。
  - 静态：`pnpm check` 绿（`tsc --noEmit` → `✓ 内联 UI 配色检查通过（53 个 .ts/.css，无旧变量、无颜色字面量）` → `vite build`，dist **214.51 kB**，`@version 4.19.3`，`@grant` 恰 5 项）；`node scripts/verify-css.cjs` → `CSS 等价性: OK`；`pnpm test:exportimport` **153 通过** / 0 失败；`pnpm test:api` **33 通过**。
- **审查**：四路代理（static / tests / adversarial / real）+ 实机复测，初审没有阻断项；问题集中在「降级安全网」与文档措辞，已修项见「分析 · 实现中发现并修掉的问题」，另订正了多处不实陈述（降级会「继承」、采样「从中取同类语义值」、`@media (prefers-color-scheme)`、多次 `getComputedStyle`、`borderCss` 失败形态、语义色写成 `rgba(...,.1)`）。
- **已知缺口 / 边界**：
  - 主题在**通知生命周期内**切换会让栈内出现两种底色（每条各自解析）；弹窗是打开那一刻的快照，批量恢复（≥1s/条，可开几分钟）期间切主题不会跟随；GitHub 原生 `<dialog showModal>`（cmd-K）会把脚本的 `zIndex:9999` 遮罩压在下面且不在其焦点作用域内，任何 z-index 都无解（top layer）。
  - `confirm()` / `alert()` 是原生对话框，亮系统 + 暗页面时流程中途仍会弹白框（issue 若要「整窗一致」需把这些交互换成页面内弹窗，属另一次取舍）。
  - 采样依赖 `.Box` / `.btn` / `.Link` / `.Overlay-backdrop` 等无官方契约的类名，GitHub 改版时降级方向是「取不到就不写」。
  - `src/styles/*.css` 自己仍带浅色兜底，本日志的规则没有管到它们。
  - 降级路径未单独构造用例（理由见「方案 · 不实施」）。
  - 注入式验证会在真实配置里留下痕迹（本轮导入包写进了 `stars_pending_delete_<id>` 一条 `424242` 探针），结束已清理并回读 localStorage 确认 `remaining: []`。
- **回滚**：`git revert` 4.19.3 的代码提交（`1f9d832`）即回到 4.19.2 的旧变量 + 浅色兜底，`scripts/verify-theme-tokens.cjs` 与 `pnpm check` 接线一并撤回；注意回滚会重新出现 issue #1（暗色下白底弹窗）。
- 相关记录：[2026-10-22 编辑会话期间挂起重绘](2026-10-22-defer-rerender-while-editing.md)（通知栈与弹窗的观感口径、`.flash` 族、不用 Primer `Toast` 等仍按当时规则；本次只换颜色来源）。
