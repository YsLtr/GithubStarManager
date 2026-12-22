# 2026-10-06 API 目标 ID 优先（4.19.0）

## 问题

用户要求统一仓库 / 用户 API 寻址，并按调查计划修改代码。统一目标应是：**仓库操作全链路携带数字 repoId，用户身份以数字 accountId 为主；名称用于展示、名称端点适配和缺 ID 时的降级。**

约束：

- 不能把所有 HTTP URL 都机械替换为 ID。GitHub 官方星标 REST 契约仍是 `/user/starred/{owner}/{repo}`，网页写端点也使用名称；先统一目标解析，再复用既有通道，不引入 GraphQL 写通道。
- 覆盖 `src/` 的所有 fetch、两个 `scripts/` 探针、目标来源、队列及导入恢复链路；历史 `.diag/` 实验脚本不作为线上请求入口，只更新仍在使用的夹具，不批量改写历史取证文件。
- 保持这些既有边界：[归属账号记录](2026-10-06-ownership-account-token.md) 的 token 账号 / 浏览器登录者分工（数据归属、写凭证和目标仓库是三个不同问题）；[他人页零网络](2026-10-03-other-stars-zero-network-grid.md) 与 [窄视口惰性](2026-10-02-narrow-viewport-lazy.md)；导入导出纯逻辑不联网；不做账号缓存分区（风险 14）或存储迁移。

根因是名字在多个网络边界被当作地址：写端点只收 `fullName`；恢复要求 `name` 含 `/`；`checkStarredGone` 把名称直接插值进 URL；队列用展示 label 去重；登出投影的 `repoId` 可能是 `owner/repo`；导入的 `repoNames` 只做 `includes('/')` 检查；探针按 `owner/repo` 拼请求并用 owner 文本对比 login。名称过期、被改名、被新仓库复用，都会让「操作的目标」与「屏幕上的卡片」错位。

## 分析

### 未统一的位置（调查时行号）

| 位置 | 当时行为 | 影响与处理方向 |
|---|---|---|
| `src/starWrites.ts:288` `setStarState` | 只接收 fullName，不接收 repoId | 调用方已有 ID，却在网络边界丢掉；改接目标对象 |
| `src/starWrites.ts:125` `restWrite` | PUT/DELETE `/user/starred/{owner}/{repo}`；分别 encode 两段 | URL 形状符合官方契约，但名称来自缓存；由 ID 解析当前名称后适配 |
| `src/starWrites.ts:112,211` 网页表单 / 写请求 | 按名称匹配 form/action，再 POST `/{owner}/{repo}/star或unstar` | 没有 ID 关联验证；统一解析目标、验证 form 与目标一致，再保留原 Cookie 通道 |
| `src/ui/cards.ts:113–144` | 无 name 不建按钮；持有 repoId，但只向写接口传 fullName | 改为 ID 可用即具备寻址条件，名称不再是硬门槛 |
| `src/restore.ts:33–44` | 即使有 repoId，name 不含 `/` 仍拒绝恢复；按 name 去重 / 写入 | ID-only 导入备份无法恢复；改为按 ID 入队、执行时解析 |
| `src/mutationQueue.ts:25–98` | label 同时用于展示和仓库去重；查询仅检查队列内未开始项 | 同 ID 改名无法去重；拆 key / label，并覆盖等待间隔与执行中的目标 |
| `src/fullSync.ts:346,699` | `checkStarredGone` 仅收 name，直接插值 URL，404 即取关 | 与写端点的校验 / 编码不同；旧名、旧名被复用可能核对错仓库；改为 ID 解析后查询，失败三态处理 |
| `src/domRepos.ts:102–106` | `repoId` 可能是数字 ID，也可能是 `owner/repo`（登出投影） | 不能把任意 repoId 字符串塞入数字 ID 路由；边界显式区分 |
| `src/storage/exportImport.ts:118,287` | repoNames 存名称；导入仅用 `includes('/')` 检查 | 名称质量检查不统一；保留文件格式，统一名称校验，名称降为提示 |
| `src/storage/pendingDelete.ts:62–89,213` | 缺 name 用 repoId 展示；注释规定补齐名称前不可恢复 | 展示回退可以保留，网络请求不能把展示值当地址；取消「无名不能恢复」限制 |
| `scripts/ratelimit-probe.cjs:270,337,434` | 各处按 owner/repo 拼请求 | 活跃工装同样需要按 ID 解析；保持默认 dry-run |
| `scripts/ratelimit-probe.cjs:293–316` | GET /user 后，用 owner 文本对比 login 判断自有仓库 | 用户侧真实的不统一点；改比仓库响应 owner.id 与 /user 的 id |

