# 2026-10-03 他人 star 页只读模式

## 问题

脚本原先只用 URL 判定是否接管页面：`isStarsPage()` = `/[?&]tab=stars/.test(location.search)`（`src/boot.ts`），**不看这是谁的页**。数据层是全局单份的：

- 网格数据来自 `stars_repo_cache`（与账号无关，`repoCache.ts` 注释即写「所有用户共享」），`hasApiData()` 也与账号无关 ⇒ 打开他人的 stars 页会把**本人的** star 列表画在别人页面上，并把对方的原生列表整段隐藏；
- 卡片星按钮的实心/空心来自缓存字段 `unstarredAt`，**完全不读页面 DOM** ⇒ 出现「我没 star 过的仓库显示成实心黄星」；
- 标签/备注按**页面主人** id（`octolytics-dimension-user_id`）隔离 ⇒ 在他人页上读写的是对方的命名空间；
- 进页 2s 自动同步会在任何 stars 页触发整库 API 拉取。

目标：非本人 / 无法判定归属 / 未登录的 star 列表页进入只读模式——不自动拉整库 API、不产生页面内写入口、不把本人缓存画到页面上；只读页上只就地应用**本人已有的**标签/备注；覆盖新路由 `/stars/{login}`；不回归自有 stars 页（`?tab=stars`，登录者 = 页面主人）。

## 分析

### 实测事实

| # | 事实 | 证据 |
|---|---|---|
| F1 | 他人 stars 页每个条目携带「**登录者**是否已 star」的可靠信号，判据唯一 = 条目的 `.starring-container` 是否带 `on` 类；服务端渲染，127 个跨 6 用户的条目与本人真实 star 全集（477 条）比对 **0 假阳 0 假阴** | `.pi/tmp/research-other-user-stars-page.md` §1.2/§1.3/§1.5（`github-bulk-unstar`、`hideStarredRepo` 两个独立实现同款判据） |
| F2 | `aria-label` / 按钮文字 / `octicon-star-fill` / `/star` 与 `/unstar` 表单都不能判状态——每个条目两个表单永远并存（30/30），靠 CSS 显隐 | research §1.3 |
| F3 | 匿名（登出）时条目上没有任何 star 开关 ⇒ 只能判 `unknown` | research §1.4 |
| F4 | `octolytics-actor-id` = 登录者；`octolytics-dimension-user_id` = 页面主人；`user-login` = 登录者（登出时存在但为空串）；无 `__PRIMER`、无内联 viewer JSON、**无官方契约** | research §2.1/§2.2 |
| F5 | 新路由 `/stars/{login}`（他人的新版页，200）：**缺** `octolytics-dimension-user_id`，`body` 无 `mine`，页面结构与 profile 标签页不同 | research §6.1 |
| F6 | `?page=N` 在 HTML stars 页被忽略（返回第 1 页内容，不是空页）；真实翻页是 `after=` / `before=` 游标 | research §6.1/§6.3 |
| F7 | `form[action$="/star"]` 不会误命中 `/unstar`（合成元素 + 真实元素双重实测 `false`）；真正会误命中的是去掉斜杠的 `[action*="star"]` | research §1.6 |
| F8 | 条目内可稳定取出数字 repoId（`user-list-menu[data-repository-id]`）与显示名（`h3 a[href="/{o}/{r}"]`） | research §1.3、§7 |
| F9 | 网格数据源硬编码 `loadRepoCache()`（`src/filters.ts:107-108`）；`applyFilters` / 分页 / 筛选 / 搜索零网络；`runFullSync` 恰 4 个调用点（3 个用户显式 + 1 个进页隐式）；写入口只有卡片按钮与批量恢复两处 | `.pi/tmp/scout-stars-page-map.md` §4.2/§5.1-§5.3 |
| F10 | `getStarsUserId()` 的全部消费者只有 `tags.ts:18,23,41`、`notes.ts:13,19`、`exportImport.ts:58,142-146`；本人页上它与 actor-id 数值相等 | scout §2.1 |
| F11 | `viewTeardown` 有 10 项按痕迹回滚；`GSM_HIDDEN_ATTR` 的用途限定为「我们改过它的 display」 | scout §6、`src/constants.ts:51-58` |

### 不采用的做法

