# GithubStarManager 文档

> 本目录是项目的当前实现说明与按日期记录的变更日志。用户安装与功能说明见仓库根目录 [README.md](../README.md)；每次改动如何落文档见 [AGENTS.md](../AGENTS.md)。

## 目录

- `README.md`：当前实现、术语、待办与日志索引（本文件）。
- `notes/`：按日期记录的问题、分析、方案、状态；每次改动一篇。
- `data/`：原始实测数据（JSON / JSONL）。
- `images/`：截图等静态资源。

当前行为以本文件与源码为准；历史过程查 `notes/` 与 `git log`。

## 1. 项目概述

**GithubStarManager**（4.6.0 前的旧名 `GitHub Stars Grid View`）是一个 Tampermonkey 用户脚本，将 GitHub 个人主页的 Stars 标签页从默认列表视图改为卡片网格视图（并缩小左侧资料栏以最大化展示空间）。4.0.0 起为 **API 主模式**：配置 PAT 后，列表数据全部来自 GitHub API 全量缓存，渲染 / 分页 / 筛选 / 搜索 / 星星增删均在本地完成。

- **运行环境**：Tampermonkey / Violentmonkey 等用户脚本管理器
- **匹配页面**：`https://github.com/*`（单条 @match 覆盖全站；运行时按 `?tab=stars` 与仓库详情页特征分流）
- **生效条件**：仅桌面端（视口宽度 ≥ 768px）
- **产物**：单个 `dist/github-star-manager.user.js`（无运行时依赖）

## 2. 技术栈与命令

