# 2026-10-01 写路径：REST、网页端点与令牌入口

## 问题

脚本的 **REST** 写路径（`PUT` / `DELETE /user/starred/{o}/{r}`）只按 classic PAT 设计：fine-grained PAT 在任何配置下都无法对「不属于本人、也不属于本人所属组织」的公开仓库执行加星/取消星（实测 `403 Resource not accessible by personal access token`），GitHub App token 更彻底——官方 OpenAPI 对该端点标 `enabledForGitHubApps: false`。

由此带来三组问题：

- fine-grained PAT 用户与未配 token 的已登录用户如何获得写能力（加星/取消星、恢复）？
- 写请求如何节流、排队，失败如何分派而不静默？
- 配置入口如何同时照顾 classic 与 fine-grained 用户，并避免把用户引向无解方向？

## 分析

### REST 写路径为何只支持 classic PAT

- 官方原文：*"Only personal access tokens (classic) have write access for public repositories that are not owned by you or an organization that you are not a member of."*（<https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens>）。
- 同页 fine-grained 限制清单首条：*"contribute to public repos where the user is not a member"*；*"Tokens always include **read-only** access to all public repositories"*。
- 该限制只针对 fine-grained：所在列表标题为 *"some features currently will only work with personal access tokens (classic)"*，对照组仅 fine-grained；2025-03 GA changelog 亦将其列为 fine-grained PATs 的 feature gap。
- 官方 roadmap [github/roadmap#600](https://github.com/github/roadmap/issues/600) 已于 2025-12-22 以 `not_planned` 关闭；[#601](https://github.com/github/roadmap/issues/601) 仍 OPEN。
- GitHub App token 不可用：官方 OpenAPI `enabledForGitHubApps: false`（<https://github.com/github/rest-api-description>），社区症状为 `Resource not accessible by integration`。
- 同构案例：[Stack Overflow #76333420](https://stackoverflow.com/questions/76333420/)（fine-grained + `addStar` 公开仓库 → 同一错误串）；公开来源中不存在 fine-grained PAT 写他人公开仓库的成功样本。

### 凭证类型

- **OAuth app user token（`gho_`）**：官方凭证类型表定义为 Long-lived / Manual / User account，且 *"An OAuth access token is limited via **scopes**"*——与 classic PAT 同属 scope 体系，故 `repo` / `public_repo` 即可写他人公开仓库（实测：`gh` CLI 的 token 带 `repo`，可成功取消他人公开仓库的 star）。它的能力来自 **scope**，不是 `gho_` 前缀本身。
- **scope 取 `repo` 而非 `public_repo`**：`public_repo` 只覆盖公开仓库，会让私有仓库的 star 不出现在 `GET /user/starred` 里，被整表 diff 误判为外部取关；`repo` 消除该误判，代价是权限更大——这是刻意选择，文案需说明。
- **读路径不受限**：fine-grained 的读路径（`GET /user/starred`）正常；检测到 `github_pat_` 前缀时不拒绝保存（拒绝会让读路径也无法用）。

### 不采用的认证路线

- **在脚本内实现 OAuth Device Flow（自建 OAuth App）**：不采用。两个 device flow 端点与 github.com 同源（实测 `type: "basic"`，无需 `GM_xmlhttpRequest`；官方明确不支持 OPTIONS preflight，故跨源反而不可用），但代价明确：① 需维护一个 OAuth App；② 新注册 App 默认 8 小时 access token + refresh token（2026-08-14 changelog *"Short-lived tokens are enabled by default for all new applications."*），脚本需实现完整 refresh 生命周期；③ **50 次提交/小时按 client_id 全局共享**——分发型脚本的所有用户同一配额，第 51 人直接失败；④ GitHub 不支持 `verification_uri_complete`，用户仍须手输 8 位码，交互不优于现有预填深链；⑤ Acceptable Use §3 对「暗示与 GitHub 有关联」的冒充风险。收益（省去手动建 PAT）不足以抵偿以上成本。
- **内嵌复用 GitHub CLI 的公开 `client_id`**：不采用。Registered Developer Agreement §4(iv)(v) 禁止「登录页暗示与 GitHub 有关联」及「未明确披露而代用户执行 **starring repositories** 等操作」（举例即 starring）；技术上还会共享该 client_id 的 token 桶（10 tokens/user/app/scope），挤掉用户自己的 `gh` token，并可能被随时停用。
- **改用 GitHub App user token（`ghu_`）**：不采用。端点 `enabledForGitHubApps: false`，且受 installation 范围约束，覆盖不了任意公开仓库。

### 网页端点写回落

没有 classic/OAuth token，或 REST 写请求被 GitHub 拒绝（fine-grained 的先天缺陷）时，写路径改用 GitHub 网页自己的内部端点 `POST https://github.com/{owner}/{repo}/star`（`/unstar`）。它用 **Cookie 会话**认证，与 token 类型完全无关——这是 fine-grained 用户获得与 classic 用户同等 star/unstar 能力的现实手段，无需用户再去建一个 classic PAT。

- **触发条件**：写操作统一走静默分派——有 classic / OAuth（`gho_`）token → REST `PUT`/`DELETE /user/starred/{o}/{r}`；否则（无 token，或 REST 返回 `403 Resource not accessible by personal access token`）且存在已登录 github.com 会话 → 网页端点。两条通道对调用方接口一致，调用方不感知通道。
- **凭据**：Cookie 会话（`credentials: 'same-origin'`）+ 请求头 `GitHub-Verified-Fetch: true`。**不发送** `X-Fetch-Nonce`、**不发送** `X-GitHub-Client-Version`。页面 DOM 里已有该仓库表单时（单条操作）改读该表单的真实 `authenticity_token` 并随 `new FormData(form)` 一起发出；批量/离页仓库不取 per-form token——`authenticity_token` 是 per-form 且与 action+method 绑定（stars 页实测 60 个表单 → 60 个唯一值），逐个去读要多付一次 `GET` + 解析已 React 化的仓库页 DOM。
- **会话检测**：`document.body.classList.contains('logged-in')` **且** `meta[name="user-login"]` 的 `content` **非空串**。只看 meta 是否存在是错的（未登录时可能以空串存在）；`form[action$="/unstar"]` 不能当登录判据（它只说明该仓库已 star）。
- **成功判定**：`resp.ok`（通常 200）。不用 `{"count":"N"}`——它是仓库 star 总数的事后快照，不是本次动作的增量；同一字段名在 watch 端点返回 `{count: "1"}`，含义并不统一。4.9.0 初版曾「事后重读页面 `form[action$="/star"]` 方向确认」，4.19.0 审查删除：两种表单在当前原生页面同时存在，脚本的 fetch 不会更新原生 DOM，因此该检查不能证明写入方向；页面内与离页均以 HTTP 成功为准，未独立复核远端状态。
- **失败语义**：**422 = Rails CSRF 校验失败**（如 `InvalidAuthenticityToken`），且即便带了 `Accept: application/json` 响应体仍是 HTML → 必须 `resp.text()` 后再 `try { JSON.parse }`；403 = GitHub fetch 校验层。任何一条失败**即整批停止并报错**，**不自动重试**、不猜想，不得静默吞掉。
- **批量恢复**：脚本代发请求（不是「引导用户点原生按钮」）——一键「恢复选中」+ 恢复列表每行之后一个 star 按钮；两种入口都进同一个全局串行队列（变异请求间隔 ≥1s），进度可见、执行中可取消（取消只停后续，已发出的不回滚）。
- **通道优先级与失效降级是两件事**：优先级是「有 classic/OAuth token 就先 REST，否则/被拒才用网页端点」；失效降级指网页端点本身坏掉时往哪退——网页端点 → REST（若此时有可用 token）→ 引导 classic PAT 深链。两层都不留静默失败。按「以月为周期」设计失效（半年内已发生 ≥3 起有来源的前端改版事件：「改版多久失效一次」无量化数据）。
- **不向用户披露通道**：UI 与用户可见文案不出现「网页端点」「浏览器会话」「GitHub-Verified-Fetch」等实现细节；失败文案保持结果导向（如「恢复失败：权限不足」）。静默分派不等于静默失败：任何失败都必须报错。

### 写路径的真机实测（2026-10-01）

验证环境：真实 Chrome + 已登录 github.com 会话，目标仓库 `YsLtr/qq_warning`（自有、public，S0 = 未 star），在 stars 页内发起（目标仓库不在该页 DOM 内 ⇒ 真正的「离页」条件）。

| 验证项 | 结果 |
|---|---|
| 仅带 `GitHub-Verified-Fetch` + 86 字符随机占位 `authenticity_token`、离页仓库 | 成立，双向：`POST /star` → 200、`POST /unstar` → 200；API 复核 `GET /user/starred/…` 分别 204 / 404，确认真的改动了远端状态（star 数 3→4→3）。 |
| 422 回退前提（`GET /{o}/{r}` 原始 HTML 含 `form[action="…/star"]`） | 实测不成立：`GET /YsLtr/qq_warning` → HTTP 200、339 KB、`document.querySelectorAll("form").length === 0`（全 React 客户端渲染）。该回退必然拿不到 token，已从代码中删除。 |
| 对照：per-form token 在哪 | 原生 stars 列表页的原始 HTML 有 64 个表单 = 30 个 `action$="/star"` + 30 个 `action$="/unstar"`（与 live DOM 一致）——服务端渲染，只覆盖当页那 30 个仓库。恢复场景的仓库按定义不在 stars 列表里 ⇒ 从这里也取不到。 |
| `{"count":"N"}` 语义 | 观测到 4 → 3，与仓库 star 总数一致（3→4→3）；仍不作判据（快照≠增量，且 watch 端点同名 `count` 含义不同）。 |
| `context: 'user_stars'` 在 repo 作用域端点是否被接受 | 不报错（200）：两条写请求都带 `context=user_stars` 并成功。服务端是否据其分支仍不可知，故继续只作原样携带。 |
| classic PAT 创建页 `?scopes=repo` 预填 | 无法判定：`settings/tokens/new` 被 GitHub 的 sudo 门（"Confirm access"，passkey 验证）拦住，勾选状态不可观测（只剩 3 个 `input[name=scopes][value=repo][type=hidden]` 残片）。`description=GithubStarManager` 预填已确认生效。不得据此宣称 scope 预填可用或不可用。 |

由 422 实测不成立带来的设计改动（4.9.0 内已落地）：降级由三轮变两轮——「页面有该仓库表单 → 用它的真实 token；否则只带 VF 头」，两者都失败即报错。不改为「fetch stars 列表页找 token」的理由：代价 1.1 MB HTML（实测 stars 页原始 HTML 1,142,704 字节），而它只覆盖「当前列表页内的仓库」，恰好排除恢复场景的全部对象。

端点形态与凭据的三组对照（A = `X-Fetch-Nonce` + VF → 200、B = 仅 VF → 200、C = 两者皆无 → 422；决定性变量是 VF 而非 nonce，伪造 token 亦被接受）见 [网页端点实测](2026-10-01-web-star-endpoints.md)；三组对照的实测副作用是一次真实 unstar（`Ariestar/sivtr` 278 → 277），随后以 `POST /star` 复原至 278，状态已完全复原。表单提交形态与 per-form token 绑定见 [网页端点集成](2026-10-01-web-endpoint-integration.md)；422 语义与 `count` 语义也在后者的 Q4/Q5。认证与 token 无关的旁证：GitHub 网页调 api.github.com 时用的是服务端临时合成的内部 bearer token，不是 `_gh_sess` cookie，故「有登录态就能调 REST」不成立。

### 备选与取舍（写路径）

- **纯 REST**：不采用为唯一路径。它把 fine-grained 用户挡在写路径之外（该缺陷 GitHub 已宣布不计划补齐），而网页端点用同一份会话就能写。
- **纯网页端点（不保留 REST）**：不采用。会失去 API 契约（版本化、`X-GitHub-Api-Version`、废弃期）、失去 `x-ratelimit-*` 可观测性，且要求浏览器会话——无会话时完全不可用。故只作回落。
- **批量改为「引导用户点原生按钮」，脚本不代发**：不采用。用户明确要求实现一键恢复；该方案的零合规风险优势在用户知情后放弃，改为在技术上收紧（严格串行 ≥1s、进度可见、可取消、不自动重试、确认弹窗显示条数与预估耗时）。
- **依赖 `X-Fetch-Nonce`**：不采用。无 `GitHub-Verified-Fetch` 时缺它必 403，而 VF 单独即可通过 ⇒ nonce 是冗余变量，去掉可少读一次 DOM。
- **优先读真实 per-form token、VF 作兜底**：批量场景下不采用。那句话针对单条场景（表单已在页面上，读取免费）；批量下读取要额外付一次 `GET` + 已 React 化页面的 DOM 解析，方向相反。422 回退已于 2026-10-01 实测删除：其前提不成立，保留它等于保留一段必然失败的代码。

### 令牌入口与配置横幅

- **快速创建入口同时提供两条深链并写明区别**（用户 2026-10-01 要求）：classic 深链 `https://github.com/settings/tokens/new?scopes=repo&description=GithubStarManager`（`?scopes=` 预填官方文档未列，来源为社区实测，真机被 sudo 门拦住未能判定；不生效则退化为只开 `/settings/tokens/new` 并在 UI 写明「请在 Scopes 勾选 `repo`」），fine-grained 深链沿用官方 Template URL（`starring=write`）。文案只说明结果：classic = 读写都走官方 REST、对任意公开仓库可写；fine-grained = 读列表够用、写他人公开仓库被 GitHub 拒绝。`ghp_` 与 `github_pat_` 都接受保存。
- **403 的提示不得指向「检查 Starring 权限」**：应说明 fine-grained PAT 的先天缺陷并引导 classic PAT（`public_repo` 覆盖公开仓库、`repo` 另覆盖私有仓库）。401 仍是 token 失效，与 403 分派不同文案（官方：invalid credentials 返回 401）。
- **无 token 时 Sync 的入口是配置横幅**：原实现在点 Sync 且未配 token 时调用 promptForToken，原生 `window.prompt` 阻塞整页主线程（实测 JS 通道整体失去响应，重载才恢复；原生对话框属浏览器 chrome 层，不进合成帧，截图看不到，极易误判为「页面正常但无响应」）。prompt 式入口此前已按用户更正撤除，故改为 `notifyTokenIssue(...)` 打开配置横幅（TM 菜单入口仍保留 prompt）。顺带记下：`hasApiData()` 不检查 token（只看 `fullSyncMeta.lastFullSyncAt` + `count > 0`），token 被撤销后缓存网格照常渲染，且 4.9.0 起仍能经浏览器会话写星标。

## 方案

- **写路径抽象**（`src/starWrites.ts`）：`setStarState()` 静默分派。有 classic / OAuth（`ghp_` / `gho_`）token → REST `PUT`/`DELETE`；否则或 REST 权限被拒（`403 Resource not accessible by personal access token`）且存在已登录会话 → 网页端点 `POST /{owner}/{repo}/star`（`/unstar`）。Cookie + `GitHub-Verified-Fetch: true`；不发 `X-Fetch-Nonce` / `X-GitHub-Client-Version`；页面有表单时用真实 per-form token，离页只用 VF 头。成功判定 `resp.ok`；422/403/401/404 各自分派；失败即整批停止、不自动重试。
- **降级**：4.9.0 内由三轮改为两轮（删除 422 回退）；网页端点 → REST（若有可用 token）→ 引导 classic PAT 深链。
- **队列**（`src/mutationQueue.ts`）：全局串行、相邻写 ≥1000ms（按开始时刻算）、排队中可撤销、执行中不可撤销、失败分类（401 / 403 权限 / 403 限流 / 404 / 网络）；卡片星按钮与恢复窗口共用。
- **令牌入口**（`src/tokenConfig.ts` 与配置横幅）：两条深链 + 差异说明；`detectTokenKind` 接受 `gho_`；`ghp_` 与 `github_pat_` 都接受保存；403 文案不再指向「Starring 权限」；401 仍上报配置面板；无 token 的 Sync 用 `notifyTokenIssue` 打开横幅。
- **不向用户披露通道**：UI 不出现通道实现细节；失败文案结果导向；静默分派不等于静默失败。
- **不做**：OAuth Device Flow、内嵌 GitHub CLI 公开 `client_id`、GitHub App user token；不做纯网页端点、不保留 nonce、不做 422 回退；不引导用户点原生按钮；不自动重试。
- **合规定位**：一键批量恢复（AUP §4 "automated starring" / "large volume"）与静默分派不披露（RDA §4(v)）均由用户 2026-10-01 知情后接受，作为已知偏差保留；技术约束为严格串行 ≥1s、进度可见、可取消、不自动重试、确认弹窗显示条数与预估耗时。

## 状态

- **已实施**，4.9.0（2026-10-01，提交 `ba1420d`）；同日的真机验证与 422 回退删除见提交 `9960bac`。
- **验证（真机，2026-10-01）**：离页 + 仅 `GitHub-Verified-Fetch` + 86 字符占位 token 双向成立（`POST /star` 200 → API 复核 204；`POST /unstar` 200 → 复核 404；基线已复原）。详情页原始 HTML 实测 339 KB、0 个 form，422 回退前提不成立并删除。classic 创建页 `?scopes=repo` 预填受 sudo 门阻挡，无法判定；`description=` 预填已确认生效。`context` 服务端语义与 `{"count":"N"}` 官方定义仍无文档。限流实测（10 次变异 @1000ms、自有仓库、净状态不变）零 403/429，结论不改变 1000ms 默认间隔，见 [2026-10-01 限流实测](2026-10-01-ratelimit-measurement.md)。
- **验证（4.9.1 构建）**：`pnpm check` 通过（tsc --noEmit + build，dist 161.03 kB）。
- **遗留问题**：`GitHub-Verified-Fetch: true` 是无文档、无契约的玻璃地板，失效时网页写路径会直接报错，需回头改用 classic token；2026-10-01 起没有第二层安全网（原 422 回退经实测无效已删）。`context` 字段服务端语义未知；`{"count":"N"}` 无官方定义。批量请求数：两条通道都是每仓库恰好 1 个写请求。无 token 用户批量恢复若 VF 被收紧会直接失败。
- **后续变化**：4.19.0 起 ID 确认目标后才使用名称端点；Cookie 可见但 API 不可见时必须有同 ID 原生行/表单证据，离页无证据时明确失败（[2026-10-06](2026-10-06-id-first-targets.md)）。4.26.0 起异常仓库手动检查也经全局队列调用同一 `setStarState()`（[2026-12-16](2026-12-16-tombstone-manual-check.md)）。
- **回滚**：回退 `src/starWrites.ts` 的分派并只保留 REST，会让 fine-grained 与无 token 用户立即失去写能力；令牌仍保存在 `github_pat` 键，回滚不涉及数据迁移。