- **完全跳过（不增强他人页）**：better-github-stars-manager 走的是这条路。选择只读装饰，因为用户要求「仅改变外观，应用部分已有标签或备注」——标签/备注是本脚本的本地权威数据，在他人页看到它们有价值，且不需要任何额外网络或写能力。
- **禁用页面上的原生星按钮**：那是 GitHub 给登录者渲染的正当控件，碰它只多一处待回滚的 GitHub-owned 节点；用户要的是「脚本不写」，不是「页面不能写」。
- **自建只读卡片网格**：当时评估需要新的「原生条目 → RepoData」解析器、`queryRepos()` 数据源接缝、只读卡片与游标翻页方案（`?page=N` 被忽略，真实翻页是 `after` / `before` 游标），工作量约 3–4 倍，且会把「脚本自建星按钮」这个已知冲突点重新引回页面。**该做法后来在 4.13.0 被采用，呈现方式改为只读网格**（见 [零网络只读网格](2026-10-03-other-stars-zero-network-grid.md)）；只读铁律不变。

### 4.12.0 的初始呈现与后续变化

- 4.12.0 的做法是**保留原生列表 + 就地注入本人标签/备注徽章**（`.gsm-ro-tags` / `.gsm-ro-notes`），徽章纯只读、点击无反应、只带 `title` 提示，不加任何说明条/横幅。真机验证确认它在工作，但用户几乎永远看不到东西（mattn 前 100 个 starred 与本人 21 个带标签/备注的仓库交集为 0），于是用户要求改用脚本网格；4.13.0 起呈现层改为卡片网格。
- 4.14.0 起「本人未 star 的仓库卡片只读、本人已 star 的卡片可编辑」改为逐仓库三态判定（见 [逐仓库可编辑](2026-10-03-other-stars-per-repo-edit.md)），零存储写入收窄为「渲染路径零写入」。
- 4.18.0 起标签/备注与宽限期备份的归属账号改为 **token 账号**（取不到才回退登录者），下方 4.12.0 的「登录者 id」规则已被替换，见 [归属账号](2026-10-06-ownership-account-token.md)。

## 方案

### 归属判定（三态，不用布尔）

`src/pageScope.ts`（纯逻辑、只读 DOM、不建节点）：

```ts
type StarsScope = 'own' | 'other' | 'unknown';

isStarsListingPage(): boolean          // '?tab=stars' || /stars || /stars/{login}
getViewerId(): string                  // octolytics-actor-id（缺失 → ''）
getViewerLogin(): string               // user-login || octolytics-actor-login
getPageOwnerId(): string               // octolytics-dimension-user_id
getPageOwnerLogin(): string            // octolytics-dimension-user_login || /stars/{login} 路径段
getStarsPageScope(): StarsScope
```

判定顺序：

1. `/stars`（本人新版页，无登录名段）→ 有会话则 `own`，否则 `unknown`。
2. `/stars/{login}` → 用**路径段**与 viewer login 比对：不等 ⇒ `other`；相等 ⇒ `own`；viewer login 为空 ⇒ `other`。
3. `?tab=stars`：两侧 id 都在——相等 ⇒ `own`，不等 ⇒ `other`；退到 login 比对；viewer 侧完全缺失（登出）而 owner 侧可得 ⇒ `other`；两侧都取不到 ⇒ `unknown`。
4. **`unknown` 与 `other` 同处置（只读）**；不做任何「取不到就当自己的」回退。页面 meta 无官方契约（同类前例：`csrf-token` 已消失），失效时的降级方向是「本人页也退回原生列表」，而不是「在别人页面上画出我的数据」。

### 只读路径的硬规则

- 不进入自己的网格接管路径：4.12.0 不调用 `transformStarsList()`（原生列表 + 徽章）；4.13.0 起改走只读网格（不建脚本分页器/跳页、不建脚本筛选栏/同步按钮，原生分页器与筛选栏不动），始终不自动拉整库 API。
- 只禁隐式拉取：只读路径不调用 `scheduleProbeSync()`，故进页 2s 自动整库同步不会发生。TM 菜单的「🔄 立即全量同步」与「恢复取消的 star」是用户显式发起、且只操作本人账号的数据，照常执行、不拦截。
- 不碰 GitHub-owned 节点：4.12.0 不改原生星按钮（它由服务端渲染 `.starring-container.on`，精确表达登录者是否已 star）、不给原生节点设 `display`，回滚只抹脚本自有 class（`viewTeardown` 第 11 项）；4.13.0 起只藏原生**条目**（`hideNativeNode` 写带标记的 `display:none !important`），原生分页器/筛选栏/Lists 仍不动。
- 只读页不提供脚本级筛选/搜索，交回原生控件；4.12.0 页面内零写入口，4.14.0 起本人已 star 的卡片可编辑（见 [逐仓库可编辑](2026-10-03-other-stars-per-repo-edit.md)），只读卡片不挂编辑监听、不建编辑控件。
- 登出用户看不到标签/备注（无法确定数据归属）。
- 不新增 `@grant`（仍恰 5 项）、不新增依赖、不新增网络出口。

### 命名空间与归属