已经符合目标、或属于必要例外的：

- `storage/accountIdentity.ts:93`：唯一身份网络实现 `GET /user`，取得当前凭证身份；`accountGuard` 用数字 ID 比对。无需先查 login 或替换为 `/user/{id}`，后者不能证明凭证属于谁。
- `fullSync.ts:222,569`：`GET /user/starred` 的分页、探尾、进页检查统一走同一页面请求实现。这里的 `/user` 是当前凭证主体，不是用户名。
- `pageScope.ts`：页面身份数字 ID 优先、login / 路径回退，无网络。`/stars/{login}` 缺页面主人 ID 时继续本地回退，不为统一 ID 增加进页查询。
- `scripts/token-identity-probe.cjs`：`GET /user`，无需改目标。
- `langColors.ts:20,87`：固定的 linguist 静态资源下载，属于资源地址；保留，避免为取色引入仓库解析请求。
- `tokenConfig.ts` 的 PAT 配置链接、卡片链接及原生分页链接属于导航地址，不是 API 身份判定。

### GitHub 端点证据

核对官方 [REST OpenAPI 固定版本](https://github.com/github/rest-api-description/blob/836ce198db13a6fb194547e53eea99c6ddae495b/descriptions/api.github.com/api.github.com.json)（info.version = 1.1.4）。首轮匿名 GET 调查后，用户提供临时 classic PAT，完成 **36 次认证 / 匿名对照请求（含 4 次变异）**；测试目标已恢复基线。原始记录见 `../data/2026-10-06-api-target-measurement.json`（只读 20 次 GET，含 301 第二跳）与 `../data/2026-10-06-api-target-write-measurement.json`（16 次请求、4 次变异）。

| 端点 | 证据 | 结论 |
|---|---|---|
| `GET /user` | OpenAPI `users/get-authenticated` | 继续作为凭证身份来源 |
| `GET /user/{account_id}` | OpenAPI `users/get-by-id`；匿名 GET `/user/1` 返回 200、id=1、login=mojombo | 将来确实需要任意用户资料时可按 ID 查；目前产品没有该需求 |
| `GET /users/{username}` | OpenAPI `users/get-by-username` | 任意用户缺 ID 时可降级；不新增无消费者的封装 |
| `GET /repositories/{id}` | 匿名 GET `/repositories/1296269` 返回 200、id=1296269、full_name=octocat/Hello-World，未重定向 | 按数字 ID 解析当前全名可行，但该 OpenAPI **没有 `/repositories/…` 路由**，只算运行实证，不能宣称官方承诺 |
| GET/PUT/DELETE `/user/starred/{owner}/{repo}` | OpenAPI `activity/check-repo-is-starred-by-authenticated-user` / `star-repo-for-authenticated-user` / `unstar-repo-for-authenticated-user` | 官方契约要求名称；该版本未列数字 ID 星标端点 |
| POST GitHub 网页 star/unstar | 项目既有 [网页端点写入](2026-10-01-web-star-endpoints.md) | 继续沿用已验证路径；本轮未重新执行网页写入 |

本次新增确认：

- classic + repo scope 下，公共、私有仓库的 ID / 名称元数据查询均 200 且 ID 一致；同一私有仓库匿名查询均 404。
- 直接数字星标候选 `/user/starred/{id}` 的 GET/PUT/DELETE 均 404；另一候选 `/user/starred/repositories/{id}` GET 404（未对它执行写请求）；官方名称端点在正对照上正确返回 204，PUT/DELETE 后状态回读正确。**不采用该数字候选，也不在运行时先尝试它再退回名称。**
- 历史旧名 `github/linguist` 由 GitHub **301** 重定向到 `/repositories/1725199`，第二跳 200，响应当前全名 `github-linguist/linguist`；直接 GET `/repositories/1725199` 与 GET `/repos/github-linguist/linguist` 都返回同一 ID。ID 路由不仅可手工访问，也是 GitHub 的重定向目标；但当前 OpenAPI 未收录 `/repositories/…`，不把运行实证说成公开稳定契约。
- `GET /repositories/0` 返回 404（非法目标负对照）。自有仓库只取第一页（37 个公共、6 个私有），各选一个样本，不是穷举。
- 公共自有目标 `YsLtr/pi-subagents`（repoId=`1374101984`）写对照：初始 GET 404；`PUT /user/starred/1374101984` 404（状态未变）；`PUT /user/starred/YsLtr/pi-subagents` 204；`DELETE /user/starred/1374101984` 404（仍 204）；`DELETE /user/starred/YsLtr/pi-subagents` 204；收尾两次 GET 404，**已恢复原始未加星状态**。原始写记录的 `at` 是响应时刻，间隔由探针在每次实际 fetch 前控制，不用响应时间差充当请求开始间隔；探针后续补 `startedAt` 供复跑审计。

**仍未验证（实施前）**：fine-grained、Cookie 私有目标、人为改名与旧名复用、TM / CSP 实际可达性。浏览器尝试因 `visibilityState` 始终 hidden 在请求前退出（新开公共仓库页并 `Page.bringToFront` 两次回读仍不是 visible），不能记作浏览器通过；只验证过上述具体数字星标候选，不声称排除所有未知路由。不能把命令行的 CORS `*` 当作 CSP、TM 沙箱或 Cookie 私有仓库可达性的验证。

### 两次凭证补验

- **classic 实现层**：用户提供新临时 classic token，直接运行 `tests/api/prepare.mjs` 打包的实际 `api/repositories`、`mutationQueue` 与 `starWrites`，未在浏览器持久化凭证。目标 `YsLtr/pi-subagents`，给调用方正确 repoId 和刻意错误的名称 `deliberately/stale`，新实现按 ID 得到当前名称，PUT 204 后读取为已加星；DELETE 204 后读取为未加星。原始记录 `../data/2026-10-06-api-target-implementation.json`：**14 次请求、2 次变异**，`baselineRestored=true`。
- **fine-grained 私有仓库实网**：用户提供更新的全仓库 fine-grained token 和指定私有仓库，目标 `YsLtr/bilibili-API-collect`（ID `1144496611`），执行时故意传 `deliberately/stale` 名称。新 token 的 `/user`、私有名称元数据和 `/repositories/1144496611` 均 200；初始星标查询 404（已确认仓库可见，因此可判未 star）；PUT 204 后查询 204；DELETE 204 后最终查询 404。**共 14 次请求、2 次变异**，原始未 star 状态已恢复，报告不含 token（`../data/2026-10-06-api-target-finegrained-private.json`）。初始受限 token 身份 200，但私有仓库名称 / ID 均 404；classic 同仓库 200，公开仓库可读（`../data/2026-10-06-api-target-finegrained-access.json`）。仓库授权范围不足可表现为 404，不能据此断言仓库不存在。该实测使用 fine-grained + 无浏览器会话的 REST 分支，证明本方授权私有仓库的 ID-first 实现可用；不代表 fine-grained 能写任意他人仓库。Cookie 补验只打开用户指定仓库并读取会话 / 可见性：会话是 YsLtr、仓库页面可见，但新窗口 focus + `Page.bringToFront` 后 `document.visibilityState` 仍为 hidden，按真机验证规则停止，未发 Cookie 变异。

### 设计取舍

- **ID 是目标权威，名称是适配层**：有有效数字 ID 时优先 `GET /repositories/{id}` 并核对响应 id；星标 REST / 网页必须使用解析出的名称；`GET /user` 与 `GET /user/starred` 保留。
- **名称降级必须校验最终 ID**：已知 ID 时，旧名称降级也不能跳过最终 ID 校验；名称被复用导致 ID 不同即失败，不能写向复用旧名的新仓库。名称元数据 GET 必须支持 GitHub 的同 API 主机重定向（原生 fetch follow；浏览器 `manual` 是不可读的 opaqueredirect），重定向次数设上限，跨源跳转不携带凭证，并检查最终 API origin / id；已知 ID 的旧名称降级也不能跳过最终 ID 校验。
- **不盲目重试**：401、限流、网络失败、5xx 等不做无差别名称重试；ID 解析失败不能直接拿未经核验的旧名称发写请求。解析 404 不等于取关。私有仓库实测的 404 证明：404 降级只是一次受控查找，不能据此宣布目标不存在或自动转成取关。
- **Cookie 路径优先用原生证据**：本来走 Cookie 的操作可优先用当前原生行的「同数字 ID + 标题地址 + 精确方向表单」确认目标，包含接管后隐藏的原生行；没有这种证据才查 API。classic 元数据权限 / 不可见失败也只在有同 ID 原生表单时回落 Cookie。没有 API 可见性且没有原生证据的私有离页目标明确失败，不拿缓存旧名直接写。不能仅凭全文名称搜索就认定同仓库。
- **不是原子 ID 写入保证**：名称解析到实际写入之间若恰好改名 / 转移，仍有竞态；只有经验证的直接 ID 写端点或另行设计的 GraphQL 路径才能进一步解决，不能声称本方案彻底消除它。原生 DOM 本身也可能过期。
- **不复用长期名称映射**：解析结果只在一次操作内复用；并发解析可按「实际凭证上下文 + repoId」单飞。初版不增加长期持久化名称映射或跨账号负缓存，避免旧名再次成为事实权威；实施时也没有添加持久化名称缓存或单飞表（现有变异队列已串行、批量同步核对也串行，暂无需要额外合并的调用）。
- **成本**：一次普通操作通常多一次仓库元数据 GET；ID 路由 404 后名称核验可能再多一次。匿名解析受匿名额度约束，批量恢复需纳入预算。以本地旧名称直接拼请求可省掉这些 GET，但不能满足「ID 是目标权威」的要求。
- **权限差异真实存在**：同一私有仓库 classic 查询 200、匿名查询 404。因此 Cookie 私有恢复是必须保留的实施验收项，不是纯假设。

## 方案

### 新增模块与接入

- `src/api/repoTarget.ts`：纯校验 / 构造，负责目标规范化、名称验证、数字 ID 识别、ID 解析与名称端点适配。不读写标签 / 备注 / 整表缓存、不建 UI、不依赖 `accountGuard`。数字 ID 用字符串保存、按正整数字符串检查，不把含 `/` 的投影键或 GraphQL node_id 当作数字 ID；名称统一验证为合法 `owner/repo` 两段，拒绝额外路径、查询、片段和伪装的 URL，构造请求时逐段编码。
- `src/api/repositories.ts`：单独负责联网；导入逻辑不获得联网能力。存储、DOM 投影复用纯校验。
- 已接入 `starWrites`、`ui/cards`、`restore`、`mutationQueue`、`fullSync`；删除旧 name-only 核对实现。`setStarState(credential, target, wantStar)` 的 target 携带 `{ repoId?, fullName? }`。
- 在 DOM 入口把「数字 repoId」和「名称投影键」分开识别，不要求全库存储格式迁移；展示仍可使用原名字或 ID 占位。非法 ID 与缺 ID 分开，名称投影键只在入口转换，数字 ID 已知时不能被名称替代。

### 解析与降级规则

1. 有有效数字 ID：优先 `GET /repositories/{id}`，核对响应 id 与输入一致，取返回的当前 `full_name`。
2. 若该 ID 路由返回 404，且有名称提示，可尝试官方 `GET /repos/{owner}/{repo}`；**返回 id 必须等于目标 ID** 才能使用名称；不同 ID 即明确失败。
3. 401、限流、网络失败、5xx 等不做无差别名称重试；按既有失败分类返回。
4. 没有数字 ID、有合法名称：按名称查询仓库元数据，取得数字 ID 和当前 `full_name`，然后进入同一执行路径。没有稳定 ID 的这条路径无法追溯名字过去指向谁，这是名称降级的固有限制。
5. ID、合法名称都没有：明确失败，不发请求。
6. 解析结果只在一次操作内复用；不增加长期持久化名称映射或跨账号负缓存。

元数据读取的 **20 秒 deadline 覆盖响应头与所需正文**，结束时取消未消费正文。明确的 429 / `retry-after` 等限流信号在响应头阶段即失败；普通 403 读取正文识别 secondary rate limit。401 和限流放弃整个混合核对；普通资源权限 403 或网络失败只保留该项，其他已确认项可以提交。超时不会触发名称盲目重试。

### 队列、恢复与同步

- **队列拆 key 与 label**：数字目标用 `repo:<id>`，仅名称目标用规范化 `name:<owner/repo>`，label 只展示。队列维护等待及执行中目标，卡片和恢复走同一去重入口；名字目标解析出 ID 后也需检查冲突，两种别名不能分别排入同一仓库的写操作；同批队列已完成的别名也会被拦。元数据解析只发生在执行期，取消排队不发请求；保留 `.then` 的 handle 身份检查与失败回滚。
- **节流计到真实变异起点**：保留串行、1000ms 默认与不自动重试；每次实际变异（含 REST→网页降级）都经过 1000ms 间隔门，不能用「队列启动时间」替代真实请求断言。
- **恢复**：`restoreOne` 接受 ID-only 目标；远端成功后才 `markRepoStarred`；解析失败不动本地。已解析出的当前 name 应用于恢复条目的元数据，防止恢复后仍显示旧名；不改变 tags / notes 权威和导入分派规则。批量恢复遇到限流 / 凭证失效停止后续，其他单条失败继续。`repoNames` 仍是可选字段、schema v1 不变，现为名称提示，不再是手动恢复必备条件；导入逻辑不联网、不写仓库缓存。
- **名称键恢复的规范化**：名称键恢复先解析数字 ID，写前检查数字目标的缓存、标签、备注、备份是否占用，以及源名称活区是否有数据；写后再次检查。冲突保留备份，不猜测合并；远端已成功而本地冲突时明确告知两者状态。成功时缓存 / 标签 / 备注统一写数字键，删除源名称备份。这是当前操作的目标规范化，不是历史存储迁移；数字 ID 入口仍沿用既有恢复行为，不能把名称路径的占用检查宣称为所有恢复的事务保证。
- **同步核对**：`checkStarredGone` 改收目标对象，区分「元数据解析失败 / 404」与「已确认目标上的星标查询 404」；前者返回 unknown，不确认取关；后者保留既有星标状态语义及 GitHub 权限不可见的固有局限。混合扫描先完成全部单仓库核对，再提交本地 diff，避免解析走到一半额度耗尽时已经修改前几条；预算按每条最多三次显式读取预留，响应余量继续约束。全 304 和全正文扫描不增加逐仓库解析；全 304 早退不得新增请求，正文权威模式不逐仓库补查。已确认的当前名称同步刷新到缓存 / 恢复条目。
- **网页写**：仅以 HTTP 成功为证据；本页原生 star / unstar 表单同时存在，且 fetch 不会更新它们，已删掉无效方向复核。既有变异请求尚未加显式 deadline，仍可能长时间占用串行队列；本次超时修复不覆盖这项既有局限（后续版本另行处理）。
- **`repoNames`**：保留 schema v1 形状，降为名称提示 / 展示与缺 ID 的入口；导入保持纯逻辑。

### 探针、测试与文档

- 新增两个默认 dry-run 的探针：`scripts/api-target-probe.cjs`（GET-only，最多 40 次请求，重定向逐跳限制到 api.github.com，401/403/429 或低额度停止；`--run --out`）与 `scripts/api-target-write-probe.cjs`（选择 token 自有公共仓库，按 `owner.id` 校验，数字路由与名称路由串行对照，最后 GET 校验基线；最多 6 次变异，相邻变异开始至少间隔 1000ms；失败停止、恢复状态记为 unknown）。复跑方式：

```powershell
node scripts/api-target-probe.cjs
node scripts/api-target-write-probe.cjs
# 上面默认均零网络。实跑前通过进程环境安全设置 GITHUB_TARGET_PROBE_TOKEN：
node scripts/api-target-probe.cjs --run --out <新的只读记录路径>
node scripts/api-target-write-probe.cjs --run --out <新的写记录路径>
```

不覆盖原始记录；写探针会在自有公共仓库临时翻转星标并复原，不能当只读探针运行。若中断或 `baselineRestored` 不是 true，先核查记录中的目标与原始基线。
- 限流探针新增 `--repo-id`，P0 元数据解析、`owner.id` 校验后固定测量目标，不把预检请求混入旧变异统计；旧测量数字不改写。
- 测试：新增针对解析 / 请求 / 队列 / 同步的回归；ID-only 恢复、同 ID 两个名称的去重、取消后无网络、执行中去重、失败保留备份、队列继续推进、REST 权限失败按原通道规则降级、真实两次变异开始时间的间隔（含解析延迟差异与 REST→网页分支）、改名不误判取关、解析 404 不误删、旧名复用不核对错对象、额度中断时全表不落地、全 304 零新增请求。
- 文档：更新 `DEVELOPER`、导入分派的「repoNames 是唯一恢复地址」相关表述、归属账号的两种账号面边界说明；旧口径不静默覆写为已实施。同步修正 `starWrites` 文件头残留的「422 会取 token 重发」和错误的后缀匹配解释。

### 与既有口径的关系

导入的覆盖 / 分派规则不变（[导入分派与仓库名](2026-10-05-import-dispatch-and-repo-names.md)）；「缺 `repoNames` 无法恢复」由本改动解除（名称降为提示，ID-only 也能恢复）；变异队列的串行 / 取消 / 间隔保留并收紧到真实变异起点（[写入通道](2026-10-01-write-paths.md)）；token 账号 / 浏览器登录者的归属分工不变（[归属账号 = token 账号](2026-10-06-ownership-account-token.md)）；未增加存储迁移或风险 14 的账号缓存分区。

### 明确不做

不在本计划顺手实施：风险 14 账号缓存分区、GraphQL 分页、GraphQL 写通道、周期同步、UI 新归属提示或旧数据迁移。不添加持久化名称缓存或单飞表；不声称本实现是原子 ID 写入保证；Cookie 可见 / API 不可见且 DOM 也没有可验证目标的私有离页场景明确失败，这是比原先「凭缓存名直接写」更保守的行为。

### 实施顺序与验收

① 端点能力验证与解析器（探针、`repoTarget` 及独立测试；出口：给定稳定 ID + 旧名解析出同一 ID 的新名，名称被复用时不会指向不同 ID，记录未文档化路由的退路）；② 卡片与恢复写链；③ 同步核对与辅助链；④ 回归和文档。`pnpm check`、`pnpm test:exportimport`、build 后重跑夹具并更新请求 stub；确认场景非空转守卫生效、他人页初始 `fetch=0`、窄视口无注入、恢复与错误回滚；真实 API 加星 / 取关对照已通过且恢复基线，仍需验证卡片 / 恢复编排的完整行为（不能用 API 成功替代应用集成验收）。

## 状态

- **已实施，4.19.0**（提交 `678c753`「refactor(api): prioritize repository IDs for request targets」）。`api/repoTarget.ts` 纯校验 / 构造，`api/repositories.ts` 负责联网；接入 starWrites、cards、restore、mutationQueue、fullSync，删除旧 name-only 核对实现。Cookie 原生同 ID 行 / 表单可先于 API 使用，且包含接管后隐藏行；浏览器 GET 使用原生 follow（manual 会 opaque，无法照搬 Node 探针），最终检查 origin / id；变异禁止重定向。限流探针新增 `--repo-id`，不把预检请求混入旧变异统计。4.19.0 产物头由 `package.json` 生成，没有新增 GM grant 或 UI。
- **验证**：`pnpm check` 类型检查、构建通过；`pnpm test:exportimport` **153 通过 / 0 失败**；`pnpm test:api` 首轮 **24 组**通过（ID / name、404 / 错误目标、两通道、节流 / 取消 / 去重、ID-only 恢复、真实混合同步无部分提交、全 304），审查扩展后 **33 组**通过（含真实 ReadableStream + AbortSignal 超时、队列继续、名称恢复冲突，以及真实 fullSync 的普通 403 / 网络 / 401 提交矩阵）。A/B 反证：临时移除「返回 ID 必须匹配」守卫，回归以 `target-mismatch` 断言失败退出；源文件逐字节还原、重建后通过。mock 反证：unexpected / missing / check 三个独立子进程均退出 1，即使不调用 `done` 且产品吞掉 fetch 断言，也会在用例总闸报红。
- **真实请求验证**：classic 实现层 14 请求 / 2 变异（正确 ID + 刻意错误名称仍定位正确；PUT/DELETE 204，基线复原）；fine-grained 私有仓库 14 请求 / 2 变异（`YsLtr/bilibili-API-collect`，ID `1144496611`，基线复原）；classic 端点调查 36 请求 / 4 变异。前台夹具（stub 网络）7 组通过：other-profile、other-editstate、own-unstar、other-logout-pending、other-starstate、roundtrip、other-profile#narrow；场景 / 可见性门与分区种子守卫生效。fixture 只能验证交互，不当成真实网页写证据。
- **子代理审查与修复（2026-10-06）**：三名审查员分别检查覆盖、回退与稳定性。首轮发现并修复：非法非空 ID 被入口抹掉而退成名称；名称键恢复未统一数字落键；元数据超时只覆盖响应头；mock 断言可能被产品 catch 吞掉；旧网页方向检查把共存表单误作状态变化。修复后 API 回归扩展至 33 组。第二轮交叉复审（覆盖 / 超时与防假绿、目标 / 恢复 / 写前钩子、名称恢复冲突）未发现新增阻断问题。原生表单测试实际进入产品 `FormData(form)` 分支，但 Node 模拟字段复制，并非真实 Cookie 或浏览器 E2E；之前的 7 组前台夹具、classic 实网双向写入证据仍属修复前验证，本轮未重复实网变异。
- **剩余问题 / 未确证**：fine-grained 能写任意他人仓库未验证（仅本方授权私有仓库通过）；真实 Cookie 私有离页、TM 沙箱 / CSP、真实名称复用及解析到写入之间改名竞态尚未确证；既有变异请求当时无显式 deadline，不宣称所有请求均有界或无缺陷（后续 4.27.0 已补 20s deadline，见 [鲁棒性加固](2026-12-22-robustness-hardening.md)）；名称源备份在途更新时采用最新内容，不宣称逐字快照锁或跨标签页原子事务；Cookie 私有及 TM/CSP 仍不能宣称已通过。
- **回滚**：以提交 `678c753` 整体回退；存储格式未变（`repoNames` 仍可选、schema v1），未新增存储迁移。当前实现说明见 [../README.md](../README.md)。