| 项 | 值 |
|---|---|
| 构建 | Vite 8 + [vite-plugin-monkey](https://github.com/lisonge/vite-plugin-monkey) 8 |
| 语言 | TypeScript 7（strict，`noUnusedLocals` / `verbatimModuleSyntax`） |
| 包管理 | pnpm（`pnpm-lock.yaml` 已提交） |

```bash
pnpm install        # 安装依赖
pnpm dev            # 开发服务器：改动走 HMR，无需手动往 Tampermonkey 里粘贴
pnpm build          # 产出 dist/github-star-manager.user.js
pnpm typecheck      # tsc --noEmit
pnpm check          # typecheck + 内联 UI 配色守卫 + build
pnpm test:exportimport   # 导入导出纯逻辑断言（无需浏览器；项数以实际输出为准，别写死数字）
pnpm test:api            # ID 寻址、写通道、队列、恢复与同步回归（mock 网络，不读真实 token）
node scripts/verify-theme-tokens.cjs             # 内联 UI 配色守卫（已含在 pnpm check 里，可单独跑）
node scripts/verify-css.cjs                      # 产物 CSS 与源 CSS 等价性
node scripts/ratelimit-probe.cjs --repo <me/repo> # 限流实测探针（默认 dry-run，零网络请求）
```

### dev 模式怎么用

`pnpm dev` 启动后，插件会自动在默认浏览器打开安装页：

```
http://127.0.0.1:5173/__vite-plugin-monkey.install.user.js
```

Tampermonkey 里会多出名为 `server:GithubStarManager` 的脚本（与正式版并列，靠前缀区分）。它只是 loader，实际代码通过 ESM 从 dev server 拉取，因此改代码即时生效。

> dev 模式为了兼容各种运行时会把 `@grant` 放宽成 `GM.*` 全家桶，这是插件行为；正式 `build` 产物的 `@grant` = `vite.config.ts` 显式声明列表 ∪ 插件 autoGrant 对源码 GM_* 标识符的 AST 推断结果（跨源并集）。显式列表见 `vite.config.ts` 的 `grant`，**不要依赖推断**。

### dev 模式在 github.com 上的两个前置条件

GitHub 的 CSP 是 `script-src github.githubassets.com 'nonce-…'`，白名单里没有 `127.0.0.1`。dev loader 要往页面里插 `<script type="module" src="http://127.0.0.1:5173/…">`，会被这条策略直接拒绝，控制台表现为 `Failed to fetch dynamically imported module`。**这不是本项目代码的问题，插件也绕不过去**（[vite-plugin-monkey#205](https://github.com/lisonge/vite-plugin-monkey/issues/205)）。所以：

1. **开发用浏览器要装一个放行 CSP 的扩展**，并只把 `github.com` 加进白名单（别全局关，风险大）：
   - [CSP Unblock](https://chromewebstore.google.com/detail/csp-unblock/lkbelpgpclajeekijigjffllhigbhobd)（可按域名开关，推荐）
   - [Disable Content-Security-Policy](https://chromewebstore.google.com/detail/disable-content-security/ieelmcmcagommplceebfedjlakkhpden)
2. **放行 Local Network Access 权限提示**：Chrome 138+ 起公网页面访问 `127.0.0.1` 需用户授权，首次会弹「查找并连接本地网络上的设备」，必须点允许。若被静默拦截，可在 `chrome://flags/#local-network-access-check` 关掉该检查（仅限开发 profile）。

另有第三个坑：dev 代码经动态 `import()` 跑在 `unsafeWindow` 作用域，该作用域**没有 GM_api**（[vite-plugin-monkey#35](https://github.com/lisonge/vite-plugin-monkey/issues/35)）。已用 `vite.config.ts` 的 `server.mountGmApi: true` 解决（仅 dev 生效，产物不变）。

### ⚠️ `mountGmApi` 的 key 会随脚本头变化 —— 改头后必须重装 dev loader

`mountGmApi` 不是「注入一次就永久生效」，它靠一个**握手 key** 把 sandbox 的窗口对象递给页面域：

```
loader（存于 TM）      document["__monkeyWindow-<K>"] = window     // sandbox 窗口，带 GM_*
gm.api.js（每次现拉）  monkeyWindow = document["__monkeyWindow-<K>"]  // 与上面同一个 K 才拿得到
```

而 `K = 'md5(脚本头注释).base64url.substring(0,16)'`（`vite-plugin-monkey/dist/node/index.mjs` 的 `simpleHash` +
`finalMonkeyOptionToComment(..., 'serve')`）。**任何头字段变化都会改 K** —— `@version` 最常触发（每次发版必变）。

于是：**TM 里存的 loader 是「安装那一刻」的头，dev server 每次都按「当前头」算 K**。改过头之后两边不等，
`gm.api.js` 打一句 `[vite-plugin-monkey] not found monkeyWindow` 就 `return`，**一个 `GM_*` 都挂不上**。症状：

- **TM 菜单整体消失**（8 个 `GM_registerMenuCommand` 全部变成空操作）；
- **同步报「未配置 token」**，即使用户配过 —— 因为 PAT 按安全设计不写 localStorage 镜像（`gm.ts` 的
  `SENSITIVE_KEYS`），GM 一缺席就必然读不到；而非敏感的缓存有镜像，所以**网格照常渲染**，极易误判成
  「脚本正常，只是菜单没了」。

修法：重新打开 <http://127.0.0.1:5173/__vite-plugin-monkey.install.user.js> 让 TM 更新（`@name` / `@namespace`
不变 → 原地更新，不会变成两个脚本）。`gm.ts` 的 `warnMissingGmApi()` 会识别该情形（判据：页面域 `document` 上
存在 `__monkeyWindow-*` 属性 = loader 跑过，但 GM_* 仍缺失）并在控制台直接打出这个 URL。

**正式版不受影响**：它不走 loader/mountGmApi 这条路，TM 直接以沙箱执行整个 bundle，`GM_*` 由 `@grant` 提供。

不想折腾扩展时，退路是 `pnpm build` 后把 `dist/github-star-manager.user.js` 重新装进 Tampermonkey —— 构建只要 ~100ms，代价是没有 HMR。

## 3. 目录结构

```
src/
  index.ts            入口：document-start 引导、页面类型分流、样式生命周期、Turbo 导航监听、配置横幅
  constants.ts        断点、宽限期、NATIVE_PAGE_SIZE、存储键（STORAGE_KEYS / GSM_HIDDEN_ATTR）、SVG、SORT/TYPE 菜单项
  types.ts            存储模型与筛选类型（RepoData / PendingDeleteEntry / TagMap / NoteMap / FullSyncMeta / SortKey / TypeFilter ...）
  state.ts            筛选状态对象 filterState + hasActiveFilter() 派生判断（唯一可变全局状态）
  utils.ts            escapeHtml / isDesktop（matchMedia 单一真相）/ subscribeBreakpointChange / formatRelative
  gm.ts               GM API 兼容层（调用时判定；localStorage 兜底与迁移；PAT 不写镜像）
  boot.ts             document-start 防闪烁隐藏生命周期（FOUC）
  viewContext.ts      当前网格来源（4.13.0）：own（读 stars_repo_cache）/ other（读**页面投影**，仅内存）。
                      `queryRepos()` 按它取表；他人页**不套用 filterState**（无筛选 UI）。
                      离开他人页必须 `resetViewContext()`（模块态，Turbo 换 DOM 冲不掉）
  domRepos.ts         DOM → RepoData 投影（4.13.0，纯函数）：他人页的**唯一数据源**。两条条目路线
                      （div.col-12 / ul>li）、字段可得性表、时间按标签分派，见文件头。
                      repoId 优先 `user-list-menu[data-repository-id]`，**未登录页面没有它**（实测 0 个）
                      ⇒ 退回仓库全名；`li` 路线的仓库特征 = `user-list-menu[data-repository-id]`
                      或 `a[href$="/stargazers"]`（不能用 href 形状判断：`/topics/{name}` 也是 a/b 形状）
  layoutStyles.ts     布局样式表生命周期（4.13.0，从 index.ts 抽出）：ensureLayoutStyles / removeLayoutStyles
                      —— 4.13.0 起注入时同步调 `markStarsLayout()`、撤表时同步 `unmarkStarsLayout()`：
                      **布局规则只认 `gsm-stars-layout` 标记**（见 constants.STARS_LAYOUT_CLASS 与 dom.ts），
                      不再按 `.Layout--sidebarPosition-start` 这类骨架类选元素（登出页有两个这种布局，
                      页头会被误改写）。标记调用必须在 `!isDesktop()` 早退**之后**（否则窄视口留 class）
                      —— **卡片与网格的样式全在 base.css + wide.css 里**，本方自己的页与他人页的只读网格
                      共用这两张表（他人页的首版漏了注入 ⇒ 卡片无描边、单列 display:block，真机报「网格没应用」）
  cardState.ts         逐仓库判定（纯判定：不碰 DOM、不发请求、不写存储）。**两个入口、一份取数**：
                      · getCardState(repoId, viewerCache)      —— 他人页三态（4.14.0）：
                        本人 star（活区） / 已 unstar 但数据仍在 24h 宽限期备份 / 两者都不是；
                      · getOwnPageCardState(repoId)            —— 本人页二态（4.16.2）：
                        命中 24h 宽限期备份 ⇒ locked-pending（只读但仍显示），其余 ⇒ editable。
                        **刻意不查整表缓存** —— 那条链路依赖无官方契约的 `octolytics-actor-id`，
                        失效会让本人页整页失去编辑能力（见文件头「本方自己的页」）；
                      · readCardDisplayData(repoId, state, now)（4.16.2 起 state 由调用方传入）：
                        活区优先，活区为空**且** state 为 locked-* 时才读宽限期备份
                        （宽限期卡片的标签/备注在备份里，活区已被 markRepoUnstarred 清空）。
                        不变式：editable 时活区为空就返回空，不许读备份
  cardAreas.ts         标签/备注区的**唯一分派点**（4.14.0；4.16.2 起 own 也有只读分支）：
                      renderCardTagAndNoteAreas(card, 'own' | 'other', viewerCache)
                      —— 判定一律取自 `cardState`，这里只做「判定结果 → 渲染器」的分派；
                      禁止再出现第二处 `readOnly ? A : B`（两处判据不一致就是 4.14.0 与 4.16.2 那两个缺陷）
  topPager.ts         标题行右侧的顶部快捷翻页器（4.13.0）：mountTopPager(scope, source) —— 两条展示路径
                      共用同一份实现（本方页克隆 `.gsm-local-pager`，他人页克隆原生 `.paginate-container`）；
                      克隆件带 `.gsm-top-pager`、标题行加 `.gsm-header-row`，回滚由 viewTeardown 第 2/4 项负责；
                      对齐：新代页面标题行里还塞着 GitHub 自己的筛选栏（`tmp-mt-3 mb-n1`，上下不等），
                      克隆件抄它的计算外边距才能与筛选控件同一水平线（否则高 10px）
  pageScope.ts        页面归属判定（4.12.0）：isStarsListingPage（`?tab=stars` / `/stars` / `/stars/{login}`）
                      + getStarsPageScope（own/other/unknown，id 优先 → login 兜底 → 路径段）；
                      与 getViewerId/getViewerLogin（**登录者**身份，accountGuard 也复用这一份）。纯读 DOM/URL，不建节点不发请求
  dom.ts              DOM 查询工具 + Hide Lists 开关引擎（isHideListsEnabled / applyHideListsGate / hideListsSection / clearListsHiddenMarks）
  transform.ts        列表 → 卡片网格转换（藏原生列表与分页器、挂顶部分页器与 Sync 按钮、Starred Topics 迁右栏）；自造分页器：`Previous | <button.gsm-page-info> | Next`（4.10.0 起页码指示器是可点击/可聚焦按钮，见 pagination.ts）
  lifecycle.ts        生命周期层（4.9.1；4.9.2 审查删掉零消费者的 interval / clearTimer）：受管监听/定时器作用域（createScope）+ 世代号（beginGeneration / guardedTimeout / ifCurrent）
                      —— 回滚后旧回调在动手前自我作废，解决「teardown 被自己排的队撤销」
  viewTeardown.ts     窄视口回滚 / 离开 Stars 收尾（4.9.1；4.9.2 审查加第 10 项「解绑原生搜索监听」并把 Lists 隐藏改为仅在窄视口清）：按痕迹逐项撤销脚本对 GitHub DOM 的写入（幂等；见 §6「窄视口完全惰性」）
  readonly.ts         只读标签/备注渲染器（4.13.0）：renderTagsReadOnly / renderNotesReadOnly —— 填进卡片既有的
                      .stars-card-tags / .stars-card-notes 容器；无监听器、无编辑控件、不写 storage、不挂提示条
  otherStarsView.ts   他人 star 页的零网络只读网格（4.13.0）：enterOtherStarsView / exitOtherStarsView ——
                      投影页面条目 → 只藏原生条目（hideNativeNode）→ 注入布局表 → 搬 topics → 建网格
                      → 标题行挂原生分页器克隆件（topPager.mountTopPager）；
                      **不加说明行/提示条**（用户要求：不加多余说明）；
                      不拉取、不落盘、不挂脚本分页器/筛选栏/同步按钮；零网络还要压住 getLangColor 的**间接**
                      linguist 请求。exit 负责收干净：归还 topics + 撤布局主表 + 复位来源（不能只靠 viewTeardown）
  dom.ts 另含         findStarsLayout / markStarsLayout / unmarkStarsLayout（4.13.0）：承载 stars 内容的那个
                      `.Layout` 的标记三件套，CSS 侧的布局接管全靠它（`closest` 从网格/frame/主列/条目往上找，
                      找不到就不标记 ⇒ 布局规则整体不生效，原生布局原样保留）。
  dom.ts 另含         moveTopicsToRightSidebar / restoreTopicsFromRightSidebar（4.13.0 从 transform.ts 上移）：
                      Starred topics 的搬运与归还，本方页 / 他人页 / viewTeardown 第 1 项三处共用。
                      **归宿布局用 `closest` 从被搬的那一列往上找，不得用 document.querySelector** ——
                      登出的 profile 页有两个 `.Layout--sidebarPosition-start`（页头 / 内容），
                      取第一个会把 topics 塞进页头（真机事故，见 2026-10-03 他人页零网络网格记录）；
                      搬不动就不搬，隐藏原生列的 CSS 绑在搬运成功的 `[data-gsm-topics-src]` 上
  filters.ts          筛选引擎：queryRepos 统一查询管线、4 排序键×双向、facet 候选收窄、renderBrowsePage 本地分页、applyFilters、exitCustomMode、initFiltersFromUrl
  search.ts           搜索表单拦截（纯本地）
  pagination.ts       本地分页拦截（只拦自造 data-gsm-page，零网络零 Turbo）+ **跳页唯一提交规则 navigateToLocalPage**（4.10.0：prev/next 与页码输入框共用同一套夹取/越界守卫）
  langColors.ts       语言色引擎：linguist languages.yml 运行时拉取（**原生 fetch**，4.9.1 起不用 GM_xmlhttpRequest）+ 行扫描提取 + GM 缓存 + 未命中补拉/回退重检 + 色点原地重涂
  starCheck.ts        PAT 读写/前缀校验/菜单、外部 unstar 宽限管线（applyExternalUnstar）、卡片星标态刷新（syncCardAfterStarChange）
  tokenConfig.ts      凭据单一来源：getToken / detectTokenKind（ghp_·gho_=classic，github_pat_=fine-grained）/ isClassicCredential、
                      **两条**预填深链（classic `scopes=repo` + fine-grained `starring=write`）与差异文案、剪贴板粘贴、401/403(非限速) 上报
  starWrites.ts       写路径抽象（4.9.0）：setStarState **静默分派** REST（classic/OAuth Bearer）↔ 网页端点（Cookie 会话 + GitHub-Verified-Fetch）、
                      成功判定、失败归一 + writeFailureMessage。**无 422 回退**（2026-10-01 实测修正其前提，见 2026-10-01 写路径记录）
  accountGuard.ts      Token 归属校验（4.11.0）：evaluateAccountMatch（三态 match/mismatch/unknown + 单飞）、
                      两侧 **数字 ID** 比对（页面 `octolytics-actor-id`（**登录者**；非 dimension-user_id＝页面主人）vs `GET /user` 的 `id`）、
                      凭证指纹缓存（4.18.0 起指纹实现与缓存读写都移到 `storage/accountIdentity.ts`，不存 token 明文）、accountPairKey。
                      只在「有 token + 有登录会话 + 两侧 id 都取到」时判定，其余一律 unknown（见 2026-10-02 Token 归属记录 / 4.11.0 Token 归属校验）
  mutationQueue.ts    全局串行变异队列（4.9.0）：间隔 ≥1000ms、排队中可撤销、失败不阻断后续
  api/repoTarget.ts   纯 ID/名称规范化和端点地址构造；存储与 DOM 投影可复用，不联网
  api/repositories.ts ID 优先解析当前仓库名、星标核对与核对预算（4.19.0）；`isGoneStatus()`（404/410/451）
                     也在这份实现里（fullSync 与墓碑检查共用）；不读写存储、不建 UI
  restore.ts          恢复编排（4.9.0）：restoreOne / restoreMany（严格串行·可取消·不重试）/ pushRestoreNotice（同仓库通知去重）
  tombstoneCheck.ts   异常（墓碑）仓库的手动检查（4.26.0）：checkTombstone / checkTombstones
                      —— 走 `enqueueMutation` + `setStarState(wantStar=true)` **重新加星**；写成功才
                      `clearRepoTombstone`（可刷新当前全名），404/410/451 或写入失败 ⇒ 保留墓碑；
                      `beforeWrite` 确认墓碑仍在（用户排队期间删除则放弃写入）；401/限流/无凭证停住后续；
                      **`AbortSignal` 取消立即返回**（不等待在途条目，队列中未发出的 `cancelQueued()`，
                      已发出的请求结果丢弃、不写回本地；`beforeWrite` 也会拒绝已取消的写入）
  fullSync.ts         API 主模式同步：scanStarred 单遍条件扫描、波次并发、整表 diff、star 时间回填、进页 probe、runFullSync / registerSyncMenu / hasApiData
                     —— **同步状态单一真相（4.10.0）**：SyncState（idle/running/failed）+ getSyncState / subscribeSyncState / setSyncState
                     （都在模块内，唯一消费者是同文件的 mountSyncButton）；mountSyncButton 只是该状态的**唯一视图**
                     （unmountSyncButton 显式注销订阅）
  storage/
    repoCache.ts      仓库缓存 CRUD
    tags.ts           标签存储 + **归属账号解析**（getStorageUserId = **token 账号**，4.18.0 起；
                      取不到 token 身份才回退登录者 actor-id；两者皆空则拒绝读写）
    accountIdentity.ts token 身份（4.18.0）：指纹 / 同步查表 getTokenIdentitySync / 网络解析 resolveTokenIdentity /
                      唯一写入点 setTokenVerified（先确认身份再落库 token，见 2026-10-06 归属账号记录）
    notes.ts          备注存储（saveNote 判空 = trim 后为空）
    pendingDelete.ts  待删除区（unstar 宽限期，含标签/备注/名字备份 + listRestorable/formatRemaining 供恢复窗口；4.17.0 新增 addPendingFromImport —— 导入路径专用，空不覆盖非空、非空整体替换、不重置 unstarredAt）
    tombstone.ts      墓碑（4.22.0）：markRepoTombstone / clearRepoTombstone（4.26.0 可传当前 fullName 一并刷新）/
                      listTombstones / removeTombstones（删除连带标签/备注；手动检查的清墓碑路径**不得**用它）
    exportImport.ts   导入导出**纯逻辑**（4.7.0；**4.17.0**：导出 = tags/notes + 最小标识 repoNames、导入按「仓库在不在整表缓存里」逐仓库分派；
                      **4.23.0**：导出再加 `data.tombstones` / `data.grace` 两段可选载荷，导入原位重建）：buildExportPackage / validateExportPackage / applyImportPackage；不碰 DOM、不弹对话框
  ui/
    theme.ts          内联 UI 的主题解析（**4.19.3 新增**，issue #1）：`resolveUiTheme()` 在**打开 UI 的那一刻**
                      从页面现场取值，返回 `UiTheme`（canvas/fg/fgMuted/border/accent*/btn*/checked/backdrop/
                      shadow*/radius*/notice[4 种 tone]）。三级来源：① `:root` 上的当前一代 token
                      （`--bgColor-*` / `--fgColor-*` / `--borderColor-*` / `--button-*` / `--overlay-*` / `--shadow-*`）；
                      ② 取不到就**采样 GitHub 原生节点**（`[role=dialog]` / `.Box` / `.btn` / `.btn-primary` /
                      `a[href]` / `.Overlay-backdrop` / `.flash*`）的 computed style；③ 两者皆空 ⇒ 返回 `''`，
                      调用方**跳过该属性**，**绝不编颜色**（⚠️ 别写成「继承页面」：`background` 不可继承，
                      跳过它是**透明**，只有 `color` 会真的回到页面文字色）。`borderCss(width, color, style)` 在
                      color 为空时退回 `currentColor`。**不缓存**（用户可能在两次打开之间切换主题）。
                      **所有内联 UI 必须走它**，不得出现颜色字面量或 `--color-*` 旧变量（判据见 4.19.3 内联 UI 配色 与
                      `scripts/verify-theme-tokens.cjs`）
    cards.ts          卡片构建 + 星星按钮（4.9.0：乐观翻转 → 全局队列 → 排队中再点撤销 → 失败回滚 + alert）
    notifications.ts  通知栈（4.9.0 建立 / 4.9.1 改定位与观感）：锚在全局头部下方（挂 body、随滚动重算）+ 观感照 GitHub `.flash`（语义浅色底 + 1px 细描边 + 细线图标）+ transition 滑入、3s 自动消失、悬停整区暂停、划掉完成态
                      —— **4.10.0 起容器入口带视口门**：`ensureContainer()` 在窄视口返回 null，`pushNotice` 交回空句柄（否则窄视口下同步会把整座栈懒重建出来）
                      —— **4.19.3 起配色来自 `theme.ts`**：`KIND_ICON`（只有图标 path）与 `theme.notice[kind]`
                      （bg/border/fg 三个 tone）分家；`BTN_SHADOW`/`CARD_SHADOW` 常量已删（改 `theme.btnShadow`/`theme.restingShadow`）
    restoreMenu.ts    TM 菜单「♻️ 取消/异常的 Star 仓库」（4.9.0 起；4.22.0 拆两区）：已取消的可勾选/单条恢复 +
                      进度/取消；异常（墓碑）可单条删除或勾选后「删除选中」（连带标签/备注），
                      **4.26.0 起**每行另有「检查」、批量行有「检查选中」（与「删除选中」并立，共用勾选集）
                      （4.19.3 起全部配色取自 `theme.ts` 的 `resolveUiTheme()`）
                      —— **4.25.0（4.25.0 恢复窗口直链，issue #6）行内仓库名是直链**：`owner/repo` ⇒ 新标签页打开仓库，
                      不可解析（只剩数字 repoId）⇒ 纯文本；两个分区共用 `repoNameEl()`，链接色走 `theme.accentFg`。
                      外层 `<span>` 才是 `flex:1 1 auto` 的项，内联 `<a>` 只包文字（**只有文字可点**；给 `<a>` 加 flex 会把右侧空白也变成可点区）
    tagFilter.ts      标签 pill、筛选栏（原位重绘 = 共现收窄，勾选不关 popover）、pill 选中态同步、refreshTagFilterBar（候选刷新唯一入口）
    hideListsMenu.ts  TM 菜单「🙈 隐藏 Lists 区块」开关（持久键 stars_hide_lists + 标签刷新 + 门控即时生效）
    notes.ts          备注渲染与编辑
    exportImportMenu.ts  TM 菜单「📤 导出 / 📥 导入」交互层（隐藏 file input、confirm/alert、下载触发、结果提示）
                      （4.19.3 起配色同走 `theme.ts`；虚线描边用 `borderCss('2px', theme.border, 'dashed')`，
                      别把 style 拼进 width 参数 —— 那会产出无效简写并静默退回 `currentColor` 实线）
    accountBanner.ts   归属不符警告横幅（4.11.0）：`div.gsm-account-banner`（role=alert）+ 关闭态持久化 + mountAccountGuard。
                      落位**委托** index.ts 的 placeSetupBanner（注册式回调，避免 index↔ui 成环）；
                      独立 class（**不复用** `.gsm-setup-banner` —— 那类名有 4 条撤除路径）。**不碰判定逻辑**（在 accountGuard.ts）
  styles/
    base.css          ≥768px 布局与组件样式（第 4 节 Lists 隐藏规则带 html.gsm-hide-lists 门控前缀）
    wide.css          ≥1200px 三栏布局
    readonly.css      只读模式节点样式（.gsm-ro-tag(s)；整体包在 ≥768px 里，JS 另有 isDesktop 门）。
                      备注**不在此文件**：只读备注复用自己卡片的 `.stars-card-notes-text`（见 2026-10-03 他人页零网络网格记录）
    persistent.css    常驻小表（注入后不移除：右栏默认隐藏 + 侧边栏/头像过渡）
tests/smoke/
  fixture.html            仿 GitHub Stars 页面的最小 DOM + GM API stub + 加载构建产物
                          （**活输入**：`gen-*.cjs` 读它生成场景夹具，删了会连锁破坏夹具生成）
  assert-transform.js     转换/标签/备注/筛选栏断言
  assert-search.js        搜索断言
  （详情页那一组 `fixture-detail.html` / `assert-detail.js` 已删除：详情页自 4.9.0/2026-10-01 限流实测7 起
    **不再监听** star/unstar，夹具里点 star 按钮没有任何被测代码响应，断言只会读到种子原样。
    宽限期流程改由 `test:exportimport` 的恢复组与 `test:api` 的 restore 组覆盖，
    详情页只剩「零注入 / 不写缓存」这一条可用 `tests/diag/selectors.js` 现场观察。）
tests/exportImport/
  prepare.cjs             把被测模块编译成 node 可 require 的 .cjs（产物在 .build/，已 gitignore）
  run.cjs                 导入导出纯逻辑断言：导出清洗 / 校验拒绝路径 / 合并语义 / 幂等 / 用户隔离
scripts/
  verify-css.cjs      校验构建产物中的 CSS 与源 CSS 等价
  verify-theme-tokens.cjs  内联 UI 配色守卫（**4.19.3 新增，已接入 `pnpm check`**）：① 旧一代 `--color-*` 变量
                      **默认拒绝、白名单放行**（`--color-ansi-*` / `-prettylights-*` / `-marketing-*` / `-mktg-*` /
                      `-project-*` / `-workflow-card-*` / `-notifications-row-*` / `-bg-discussions-row-*` /
                      `-text-white` / `-user-mention-*` / `-diff-blob-selected-line-highlight-*` 之外一律算违规）；
                      早先是按前缀枚举，实测漏了 `topic-tag` / `diff-blob` / `select-menu` / `state` / `markdown` /
                      `label` / `pr-state` / `avatar` / `alert` / `counter` / `tabnav` 共 11 个真实存在过的分组，
                      issue #1 的原始写法能原样过闸；② 禁止 `src/ui/**` 出现颜色字面量（`#hex` 的 3/4/6/8 四档、
                      `#${` 模板拼接、`rgb(` / `hsl(`、常见具名色；`gray`/`grey` 故意排除以免误伤
                      `--color-marketing-gray-*`），`src/ui/theme.ts` 白名单豁免 —— 它只做**读取**，不写颜色；
                      ③ 注释剥离是**引号感知**的（`'a // b --color-x'` 不被截断、`'https://…'` 不被误切），
                      整行注释直接跳过。新增内联 UI 时若守卫报错，正解是把 token 加进 `UiTheme`，
                      不是就地写 `#hex`
  ratelimit-probe.cjs REST 变异请求限流实测探针（4.9.0，阶段 A）：默认 `--dry-run` **零网络请求**，
                      发请求须显式 `--run`；硬约束见 `notes/2026-10-01-ratelimit-protocol.md` §4.7
```

> 循环依赖（4.9.0 后仍是唯一一个 SCC）：`ui/tagFilter.ts ↔ starCheck.ts ↔ restore.ts ↔ ui/cards.ts ↔ filters.ts`。环内**零个顶层可执行语句**（只有声明），所有导出都是函数声明，靠提升解析，不会在模块初始化阶段取值，因此安全。**新增模块时不要把互相引用的值用在模块顶层** —— `tokenConfig.ts` 独立成模块、`getGitHubPat` 做成 `export const getGitHubPat = getToken` 的函数别名，都是为了让环外的东西（PAT 读取）保持在环外。


## 4. 数据流

```
GitHub API (PAT)                                GitHub DOM（无缓存 / 详情页）
    │                                                │
    ├─ scheduleProbeSync() 进页 idle 自动（冷却 60s + 有 PAT → 统一 runFullSync('auto')）
    │        │                                      ├─ 详情页 ─► watchRepoStarState（4.8.0 起仅监听 unstar 宽限期，不再写缓存）
    │        └─ scanStarred() 单遍条件扫描          └─ 无缓存首访 ─► 原生页 + .gsm-setup-banner
    │             │                                   （保存成功 savedHandler 自动 runFullSync → transformAndReveal）
    │             ├─ 新增/恢复 ─► saveRepoData / markRepoStarred
    │             ├─ 远端无本地有 ─► applyExternalUnstar（宽限管线）
    │             └─ 交集 ─► 回填 starredAt + 刷新元数据（仅正文页条目）
    │              全程写：GM_setValue (stars_repo_cache + stars_full_sync_meta)
    │
    └─ Stars 列表页（hasApiData() = true）
         │
         ├─ transformStarsList() ─► 藏原生列表/原生分页器（stars-original-hidden）
         │        │
         │        ├─ renderBrowsePage(page) ─► buildCardFromCache() ─► 缓存卡片 DOM
         │        │        ├─ createStarButtonForCached()（API PUT/DELETE）
         │        │        ├─ renderTags() / renderNotes()
         │        │        └─ updateLocalPagers()（顶/底 gsm-local-pager 同步页码文字与 prev/next disabled）
         │        ├─ mountTopPager() / mountSyncButton()
         │        └─ 渲染标签栏 + interceptSearchForm() + applyFilters()
         │
         ├─ 分页：pagination.ts 委托拦 data-gsm-page ─► navigateToLocalPage() ─► renderBrowsePage()（零网络零 Turbo）
         │        （同一处委托还管「点击页码 → 原位输入框 → 跳页」，故顶部克隆件也生效：克隆不复制监听）
         ├─ 同步：任意入口 runFullSync() ─► setSyncState() 广播 ─► mountSyncButton 的订阅回调（只让图标旋转）
         ├─ 退出：exitCustomMode() ─► pushState('?tab=stars')
         └─ 搜索：queryRepos() 纯本地全文（语言不参与匹配）
```

## 5. 存储模型

脚本用 `GM_setValue` / `GM_getValue` 持久化，键名集中在 `src/constants.ts` 的 `STORAGE_KEYS`。`gm.ts`（4.27.0）：用哨兵判断 GM 缺键（合法 `{}` 不再被旧镜像复活）；LS 镜像是**每键信封** `{__gsmMirror:1, dirty, value}`（dirty 与值同一个 LS 键）；GM 写失败/缺席写 dirty 镜像，读取优先 dirty 并回写；GM 成功清 dirty；GM+LS 双失败保留旧镜像；GM 读失败不拿 LS 覆盖 GM；敏感键永不读写镜像；`gmSet`/`save*` 返回写入结果，关键调用方（编辑器/导入/Token）失败可见。

### `stars_repo_cache`

仓库元数据缓存（所有用户共享）。

```jsonc
{
  "123456": {                          // repoId（GitHub 仓库数字 ID）
    "name": "owner/repo",              // 仓库全名
    "desc": "...",                     // 描述
    "lang": "TypeScript",              // 主语言
    "stars": 1234,
    "forks": 56,
    "updatedAt": "2026-09-01T00:00:00Z",   // = REST pushed_at（最后 push；「Recently active」排序依据，卡片相对时间现算源）
    "starredAt": "2026-08-01T00:00:00Z", // star 时间（同步回填；「Recently starred」排序依据）
    "private": false, "fork": false, "isTemplate": false, "mirror": false, // Type 筛选四标志
    "tombstone": { "at": 1708000000000, "status": 404 }, // 可选：墓碑（4.22.0，仓库已不可访问；见 §外部 unstar 检测）
    "ts": 1708000000000                // 缓存写入时间（历史字段，无读者）
  }
}
```

> 颜色不存仓库上：`langColor` 字段已删除，渲染走 `stars_lang_colors` 全局映射（只由语言名决定）。

### `stars_pending_delete_<归属id>`

待删除区，存放已 unstar 但处于宽限期的仓库数据。**4.18.0 起按归属账号分区**
（此前是单份全局键 `stars_pending_delete`：两个账号对同一 repoId 各有一条备份会互相顶掉 —— 见 2026-10-06 归属账号记录）。**4.17.0 起导入也会往这里写**（本地无法确认已 star 的仓库；见 `### 待删除区宽限期`）。

```jsonc
{
  "123456": {
    // ... 与 repo cache 相同的字段
    "unstarredAt": 1708000000000,   // unstar 时间戳
    "_tags": ["tag1", "tag2"],      // 备份的标签
    "_note": "备注文本"             // 备份的备注
  }
}
```

`unstarredAt` / `_tags` / `_note` 类型上可选：`markRepoStarred()` 恢复数据前会删掉它们，再把条目挪回 `stars_repo_cache`。

### `stars_tags_<userId>` / `stars_notes_<userId>`

每用户标签 / 备注数据，**4.18.0 起按 `getStorageUserId()` 分区 = token 账号**（取不到 token 身份才回退登录者
`meta[name="octolytics-actor-id"]`；同样取不到则拒绝读写）。历史：4.12.0–4.17.x 取登录者（再早取**页面主人**
`octolytics-dimension-user_id`，会让他人的 stars 页读写对方的命名空间）—— 见 4.18.0 归属账号 与 2026-10-03 他人页只读记录 / 0010。
正常配置（token 主人 == 登录者）下两侧 id 相等 ⇒ 键不变。

```jsonc
// stars_tags_<userId>
{ "123456": ["frontend", "tool"], "789012": ["backend"] }
// stars_notes_<userId>
{ "123456": "这是一条备注" }
```

> `stars_tags` / `stars_notes`（无用户隔离）是旧键。**4.16.0 起迁移代码已删除**（见 2026-10-04 迁移代码清理记录）：
> 标签那条自 4.13.0 起就没有写入者，残留的裸键**无任何读者**（想清干净就在 TM 里清一次本脚本的存储）；
> 备注那条**从来就没有迁移路径**（`migrateNotesIfNeeded` 全历史零命中，4.15.0 只删了它的常量）。
> **4.12.0 起不再有「取不到 userId 时回退旧键」这条路径**：取不到身份 = 读空表 / 写 no-op（回退会让不属于任何账号的存量数据冒出来）。

### `github_pat`

字符串，classic token（`ghp_...` classic PAT 或 `gho_...` OAuth app 授权）或 `github_pat_...`（fine-grained），空串 = 未配置。**不写 localStorage 镜像**（`gm.ts` 的 `SENSITIVE_KEYS`：lsWrite 跳过、gmGet 迁移时清历史镜像，XSS 防护）。仅用于 `Authorization: Bearer` 调 `api.github.com`；提示中只显示前 12 后 4 位掩码。

**REST 写路径只支持 classic token**（`notes/2026-10-01-write-paths.md`）：fine-grained PAT 对「不属于本人、也不属于本人所属组织」的公开仓库只有 read-only，写操作实测 `403 Resource not accessible by personal access token`；GitHub App token 被官方 OpenAPI 标 `enabledForGitHubApps: false`，根本不可用；OAuth app token（`gho_`）走 scope 体系，与 classic PAT 同构。**但写路径不止 REST 一条**：拿不到 classic token 时改用浏览器登录会话走网页端点（`notes/2026-10-01-write-paths.md`），fine-grained 用户因此仍能改星标 —— 故「只支持 classic」这句话只在 REST 通道内成立。**scope 取 `repo`**（`public_repo` 不覆盖私有仓库，会让私有仓库的 star 因权限不可见而被整表 diff 误判为外部取关）。读路径（`GET /user/starred`）不受此限，fine-grained token 同步正常——`github_pat_` 前缀**不拒绝配置**，但配置 UI 必须写明它写不了他人公开仓库（`TOKEN_KIND_HELP`，与 classic 深链并排显示）；403 提示**不得**再让用户去检查 Starring 权限。此缺口由 GitHub 控制（roadmap#600 NOT_PLANNED / #601 OPEN），将来补齐可回头放宽。

### `stars_full_sync_meta`

同步元数据与 ETag 基线。

```jsonc
{
  "etags": ["...", "..."],  // 逐页 ETag 基线（全部 304 才算无变化；含空值则下次整表重建）
  "tailEtag": "\"...\"",    // 越界空页 ETag（条件探尾：304=仍空免额度）
  "lastFullSyncAt": 1780000000000,
  "count": 464,             // star 总数（本地分页总页数 = ceil(count / 30)）
  "accountId": "12345"      // 4.18.0：这份缓存属于哪个账号（**只写不判** —— 现有读门不受影响）
}
```

### `stars_lang_colors`

语言 → 颜色映射缓存（运行时从 linguist `languages.yml` 获取）。不按仓库存色、不硬编码。

### `stars_hide_lists`

布尔，默认 `true`（隐藏 Lists 区块）。TM 菜单「🙈 隐藏 Lists 区块」切换，见 §6。

### `stars_account_identity`

**4.18.0 起它有两个身份**：① Token 归属校验的身份缓存（4.11.0）；② **标签 / 备注 / 宽限期备份的归属取值来源**（4.27.0 起：跨 await 的操作使用操作开始时捕获的 owner，不再在每一步重新取当前归属）
（`getTokenIdentitySync()`，**同步**读，见 2026-10-06 归属账号记录）。形态 `{ [凭证指纹]: { id, login } }`；指纹是 token 字符串的
**FNV-1a 32 位**哈希（内联实现，刻意不用 `crypto.subtle`——它要求 secure context 且在脚本沙箱的可用性未验证；
实现位于 `storage/accountIdentity.ts`），**不存 token 明文**。命中即零请求；只在 `GET /user` 成功时写入（失败不写）。

⚠️ **它不是安全边界**：只是「曾经见过这份凭证」的本地缓存，能读写 GM 存储的人可以伪造它 ⇒ **任何判定类用途都不得依赖它**
（见 2026-10-06 归属账号记录的已知边界）。见 2026-10-02 Token 归属记录、2026-10-06 归属账号记录与 §6「Token 归属校验」。

### `stars_import_state`

导入进行中标记（4.27.0）：`{ userId, startedAt }`。非 null = 上次导入开始但未确认完成；下次 Stars 页初始化时消费并提示重导。不属于导出包格式、不参与导入合并。

### localStorage 镜像信封（仅内部；4.27.0）

非敏感键在 `localStorage` 的 `github-star-manager::<key>` 里存 `{ __gsmMirror: 1, dirty, value }`（旧裸值按 `dirty=false` 兼容）。`dirty=true` 表示这份镜像比 GM 新（上次 GM 写失败/缺席）；`gmGet` 优先读它并尝试补写 GM。写序：先 dirty 镜像 → GM → 成功清 dirty；gmSet 双通道失败时保留旧镜像。敏感键（`github_pat`）永不进镜像。

### `stars_account_banner_dismissed`

归属警告的关闭态（4.11.0）：字符串 `<tokenId>#<sessionId>`。同一对账号被用户关掉后不再打扰（重开页面也不弹），
**组合一变立刻重新武装**。属**页面级偏好**，不随视口回滚（对照 `viewTeardown` 第 3 项只清节点、不清这个键）。

> 4.9.1 删掉了只写不读的单数 `etag` 字段：基线一律用逐页 `etags`（`scanStarred` 的 304 判定只认它），
> 单数那份是 4.0.4 时代留下的兼容字段，没有任何读取点。
>
> `LEGACY_STORAGE_KEYS`（`stars_page_snapshots` / `stars_star_verdicts` / `stars_shift_pending`）
> 与它的 `init()` 一次性 `gmRemove` 清理同样在 4.9.1 删除（含 `GM_deleteValue` 授权）——
> 该清理属于 4.0.10 的存量迁移，已跨 9 个版本，残留死键无任何功能影响。
> **4.16.0 又按同一判据整批删了一轮**（标签旧键迁移 / 读取即清洗 / 两个升级回补阀门）—— 见 2026-10-04 迁移代码清理记录，
> 那里写明了这类代码的**删除判据**与「刻意保留」清单（GM 回写分支、`SENSITIVE_KEYS` 拒镜像半等）。

## 6. 核心机制

### Token 归属校验（4.11.0）

判定「脚本持有的 token 属于哪个账号」与「浏览器当前登录哪个账号」是否一致，不符则在配置横幅同位置插一条**常驻可关闭**的
警告。完整规则（含依据与已知局限）见 **`notes/2026-10-02-token-account-match.md`** ；此处只记实现要点：

- **两侧各取数字 ID**：页面 **`meta[name="octolytics-actor-id"]`（登录者）** vs `GET /user` 的 `id`。
  **不要用 `octolytics-dimension-user_id`（＝页面主人） 的结果做比对键** —— 它取的是 `octolytics-dimension-user_id` = **页面主人**，
  在他人 stars 页上与登录者不同，用它会让每个他人页都假阳性（第二轮审查 P1-2，实测见 `.diag/probe-viewer-id.js`）。
  **不用 `login`** 比对（官方明文 login 可改名、id 持久；用 login 会在改名后永久误报），`login` 只进文案。
- **只在一个组合下判定**：有 token **且** 有登录会话 **且** 两侧 id 都取到。其余（含任一侧取不到、请求失败）判 `unknown`，
  **不弹任何东西** —— 页面 meta 无官方契约（`csrf-token` 的前例证明它会无声消失），要求是「失效 = 退回今天的行为」。
  `GET /user` 401 不算归属不符，走既有 `notifyTokenIssue` → 配置横幅。
- **求值点共五处**（都 fire-and-forget）：`transformAndReveal` 成功出口、`setTokenSavedHandler`、`setTokenIssueHandler`
  （**清空 Token 走这条链**，4.11.0 第二轮审查加入）、`runFullSync` 的 `finally`（同步链唯一全覆盖点）、
  `visibilitychange`（**4.18.0 新增**：账号可能在本标签页之外被换掉，此时前四处一个都不跑）。
  最后这一处的**三道门**缺一不可 —— `isDesktop()`（它注册在模块顶层，窄视口惰性靠这道门守）
  **且** `isStarsListingPage()` **且** `isReadOnlyScope()`；只写 `isReadOnlyScope()` 等于「任意 GitHub 页
  回到前台都求值」（`getStarsPageScope` 对非列表页返回 `'own'`）。**不得**进入同步关键路径或影响 `SyncState`。
- **不阻断写路径**：`setStarState` 的静默分派一字未改。网页端点通道是 fine-grained 用户获得写能力的唯一现实手段（2026-10-01 写路径记录），
  且用户可能刻意让 token 与登录会话分属两个账号。
- **窄视口惰性**：`evaluateAccountMatch()` 首行判视口 → `unknown`（不建节点、不发请求）。
- **UI**：`div.gsm-account-banner` 落位**复用** `placeSetupBanner`（注册式回调 `setAccountBannerPlacer`，避免 index↔ui 成环），
  但**不复用** `.gsm-setup-banner` 类名 —— 后者有 4 条撤除路径，复用会让警告在「保存了新 token」「同步成功」时被静默删掉。
  控件只有**两个**（`打开 Token 配置` / `关闭`；4.11.1 按用户要求移除了原来的 classic 创建页深链按钮 —— 配置面板里本就有同款深链，还多给 fine-grained 深链与粘贴行）。
  文案沿用 2026-10-01 写路径记录「不向用户披露通道」，只讲后果与两条出路，并**按写通道分叉**（classic / fine-grained 落点不同）。
  注意 classic 分支**不得**断言「一定记到 token 主人」：REST 被 403（非限速）拒绝且存在登录会话时
  `setStarState` 会回落网页端点，那一次写落到登录者名下（`src/starWrites.ts:299`，实测见 `.diag/assert-account-fallback.js`）。

### 窄视口完全惰性（4.9.1 引入 / 4.9.2 审查补全）

脚本只对桌面端有意义，但「窄视口」不等于「脚本不生效」—— 那正是 4.9.1 修的 bug：

- **布局规则一律带 `gsm-stars-layout` 标记**（base.css / wide.css / persistent.css 三张表）：`--Layout-sidebar-width`、
  `grid-template-columns`、`.Layout-sidebar` / `.Layout-main` 的宽度与轨道，**全部**按标记限定，绝不按骨架类
  （`.Layout--sidebarPosition-start`）裸选 —— 登出的 profile 页有两个那种布局，页头会被一起改写（见 2026-10-03 他人页零网络网格记录）。
  唯一的例外是 `.container-xl{max-width:none}`（祖先无法用后代标记限定，已登记为风险 18；不封顶是为了让宽屏网格继续增列）。
- **`gsm-stars-layout` 标记只管尺寸，不管过渡**：base/wide 的**尺寸**规则（侧栏宽度、三栏轨道、头像大小、
  侧栏内部排版）必须认标记；`persistent.css` 的**过渡**规则必须**不认**标记 —— 撤尺寸规则与摘标记在
  `exitStarsView` 的同一个同步任务里，过渡若认标记就没有 after-change 声明可依 ⇒ 回弹不启动、尺寸瞬跳
  （回归与 A/B 证据见 2026-10-03 他人页零网络网格记录）。两个要求方向相反，别为「一致性」统一它们。
- **CSS 会自动失效，JS 不会。** 全部布局样式（`base.css` / `wide.css` / `persistent.css`）都包在 `@media` 里，缩到手机宽度时自动退出；但脚本写进页面的东西 —— 自造节点、class、**内联样式**、被搬走的原生节点 —— 一样都不会自己回退。旧版本因此留下一地半吊子 DOM（网格容器、顶部翻页器、原生列表项的 `.stars-original-hidden`、被搬进右栏的 Starred topics、被内联 `display:none !important` 永久藏起来的 Lists 区块）。**内联样式尤其致命：它不受任何媒体查询门控。**
- **入口门先于一切注入。** `transformAndReveal()` 的第一件事就是 `isDesktop()` 判定，**早于** `ensureStarsSetup()` / `ensureStyles()` / `showSetupBanner()`；其余的门分散在 `applyHideListsGate`、`hideListsSection`（并用 `clearListsHiddenMarks()` 清残留）、`applyFilters`（兜底：拦住回滚前排队的异步回调）、`scheduleProbeSync`（**排队时与 2s 回调内各判一次**，见下条）、`turbo:load` / `turbo:before-visit` / `turbo:before-render` / `turbo:before-frame-render`、原生 Clear filter 点击拦截、`search.ts` 的两个拦截回调。**门的具体数量以 `grep -rn 'isDesktop()' src/` 为准**，别在文档里维护计数（曾写「6 处」，实测 12 处）。
- **监听也是「JS 写入」，且它连 teardown 都躲得过。** 样式表靠 `@media` 自动失效、节点靠 teardown 删除，但**事件监听两个都不会**。因此挂在 GitHub 原生 form/input 上的监听必须由 `lifecycle` 作用域持有（`search.ts` 的 `searchScope` + `disposeSearchInterception()`，teardown 第 10 项），**不要**用 `data-*` 标记串防重复挂载 —— 标记串防得住重复，却摘不掉已挂的监听（真机上表现为：缩窄后原生搜索框按回车什么都不发生），而且标记本身就是回滚后不该留的痕迹。
- **世代号 + 回调内复判视口，缺一不可。** 只在「排队的时刻」判视口不够：`scheduleProbeSync()` 的 2s 定时器必须在触发时用 `ifCurrent(gen)` 作废（世代被回滚推进）**并**再判一次 `isDesktop()`，否则「桌面打开 → 2s 内缩窄」会让页面已退回原生视图却仍在拉整表 API（白耗 60/h 额度），且一旦检出变化会把通知栈在窄视口重建出来。
- **回滚边界：视图级 vs 页面级。「隐藏 Lists」是页面级偏好**（`applyHideListsGate()` 在 document-start 就对任意匹配页挂上，门控 CSS 指向 `#profile-lists-container` / `blankslate` 等非 Stars 专属节点），所以 `clearListsHiddenMarks()` 与摘 `gsm-hide-lists` **只在 `!isDesktop()` 时执行**；离开 Stars 去别的 profile 标签必须原样保留，否则切到 Repositories 后 Lists 会与开关状态相反地冒出来。反向理由同样成立：窄视口必须清干净，那个 `display:none` 是内联的。
- **回滚 = `viewTeardown.ts`。** 幂等，由 `exitStarsView()` 调用（离开 Stars / 转换失败回退 / 跨断点收窄 三条路径共用）。**按痕迹回滚**：只认脚本自有 class（`gsm-*` / `stars-*`）与 `data-gsm-hidden` 标记，绝不猜「这个 inline display 大概是我们设的」—— 裸的内联样式无法与 GitHub 自己的样式区分。因此**凡是把原生节点设成 `display:none`，都必须同时打 `GSM_HIDDEN_ATTR` 标记**（现成做法：`filters.ts` 的 `hideNativeNode` / `showNativeNode`）。
- **跨断点双向切换。** `subscribeBreakpointChange()`（`matchMedia` + 150ms debounce）→ 变窄走完整 `teardownStarsView()`，变宽重新 `transformAndReveal(false)`。断点判定**只认 `matchMedia`**（理由见 §9）。
- **世代号解决「回滚被自己排的队撤销」。** 转换重试链（150ms × 12）、`turbo:*` 的 100/200ms 延迟、进页同步的 2s —— 旧代码这些全是无句柄定时器，回滚后照样执行，把刚拆掉的样式表重新装回去。`lifecycle.ts` 的 `createScope()` 登记 + `beginGeneration()` / `guardedTimeout()` 让过期回调自我作废（同 `mutationQueue` 的 handle 身份校验思路）。
- **已知取舍**：窄视口下**不显示配置横幅**（它的样式在 `base.css` 的媒体查询之外，手机上会以完整样式出现，是最刺眼的一件残留）；需要配置 Token 的窄视口用户走 TM 菜单「⭐ 设置 GitHub Token」。窄视口也**不发进页自动同步**（TM 菜单的手动入口保留）。

### 待删除区宽限期

unstar 时数据不立即删除，而是移入 `stars_pending_delete_<归属id>` 并记录 `unstarredAt`；24 小时内重新 star，数据、标签和备注自动恢复。**4.27.0 起，24h 到期 ≠ 立即删除**：加载时只做“重复安全”清理（cache 非墓碑且数据可并回活区）；完整删除只在**成功且内容有变化的同步之后**（`cleanupExpiredUnstarred({ confirmed: true, owner })`）；全 304 不算确认，无 Token/同步失败不删。过期未确认条目仍在恢复窗口显示（`expired`），名称键（合法的 `owner/repo`）不自动删除。详见下方「中断/崩溃下的本地数据交接」。

**4.17.0 起有两个写入者，共用同一份存储**：

- `markRepoUnstarred()`（用户在本脚本里取消 star）：删缓存条目、清空活区、把标签/备注搬进备份。
- `addPendingFromImport()`（**导入路径专用**，4.17.0 新增）：把「本地确认未 star / 无法确认」的仓库及其标签/备注放进宽限期。**不复用上面那个**（导入没有「删缓存、清活区」的前提）。三条纪律（与活区**同一条胜负规则**，用户 2026-10-05 要求：导入的内容更新，理应覆盖）：**空不覆盖非空**（包内为空/缺省 ⇒ 保留已有 `_tags`/`_note`/`name`）、**非空整体替换**（包内非空即覆盖该字段，**不是并集**；**`name` 除外** —— 已有名字优先，见下条）、**不重置** `unstarredAt`（不用导入给即将到期的备份续命）；**已有条目已超期时按「不存在」处理**（否则合并出来的条目「出生即超期」—— 纪律 2 保留的 `unstarredAt` 已过 ⇒ 数据既不在恢复窗口也不在卡片上，等于写进谁也读不到的地方）。**4.27.0 起恢复窗口不再按墙钟隐藏过期项**，但导入合并仍沿用 `notes/2026-10-27-export-tombstones-and-grace.md` 的合并规则（未改）。

**移出宽限区的既有路径**：下一次成功同步发现「远端已 star」⇒ `fullSync` 的分支 B 调 `markRepoStarred()`（标签/备注抄回活区 + 条目写回 `stars_repo_cache` + 删除本条），紧跟 `saveRepoData(patch)` 用**远端**元数据补齐 —— 导入产生的条目**没有描述性元数据**（导出包不再带；它只有一个名字 `data.repoNames`，用于让恢复能发出写请求），其余全靠这一步补。
**4.19.0 起手动恢复可以只有数字 ID**：执行时解析当前名称，远端成功后才还原数据。
`repoNames` 用于展示和缺 ID 时的名称降级；旧包缺名字也不再因此被拒绝。
ID 不可见、名称复用到不同 ID、或目标完全缺失时明确失败，保留备份。详见 2026-10-06 ID 寻址记录。

### 中断/崩溃下的本地数据交接（4.27.0）

`storage/pendingDelete.ts` 是合并/收敛规则的**唯一实现**：

- **写序**：恢复 = 先并集补齐活区 → 写 cache → 最后删 pending；unstar = 写 pending（含合并）→ 删 cache → 清活区；任何方向不先删唯一副本。
- **合并**（用户要求 pending 优先 + 并集）：标签去重并集（pending 在前）；备注并集（一方为空取另一方、一方包含另一方取超集、两个不同非空文本用空行连接）；`unstarredAt` 不因合并重置。
- **`reconcilePending()`**：加载时收敛；同步 C 段与清理路径用同一合并规则就地收敛 `cache+pending`：cache 非墓碑 → 并集补活区、保留 pending；cache 是墓碑 → pending 优先删灰卡；cache 无 → 活区并入 pending 后清空（孤儿）。全量同步 B/C 用 `findPendingKey` 同时支持数字键与名称键（B 按 fullName，C 补活区并删 pending）；卡片成功提交用解析出的数字 ID，`markRepoStarred`/`markRepoUnstarred` 会把名称键 cache/pending 并入数字键（旧名称键 cache 的整表同步归一未做，列为残余）。
- **`markRepoStarred`** 不覆盖 cache 已有元数据、只刷新名称并清旧墓碑；`markRepoUnstarred` 不再无条件覆盖既有 pending（空不覆盖非空、保留未过期计时）。
- **恢复写前确认** `restoreOne` 要求 pending 仍在；已清理的旧通知/旧窗口不会再发远端加星。
- **操作级凭据/归属**（4.27.0）：卡片、恢复窗口/逐条/批量、通知恢复、异常检查、导入、同步、删除异常在操作开始时、编辑器在渲染时捕获 `{ token, owner }`，之后换 token 仍用旧凭据/旧归属完成；存储函数接受显式 owner。归属切换后不拿当前账号数据重画旧卡片。
- **恢复批次**：`restoreMenu` 模块级 `restoreBatchRunning`，批次运行中 TM 菜单重开窗口被拒绝；单行检查行级 busy 禁删；批量恢复 `AbortSignal` 会撤销排队中条目（已发出不回滚）。
- **`pagehide`**：编辑器存在期间（`armPressTracking`）注册，离开页面时 `commitInlineEditors()`；随 `disarmPressTracking` 解绑（窄视口）。
- **旧操作重画**：卡片/编辑器/恢复窗口检查删除/同步简报与重绘先判 owner 是否仍为当前；编辑器按渲染时捕获的 owner 重画自己的卡片。
- **其余**：`cleanupExpiredUnstarred()` 返回是否改了 pending/活区，同步清理后计入重绘；`restoreOne` 队列内部异常不再报“已取消排队”；墓碑卡本地失败回滚乐观外观；墓碑检查本地清墓碑写盘失败保持行并提示；导入 marker 在无归属会话不消费。
- **写请求/身份查询**：`starWrites` 20s deadline（覆盖响应体）；`/user` 身份查询 20s deadline（覆盖 JSON 响应体，配置按钮与账号单飞不会永久挂住）。

### 外部 unstar 检测

星状态真相**只由整表 diff 权威判定**：扫描远端列表，远端无而本地有 → `applyExternalUnstar()`（宽限管线 + 幂等自愈：已入宽限区不重复写区但仍清缓存脏态）。逐条双 404 核对队列、到货快照、位移挂起等历史链路已随 API 主模式整体移除。

切片混合模式下，local-only 嫌疑交给 `collectStarredChecks()`：先按 ID 确认名称，再查星标。
星标 204 = 保留；已确认目标上的星标 404 = 取关。

**4.22.0 起两种扫描模式都要先判定「仓库是否还在」**（issue #5）：

- 仓库可达 ⇒ 手动取消 star，走上面的宽限管线；
- **404 / 410 / 451 ⇒ 墓碑**（`markRepoTombstone`）：条目**留在** `stars_repo_cache`（不搬宽限期、不清标签/备注），
  写 `tombstone: { at, status }`，卡片渲染为灰色但仍参与筛选与编辑；
- 已在墓碑上的条目不重复探测；仓库重新出现在星标列表 ⇒ 交集分支清墓碑；
- 网络 / 403 / 身份不符 / 限流 ⇒ 本轮不动（不把不确定写成墓碑）。

全正文模式只要存在性（`collectStarredChecks(..., { existenceOnly: true })`，少一发 `/user/starred`）；
全 304 不查。（`classic` token 无 `repo` scope 时私有仓库 404 会落成墓碑 —— 有意的保守降级，见 2026-10-27 墓碑记录。）
全部核对结束后才提交本地变化；额度不足、限流或 401 整轮放弃；普通权限 403 / 网络失败保留该项，其他已确认项仍可提交。

> **改 GitHub 原生元素的尺寸时，选择器必须收窄到「那一个」**（4.13.0 真机教训）：头像规则原来写的是裸
> `.Layout-sidebar .avatar-user`，结果把侧栏里 Sponsors 区块的小头像一起撑大（13 个 35px → 120px，被迫竖排）。
> 现在用 `.avatar-user.width-full` + `a[href*="avatars"] img`（各只命中页主那一个）。
> **`persistent.css` 里的同族 transition 选择器要一起改**，否则过渡仍落在别人身上。
>
> **隐藏 GitHub 原生节点一律带 `!important`**（4.13.0 真机教训）：GitHub 的 utility 类（`d-block` / `d-flex`）
> 是带 `!important` 的，不带 important 的 inline `display:none` 会被它们压过 —— 表现为「标记与 inline style 都写对了，
> computed 仍是 `block`」。`dom.ts` 的 `hideNativeNode` 已统一 `setProperty('display','none','important')`。
>
> **4.13.0 未新增任何存储键**：他人 star 页的网格数据是**页面投影**（`src/domRepos.ts`），只存内存（`src/viewContext.ts`），
> 不落盘、不进导出包 —— 「只获取页面中已有的数据」这条约束的直接结果。

### 每账号标签隔离

存储键包含**归属账号**的 ID（**4.18.0 起 = token 账号**，取不到 token 身份才回退登录者，见 2026-10-06 归属账号记录），
同一浏览器下不同 GitHub 账号的标签 / 备注互不干扰；他人的 stars 页读到的也是**我自己的**标签/备注（4.12.0 起）。
**为什么是 token 账号**：屏幕上的列表来自 `GET /user/starred`，那是**带 token** 的请求 ⇒ 展示与归属必须同账号。

### 导入导出（4.7.0，**不新增存储键**）

导入导出只读写既有键（`stars_tags_<uid>` / `stars_notes_<uid>` / `stars_repo_cache`），因此没有新的 `STORAGE_KEYS` 条目。导出包是**一次性文件**，不落盘到 GM 存储。

```jsonc
{
  "kind": "github-star-manager-export",     // 协议身份，永不随脚本改名变动
  "schemaVersion": 1,                       // 字段增删才 +1
  "exportedAt": "2026-09-25T02:30:00.000Z", // ISO 8601 UTC（文件名给人看，此字段给程序看）
  "user": { "id": "12345" },               // 自声明归属；repoId 键不含命名空间，故导入侧必须显式校验
  "data": {
    "tags": { "<repoId>": ["tag"] },
    "notes": { "<repoId>": "文本" },         // 已剔除 trim 后为空的项；非空文本不 trim
    "repoNames": { "<repoId>": "owner/repo" },  // 4.17.0：最小标识（供导入后手动恢复），查不到就不写
    "repoCache": { "<repoId>": { "name": "..." } }, // 【旧形态，仅 4.7.0–4.16.x】只含有标签或有备注的仓库
    // 4.23.0：**只在非空时出现**的两段载荷（旧包形状不变）
    "tombstones": { "<repoId>": { "name": "owner/gone", "desc": "...", "lang": "Rust",
                                  "stars": 42, "forks": 7, "updatedAt": "...", "starredAt": "...",
                                  "private": false, "fork": true, "isTemplate": false, "mirror": false,
                                  "at": 1708000000000, "status": 404 } },
    "grace": { "<repoId>": { "name": "owner/repo", "tags": ["tag"], "note": "文本",
                             "unstarredAt": 1708000000000 } }
  }
}
```

> **4.17.0 起**：导出包**不再含 `repoCache`**（上面那行只为说明 4.7.0–4.16.x 的形状），改为随带最小的
> **`repoNames`**（每个仓库的 `owner/repo`）—— 描述性元数据（语言/star 数/描述）由同步承载，
> 4.19.0 起 `owner/repo` 是名称提示，数字 ID 可在恢复时独立解析（2026-10-06 ID 寻址记录）。
> 导入路径**不往整表缓存写任何条目**，**唯一例外**是 4.23.0 的 `data.tombstones`（见下）；旧包（仍带
> `repoCache`、`schemaVersion` 仍为 1）照常导入，该字段**只校验、不写入**。详见 `notes/2026-09-25-export-import.md` 的「4.17.0 修订」段。

> **4.23.0 的两段例外（2026-10-27 导出包记录）**：`data.tombstones` 与 `data.grace` 承载的是**网格上已经看不到的那些仓库**
> —— 墓碑（卡片还在但灰，元数据只有本地缓存有，同步**不会**重建它，因为它的定义就是「不在远端星标列表里」）
> 与宽限期条目（卡片已消失，标签/备注已被搬进 `stars_pending_delete_*`、活区为空）。不带就是永久丢失。
> 两段都**只在非空时写入**，`schemaVersion` 仍是 1（新增可选字段，旧包/旧解析器不受影响）。
> 导入分派（先墓碑、后宽限期、最后标签/备注主循环）：
> ① 墓碑：本地缓存**已有**该仓库 ⇒ 跳过（本地权威，可能已 re-star）；没有 ⇒ 建条目 + `tombstone`，
> 随后的主循环因条目已在缓存里而把其标签/备注写进**活区**，灰卡完整复现；
> ② 宽限期：本地已 star（缓存在）⇒ 标签/备注**直接写活区**；否则按包里的**原始 `unstarredAt`** 重建条目
> （`restorePendingFromExport`，剩余时间不重算），**已超时就丢弃**（不建、不续命）；
> ③ 同一 repoId 同时出现在宽限期段与 tags/notes 段时以**宽限期段为准**（主循环跳过它）。

**不含**：`github_pat`（敏感）、`stars_full_sync_meta`（ETag 基线与 token 身份 + 远端瞬时状态绑定，跨设备导入会让「全 304 = 无变化」误判为「缓存即现值」）、
`stars_pending_delete_<归属id>` **这个键本身**（4.23.0 起其内容以 `data.grace` 的形式随包走，但仍是**一次性搬运**，不在目标机保留同一份键）。
合并语义与拒绝路径见 `notes/2026-09-25-export-import.md`。

**4.27.0导入事务化**：`applyImportPackage` 先在内存规划出 tags/notes/pending/cache 四张最终 map，再**每键只写一次**（pending → tags → notes → cache）；写前落 `stars_import_state` 标记（成功清空；失败保留，下次 Stars 页 setup 消费并提示重导；当前归属为空时不消费别人的 marker）。墓碑段检查本地 pending（数字键或可确认名称键），有则跳过墓碑；导入互斥（`importBusy`）；无缓存预同步若已有同步在跑会先等它结束（`isSyncRunning`/`waitForCurrentSync`）；**确认时捕获 `pkg.user.id` 与 token，预同步/写入都用它们**（换 token 后仍为发起账号）；写归属取 `pkg.user.id`；`GM_download` 接 `onerror`；导出整体 try/catch。`data.grace` 仍只导出未过期条目（4.23.0 规则）。

**导入默认不自动同步**（4.9.0，`notes/2026-10-01-import-no-auto-sync.md`，修正 `0001` 原段落）：导入是数据搬运，落盘即完成，是否拉远端由用户自己决定（标题行 Sync / TM 菜单）。收尾只做「Stars 页且网格已存在时重绘」。

**4.17.0 的两处收窄**（2026-10-01 导入不自动同步记录 已追加修订段）：① **唯一例外** —— 本机还没有整表缓存（`hasApiData()` 为假）时，导入**前**先自动同步一次（同步失败不阻断导入）；② 分派改为了旧的「导入后等同步判外部取关」：导入时**本地整表缓存里没有**的仓库，其标签/备注**直接进 24h 宽限期**（`addPendingFromImport`，见 `### 待删除区宽限期`），不再走「外部取关」管线，也不再留在活区。下一次成功同步发现「远端已 star」时由 `fullSync` 分支 B 自动移出宽限期并补元数据。

导入导出**不新增 `@grant`**（`GM_download` 除外，4.7.0 新增）：导出**只用 `GM_download`（Blob 直传），刻意不做原生 `<a download>` 兜底**——原生下载能绕过 TM 的扩展名白名单，等于架空用户的安全设置。TM 侧需开启下载功能且扩展名在白名单，否则**不抛错、只走 `onerror` 回 `not_whitelisted`**（`gmDownloadFile` 观测不到，见 §6）。

导入是**大窗**（4.8.1）：TM 菜单点击 → 全屏遮罩 + 中央拖放大窗（样式全内联，不依赖 Stars 视图的样式表，任意页可用；点遮罩空白 / Esc / × 关闭，**无超时**——用户可能正忙着找文件）→ 窗内**真实点击**「选择文件」（页面级 transient user activation → 唤起 `<input type="file">`）或**拖拽** JSON 进窗（drop 事件不需要 activation，`DataTransfer` 直接给 `File`）→ `FileReader` 读取。拖入时整窗高亮（边框/背景变色 + 提示文案切换「松手开始导入」）。

**不能**在 TM 菜单回调里直接 `input.click()`：扩展 UI 的手势无法转发给页面（TM 维护者 derjanb 原话，[tampermonkey#1827](https://github.com/Tampermonkey/tampermonkey/issues/1827)，NOT_PLANNED），Chrome **静默拒绝**（实测连控制台都无报错）——4.7.0 的实现即因此从未工作过。

**为什么控制台能弹、脚本不能**（用户问过，已实测）：DevTools 控制台手动回车执行时，DevTools 走的是 CDP `Runtime.evaluate` 并**自带 `userGesture:true`**，于是浏览器把这次求值当作「用户手势」；普通页面脚本/userscript 注入的求值是 `userGesture:false`，页面内 `navigator.userActivation.isActive` 为 `false`。实测对照（新标签页、瞬时激活已过期、`Page.setInterceptFileChooserDialog` 拦截避免真弹）：同一个 `input.showPicker()` 调用，`userGesture:false` → `NotAllowedError: HTMLInputElement::showPicker() requires a user gesture`；`userGesture:true` → 成功打开（被拦截）。**结论：能让选择器打开的从来不是「控制台」这个界面，而是 DevTools 附带的 userGesture 标志；页面脚本无从获得该标志。**

已实测排除的旁路：合成事件（isTrusted=false）、label 原生转发（两种关联方式）、`requestIdleCallback` 延迟、prompt 蹭激活（`prompt/confirm/alert` 不在 activation-gated 名单所以能弹，但不赠送激活态）、`window.open`（自身 gated 且消耗激活）、`GM_openInTab`（新页无激活态、@match 外脚本不跑）、`showOpenFilePicker`（github.com 下 API 未暴露）。弹文件选择器的唯一通行证 = **页面上下文内的真实用户输入**（点击/键盘/拖拽）。

### 详情页（4.9.0：只清扫，不监听）

仓库详情页分支只做**一件事**：`reconcilePending()` + `cleanupExpiredUnstarred()`（只做重复安全清理/收敛）后提前返回；完整删除只在成功且内容有变化的同步后。4.9.0 删除了 `watchRepoStarState()` 与旧版 `form[action$="/unstar"]` 监听：**星状态真相只由整表同步判定，与用户从哪个页面点的无关**，详情页也不再触碰 GitHub 拥有的 star 按钮 DOM。详情页仍会显示同步简报（TM 菜单手动同步时）。

4.8.0 删除了「详情页提取元数据写缓存」（原 extract.ts）：它写的字段（name/desc/stars/forks）API 全覆盖，而它独有的时间字段是脏数据源——DOM 第一个 `<relative-time>` 与 API 语义不一致（曾互相覆写 `updatedAt`），缓存的相对时间文本（`updated`）永不刷新。**详情页访问不再提前刷新缓存**，元数据一律等同步。

### `updatedAt` 语义 = `pushed_at`（4.8.0 修正）

「Recently active」排序键 `updatedAt` 现取 REST `pushed_at`（最后 push 到任一分支），此前误用 `updated_at`（仓库对象元数据变更，改描述/被标星都会动它，与代码活跃度无关）。依据：GitHub 官方 OpenAPI `sort-starred` 参数原文「`updated` means when the repository was last pushed to」（渲染页丢失该句）；考证记录见 `notes/2026-09-25-updated-vs-pushed-at.md`。

卡片右下角的 `Updated X ago` 不再落盘（`updated` 字段已删），渲染时由 `formatRelative(updatedAt)` 现算——相对时间随渲染刷新，且不再有「2 条缺文本」的空窗。

`updatedAt` 的存量换血路径 = **无条件整表**，其触发条件（`baselineOk` 为假）有**三条**，不要只记住其中一条：① 没有 `lastFullSyncAt`；② `lastFullSyncAt` 超过 `FULL_SYNC_TTL_MS`（48h）；③ 逐页 `etags` 基线缺失/含空值。4.16.0 删掉了原来的两个「升级回补阀门」（`DATA_REV` 代次阀门与 `typeFlagsComplete` 标志阀门）与 `loadRepoCache()` 的读取即清洗 —— 阀门按 2026-10-04 迁移代码清理记录的判据删除（决定性依据是「开发阶段 / 无已有用户」这一前提；**单靠 48h TTL 并不足以证明它不可达**，48h 内由 ≤4.7.x 写入的缓存确实会命中它），后者是纯遗留（顺带修掉一处**误删合法数据**：其字符类不含 `*`，会剔掉 linguist 的 `F*` / `Pro*C`）。**`loadRepoCache()` 现在是纯读，读路径不写存储。** 详见 2026-10-04 迁移代码清理记录。

### 同步与进页自动探测

`fullSync.ts`：`GET /user/starred?per_page=100&page=N&sort=created&direction=desc` + `Accept: application/vnd.github.star+json`（带 `starred_at`）。

**单遍扫描 `scanStarred()`**：

- 有基线（≤ 48h TTL、逐页 etags 完整）→ 波次条件扫 `1..N+1`。**不早停**（200 的 body 要收割）；尾页带 `tailEtag` 条件探增长（304 = 越界仍空免额度、不算内容不算变化；200 空 = 刷新；200 有货 = 尾页转正为内容页、清空 tailEtag；304 沿用旧值绝不回读）。
- 全 304 → 免额度早退。
- 200 页 `parseItem` 收正文；**304 页用本地切片组装**（`buildLocalSlices`：缓存按 `starred_at` 降序每 100 切页 —— 304 = 内容与上次同步逐字节一致 = 缓存即现值）。
- 无基线 / 超 TTL / 阀门失守（缓存缺 `starred_at`、切片盖不住、正文×切片重叠 <50%、尾页满页疑增长超一页）→ `pullAllUnconditional`（Link 头预知总页 + 波次拉全，兜底后 tailEtag 清空待首探）。

**整表 diff 三向**：新增/恢复 → `saveRepoData` / `markRepoStarred`；远端无本地有 → **先探测仓库本身**（4.22.0）：
可达 ⇒ `applyExternalUnstar`（24h 宽限期）；404/410/451 ⇒ `markRepoTombstone`（条目留在缓存、卡片变灰）；
其余状态 ⇒ 本轮不动；交集 → 回填 `starredAt` + 元数据刷新 + **存在墓碑则清墓碑**（只对正文页条目做元数据刷新，
切片条目 304 证明未变则不写不数；`updated` 展示文本保留旧值）。

**完整性红线**：任何不完整信号（分页中断、解析失败、超 200 页上限、速率余量 <10）都抛错、catch 不改任何数据 —— 半张表会把未拉到的页全判 unstar。**4.27.0 起**：网络/核对阶段的失败仍不写；提交阶段的本地写失败会抛错（可能已落盘前几条）—— catch 文案不再声称“未改动任何数据”，下一轮同步收敛。meta 紧贴 cache 写入（先于通知/重绘）；`buildLocalSlices` 排除墓碑（否则 hybrid 304 会误清墓碑）。

**波次并发**：`runWaves()` —— `WAVE_CONCURRENCY = 6`（官方容忍区间上限，基线 N 页 + 尾页恰好一波到齐）、发波间隔 ≥ `WAVE_GAP_MS = 1000ms`。任一任务失败 → `AbortController` 中止在途 + 停波，`pickRealError()` 滤掉主动 abort 的 AbortError。

**条件请求**：所有 fetch 带 `cache: 'no-store'`（GitHub API 回 `Cache-Control: public, max-age=60`，浏览器缓存会直接回 200 或把本地 304 合并成 200 返回 JS，导致误判「有变化」）。`normEtag()` 剥 `W/` 前缀统一规范形（弱比较等价，实测 304）。正确带 Authorization 的 304 不计主限流。

**触发入口**（四处，都只是「触发」）：TM 菜单「🔄 立即全量同步」、标题行 Sync 按钮、Token 保存后的自动同步、进页
`scheduleProbeSync()`（冷却 60s + 有 PAT → `runFullSync('auto')`）。
**4.12.0：他人 star 页上只有前三处可用** —— 只读模式不调用 `scheduleProbeSync()`（旧文档的第四处进页自动同步被禁）；
前三处照常执行且**不拦截**（用户要求：只动自己的账号；实测菜单入口在他人页仍发 2 次 API 请求）。
**4.10.0 起反馈不再各写一套**：`runFullSync` 只推进 `fullSync.ts` 内的同步状态并广播（`SyncState` +
`subscribeSyncState`），头部 Sync 按钮是该状态的**唯一视图** —— 任何入口触发的同步都让按钮内的 octicon
旋转（文字与按钮几何恒定不变）。旧的「整按钮文字透明 + `::before` 伪元素转圈」（`.gsm-pager-loading`）
已删除。规则：**入口多处、状态一处、视图一处**。

**`hasApiData()`** = `stars_full_sync_meta` 有 `lastFullSyncAt` 且 `count > 0`（= 至少完整整表过一次），决定「缓存网格」还是「原生页 + 配置横幅」。**它不检查当前是否配置了 token**——token 被撤销/清除后缓存网格照常渲染，且 4.9.0 起仍能经浏览器会话写星标；同步与写各自失败时报错。

### 写路径（4.9.0：两条通道，静默分派）

`starWrites.setStarState(patOrEmpty, {repoId, fullName?}, wantStar)` 是**唯一**的写入口，结果归一为
`{ok:true, via, target:{repoId, fullName}}` 或 `{ok:false, reason, status, detail?}`。ID 优先，名称仅作提示；
无 ID 可经名称取得身份。目标解析规则见 2026-10-06 ID 寻址记录，通道仍由它**静默分派**（2026-10-01 写路径记录）：

| 条件 | 通道 | 成功判据 |
|---|---|---|
| token 是 classic PAT（`ghp_`）或 OAuth（`gho_`） | REST `PUT`/`DELETE /user/starred/{o}/{r}`，`Bearer` | `204`（`304` 一并当成功） |
| 无上述 token，**或** REST 返回权限 403，且 `hasWebSession()` | 网页端点 `POST /{o}/{r}/star`（`/unstar`），Cookie 会话 | HTTP 成功（通常 `200`）；原生两种表单并存，不作为方向复核 |

通常每次操作 1 个写请求；REST 权限失败后回落网页会有 2 个，均经过真实写起点的 1000ms 间隔门。
元数据解析通常另有 1 次 GET，ID 404 后名称核验可能再多一次。4.9.0 实测修正了原「422 → 取仓库页表单 token 重发」的回退
（仓库页原始 HTML **0 个 `<form>`**，详见 `notes/2026-10-01-write-paths.md` 与 `notes/2026-10-01-web-star-endpoints.md` 附录 A），
故降级只剩两段：**页面有该仓库表单 → 用它的真实 token；否则只带 VF 头**；都失败就报错。

网页端点的关键事实（实测见 `notes/2026-10-01-web-star-endpoints.md` §3.5）：

- 凭据 = Cookie 会话（`credentials:'same-origin'`）+ `GitHub-Verified-Fetch: true`；**不发** `X-Fetch-Nonce`、**不发** `X-GitHub-Client-Version`。
- `authenticity_token` 是 **per-form** 且与 action+method 绑定（stars 页实测 60 表单 60 唯一值）→ **离页仓库不先取 token**，只带 VF 头（实测足以通过）；请求体仍是 multipart 且带 `authenticity_token` + `context`，与实测组 B 同形。
- **没有 422 回退**（4.9.0 实测后删除）：原设计是「422 → `GET /{o}/{r}` → `DOMParser` 取表单 token → 重发」，但实测该页原始 HTML（HTTP 200 / 339 KB）**一个 `<form>` 都没有**（纯客户端渲染）⇒ 回退必然拿不到 token。per-form token 只存在于**原生 stars 列表页的服务端渲染**（实测 64 表单），且只覆盖当页仓库 —— 恢复场景的仓库按定义不在列表里，故不再保留任何 fetch 式回退。
- **422 的响应体是 HTML**（即便带 `Accept: application/json`）→ 一律 `resp.text()` 后再 `try { JSON.parse }`。
- **不用** `{"count":"N"}`：那是仓库 star 总数的事后快照（实测 278→277→278），不是本次动作的增量。
- 会话检测是**双重判据**：`body.logged-in` **且** `meta[name="user-login"]` 的 content **非空串**（只看 meta 是否存在是错的）；`form[action$="/unstar"]` 不能当登录判据。
- `form[action="..."]` 必须**精确**匹配：`action$="/star"` 会被 `/unstar` 命中。

失败原因 → 用户文案见 `writeFailureMessage()`（结果导向，**不暴露通道**）。`requires-classic` 专门给「fine-grained token + 无登录会话」——不能笼统说「没配 token」。

### 全局串行变异队列（4.9.0）

`mutationQueue.ts`：卡片星按钮与恢复**共用同一个队列**（官方 best-practices 的 serial/queue + 「每个请求间至少 1 秒」两条要求；Octokit plugin-throttling 对写请求默认即 `{maxConcurrent:1, minTime:1000}`）。

- 间隔按**开始时刻**算（`MUTATION_GAP_MS = 1000`），首条不等待。
- `enqueueMutation()` 返回句柄：`cancelQueued()` 只对**排队中**（尚未发出）的条目生效；`done` 兑现结果，被撤销兑现 `null`。
- 卡片语义：点击 → **乐观翻转** → 入队；**排队中再点 = 撤销**（回滚外观，请求不发出）；执行中点击忽略。
- 卡片在途操作用 `inflight: {handle, target}` 记录，且 `.then` 里**必须做身份校验**（`inflight.handle === handle`）——否则「撤销 → 重新点击」会让旧条目的回调清掉**新操作**的护栏，同一仓库被重复入队。

### REST 限流实测（4.9.0 阶段 A，**已于 2026-10-01 执行**）

> 判定：：`used` 每请求 +1、primary 按**请求数**计 —— 官方文档那张「5 点/次」表**不作用于 primary**；
> 仓库自有的写入成本 = **1 点/请求**。1s 间隔（60 写/分钟）距文档化的 900 点/分钟有 15× 余量。
> **结论不据此改动 1000ms 默认值**（实测规模不足以修正官方 best-practices；1s 同时满足「串行」与「≥1s」两条独立要求）。
> 证据：`notes/2026-10-01-ratelimit-measurement.md` 与同目录 `.jsonl`（逐次 `x-ratelimit-*` 原始记录）。
> L2（二级限流）按协议**有意未跑**，理由见该文 §5。两条写通道的可观测性不对称：API 侧完全可观测、
> 网页端点**零限流响应头**。

队列的 1000ms 间隔来自官方 best-practices 与 Octokit 默认值（两个独立来源一致）；上表的实测只是**验证**它有余量，不是它的依据。`scripts/ratelimit-probe.cjs` 是当时用的最小风险探针（复跑须显式 `--run`），用来回答
「`PUT/DELETE /user/starred` 会不会触发二级限流、primary 记账是 1 还是 5」：

- **默认 `--dry-run`：零网络请求**，只打印计划、硬约束与判定矩阵；真发请求必须显式 `--run`。
- 硬约束（协议 §4.7，CLI 无法抬高）：变异请求 ≤60 次、只对**自有**仓库（owner.id == token 账号 id，否则拒绝运行）、
  凭证必须是 classic/OAuth（`x-oauth-scopes` 缺失即拒绝）、严格串行无并发、净状态不变（S0 → S0，结束时校验）、
  任一次 403/429 立即整轮停止并按 60→120→240s 指数退避（≤3 次）、不做并发探测。
- 判定不以 `x-ratelimit-*` 为准：二级限流的**唯一**可靠信号是响应体含 `secondary rate limit`
  （三个独立实测样本在被 403 时 `x-ratelimit-remaining` 分别为 21 / 22–27 / 4840，且 `retry-after` 可能缺失）。
- 结论产出到 `notes/2026-10-01-ratelimit-measurement.md`。**执行前置**：自有仓库 + classic PAT（scope `repo`）+
  能关闭本脚本的自动同步 + 出口非共享/VPN；任一不满足就跳过、不阻塞实现。

### 恢复与变化简报（4.9.0）

`restore.ts`（编排）+ `ui/restoreMenu.ts`（窗口）+ `fullSync.ts` 收尾。

- **恢复 = 真实远端写请求**：`restoreOne()` 走队列 → `setStarState(..., true)` → 成功才 `markRepoStarred()`（复原标签/备注）+ `syncCardAfterStarChange()`。**禁止只做本地回滚**（那会制造「本地有星、远端无星」，下一轮同步又判成外部取关）。
- `restoreMany()` **逐条 await**（严格串行）、执行中**可取消**（只停后续，已发出的不回滚）、**不自动重试**、无数量阈值；限流或凭证失效停止后续。
- TM 菜单「♻️ 取消/异常的 Star 仓库」（4.22.0 起两区）：已取消区 = 可勾选 + 一键「恢复选中」+ **每行一个 ☆ 恢复 按钮**；`confirm` 显示条数与预估耗时（≥1s/条）。异常区 = 墓碑行（`listTombstones()`），单条「检查」/「删除」或勾选后「检查选中」/「删除选中」（「全选」+「删除选中」等价于全部删除；删除连带标签与备注，不可撤销）。**「检查」与「删除」并立、共用同一勾选集**（4.26.0）：`tombstoneCheck.checkTombstones()` 逐条经全局变异队列调 `setStarState(wantStar=true)`（ID 优先解析，4.19.0 ID 优先寻址）；**加星成功才** `clearRepoTombstone(repoId, 当前全名)` 并移出行、`applyFilters({keepPage:true})`；404/410/451 或写入失败保持异常；网络/401/403/429/5xx 不改数据；401/限流/无凭证停住后续，批量先 `confirm`（显示条数与预估耗时）。**取消立即生效**：`checkTombstones` 接受 `AbortSignal`，`取消检查` 只 `abort()`，`checkTombstone` 立刻 resolve `cancelled`（不等待在途条目；队列中未发出的 `cancelQueued()`，已发出的结果丢弃、不再写回本地），`checkTombstones` 立即返回已获取结果。**检查批次运行中允许关闭**（`关闭`/×/Esc/遮罩统一走 `requestClose()`）：`closeDialog()` abort 所有进行中的检查并立即移除窗口，不显示 status、不弹 alert（已完成恢复的本地状态仍 `applyFilters`）；恢复批次仍禁用关闭。**检查不是只读**：它会把恢复可达的仓库重新加星（用户要求：未删除 = 用户仍想 star；GitHub 在仓库不可访问时去掉的 star 必须补回）；`beforeWrite` 再确认墓碑仍在（用户排队期间删除则放弃写入）。**两区每行的仓库名都是直链**（4.25.0，issue #6）：`owner/repo` ⇒ `https://github.com/<owner>/<repo>` + `target="_blank" rel="noopener noreferrer"`（同页跳转会卸载窗口并打断正在跑的批量恢复），解析不出 ⇒ 纯文本、不猜地址；实现只有 `repoNameEl()` 一份。**只有高亮文字可点**：外层 `<span>` 是吃满剩余宽度的 flex 项（行对齐不变），`<a>` 在它里面按内联元素只包住文字 —— 给 `<a>` 加 `flex:1` 会让链接盒子撑开，名字右侧空白也跳转。窗口打开不因直链发任何请求（名称取自本地缓存/备份，不做 ID 重解析）；只有点「检查」才发 API 请求。
- **变化简报**（`emitSyncReport`）：任何 `runFullSync` 路径收尾都弹；规则只有「取消 star / 新增 / 恢复」，**元数据刷新只进控制台**；无变化也弹「无变化（共 N 个 star）」（304 免额度早退路径同样弹）；**不判重**；每条外部取关**各弹一条带「恢复」按钮的通知**。
- **通知栈**（`ui/notifications.ts`）：常挂 `document.body`（**不是** header 子节点），锚在**全局头部下方**（`div.header-wrapper.js-header-wrapper` 底边 + 8px，滚动/改窗口时 rAF 重算，头部滚出视口后回落视口顶部 8px）、新条目从底部追加、无条数上限、3s 自动消失、**悬停整个区域暂停计时**、带动作按钮的条目成功后原地划掉并重置 3s。**观感 = GitHub 自己的 `.flash`**（内联消息族）：`bgColor-*-muted` 浅色底 + `borderColor-*-muted` 1px 真描边 + 16px 细线 octicon 着 `fgColor-*`；**4.19.3 起这些颜色不再由本文件写死**，而在 `buildItem()` 里经 `resolveUiTheme()` 现场取（`theme.notice[kind]` + `theme.restingShadow` + `theme.btnShadow` + `theme.radiusMedium`），`KIND_ICON` 只留图标 path。尺度对齐本脚本既有 UI（`--borderRadius-medium`、`--shadow-resting-small`、`12px 16px` 内边距、按钮 14px / `6px 14px`）。**不要**用 Primer `Toast` 的 48px 满饱和图标条 + 三层悬浮投影（浮动 toast 族，与卡片/横幅语言不同族）。样式全内联（可出现在任意 github.com 页面，不依赖 Stars 视图注入的样式表）。**4.10.0 起容器入口带视口门**：`ensureContainer()` 在窄视口返回 `null`，`pushNotice` 交回**空句柄**并留一条 console —— 否则窄视口下从 TM 菜单触发一次同步就会把整座栈懒重建出来（与「窄视口完全惰性」冲突）。
- **失败一律 `alert` 一行文字**（2026-10-01 变化简报与恢复记录）：写失败、单条恢复失败、批量恢复的失败汇总都走 `alert`——3s 的通知承载不了「唯一可能造成数据丢失的事件」的反馈。
- **重绘由 4.20.0 的编辑挂起门统管**（4.20.0，改为原「立即重绘、不问是否刷新」）：有增删差异或可见元数据更新就调 `applyFilters({keepPage:true})`，手动与自动来源一视同仁 —— 但**是否真的立刻重绘由 `applyFilters` 开头那道门决定**：页面上存在未提交的编辑会话（`inlineEdit.hasInlineEditor()`）⇒ 整条筛选漏斗挂起（连常驻控件都不刷，避免半应用态），编辑结束（捕获相位 `blur` / `keyup` / 指针松开）后 `setTimeout(0)` 补跑一次。**不要**在调用方自己判「是否在编辑」：判据只在那一道门里，两处判据不一致就是 4.13.0 那类缺陷。挂起态由 `viewTeardown` 与 `exitOtherStarsView` 撤除（`cancelDeferredApply()`），否则迟到的补跑会往已还原的原生页面写控件。详见 2026-10-22 编辑挂起记录。

### 内联编辑器的提交时机（4.20.1）

`blur` 在节点被摘除**之前**派发（实测那一刻 `isConnected` 仍为 `true`），所以「节点还在就直接提交」会把**脚本自己发起的重绘**误认成用户失焦。三个渲染器清空容器时把自己包进 `inlineEdit.suppressInlineCommit()`（`ui/notes.ts`、`ui/tagFilter.ts`、`readonly.ts`），段内产生的 `blur` 一律不算提交；两个编辑器另有 `finished` 一次性闸，同一次编辑只写一次盘。**新增任何会清空编辑容器的渲染路径，都必须同样包起来**，否则症状是：草稿被写回活区（外部取关后活区该为空），且 `renderNotes()` 会把「点击进编辑」的监听重新绑上 —— 只读卡片又能点开编辑框。与之相反，`commitInlineEditors()`（销毁路径）**不做**抑制：那里要的就是提交。

### 内联编辑器的收尾必须避开「按下到松开」这一段（4.21.0）

编辑中直接点另一处，那一击曾经**完全无效**（效果等同点空白）。原因不在事件监听，而在**浏览器怎么算 `click` 的目标**：`click` 派发到「mousedown 与 mouseup 目标的最近公共祖先」。`commit()` 原先在 `blur` 里**同步**重画（`renderTags` / `renderNotes` / `applyFilters` → `renderBrowsePage` → `replaceChildren`），mousedown 的那个节点在鼠标松开前就离场 ⇒ 公共祖先为空 ⇒ Chrome **连 click 都不派发**（夹具日志里一条 click 都没有）。备注编辑框还有第二重：它 `min-height:40px`，退出编辑态时卡片高度缩回（实测 208→183），mouseup 落在别的元素上，click 被重定向到共同祖先。点上方筛选栏之所以正常，正是因为那一排在 `.stars-grid-container` **之外**，换网格时它本体不动。

规则（`inlineEdit.finishInlineEdit()`，判据 `isPressInFlight()` 只有一份实现）：

- **落盘同步**（`saveTags` / `saveNote` 仍在 blur 里）—— 这一下点击可能立刻导航走；
- **改 DOM 的收尾排到 `pointerup` 之后的一拍**（那时 click 已派发完），没有按住指针时（Tab 失焦、脚本自己 `blur()`）立即执行，与 4.20.1 同义；
- 收尾里先查容器 `isConnected`（视图可能已被拆掉），跑完发 `onInlineEditSettled` —— 挂起重绘可能正等「没有编辑器」，而此刻不会再有 blur/keyup；
- 按压跟踪由**编辑框创建时**才 `armPressTracking()`（窄视口：窄视口一行都不碰），两个回滚点（`viewTeardown`、`exitOtherStarsView`）调 `disarmPressTracking()`；
- 已知代价：按住不放期间编辑框仍在屏上（无光标），松手后一拍才收尾；备注编辑态比文本态高 20px 左右这一「跳一下」仍在（进入编辑态发生在 click 之后，不再抢点击）。

**新增第三种卡片内联编辑器**（新增第三种内联编辑器同理）：打开时 `armPressTracking()`、收尾走 `finishInlineEdit()`，否则它会把用户的下一击吃掉。

### 全缓存搜索与筛选联动

搜索与筛选统一走 `queryRepos()` 单管线：关键词按空白拆词，每词必须命中 作者 / 仓库名 / 描述 / 标签 / 备注 之一（**语言不参与全文匹配**，避免 `ASC` 命中 `javascript`）；约束叠加 = type（多选 OR）∩ lang（多选 OR，大小写不敏感；`LANG_NONE='(none)'` = 无语言）∩ tags（多选 AND）∩ 关键词（AND）。命中词以 `<mark class="gsm-search-hit">` 高亮（四字段、大小写不敏感、只包文本节点、跳过输入控件）。

结果统一**本地分页**（browse 与筛选态都走 `renderBrowsePage`，30/页）。自建 Sort 菜单四项：Recently starred / Recently active / Most stars / Most Forks（末项为本地扩展）。排序规则（`sortResults()`）：4 键 × asc/desc，**缺失值恒沉底不随方向翻转**，平局按仓库名决胜；`created` 按 `starredAt`（未回填沉底）；默认 `sort='created'` + `direction='desc'` = 原生默认。方向与 Sort 合并为 split button（方向态只由 ↑/↓ icon 表达）。

**分页与跳页（4.10.0）**：顶/底两份 `gsm-local-pager` 结构相同（顶份是底份的 `cloneNode(true)`，额外带 `gsm-top-pager` 类），内容为
`Previous | <button.gsm-page-info>N / M</button> | Next`。点击页码指示器 → **同一单元格内原位换成输入框**
（`type=text` + `inputmode=numeric`，不用 `type=number`：避免 `spinbutton` 语义与方向键意外改值）→
`Enter` 提交 / `Escape` 取消 / 失焦提交。全部交互由 `pagination.ts` 的 window-capture **委托**承担，
因为克隆件**不会**复制挂在节点上的监听。跳页与 `Previous`/`Next` 共用唯一提交规则
`navigateToLocalPage()`（数字守卫 + 夹取到 `[1,totalPages]` + 同页早退），
非法输入静默退回、不弹提示；远端 `?page=N` 越界在 GitHub 侧是**静默返回空结果**（不报 404），
所以越界只能由本地兜住。守卫只否 `NaN`：超长数字串被 `parseInt` 折成 `±Infinity` 属**越界**，
应夹取到边界；字符串路径允许前导负号（`-1` 也是越界 → 第 1 页），其余（`abc`/空/`1e3`/`2.9`）一律退回。
`updateLocalPagers()` **不需要**为输入态加跳过门：进入编辑态是把页码按钮 `replaceWith` 成 input，那份
`.gsm-page-info` 查不到、文字写入天然是空操作，而 prev/next 的禁用态**必须**照常更新（曾整份跳过 →
编辑期间发生渲染就会与真实页码脱节）。

**失焦提交不能同步执行**（4.10.0 发布前独立审查抓到的 P0）：`renderBrowsePage` 会 `remove()` 底部那份
分页器再 `appendChild` 插回，而「摘掉含焦点的子树」本身就触发 `blur` —— 若在那一刻同步提交，就会在渲染
过程**内部**嵌套再调一次 `renderBrowsePage`，外层接着用自己早算好的 `start` 覆盖网格 ⇒ 页码文字与网格
内容各说各话（触发路径与用户无关：进页自动同步 / 同步后重渲染 / 导入后的 `applyFilters`）。所以 `blur`
处理**延到一拍之后**（`queueMicrotask`）再判 `input.isConnected`：仍在文档里 = 真失焦 → 提交；已被摘掉
= 外层渲染接管 → 静默作废。`finish()` 在同拍内先还原单元格、按**当前**页码重写文字，再
`cell.focus({ preventScroll: true })` 把焦点还给按钮（顶部那份不经 remove/插回，焦点能存活）。

**注意这和 4.20.0 的编辑挂起是两件事**：分页器的页码输入框**不在**「编辑会话」判据里（`src/inlineEdit.ts` 只认卡片内的两种编辑器），
所以它开着时重绘照常发生 —— 靠的就是上面这套「摘掉即作废」的自愈逻辑。把分页输入框也算进挂起会反过来破坏它
（挂起 = 不重绘 = 页码永远兑现不了），这是有意为之的排除项。

初始值由 `initFiltersFromUrl()` 从 URL 参数对齐（**URL 只读不写**）：`language` / `type` 支持逗号分隔多值，`none`/`(none)` = 无语言，非法值丢弃，大小写归一（哨兵合并先于去重）。

### 退出筛选（Clear filter 本地化）

清 tags/langs/types/search、**保留 sort/direction** → 本地渲染第 1 页 + `history.pushState('?tab=stars')` 干净地址栏（不再整页导航）。原生 Language/Sort 常驻隐藏、本地控件常驻。

### Hide Lists 开关

TM 菜单「🙈 隐藏 Lists 区块（开/关）」控制 Stars 页 Lists 原生区块可见性，持久键 `stars_hide_lists`（默认 `true` = 隐藏）。

可见性由**两条腿**共同控制，切换时都要动（`ui/hideListsMenu.ts` 的 `onToggle`）：

1. **CSS 门控类**：`base.css` 第 4 节全部 Lists 隐藏规则（含 CSS-only `:has()` 兜底）都带 `html.gsm-hide-lists` 前缀；`document-start` 同步 `applyHideListsGate()`（GM 缺席时走 localStorage 镜像兜底），开关关闭时连「JS 首跑前一瞬」都不会闪隐。
2. **JS 标记**：`hideListsSection()` 内部首行读开关 —— 关闭时不打标记并清残留（`clearListsHiddenMarks()`），turbo 重渲染的既有调用点零改动。

配置面板落位按开关分流（`index.ts` 的 `placeSetupBanner`）：

- 开（默认）→ **插到 Lists 槽位节点之前** `slotTarget.before(bar)`（插入并存；blankslate / `#profile-lists-container` 节点保留不销毁 —— 隐藏本就由 `hideListsSection` 标记 + 门控 CSS 负责，节点留着才能让关态撤门控后原样复活）。
- 关 → `host.prepend` 挂网格列顶（不占 Lists 位置）。

**开关切换 invariant**：Lists 可见性只能经 `applyHideListsGate()`（CSS 腿）+ `hideListsSection()`（JS 腿）改变，不得直改 `html` 类或标记类；切换后必须刷新 TM 菜单标签（优先 `GM_registerMenuCommand(..., { id })` 原地更新，id 不可得时回退 unregister + 重新注册）；已存在的配置面板经 `setHideListsRepositionHandler` 回调重挂到新落位。

## 7. 状态管理约定

所有跨模块可变状态集中在 `src/state.ts` 的 `filterState`：

```ts
filterState.tags          // 已选标签（多选 AND，需全部命中）
filterState.langs         // 已选语言（多选 OR；大小写不敏感；[] = 全部；可含 LANG_NONE）
filterState.types         // 已选 Type（多选 OR；[] = All）
filterState.sort          // 'created' | 'updated' | 'stars' | 'forks'（默认 'created'）
filterState.direction     // 'desc' | 'asc'（默认 'desc'；缺失值恒沉底不随方向翻转）
filterState.searchQuery   // 当前搜索词，'' = 无搜索
filterState.page          // 本地浏览页码（1-based）
filterState.totalPages    // ceil(count / NATIVE_PAGE_SIZE)
```

是否处于筛选态用 `hasActiveFilter()` 派生（tags/langs/types/search 任一激活）；sort/direction 属浏览状态，不算筛选、不进信息条。

**重绘页码不变式**（判据写在调用点，不由 `renderBrowsePage` 猜）：哪种重绘要不要保页码，取决于**成员集合可能变了没有**，而不是「结果集变了没有」。

| 重绘来源 | 传 `keepPage: true`？ | 理由 |
|---|---|---|
| 同步后重绘（`fullSync.ts`）、导入后重绘（`index.ts`）、卡片星标变更（`starCheck`）、卡片标签增删（`ui/tagFilter.ts` 的删除按钮与 `commit()`） | **传** | 筛选条件一字未改；成员集合即便变化（外部取关/新增/按当前条件重算），用户视线仍在同一页 |
| 仅改**排序键 / 排序方向**（`filters.ts` 的两个排序 handler） | **不传** | 排序不进 `hasActiveFilter()`，但它是用户主动发起的视图切换，与「改筛选条件」同族 —— 回第 1 页看新的队首 |
| 改筛选条件（勾选标签 / 语言 / 类型 / 搜索词） | **不传** | 命中集合换了，第 1 页才是预期 |

遗漏参数的唯一表现就是「在第 N 页操作后回到第 1 页」（`applyFilters` 的默认分支渲染第 1 页）；结果集收缩导致的页码越界由 `renderBrowsePage` 的夹取兜住，调用点无需自行判断。挂起期间（4.20.0）这条语义照样成立：挂起槽的合并规则是「任一方要求回第 1 页则以它为准」，全部 `keepPage` 才保持当前页。

回归守卫：`tests/diag/assert-keep-page.js`（夹具 `tests/diag/gen-keep-page-harness.cjs`）只覆盖 `ui/tagFilter.ts` 的删除按钮与 `commit()` 两个调用点，**不覆盖**同步后重绘、导入后重绘与星标变更；另一个守卫 `tests/diag/assert-defer-rerender.js`（夹具 `tests/diag/gen-defer-rerender-harness.cjs`）在第 2 页上顺带断言「挂起 → 兑现」全程页码不变。

用对象而不是 `export let`，是因为 ESM 的导入绑定对导入方是只读的，无法跨模块重新赋值。

## 8. 功能扩展指南

### 添加新的卡片字段

1. `fullSync.ts` 的 `parseItem`：从 API repo 对象回填（唯一写入口；DOM 提取已于 4.8.0 删除）
2. `types.ts`：在 `RepoData` 上补字段
3. `ui/cards.ts` 的 `buildCardFromCache()`：渲染缓存卡片
4. `fullSync.ts` 的 `parseItem`：从 API 条目回填（若远端有该字段）
5. `styles/base.css`：加样式

### 添加新的筛选条件

1. `state.ts`：加状态字段
2. `ui/tagFilter.ts`：加筛选 UI（图标按钮 + Popover）
3. `filters.ts`：在 `queryRepos()` 统一管线里加约束，facet 候选计算同处扩展（`computeTagCandidates` / `computeLanguageCandidates` / `computeTypeCandidates`）
4. **候选刷新 invariant**：候选列表只能由 `applyFilters() → refreshTagFilterBar()` 统一原位刷新，不得只在自身交互路径重绘 —— 否则其它维度变化后候选残留脏值，空结果集取消勾选后面板永久空白。
5. **控件刷新 invariant**：常驻筛选控件（Type/Language/Sort）容器**只创建一次**（`updateLocalFilterControls` 缺失才建），内容只能原位刷新 —— 整体重建会拆掉开着的多选 popover。

### 添加新的存储键

1. `constants.ts`：在 `STORAGE_KEYS` 里加键名（敏感键同步加进 `gm.ts` 的 `SENSITIVE_KEYS`）
2. `storage/` 下新建模块（或复用现有模块）实现 load/save
3. **迁移**：4.16.0 起本仓已无迁移先例可抄（旧的 `migrateTagsIfNeeded()` 已按 2026-10-04 迁移代码清理记录删除）。
   若确需迁移，先按 4.16.0 迁移代码清理 的四条判据证明「旧形态可达 + 无写入者 + 残留无读者」，再在源码原地留墓碑注释

### 添加新的 SVG 图标

在 `constants.ts` 声明为 `const` 后引用，不要内联在构建 DOM 的代码里。

## 9. 样式与断点

- 样式写在 `src/styles/*.css`，由 `index.ts` 以 `?inline` 导入，再在 **Stars 页面** 通过 `gmAddStyle()` 注入。
- 布局样式（base + wide）只在 Stars 视图存在：离开时整表移除，原生布局立即恢复；`persistent.css` 是常驻小表（注入后不移除）。注入顺序恒为「常驻表 → 主表」。
- 断点常量只有 `MOBILE_BREAKPOINT = 768`（`WIDE_BREAKPOINT` 4.9.1 删除——零消费者，`wide.css` 的 1200 是手写的）。**CSS 中的 `@media` 数字是手写同步的**，改断点要同时改 `base.css` / `persistent.css` / `wide.css` 三处。
- **JS 侧断点判定只用 `window.matchMedia('(min-width: 768px)').matches`**（`utils.isDesktop()`），**不要**用 `window.innerWidth`：两者在 Safari/WebKit 上规则不同（媒体查询宽度 = `clientWidth`，不含经典滚动条，WebKit bug 52653 至今 OPEN），会出现「JS 认为桌面、CSS 认为手机」的错位窗口 —— 那会让脚本在手机宽度上留下一半桌面布局。跨断点时 `subscribeBreakpointChange()`（150ms debounce）负责双向切换，见 §6「窄视口完全惰性」。
- 样式必须只在 Stars 页注入：规则会改写 GitHub 的 `.Layout`（侧边栏压到 180px），在仓库详情页注入会误伤布局。
- `vite.config.ts` 显式设置了 `build.cssTarget`：esbuild 默认会按现代 baseline 把 `@media (min-width: 768px)` 压成区间语法 `(width>=768px)`（Safari 16.4+ 才支持），降低 css target 可保留 `min-width`。
- **隐藏 GitHub 原生区块的两个坑**：① GitHub 工具类带 `!important`（如 `.d-flex { display: flex !important }`），JS 里 `el.style.display = 'none'` 会被压过，必须 `el.style.setProperty('display', 'none', 'important')`；② 间距工具类加了 `tmp-` 前缀（`my-3` → `tmp-my-3`），纯类名选择器会静默失配。现成做法见 `dom.ts` 的 `hideListsSection()`：用语义特征（`h2.f3-light` + 文案）定位，打 `.stars-lists-hidden` 标记类，隐藏规则写在 `base.css` 第 4 节。
- **内联 UI 的配色（4.19.3）**：TM 菜单弹出的恢复窗口、导入大窗、通知栈**不注入样式表**（它们可能出现在任意 github.com 页面，包括没有 Stars 视图的页面），所以全部内联。这类内联 UI **一律经 `ui/theme.ts` 的 `resolveUiTheme()` 取色**：
  - 不要去写 `var(--color-canvas-default, #fff)` 这一代变量 —— GitHub 已经删掉了整代 `--color-*`，`var()` 会静默落到兜底值。**这就是 issue #1 的根因**（暗色页面里弹窗白底黑字）。
  - 不要为了「有个兜底」硬编码浅色 —— 暗色主题下兜底色本身就是错的。取不到就**不写该属性**。
    ⚠️ 注意别把它说成「继承页面」：`background` **不是**可继承属性，跳过它得到的是**透明面板**（透明底 + `currentColor` 描边 + 仍然拦点击的透明遮罩）。这是规则逼出来的降级形态，不是优雅继承。
  - **采样原生节点时有三条硬约束**（都是实机踩出来的，别退回朴素写法）：① 必须跳过脚本自己的节点（`theme.ts` 的 `OWN_UI`；收录判据 = 脚本自建**且**会命中 `NATIVE` 某个选择器，现存 9 个根：两个弹窗 / 通知栈 / 两个横幅 / 标签筛选浮层 / 三个筛选浮层）—— 两个弹窗同时在场时，后开的会采到先开那个写进去的旧主题，等于 issue #1 现象复活；② 必须逐**元素**推进而不是逐**选择器**推进，首个命中透明/无边框就继续看下一个；③ 采描边前要查 `border-style !== none`，否则 `borderTopColor` 返回 `currentColor`（拿到一道文本色的粗线）。另外 `a[href]` 的第一个命中是全站跳过导航链接（`color-fg-on-emphasis`，暗色下是白），`.btn` 的第一个命中可能是主/危险按钮 —— 两者都必须排除。⚠️ **已知缺口**：脚本在网格里自建的 `<a href>`（卡片标题、`.Link--muted` 计数、分页 `prev`/`next`）仍会命中 `accentText` 第二级；不排除整个网格是因为网格里也有原生节点，一刀切会损失正常路径的采样源。
  - **不许做跨域兜底**：文本色不能拿面板底色兜、底色不能拿文本色兜。`checked` 与 `btnPrimaryFg` 取不到就留空（交给浏览器默认），否则会造出「白勾选框压白面板」这种硬错。
  - **主按钮的底与前景必须同域配对**：`btnPrimaryBg` 可以退到 `btnBg`（默认面，亮色约 `#f6f8fa`），但那时 `btnPrimaryFg` **整个**要留空、让文字继承页面前景色。只对 `--fgColor-onEmphasis` 那一级设约束是不够的 —— 只缺 `--button-primary-bgColor-rest` 而 `--button-primary-fgColor-rest` 还在时，会得到白字压近白底（约 1.05:1）。这种错比 issue #1 更难发现：按钮看起来「没坏」，只是读不出来。实现里用 `primaryBgEmphasis` 标记底是否仍在强调域。
  - 语义色在暗色主题下是**半透明**的（`--bgColor-*-muted` / `--bgColor-accent-muted` 的 token 原值是 8 位带 alpha 的十六进制，如 `#388bfd1a` = 10%、`#2ea04326` = 15%；`backgroundColor` 上读出来是 `rgba(...,.1)`）。通知是 `position:fixed`、导入窗是整屏遮罩，直接铺 alpha 色会让面板透出下面的页面内容。所以一律用 `theme.ts` 的 `tintOver(base, tint)`：底用页面 `canvas`（不透明），语义色作为 `backgroundImage` 叠一层。**两处调用点都别退回直接写 `background`**（`notifications.ts` 的通知底、`exportImportMenu.ts` 的拖拽高亮）。
  - 新增一种语义色（例如又一种通知 tone）时，把 token 名加进 `UiTheme` 与 `resolveUiTheme()` 的解析链，再在调用点用 `theme.xxx`。
  - `scripts/verify-theme-tokens.cjs` 会拦下「旧变量」与「颜色字面量」两种写法，它随 `pnpm check` 跑。唯一豁免是 `ui/theme.ts` 本身。
  - 已知边界：`confirm()` / `alert()` 是浏览器原生对话框，主题由浏览器决定，脚本改不了。

## 10. 约束

- **产物单文件**：构建产物必须是单个 `.user.js`，不得使用 `@require` 拉外部运行时。
- **无运行时依赖**：只用浏览器原生 API + GM API。`package.json` 里的依赖全部是 devDependencies。
- **仅桌面端，且窄视口必须完全惰性**（4.9.1，4.9.2 审查补全）：`<768px` 下脚本**什么都不做** —— 不注入样式表、不建节点、不改 GitHub DOM、不弹任何 UI、不发进页自动同步、**不拦截原生交互**（搜索框的 submit/Enter 必须放行）。所有入口都有视口门（`ensureStyles` / `showSetupBanner` / `applyHideListsGate` / `hideListsSection` / `applyFilters` / `scheduleProbeSync` / turbo 各回调 / `search.ts` 两个回调；**数量以 `grep -rn 'isDesktop()' src/` 为准**），回滚走 `viewTeardown.ts`。**新增任何写 DOM 或挂监听的代码都要自带这道门，且监听要能随 teardown 释放**，否则就是在手机上制造"残次内容"。
- **三栏响应式布局**：768–1199px 隐藏左右侧边栏只留主内容区；≥1200px 为左侧资料栏（180px）+ 中间卡片网格 + 右侧 Starred Topics（220px）。卡片网格用 `repeat(auto-fill, minmax(340px, 1fr))` 自适应列数，外层 `.container-xl` **不设 max-width 上限** ⇒ 列数只随视口宽度增加，没有硬性列数上限。
- **GM API 用法**：一律走 `src/gm.ts` 的 `gmGet / gmSet / gmAddStyle / gmRegisterMenuCommand / gmOpenInTab / gmDownloadFile`（**调用时**判定可用性，document-start 时晚到/缺席都安全，附 localStorage 兜底与迁移）；**禁止** `import { GM_* } from '$'`（bundle 顶部一次性捕获会在 document-start 固化成 undefined）。`@grant` 在 `vite.config.ts` **显式声明**，不要依赖插件自动推断。
  - 4.9.1 起 `@grant` 只有 5 项（`GM_getValue` / `GM_setValue` / `GM_registerMenuCommand` / `GM_openInTab` / `GM_download`）。**TM 的能力徽标是按声明的 `@grant` 数组生成的（不做调用分析）**，所以「能少声明就少声明」是用户可见的收益，不是洁癖：能走原生 `fetch` 就别要 `GM_xmlhttpRequest`，能用 `GM_registerMenuCommand` 的 `{ id }` 原地更新就别要 `GM_unregisterMenuCommand`（`id` 是 **TM 5.0**+ 的参数，VM 2.15.9+ 同语义；老版 TM 忽略它却仍返回 id，会累积重复菜单项 —— 功能不受影响）。新增授权前先问「有没有不依赖授权的通道」。
- **敏感键不入镜像**：新增敏感存储键必须同步加进 `gm.ts` 的 `SENSITIVE_KEYS`。
- **改名类改动必须做模糊扫描**（4.6.0 教训）：机械替换只覆盖它认识的精确串（如 `github-stars-grid`）。用户可见文案与 URL 深链里常是**空格分词**的形态（`Stars Grid`、`?name=GithubStarsGrid`），精确串 grep 扫不到。改名后必须补一轮模糊扫描（`Stars Grid` / `StarsGrid` / `stars-grid` / 空格变体）并 grep 产物本身，而不只是 grep 源码。
- **名字单源**：脚本名/产物名只写在 `vite.config.ts` 的 `SCRIPT_SLUG` / `SCRIPT_NAME`；需要给源码用时经 `define` 注入 `__SCRIPT_SLUG__`（`src/vite-env.d.ts` 声明）。
- **改产物名/文案必须重打 dist 后再验证**：`dist/*.user.js` 是安装物；改源码不重打重装，真机看到的仍是旧文案（4.6.0 曾因此误判「已改名」）。

## 11. 测试

### 导入导出纯逻辑（4.7.0）

合并语义与校验拒绝路径直接决定数据安全，因此用无浏览器的 node 断言覆盖（不需要 GitHub 页面）：

```bash
pnpm test:exportimport   # = prepare.cjs（编译被测模块 → tests/exportImport/.build/）+ run.cjs（导入导出纯逻辑断言）
```

覆盖范围（改动 `storage/exportImport.ts` 或 `storage/notes.ts` 的判空逻辑后必跑）：

- 导出**不含** `github_pat` / 同步元数据（ETag）/ **整表缓存的完整快照**（4.17.0 起 `data.repoCache` 整个移除；随包只带**最小标识** `data.repoNames`）；空白备注不进包、非空备注不被 trim；
  4.23.0 的两段例外：`data.tombstones`（墓碑元数据，用于复现灰卡）与 `data.grace`（宽限期的标签/备注 + 原始 `unstarredAt`）——
  都没有入口可从别处重建，且都**只在非空时写入**；已超期的宽限期条目不进包（按 2026-10-01 的宽限期规则本来就当已删除）；
- 校验：`kind` / `schemaVersion` / `user.id` 缺失或不匹配 / 结构不合法 全部拒绝（不部分解析、不写键）；
  **旧包（含 `data.repoCache`，schemaVersion 仍为 1）照常放行** —— 该字段仍被校验，但**内容一律忽略**；
- 导入分派（4.17.0）：**在 `stars_repo_cache` 里 ⇒ 写活区**；**两条去向共用同一条胜负规则** —— 包内该仓库的标签/备注**非空即覆盖**目标、为空或缺省则保留目标；
  **不在 ⇒ 24h 宽限期**（`addPendingFromImport`：空不覆盖非空、不重置 `unstarredAt`、超期按新建）；
- 幂等：同一包连导两次，第二轮 `tagsWritten` / `tagsRemoved` / `notesApplied` 全为 0，宽限期条目不重复新建；
- 墓碑/宽限期搬运（4.23.0，组 `[17]`）：墓碑段含描述/语言/star/fork/时间 + `at`/`status`；宽限期段含标签/备注 + 原始 `unstarredAt`；
  空机器导入后墓碑条目与宽限期条目都重建、标签写回活区；本地已有该仓库 ⇒ 不套用包里旧快照、不打墓碑；
  超时宽限期 ⇒ `graceExpired` 且不建条目；宽限期但本地已 star ⇒ `graceAppliedActive` 且标签/备注进活区；
  两段的类型错误（`status`/`lang`/`tags`/`unstarredAt`）整包拒绝；
- **风险 22 回归锁**（`[12]`）：「缓存里有该仓库、`stars_full_sync_meta` 却缺失」时仍按成员关系写活区、不产生并存态；
- `saveNote` 判空 = trim 后为空；存储按用户 ID 隔离。
- `loadRepoCache` 是**纯读**（4.16.0 起）：不做清洗、不写盘。此前它会剔掉 `updated` / `langColor` 死字段与脏 `lang` 并持久化，该机制已按 2026-10-04 迁移代码清理记录删除。


### 内联 UI 配色守卫（4.19.3，随 `pnpm check` 跑）

```bash
node scripts/verify-theme-tokens.cjs
```

两条判据（任一命中即 `exit 1`，并打印 `文件:行: 说明 —— 原文`）：

1. `src/**` 的非注释代码里引用了**白名单之外**的 `--color-*` 变量 —— 判定是「默认拒绝」而不是按前缀枚举：`--color-ansi-*` / `-prettylights-*` / `-marketing-*` / `-mktg-*` / `-project-*` / `-workflow-card-*` / `-notifications-row-*` / `-bg-discussions-row-*` / `-text-white` / `-user-mention-*` / `-diff-blob-selected-line-highlight-*` 放行（真机实测 `:root` 上仍活着的 62 个变量全部落在这几组，没有一个能用来给面板上色），其余一律违规。**曾经是枚举式**，实测漏了 `topic-tag` / `diff-blob` / `select-menu` / `state` / `markdown` / `label` / `pr-state` / `avatar` / `alert` / `counter` / `tabnav` 共 11 个真实分组 —— issue #1 的原始写法能原样过闸，所以换向；
2. `src/ui/**` 里出现颜色字面量（`#hex` 的 3/4/6/8 四档、`#${` 模板拼接、`rgb(` / `hsl(`、常见具名色；`gray`/`grey` 因会误伤 `--color-marketing-gray-*` 而故意不收）—— 内联 UI 必须从页面取色。查字面量之前会先剔掉自定义属性**名**。注释剥离是**引号感知**的：`// see issue #123` 里的 `#123` 不算颜色，而 `'a // b --color-x'` 这种字符串也不会被截断成假阴性。

**它证明不了什么**：只证明「没有字面量」。运行期用 `'#' + hex` 拼出来的颜色、CSS 系统色（`CanvasText` / `AccentColor`）、`src/ui` 之外定义的颜色常量、以及任何一种「值合法但语义错」的采样（采到跳过导航链接、采到脚本自己的节点）它都看不见。后者只能靠真机量测。

豁免只有 `src/ui/theme.ts`（它负责**读取**，不产生颜色）。所以修报告的正解是「把 token 加进 `UiTheme` 与解析链」，不是加豁免。验证方式见 `notes/2026-10-20-inline-ui-theme.md` 的状态段。

### 构建产物 CSS 等价性

```bash
pnpm build && node scripts/verify-css.cjs
```

比对 `src/styles/*.css` 与产物内联 CSS 的「选择器 → 声明属性集合」，输出应只含注释、等价缩写（如 `top/right/bottom/left` → `inset`）等预期差异。

### 浏览器冒烟测试

`tests/smoke/fixture.html` 是仿 GitHub Stars 页面的最小 DOM，内置 GM API stub（内存 store）并加载 `dist/github-star-manager.user.js`（同时是各 `gen-*.cjs` 生成场景夹具的模板）。断言脚本用 `agent-browser-cli` 注入执行：

```bash
pnpm build
# 打开 fixture（必须带 ?tab=stars，否则脚本会判定为非 Stars 页而提前返回）
agent-browser-cli open "file:///<abs-path>/tests/smoke/fixture.html?tab=stars"
# 用返回的 tab id 跑断言
agent-browser-cli exec --tab <id> --file tests/smoke/assert-transform.js
agent-browser-cli exec --tab <id> --file tests/smoke/assert-search.js
```

> 快速构建期约定：不跑 smoke 测试，改完只 `pnpm check`（= typecheck + 配色守卫 + build），由用户在真实页面判断。

## 12. 发布

1. 改 `package.json` 的 `version`（`vite.config.ts` 直接读取它写入脚本头）。
2. `pnpm check`（含内联 UI 配色守卫）。
3. 跑第 11 节的两项验证。
4. 用 `dist/github-star-manager.user.js` 覆盖安装，或作为 release 附件发布。
5. 动过任何内联 UI 的话，先在真实 github.com 页面上**两套主题各开一次**窗口取证（`getComputedStyle` 读 `backgroundColor` / `color` / `borderTopColor`），见 `notes/2026-10-20-inline-ui-theme.md` 的验证步骤 —— 夹具与截图都看不出「白底白字」这类同色系错误。


## 13. 术语

只定义这个项目里含义特殊的词。

### 数据权威

**本地权威数据**：标签与备注——远端没有任何来源，一旦丢失不可恢复。存储按**归属账号**隔离（4.18.0 起 = token 账号；取不到 token 身份才回退浏览器登录者，两者皆空则拒绝读写；见 `notes/2026-10-06-ownership-account-token.md`）。_不要用_：用户数据、本地数据、自定义数据。

**派生数据**：可从远端重建的数据——仓库元数据缓存与同步元数据（ETag 基线、总数、上次同步时间）。丢了只需一次全量同步。_不要用_：缓存（太宽：标签也存本地）、仓库数据。

**导出包**：一次导出的单个文件：携带本地权威数据（标签 / 备注）、归属账号，并可附仓库名称提示；4.23.0 起还可带 `tombstones`（墓碑元数据，用于复现灰卡）与 `grace`（宽限期条目的标签/备注与原始 `unstarredAt`）。仓库身份以稳定 ID 为主，名称可随改名或转移变化；缺少名称不代表无法恢复。不携带普通仓库的描述性元数据（语言 / star 数 / 描述），这些由同步重建，也不含 token 与同步元数据。_不要用_：备份（会被误认为可以随时回滚）、数据文件。

**导入覆盖规则**：导入时判定「写到哪里、谁胜出」的规则——先按该仓库在不在本地整表缓存里逐仓库分派去向：在 ⇒ 写活区；不在 ⇒ 进入 24h 宽限期（超期未 star 即删除；标签与备注都为空、且无有效旧条目时什么都不做）。墓碑段与宽限期段另有专门分派（先墓碑 → 再宽限期 → 最后 tags/notes 主循环；见 `notes/2026-10-27-export-tombstones-and-grace.md`）。去向不同，胜出规则相同：包内该仓库的标签/备注非空 ⇒ 覆盖目标；为空 / 缺省 ⇒ 保留目标。「空」在归一化之后判定：标签先去掉重复项与空白项（在分派之前只做一次）、备注按 trim 后为空；单条标签文本本身不 trim。`name` 相反：已有名字优先。_不要用_：合并（不是并集：包内非空即整体替换）、冲突策略。

**导出包身份**：导出包用来判定「这不是本项目的文件」的不变标记（`kind` 常量），永不随脚本改名变动；与文件名里会随改名变化的 slug 是两回事。_不要用_：格式标识、版本标记。

**墓碑**：同步发现仓库本身不可访问（404 / 410 / 451）时的状态。条目留在 `stars_repo_cache`，卡片变灰但仍参与筛选与编辑；标签/备注留在活区，随导出包走；恢复窗口的「异常」分区可检查（可达即重新加星，成功才清墓碑）或删除。见 `notes/2026-10-27-tombstone.md`、`notes/2026-12-16-tombstone-manual-check.md`。

### 星标生命周期

**宽限期备份**：取消 star 后数据被保留 24 小时、期间重新 star 可完整恢复的中间态条目。它是临时的，不属于可搬运的数据；4.23.0 起其内容可以以 `data.grace` 形式随导出包一次性搬运。恢复必须真正打远端 API；只把条目搬回缓存是伪恢复。4.27.0 起 24h 到期不等于立即删除：要等一次成功且内容有变化的同步确认远端仍未 star 才清理。_不要用_：待删除数据、回收站、候选删除。

**外部取关**：远端星标列表里已不存在、而本地缓存仍有记录的仓库——可能是他在别处点了取消 star，也可能是权限不足导致的假象；脚本先探测仓库是否可达，可达才按手动取消 star 处理，不可达则落墓碑。

**恢复**：把一条宽限期备份真正加星回远端的动作（`PUT /user/starred/{o}/{r}`，或网页写路径）——不是本地回滚，也不是「撤销」。_不要用_：撤销、还原、回滚。

**变化简报**：一次全量同步结束后呈现差异的界面：取消 star / 新增 / 恢复的数量与条目，元数据刷新不计入。同步每次都会产出它，无差异时也要说明「无变化」。_不要用_：同步通知、diff 报告。

### 凭证

**classic token**：用 scope 体系授权的用户凭证（`ghp_` 前缀的 classic PAT，或 `gho_` 前缀的 OAuth app 授权）——脚本 **REST 写通道**的唯一可用凭证类型（另一条写通道是网页写路径，不需要 token）。_不要用_：老式 token、旧版 token、经典 token。

**fine-grained token**：用细粒度权限体系授权的凭证（`github_pat_` 前缀）。它能读 star 列表，但先天无法对不属于本人的公开仓库改星标——该缺口 GitHub 已宣布不计划补齐。_不要用_：细粒度令牌、新版 token。

### 写路径

**写通道**：脚本改变星标状态的两条通道：**REST**（`PUT`/`DELETE /user/starred/{o}/{r}`，需 classic token）与**网页写路径**（需登录会话）。脚本静默分派——调用方与用户都不感知走了哪条。_不要用_：写模式、写方式、写接口。

**网页写路径**：GitHub 网页自己用的 star/unstar 内部端点（`POST /{owner}/{repo}/star`），用浏览器登录会话认证，与 token 类型无关。它是无 classic token 或 REST 被拒时的回落通道，也是 fine-grained 用户获得写能力的唯一现实手段。无契约、无 `x-ratelimit-*`，属玻璃地板。_不要用_：网页 API、内部接口、cookie 方案。

## 14. 待办

功能与重构方向（仓库根的 `todo` 是本地清单）：

- 分支实现 List 替代 tag。
- 功能扩展到 repositories 页面。
- 后续阶段：GraphQL 分页调研、周期自动同步；要让他人页跨页/全量，需要 `GET /users/{u}/starred` 匿名 60/hr + 游标翻页 + 独立缓存键，动手前先重估额度与价值。
- 未消化的架构建议：单遍 facet 计算、响应式漏斗（见 `notes/2026-10-04-starmgr-architecture-review.md`）。

真实页面复验（夹具之外仍需人工确认）：

- 4.20.0 挂起/兑现的进页自动同步触发源：刷新 `github.com/<me>?tab=stars` 后 2s 内打开某张卡的备注编辑框并打字，确认编辑框与文字还在；点别处后网格补跑、备注已落盘。
- 换一份属于另一个账号的 token，确认归属横幅点名两个账号、标签落在 token 账号命名空间、关掉横幅后换 token 或换登录账号会重新弹出。
- 在第 2 页加/删标签确认页码不变；顺带处理守卫的起点断言、`stars_lang_colors` 被连带清理、清理失败静默。
- 导入较旧的包：确认框写明「覆盖」、报告出现被替换条数；只给备注的包不得清掉已有标签；`name` 合并是已有名字优先。
- 4.14.0 他人页：点 star/unstar 的逐卡可编辑性、进入他人页 Network 零 `api.github.com` 请求、TM 安装页授权清单恰 5 项。
- 4.25.0 / 4.26.0 / 4.27.0 的恢复窗口、异常检查与崩溃恢复未在真实 GitHub 页面/多标签/断电下复验。
- issue #6 恢复窗口：真实页面亮/暗主题各看一次链接颜色，点仓库名确认新标签页打开、原窗口仍开着、批量恢复进度不丢。
- 两条不易观测项：`?scopes=repo` 预填是否真的勾上、`context=user_stars` 服务端是否据其分支；不得声称可用或不可用。

## 15. 日志索引

按日期倒序。每篇只写问题、分析、方案、状态；文件名即日期与主题。

| 日期 | 记录 | 状态 |
|---|---|---|
| 2026-12-22 | [中断/崩溃鲁棒性加固](notes/2026-12-22-robustness-hardening.md) | 4.27.0 已实施 |
| 2026-12-22 | [文档结构改为按日期日志](notes/2026-12-22-docs-restructure.md) | 已完成（本次） |
| 2026-12-16 | [异常仓库手动检查](notes/2026-12-16-tombstone-manual-check.md) | 4.26.0 已实施 |
| 2026-12-16 | [中断/崩溃鲁棒性审计](notes/2026-12-16-robustness-audit.md) | 审计完成（修复见 12-22） |
| 2026-12-15 | [恢复窗口仓库名直链](notes/2026-12-15-restore-window-repo-links.md) | 4.25.0 已实施 |
| 2026-11-01 | [安装/更新地址进产物头与 release 正文](notes/2026-11-01-release-url-in-build.md) | 4.24.0 已实施 |
| 2026-10-27 | [墓碑：仓库不可访问与手动取消 star 分开](notes/2026-10-27-tombstone.md) | 4.22.0 已实施 |
| 2026-10-27 | [内联编辑器的收尾排到「按下到松开」之后](notes/2026-10-27-inline-edit-teardown.md) | 4.21.0 已实施 |
| 2026-10-27 | [导出包带墓碑与宽限期](notes/2026-10-27-export-tombstones-and-grace.md) | 4.23.0 已实施 |
| 2026-10-25 | [同步拉取每页超时](notes/2026-10-25-sync-page-timeout.md) | 4.20.2 / 4.20.3 已实施 |
| 2026-10-22 | [编辑会话期间挂起重绘](notes/2026-10-22-defer-rerender-while-editing.md) | 4.20.0 / 4.20.1 已实施 |
| 2026-10-20 | [本地数据编辑保持页码](notes/2026-10-20-keep-page-after-edit.md) | 4.19.1 已实施 |
| 2026-10-20 | [内联 UI 的配色从页面现场解析](notes/2026-10-20-inline-ui-theme.md) | 4.19.3 已实施 |
| 2026-10-06 | [归属账号 = token 账号（4.18.0）](notes/2026-10-06-ownership-account-token.md) | 4.18.0 已实施 |
| 2026-10-06 | [API 目标 ID 优先（4.19.0）](notes/2026-10-06-id-first-targets.md) | 4.19.0 已实施 |
| 2026-10-06 | [零权限 fine-grained PAT 调 `GET /user` 取证](notes/2026-10-06-finegrained-getuser.md) | 调研；4.18.0 采用 |
| 2026-10-05 | [风险 22：导入路径与宽限期备份的重叠（4.17.0）](notes/2026-10-05-risk22-import-pending.md) | 4.17.0 已实施 |
| 2026-10-05 | [本人 stars 页 unstar 后只读显示（4.16.2）](notes/2026-10-05-own-page-unstar-readonly.md) | 4.16.2 已实施 |
| 2026-10-05 | [导入按本地 star 分派、标签覆盖与 repoNames](notes/2026-10-05-import-dispatch-and-repo-names.md) | 4.17.0 已实施 |
| 2026-10-04 | [StarManager 数据获取架构调研](notes/2026-10-04-starmgr-architecture-review.md) | 只读调研，未改代码 |
| 2026-10-04 | [清理迁移代码（4.16.0）](notes/2026-10-04-remove-migration-code.md) | 4.16.0 已实施 |
| 2026-10-04 | [按 ponytail 口径精简（4.15.0）](notes/2026-10-04-ponytail-cleanup.md) | 4.15.0 已实施 |
| 2026-10-03 | [他人 star 页零网络只读网格](notes/2026-10-03-other-stars-zero-network-grid.md) | 4.13.0 已实施 |
| 2026-10-03 | [他人 star 页只读模式](notes/2026-10-03-other-stars-readonly-mode.md) | 4.12.0 已实施 |
| 2026-10-03 | [他人 stars 页按仓库三态可编辑](notes/2026-10-03-other-stars-per-repo-edit.md) | 4.14.0 已实施 |
| 2026-10-02 | [Token 归属校验与不符警告](notes/2026-10-02-token-account-match.md) | 4.11.0 已实施 |
| 2026-10-02 | [分页可跳页与所有同步入口联动头部按钮](notes/2026-10-02-pager-jump-and-sync-state.md) | 4.10.0 已实施 |
| 2026-10-02 | [窄视口完全惰性、旧代码清理与 GM 权限精简](notes/2026-10-02-narrow-viewport-lazy.md) | 4.9.2 已实施 |
| 2026-10-01 | [写路径：REST、网页端点与令牌入口](notes/2026-10-01-write-paths.md) | 4.9.0 已实施 |
| 2026-10-01 | [复用 GitHub 网页 star/unstar 端点绕开 fine-grained 写缺口的可行性](notes/2026-10-01-web-star-endpoints.md) | 调研；4.9.0 落地 |
| 2026-10-01 | [GitHub 网页 star/unstar 端点的工程落地调研](notes/2026-10-01-web-endpoint-integration.md) | 调研；4.9.0 落地 |
| 2026-10-01 | [变化简报与恢复](notes/2026-10-01-sync-report-and-restore.md) | 4.9.0 已实施 |
| 2026-10-01 | [REST 变异请求限流实测协议调研](notes/2026-10-01-ratelimit-protocol.md) | 实测协议，仍有效 |
| 2026-10-01 | [GitHub REST 变异请求限流实测（星标端点）](notes/2026-10-01-ratelimit-measurement.md) | 实测结论，仍有效 |
| 2026-10-01 | [导入后不自动同步](notes/2026-10-01-import-no-auto-sync.md) | 4.9.0 已实施（4.17.0 收窄） |
| 2026-09-25 | [`updated_at` 与 `pushed_at` 的语义考证](notes/2026-09-25-updated-vs-pushed-at.md) | 4.8.0 已实施 |
| 2026-09-25 | [改名与存储身份切换](notes/2026-09-25-rename.md) | 4.6.0 已实施 |
| 2026-09-25 | [建立在 gh CLI 之上的第三方图形界面客户端调研](notes/2026-09-25-gh-gui-clients.md) | 背景调研，未进代码 |
| 2026-09-25 | [导出包格式与导入合并语义](notes/2026-09-25-export-import.md) | 4.7.0 已实施 |
| 2026-09-23 | [筛选与排序全本地化（含排序 bug 修复）](notes/2026-09-23-filters-sort-localization.md) | 4.1.0 / 4.2.0 已实施 |
| 2026-09-22 | [GitHub star 列表 API 方案调研](notes/2026-09-22-github-api-research.md) | 4.0.0 起采用 |
| 2026-09-21 | [GitHub GUI 客户端功能覆盖调研（以 gh CLI 为标尺）](notes/2026-09-21-github-gui-coverage.md) | 背景调研，未进代码 |
