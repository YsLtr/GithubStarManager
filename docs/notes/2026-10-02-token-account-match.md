# 2026-10-02 Token 归属校验与不符警告

## 问题

4.10.0 及之前，脚本从不比对「脚本持有的 token 属于哪个账号」与「浏览器当前登录的账号」。写路径是静默分派的：有 classic / OAuth（`ghp_` / `gho_`）token 时走 REST `PUT`/`DELETE /user/starred/{o}/{r}`，落到 **token 主人**；无 classic token、或 REST 返回 fine-grained 的权限 403 且存在登录会话时，走网页端点 `POST /{o}/{r}/star`（Cookie 会话认证），落到 **浏览器登录者**。读路径（`GET /user/starred`）永远用 token。于是只要两侧分属两个账号：

- fine-grained token 属 A + 浏览器登录 B ⇒ 网格数据来自 A、操作记到 B，且方向相反（显示已 star → 点开发的是 unstar）；
- classic token 属 A + 浏览器登录 B ⇒ 读写在 A 上自洽，但脚本占位的是 B 的 stars 页面，用户看到的列表与页面上下文不符；
- 批量恢复（`src/restore.ts`）与卡片星按钮共用 `setStarState`，一并受影响。

缺口证据：浏览器侧身份此前只用于存储键隔离与导入包归属校验（`src/storage/tags.ts:6-9` 的 `getStarsUserId()` 读 `meta[name="octolytics-dimension-user_id"]`，消费者 `src/storage/exportImport.ts:138-147`）；会话存在性只判有没有登录（`src/starWrites.ts:93-99` 的 `hasWebSession`，仅 2 处调用）；token 侧身份根本不存在（全库无 `GET /user`、不读 `x-oauth-scopes`，`api.github.com` 引用仅 3 处且都是 `/user/starred*`）；保存 token 时无任何验证请求，唯一动作是 `runFullSync('button')`。

目标：补上归属比对；不符时在与现有配置横幅相同的位置显示一条**常驻、可手动关闭**的警告，说明风险并引导换 Token 或调整登录账号。

## 分析

### 比对键与浏览器侧字段

- **比对键是数字 `id`，不是 `login`**。两侧各取数字 ID：浏览器侧 `meta[name="octolytics-actor-id"]`（登录者），token 侧 `GET /user` 响应的 `id`。`login` 只用于文案。依据：官方文档 <https://docs.github.com/en/rest/users/users> 明文 `login` 可随时间改名、`id` 持久；用 `login` 会在用户改名后产生永久误报。
- **浏览器侧必须取登录者，不是页面主人**（第二轮审查实测）。页面 meta 里有两套身份：

  | 字段 | 自己的页 `/YsLtr?tab=stars` | 他人页 `/mattn?tab=stars` | 语义 |
  |---|---|---|---|
  | `user-login` | YsLtr | **YsLtr** | 登录者 login |
  | `octolytics-actor-id` / `-login` | 130123551 / YsLtr | **130123551 / YsLtr** | 登录者 id / login |
  | `octolytics-dimension-user_id` / `-login` | 130123551 / YsLtr | **10111 / mattn** | 页面主人 id / login |

  第一版误用 `octolytics-dimension-user_id`（即既有的 `getStarsUserId()`），打开任何他人的 stars 页都会把页面主人当登录者 ⇒ 假阳性，横幅断言「浏览器登录的是 @mattn」。取不到 `octolytics-actor-id` 时不回退到 `dimension-*`（回退等于恢复假阳性），一律判 `unknown`。证据：`.diag/probe-viewer-id.js`（登录态真机只读同源 fetch）。

### 事实基础