4.12.0 用 `getStorageUserId()`（`storage/tags.ts` / `storage/notes.ts`，来源 `octolytics-actor-id`）替代 `getStarsUserId()`；空值护栏：`loadAllTags()` 返回 `{}`、`saveTags()` no-op + console warn，**不回落** `stars_tags` / `stars_notes` 旧键。`storage/exportImport.ts` 的导出包 `user.id` 与导入归属校验改用同一函数（本人页数值不变）；`getStarsUserId()` 零消费者后删除。4.18.0 起该函数改为返回 token 账号 id，见 [归属账号](2026-10-06-ownership-account-token.md)。

### 入口分派与回滚

| 位置 | 行为 |
|---|---|
| `src/index.ts` `transformAndReveal()` | `!isDesktop()` 早退之后、`ensureStarsSetup()` 之前：`isStarsListingPage() && getStarsPageScope() !== 'own'` ⇒ 进入只读模式并 `return`（不注入布局样式、不排同步、不求值归属横幅） |
| `src/boot.ts` `installBootHide()` | 只读 scope 下不给页面加隐藏类（否则原生列表被藏住且无人揭示） |
| `src/index.ts` Turbo / 断点 | `turbo:load` / `turbo:frame-render` / 断点回宽重新分派；收窄 ⇒ `exitStarsView()` 连带清只读痕迹 |
| `src/viewTeardown.ts` | 第 11 项：remove 只读样式表 + `.gsm-ro-tags` / `.gsm-ro-notes` |

### 当前呈现层（4.13.0 起）

只读模式当前的呈现是**零网络只读网格**：把页面上已渲染的原生条目投影为脚本卡片，原生分页器与筛选栏保持可用，标签/备注仍从本人命名空间读取、只读渲染；4.14.0 起本人已 star 的卡片允许编辑（逐仓库三态）。细节见 [零网络只读网格](2026-10-03-other-stars-zero-network-grid.md) 与 [逐仓库可编辑](2026-10-03-other-stars-per-repo-edit.md)。

新增/改动文件：`src/pageScope.ts`、`src/readonly.ts`、`src/styles/readonly.css`、`src/storage/tags.ts`、`src/storage/notes.ts`、`src/storage/exportImport.ts`、`src/index.ts`、`src/boot.ts`、`src/viewTeardown.ts`。4.12.0 的只读模式随后在 4.13.0 提交中完整收口。

## 状态

已实施（4.12.0 的只读模式在 4.13.0 提交中完整收口；此后呈现层与逐仓库编辑继续演进）。证据：`.diag/assert-readonly.js`（仿真页断言）、`.diag/assert-scope.cjs`（归属判定 21 项）、`.pi/tmp/research-other-user-stars-page.md`（127 条目逐条比对）、`.pi/tmp/scout-stars-page-map.md`。

验证：归属判定 21/21；4.13.0 提交的 13 组场景（`other-profile`、`other-newroute`、`other-newgen`、`other-notags`、`other-twolayout`、`other-teardown`、`other-starstate`、`other-nocache`、`own`、`unknown`、`logout`、`roundtrip`、`#narrow`）全绿；`pnpm check` 绿、`verify-css` exit 0、`pnpm test:exportimport` 51/0、dist `@grant` 恰 5 项。`/stars/mattn` 的条目收集由「0 个」变为「10 个」（4.12.0 首版只按 div 条目收集，该路由上一个都收不到、样式表都不注入；现为 div 路线优先、收不到再扫 `ul.repo-list > li` 的两条互斥路线）。

边界：

- 归属判定依赖无官方契约的页面 meta；一旦改名或移除，所有 stars 页（含本人页）都会退回只读/原生形态——功能降级，但无数据损坏、无写操作。
- 该页没有任何标签/备注时脚本完全不可见（无提示条的必然结果）；这是刻意的静默，TM 菜单仍在。
- 登出用户失去标签/备注可见性。
- 私有仓库在他人 stars 页是否出现、结构是否一致未实证；取不到标识符就跳过。
- `/stars/{login}` 的条目 DOM 与 profile 标签页不同，徽章按 best-effort（找不到条目即静默跳过，不报错、不猜）。
- `exportImport` 的 `user.id` 语义随命名空间修正一起变化：从「页面主人 id」变成「登录者 id」（4.18.0 起再变为 token 账号）。
- 同页内点击原生星按钮后 `on` 是否立即翻转未测；只读模式不依赖它。
- 回滚点：摘掉 `transformAndReveal` 的分派、删 `pageScope.ts` / `readonly.ts` / `readonly.css`、撤 `viewTeardown` 第 11 项；命名空间修正与只读模式互相独立，可单独回退。