| # | 事实 | 来源 |
|---|---|---|
| F1 | `GET /user` 对 fine-grained PAT 不需要任何权限 | 官方端点页「The fine-grained token does not require any permissions.」 <https://docs.github.com/en/rest/users/users> |
| F2 | classic PAT 无 scope 也能认证成功 | 同页「A token without scopes still authenticates as the token's owner」 |
| F3 | 官方汇总页 `endpoints-available-for-fine-grained-personal-access-tokens` 漏列 `GET /user`；该页只收录「需要至少一项权限」的端点（两组反例交叉验证）⇒ 漏列 ≠ 不可用 | 官方文档 + 反例验证 |
| F4 | 响应含 `login` 与数字 `id`；`id` 持久，`login` 可改名 | <https://docs.github.com/en/rest/users/users> |
| F5 | `GET /user` 在 primary 限流下按请求数计 1（「1 点/5 点」表属 secondary，不作用于 primary） | 官方文档 + 本仓库 2026-10-01 的限流实测（见 [限流实测](2026-10-01-ratelimit-measurement.md)） |
| F6 | 真机实测（2026-10-02，已登录 Chrome）：`meta[name="user-login"]` = `YsLtr`、`octolytics-dimension-user_login` = `YsLtr`、`octolytics-dimension-user_id` / `octolytics-actor-id` = `130123551` | `.pi/tmp/research-token-identity.md` §4.1 |
| F7 | 这些 meta 无官方契约：`octolytics-*` 是 GitHub 自家埋点（员工 2013 年公开说明 <https://github.com/pengwynn/pingwynn/issues/6>）；`csrf-token` 曾是惯例、今天已完全消失 | 报告 §4.3 |
| F8 | `github-url-detection` v11.2.4 仍用 `meta[name="user-login"]` 取 `getLoggedInUser()`；refined-github 已实现同构比对（token 的 `GET /user` `.login` vs 登录用户） | <https://github.com/refined-github/refined-github/blob/main/source/github-helpers/github-token.ts> |
| F9 | 不存在「用浏览器会话查当前账号」的官方 API；从已登录页面对 `api.github.com` 发带凭据请求被 CORS 拦死（`ACAO: *` 且无 `ACAC`） | 官方文档 + 本机实测 |
| F10 | GHES / SAML SSO 下的 meta 行为未确证 | 报告 §4.4 / §8 |

⇒ token 侧身份只能靠新增一次 `GET /user`；浏览器侧只能靠无契约的 DOM meta，故必须有「取不到就不判定」的降级路径。

### 求值点与判定条件

- **只在「有 token + 有登录会话 + 两侧数字 ID 都取到」时判定**。其余组合一律不判定：有 token 无登录会话 ⇒ 写路径只有 REST、账号由 token 唯一决定，无错号风险；无 token ⇒ 本期不判定。
- **取不到身份 = `unknown`**，既不冒充「相符」也不误报「不符」；`GET /user` 返回 401 时不走归属告警，而走既有的 token 失效上报链（`notifyTokenIssue` → 配置横幅）——失效与归属不符是两件事。
- **不阻断写路径**。检测到不符时只显示警告横幅，卡片星按钮与批量恢复照常工作。理由：网页端点通道是 fine-grained 用户获得写能力的唯一现实手段（见 [写路径](2026-10-01-write-paths.md)），且用户可能刻意让 token 与浏览器登录分属两个账号（个人号读、工作号写）。是否处置交给用户。
- **求值点**（fire-and-forget，不得进入 `runFullSync` 关键路径或影响同步状态）：桌面转换成功出口、Token 保存成功后、**Token 清空时**、`runFullSync` 的 `finally`（同步链上唯一全覆盖点）；4.18.0 追加第五处 `visibilitychange`（账号可能在本标签页之外被换掉）。清空 Token 这一处走 `setTokenIssueHandler → notifyTokenIssue` 链，因为清空不进转换、不进 `setTokenSavedHandler`，而 `runFullSync` 的无 token 早退发生在 `try` 之前（`finally` 不执行）。

### 不采用的做法

- **用 `login` 比对**：改名即永久误报，唯一出路是重配 token。
- **每次写操作前校验**：每次写多 1 次 primary 请求，并把「身份不符」混进写路径的失败语义（见 [写路径](2026-10-01-write-paths.md) 划定的失败文案口径），使「静默分派」变成「静默失败」；只防配置层面的结构性错号。
- **周期性轮询身份**：meta 变化本身没有事件，轮询纯耗额度（窄视口进页自动同步的 2s 定时器都因纯耗额度被门掉）。
- **阻断写路径**：理由如上。
- **复用 `.gsm-setup-banner` 类名**：该名称出现在 4 条撤除路径上（横幅内联保存后、Token 保存回调、同步成功后、`viewTeardown` 第 3 项），复用会让归属警告在「保存了新 token」「同步成功」时被静默删掉且再无重建时机。
- **内联 token 输入框**：配置横幅已有一整套填 token UI 与保存链，复制一份等于两个保存状态机；横幅改为指向既有配置面板。
- **自动切换凭证 / 多 token**：会悄悄改变数据来源账号，是更危险的静默行为。

### 发布前两轮独立审查

两轮独立审查修复的问题（原始记录按轮分别记为 2 P1 + 3 P2 与 2 P1 + 1 P2，编号与分级有重叠，按问题归并如下）：

1. **P1 异步返回后没有复判 ⇒ 收窄视口后残留可关闭横幅**：求值只在进入时判一次视口，慢网下 `GET /user` 在途期间把窗口拖到 `<768px`（teardown 已跑完），延迟返回的 mismatch 会在手机上重新建出 `role="alert"` 的完整样式横幅（横幅 CSS 在 `@media` 之外），且再没有任何东西会撤掉它。修：`mountAccountGuard` 捕获 `currentGeneration()`，resolve 后**世代复判 + 视口复判**。实测：在途收窄 → teardown 后 banner 0 / grid 0 / `gsm-*` 节点 0 → 释放请求（延迟 resolve）后仍为 0；拖回桌面则横幅正常重现。
2. **P1 文案无条件断言「加星会记到浏览器登录账号」，classic 场景下是错的**：classic 场景会被引向无收益的换号操作。修：`AccountVerdict` 新增 `writeTarget`（`isClassicCredential(token)` 决定），文案按通道分叉。同轮复审又更正了第一版修法：写通道是**按次**决定的——`setStarState` 在 REST 返回 403（非限速）且存在登录会话时会回落网页端点（`src/starWrites.ts:283`），那一次写就落到登录者名下。实测（`.diag/assert-account-fallback.js`，跑真代码）：

   ```
   DELETE https://api.github.com/user/starred/owner3/repo3   → 403 非限速
   POST   /owner3/repo3/unstar                               → 回落网页端点 ⇒ 落到 @smoke-user
   fellBackToWebEndpoint = true
   ```

   ⇒ 最终措辞：classic 分支说「**通常**也记到 @A（不会改动 @B）……若 @A 的 Token 被 GitHub 拒绝，操作会改以 @B 的身份进行」；fine-grained 分支落点确定（有会话时只走网页端点、失败不跨通道回落），可直说「会记录到 @B」。只有 fine-grained / 无 classic 那条路允许做确定性断言。
3. **P1 清空 Token 后过期警告不撤**——修：`index.ts` 的 `setTokenIssueHandler` 内一并 `mountAccountGuard()`。实测（走真实 TM 菜单入口 + 真实 `promptForToken`，prompt 返回空）：`pat=""` 且归属横幅 0。
4. **P1 非本人 Stars 页假阳性 + 把页面主人说成登录者**——见上文比对键的实测表；改用 `octolytics-actor-id`，取不到时不回退。实测：他人页 + token 属 42（≠ 登录者 999）⇒ 弹且说 @smoke-user；他人页 + token 属 999 ⇒ 不弹。
5. **P2 关闭后换回旧组合，屏上残留另一对的横幅**：`showAccountBanner` 的 `isDismissed` 早退前补 `removeExisting()`。实测：「42#999 → 关闭 → 77#999 → 回到 42」不再残留 77 的横幅。
6. **P2 清空 token 后横幅不撤**：「取不到身份」与「确定没有 token」原本合并成同一个 `unknown`，而 `unknown` 口径是「不得抹掉警告」；修：`AccountVerdict` 新增 `hasToken`，`mountAccountGuard` 在 `match` 或「`unknown` 且 `!hasToken`」时撤节点，其余 `unknown`（含判定异常，保守取 `hasToken: true`）仍不动作。实测：清空 token + 重新求值 ⇒ banner 0。
7. **P2 未接入 `setHideListsRepositionHandler`**：横幅不跟随「隐藏 Lists」开关重挂；修：新增 `repositionAccountBanner()` 并在该 handler 里一并调用，切换后 banner 仍为 1。
8. **P2 `AccountMatch` 是零消费者 export**：改回模块内类型。

**第二轮**（端到端实测）再抓到 2 个 P1 + 1 个 P2，全部已修：清空 Token、身份字段语义两条都说明第一轮的修复在真实触发链上不成立——只测「重新求值后是否正确」会漏掉「产品从不重新求值」。

## 方案

- **判定与缓存**（新模块 `src/accountGuard.ts`）：唯一入口 `evaluateAccountMatch()`，返回 `AccountMatch = 'match' | 'mismatch' | 'unknown'` 与 `tokenLogin` / `sessionLogin` / `writeTarget` / `hasToken`。首行 `if (!isDesktop()) return { state: 'unknown' }`。token 侧：`fnv1a(token)` 指纹查 `stars_account_identity`，命中且两侧 id 不同直接 `mismatch`（零请求），相同直接 `match`（零请求）；未命中发 `GET https://api.github.com/user`（`Authorization: Bearer`、`X-GitHub-Api-Version: 2022-11-28`），成功写缓存 `{[fingerprint]: {id, login}}`，失败（401/403/网络）判 `unknown` 且不写缓存，401 同时调既有 `notifyTokenIssue`；模块级 `inflight` 单飞。
- **身份字段**：浏览器侧 `octolytics-actor-id`（登录者）与 `octolytics-actor-login` / `user-login`；两者 id 任一为空 ⇒ `unknown`；`hasWebSession` 从 `starWrites.ts` 导出复用，避免两份判据漂移。
- **警告 UI**（新模块 `src/ui/accountBanner.ts`）：`div.gsm-account-banner`，与配置横幅同一落位规则（复用 `placeSetupBanner` 的 Lists 槽位 / 网格列顶分流，host = `getStarsMainColumn() || document.getElementById('user-starred-repos')`），但**不复用** `.gsm-setup-banner` 类名。`role="alert"`；只给两个控件：打开既有 Token 配置面板、关闭。原设想的 classic 创建页深链按钮已按用户要求移除——配置面板里本就有同款深链，且同时给出 fine-grained 深链与粘贴行。
- **关闭态**：`stars_account_banner_dismissed = <tokenId>#<sessionId>`；同一对账号不再打扰（重开页面也不弹），组合一变立刻重新武装。该键属页面级偏好，不随视口回滚。
- **存储键**：`stars_account_identity`（`{[fingerprint]: {id, login}}`）与 `stars_account_banner_dismissed`，均为非敏感键（存哈希与数字 ID），按既有 `stars_*` 前缀约定。
- **文案**：只讲后果（数据取自谁、操作记到谁、两边会不一致）与两条可执行出路（换匹配的 Token / 改用 token 所属账号登录），不出现「网页端点 / 浏览器登录会话 / GitHub-Verified-Fetch / REST」等实现词；classic 分支用「通常」并补写 403 回落，fine-grained 分支可确定性断言。
- **窄视口**：求值首行判视口，窄视口直接返回 `unknown`（不建节点、不发请求）；横幅样式位于 `base.css` 媒体查询之外，靠 JS 门守；跨断点变宽时由既有 `transformAndReveal(false)` 重新求值。异步返回后世代复判 + 视口复判。
- **回滚**：`viewTeardown.ts` 第 3 项选择器串追加 `.gsm-account-banner`；关闭状态键与身份缓存键不随视口回滚；无新增持久监听、定时器，横幅上的监听随节点销毁。
- **4.18.0 的后续变化**：`stars_full_sync_meta.accountId` 已加（只写不判）；归属账号改为 token 账号（取不到才回退登录者），宽限期备份按同一归属分区；求值点增加 `visibilitychange` 第五处。详见 [归属账号](2026-10-06-ownership-account-token.md)。
- 版本 4.11.0；改 `src/constants.ts`、`src/accountGuard.ts`（新）、`src/ui/accountBanner.ts`（新）、`src/styles/base.css`、`src/index.ts`、`src/fullSync.ts`、`src/viewTeardown.ts`、`src/starWrites.ts`。

## 状态

已实施，版本 4.11.0。验证：`pnpm check` 绿；`node scripts/verify-css.cjs` exit 0；`pnpm test:exportimport` 51/0；dist `@grant` 恰 5 项；10 个仿真场景（含新增 `otherpage` / `otherpage-match`）与两组修复针对性断言全绿，`__errors` 全空；真实入口（TM 菜单 + `promptForToken`）验证清空 Token 后 `pat=""` 且归属横幅为 0。

边界与已知局限（知情接受）：

1. **页面身份 meta 无契约**：若 `octolytics-actor-id` / `user-login` 被移除或改名，功能静默失效（判 `unknown`，不弹任何东西），脚本其余行为不变——有意的降级方向：失效 = 退回今天的行为，不是满屏误报。不得为此回退到 `octolytics-dimension-user_id`（那是页面主人）。
2. **「无 token + 有登录会话」不告警**：该组合下网格缓存可能来自上一个账号；4.18.0 起已写 `stars_full_sync_meta.accountId` 但只写不判，现有读门与告警行为不变。
3. **GHES / SAML SSO 下 meta 行为未确证**：可能完全失效（仍为 `unknown`，不误报）。
4. **多标签页不同步**：一个标签换了 token，另一个标签的关闭态与身份缓存不即时同步。
5. **不符时仍允许写**：代价是用户知道有风险仍可能误操作，由横幅文案写清后果缓解。
6. `login` 仅用于文案；响应与页面 meta 的 login 若因改名不一致，判定仍以 id 为准。

验证依据另见 `.diag/` 工装（`assert-account-fallback.js`、`probe-viewer-id.js`），完整查证报告在 `.pi/tmp/research-token-identity.md`（gitignore，可重新生成）。回滚：`git revert` 本次提交即可；不涉及存储格式迁移（新增两个键，旧数据无该键时按未命中处理）。
