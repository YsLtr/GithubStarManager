# 2026-10-06 归属账号 = token 账号（4.18.0）

## 问题

风险 21：屏幕上的 stars 列表来自 `GET /user/starred`——**带 token**，所以那份数据属于 **token 账号**（官方明文：端点页「Lists repositories the **authenticated user** has starred」+「Personal access tokens **act as your identity** … when you make requests to the REST API」，见 [fine-grained GET /user 取证](2026-10-06-finegrained-getuser.md)）；而 4.12.0–4.17.x 把标签 / 备注 / 宽限期备份按**浏览器登录者**（`octolytics-actor-id`）隔离。两者一旦不是同一个账号，就会出现「屏幕上是 A 的列表、标签却记在 B 名下」：用户看到 A 的仓库，写下的标签落进 B 的命名空间，换个账号回来标签就「消失」了。

两个账号不一致是**官方承认的常态**，不是异常：浏览器可以同时登录多个账号，`gh` 官方文档记录过真实事故（"received credentials for wilmartin_microsoft, did you use the correct account in the browser?"），`GH_TOKEN` 也明文优先于已存凭证。

用户要求（2026-10-05 / 2026-10-06）：

- 备份条目应有归属标记；**标签 / 备注 / 宽限期备份只跟 token 账号走**。用户忽略账号不一致警告即视为知晓内容属于 token 所属账号。
- **不新增任何 UI**（不做归属 chip）；既有归属横幅要同时显示 token 账号与网页登录账号、表明差异，并在 token 变化或网页登录变化时重新弹出。
- 归属 id **不做会话级冻结**，改为「保存 token 时即确认该 token 对应用户 id」；零权限 fine-grained PAT 能否调 `GET /user` **必须实测**——已实测可用（本方案第 2 版的 worst-case 设计因此不再需要）。
- 前提：开发阶段、不存在任何已有用户 ⇒ 免迁移代码成立；该前提一旦失效，迁移结论立即作废（见 [清理迁移代码](2026-10-04-remove-migration-code.md)）。

目标版本 4.18.0。

## 分析

### 现状证据

| # | 事实 | 证据（file:line） |
|---|---|---|
| 1 | 隔离 id 当时取登录者：`getStorageUserId()` → `getViewerId()` → `meta[octolytics-actor-id]` | `src/storage/tags.ts:18-21`、`src/pageScope.ts:56-58` |
| 2 | 标签 / 备注键按该 id 分片，取不到 id ⇒ 读空 / 写 no-op（不回落裸键） | `src/storage/tags.ts:25-45`、`src/storage/notes.ts:9-25` |
| 3 | 宽限期备份是单份全局键 `stars_pending_delete`，`Record<repoId, entry>` 形态，无 owner 字段 | `src/constants.ts:35`、`src/types.ts:36`、`src/storage/pendingDelete.ts:9-14` |
| 4 | token 账号 id 只在 `GET /user`（异步）里拿得到；结果按凭证指纹缓存，命中即零请求 | `src/accountGuard.ts:141-168`、`src/accountGuard.ts:107-116` |
| 5 | 组合 B（有 token + 无登录会话）在 `hasWebSession()` 为假时直接早退，指纹缓存永不填充 | `src/accountGuard.ts:150-160` |
| 6 | 页面身份字段无官方契约；`getViewerId()` 有值即「浏览器有登录会话」 | `src/pageScope.ts:20-33`、旧 `AGENTS.md` 已知风险 13 |
| 7 | 卡片可编辑性只认「本人整表缓存成员关系 + 有登录者身份」，宁缺勿假 | `src/cardState.ts:75-83`、`src/cardState.ts:110-122` |
| 8 | `stars_full_sync_meta` 不记账号归属（风险 14 同源） | `src/types.ts:57-66`、`src/storage/repoCache.ts:15-18` |
| 9 | 归属横幅的关闭态键 = `<tokenId>#<sessionId>`；任一侧变化即重新武装；取不到 id 则每次都弹 | `src/ui/accountBanner.ts:40-51`、`src/accountGuard.ts:190-196` |
| 10 | 横幅文案已经同时点名 token 账号与网页登录账号 | `src/ui/accountBanner.ts:91-120` |
| 11 | `accountGuard` 的传递导入闭包不含任何 `src/storage/` 模块；`starWrites` 只 import `tokenConfig` / `pageScope` | `.pi/tmp/risk21-scout.md`（问题 1） |
| 12 | 导入导出层只经 `getStorageUserId()` 取包身份与归属校验 ⇒ 零代码改动即跟随新口径 | `src/storage/exportImport.ts:85`、`:197` |
| 13 | token 的写入点有两处（都直接 `gmSet(githubPat)`，不经同一个函数） | `src/tokenConfig.ts:94`、`src/starCheck.ts:62/:72` |
| 14 | `accountGuard` 求值点当时只有三处（Token 保存成功 / 桌面转换成功 / `runFullSync` 的 finally） | `src/index.ts:542/:555` 与既有记录 |
| 15 | 外部事实（PAT 身份语义、细粒度身份实测、会话 Cookie 写路径） | `.pi/tmp/risk21-research.md` |

### 外部事实（联网查证 + 真机实测）

| 事实 | 强度 | 结论 |
|---|---|---|
| 带 PAT 调 `GET /user/starred` 返回 token 账号的列表 | 官方明文 | 端点页「Lists repositories the authenticated user has starred」+「Personal access tokens act as your identity … when you make requests to the REST API」⇒ 屏幕上的列表就是 token 账号的 |
| 带 PAT 调 `GET /user` 返回 token 账号 | 官方明文 | 同上；官方 `gh` 仓库文档用 `gh api /user \| jq .login` 随 `gh auth switch` 变化证明「身份跟着生效 token 走」 |
| PAT 所属账号可用 `GET /user` 的 `id` 自证 | 官方明文 | `GET /user/{account_id}`「takes their durable user ID instead of their login, which can change over time」⇒ 用数字 id 当比对键正确（与 [token 账号比对](2026-10-02-token-account-match.md) 一致），login 只作展示 |
| 零权限 fine-grained PAT 能否调 `GET /user` | **已实测可用** | 官方两张权限表都不收录该端点、端点页无 fine-grained 字样（同一清单连 `GET /rate_limit` / `GET /meta` 这类免权限端点也漏 ⇒ 它是「权限映射清单」不是「可调用全集」）。用户 2026-10-06 真机实测：零权限 fine-grained PAT 调 `GET /user` 返回 200 且带 `id` ⇒ 不再按 worst case 设计，绑定路径对两类凭证都成立。`GET /user` 的文档位置不显眼（JS 渲染 + 小节折叠），一次联网复核曾报未能复现该引文，后经原始 HTML 剥标签证实该引文确实存在；既有 token 比对记录的这条依据未改（见 [fine-grained GET /user 取证](2026-10-06-finegrained-getuser.md) §2 / §5） |
| 仅靠会话 Cookie 打网页 `POST /{o}/{r}/star` | 无官方文档 | 社区实现一致证明靠会话 CSRF / nonce、未登录表单根本不渲染 ⇒ 动作记在会话登录者名下，但无契约（同向证据见 [网页端点写入](2026-10-01-web-star-endpoints.md)） |
| token 账号 ≠ 浏览器登录者是官方承认的常态 | 官方明文 | 多账号可同时存在于浏览器；`gh` 官方文档记录真实事故；`GH_TOKEN` 官方说明其优先于已存凭证 |
| 读通道与写通道身份可能不同（镜像错配） | 官方（读）/ 无文档（网页写） | classic 写 ⇒ token 账号；fine-grained 与网页回落 ⇒ 会话登录者 ⇒ **UI 文案不得声称「读写永远同账号」** |

### 关键取舍

- **为什么不能只加 `owner` 字段**：原实现行键就是 repoId，两个账号对同一 repoId 各有一条备份时抢的是同一个位置；加字段不会多出一个位置，只是把「静默覆盖」变成「有标记地覆盖」。**换个键才是隔离**（`stars_pending_delete_<归属id>`，与 `stars_tags_<id>` / `stars_notes_<id>` 同构）；分区之后「所属」由键名承载，再往条目里塞 owner 就是同一事实的第二份拷贝。
- **为什么绑定在保存 token 时**：`setTokenVerified(raw)` 是 token 的唯一写入点，顺序钉死为「先 `rememberTokenIdentity(fp, id)`（`GET /user` 成功即写）→ 再 `gmSet(githubPat, tok)`」。正常路径下「token 存在」蕴含「它的身份已知」，读路径只需查表；唯一例外是保存时确认失败的 `saved-unverified` 分支（有意为之）。这把三处分散的写入收敛成一处置信，并消除既有缺口：组合 B 下 `accountGuard.run()` 因 `!hasWebSession()` 早退、身份缓存永不填充 ⇒ 旧实现下这批用户根本走不到 token 账号路径。
- **为什么读路径不能再异步**：`getStorageUserId()` 被存储层同步调用（逐卡渲染路径），不得 await、不得顺手发请求（会同时破坏他人页零网络与省额度口径）。名字与签名不变 ⇒ `tags.ts` / `notes.ts` / `exportImport.ts` 的调用点零改动即跟随新口径。
- **为什么保留 3 行指纹快照**：绑定已在保存时完成；快照只在「保存时未能确认身份」这一种情况下起作用——防止网络恢复后同一个会话里键名从登录者翻转到 token 账号，导致刚写的标签读不到。快照按 token 指纹自失效，不是「记住 id」，也不是第二份绑定。
- **不迁移旧数据**：正常配置下两侧 id 相等 ⇒ 键不变、零影响；错号期间写在旧键里的数据不迁移也不删除，换回匹配账号即可再见。
- **判据分工**：数据面用 `getStorageUserId() !== ''`（数据归属谁），成员关系 / 可编辑性面用 `getViewerId() !== ''`（浏览器里有没有「我」）；两者都是存在性判定、都不做数值比较。决定「卡片能否编辑」问的是浏览器里有没有一个「我」，决定「数据写进哪个键」问的是这份列表属于哪个账号。
- **披露只用既有横幅**：`div.gsm-account-banner`（4.11.0 起就有）本就在文案里同时点名两个账号，各分支补一句归属说明（「标签、备注与取消 star 后的备份都属于 @&lt;tokenLogin&gt;」）；文案仍按写通道分叉，不得出现「读写永远同账号」。关闭语义不变。

## 方案

### 归属身份模块（新增叶子模块）

新增 `src/storage/accountIdentity.ts`，只依赖 `constants` / `gm` / `tokenConfig`：

```
fingerprint(tok)                           // 从 accountGuard.ts 原样搬来（FNV-1a，32 位）
getTokenIdentitySync(tok)                  // 按指纹查 STORAGE_KEYS.accountIdentity；纯同步、零网络、零写入
rememberTokenIdentity(tok, identity)       // 写同一张缓存
resolveTokenIdentity(tok)                  // GET /user 网络函数：
                                           //   200 ⇒ 写缓存并返回身份；401 ⇒ 走既有 notifyTokenIssue 并返回 null
                                           //   其余（403/5xx/429/网络）⇒ 返回 null（不写缓存，留给下次重试）
setTokenVerified(raw)                      // token 唯一写入点，见下
```

`src/accountGuard.ts` 改为 import 这些函数并删掉本地副本（`fingerprint` / `fetchTokenIdentity` / 缓存读写各一处），判定矩阵、文案、窄视口门一行不动；依赖方向单向（`accountIdentity → tokenConfig`），无导入环。不直接让 `storage/tags.ts` import `accountGuard`：那会让存储层依赖「网络请求 + token 失效上报」模块，并把 `starWrites` / `boot` / `utils` 拖进 `tests/exportImport` 的依赖闭包；叶子模块更小、更稳，也让「token 身份」只有一处实现。

### 保存 token 时即绑定身份

`setTokenVerified(raw)` 的契约：

```
raw 为空        ⇒ 清除 token（不确认；身份缓存条目按指纹键留着，无副作用）
前缀不合法       ⇒ 拒绝（既有行为）
resolveTokenIdentity(raw) 成功
                ⇒ rememberTokenIdentity(fp, id)  →  gmSet(githubPat, raw)
                   顺序不可颠倒：token 在存储里出现时，它的身份已经在缓存里
401             ⇒ 既有失效上报 + 拒绝保存（token 已死，保存无意义）
其余失败          ⇒ 仍然保存、身份留空、console.warn
                  （不得因为查不到身份就拒绝保存前缀合法的 token —— 身份查询已实测对两类凭证都可用，
                    走到这一支意味临时性故障（网络 / 5xx / 429 / 403），不是能力缺失；
                    拒绝保存会把一次网络抖动变成「用户存的 token 没了」）
```

`tokenConfig.saveToken` 的写入职责移交 `setTokenVerified`（本文件保留 `getToken` / 前缀判定 / 深链 / 失效上报）；`starCheck.promptForToken` 的两处直接 `gmSet(githubPat)`（清空 / 保存）改为调 `setTokenVerified`。

### 读路径：同步解析

```
getStorageUserId(): string
  tok = getToken()；fp = tok ? fingerprint(tok) : ''
  若 fp 与上次相同 ⇒ 返回上次结果        // 3 行快照，不是绑定，只是兜底
  id = (tok ? getTokenIdentitySync(tok)?.id : '') || getViewerId()   // 先 token 账号，再回退登录者
  记下 { fp, id }；返回 id（空串 ⇒ 调用方拒绝读写）
```

`getStorageUserId()` 的解析顺序：① `getTokenIdentitySync(getToken())?.id`；② 取不到 ⇒ `getViewerId()`；③ 仍为空 ⇒ `''` ⇒ 归属类存储读空 / 写 no-op（**不回落** `stars_tags` / `stars_notes` 这类无隔离旧键）。受影响的只有分区的三个：`tags` / `notes` / `pendingDelete`；`repoCache` / `langColors` / `fullSyncMeta` 不受该 id 门控（远端派生数据与展示性数据，不按账号隔离）。

### 宽限期备份按键分区

- `constants.ts`：新增 `pendingDeletePrefix: 'stars_pending_delete_'`；删除 `pendingDelete: 'stars_pending_delete'`（改后无任何读取者）。
- `storage/pendingDelete.ts`：加 `pendingDeleteKey()`；`loadPendingDelete()` → 归属 id 为空则 `{}`；`savePendingDelete()` → 归属 id 为空则 return + `console.warn`；其余六个函数（`getPendingInGrace` / `listRestorable` / `markRepoUnstarred` / `markRepoStarred` / `addPendingFromImport` / `cleanupExpiredUnstarred`）一行不改（都经由上面两个存取函数）。
- 不加 owner 字段，理由见上节「为什么不能只加 `owner` 字段」。

### 披露：只改既有横幅，不加任何新 UI

1. 双方身份与差异：`bannerMessage()` 两条分支已经同时点名 token 账号与网页登录账号，保留该形状并补一句归属说明「标签、备注与取消 star 后的宽限期备份属于 @&lt;tokenLogin&gt;」。
2. 按写通道分叉的措辞纪律不变：classic ⇒「通常落 token 主人」+ 明确回落路径（REST 403 且存在会话时会走网页端点）；fine-grained / 无 classic ⇒ 落登录者；不得出现「读写永远同账号」。
3. 任一侧变化即重弹：关闭态键 `<tokenId>#<sessionId>` 已做到（任一侧 id 变化 ⇒ 键变 ⇒ 重新武装；两侧任一取不到 ⇒ 键为 null ⇒ 每次都弹）；本任务补上登录切换场景的求值触发——新增第五个求值触发点 `visibilitychange`（此前四处：transform / Token 保存 / Token 清空 / `runFullSync` 的 finally；用户在本标签页外换了登录账号再回来时复评；**非 own 的 stars 页直接返回**，以保住 [他人页零网络](2026-10-03-other-stars-zero-network-grid.md) 硬约束）。只补触发，不加 UI。
4. 不做 chip、不做「不可关闭」：风险 21 段原先拟的「一处不可关闭、在数据所在处可见的归属显示」改为仅横幅；用户 2026-10-06 明确否定「在网格工具栏加一个不可关闭的归属 chip」，理由 = 不新增任何 UI；此后不得再提议它。

### `stars_full_sync_meta.accountId`（只写不判）

`types.ts` 的 `FullSyncMeta` 增 `accountId?: string`；`fullSync.ts:785-787` 整表同步成功落 meta 时写入当时的 `getStorageUserId()`；`hasApiData()` 与一切读门不碰它（避免 meta 缺字段就整页失去网格）。用途：归属显示 / 将来风险 14 的告警。

### 明确不做

1. 不新增任何 UI 节点（无 chip、无提示条、不加按钮）；披露只在既有 `.gsm-account-banner` 里做。
2. 不迁移任何旧数据；仅错号场景下旧的 `stars_tags_<登录者id>` / `notes` / 裸 `stars_pending_delete` 成为孤儿。
3. 不动 `setStarState()` 的静默分派（classic ⇒ token 主人；fine-grained / 无 classic ⇒ 登录者；classic 遇 403 permission-denied ⇒ 回落网页端点（登录者））；备份归属仍按读路径（token 账号）记录，与屏幕一致。
4. 不改 `exportImport.ts`。
5. 不引入读路径上的异步请求、不改同步关键路径、不在他人页发任何请求。
6. 不做风险 14 的告警（`accountId` 只写不用）。
7. 不自动重试保存时的身份确认，不因此改变前缀校验行为。
8. 不因细粒度凭证引入 unknown 兜底分支（已实测可用）。

### 影响面

| 文件 | 改动 |
|---|---|
| `src/storage/accountIdentity.ts` | 新增：`fingerprint` / `getTokenIdentitySync` / `rememberTokenIdentity` / `resolveTokenIdentity` / `setTokenVerified` |
| `src/accountGuard.ts` | 删本地 `fingerprint` / `fetchTokenIdentity` / 缓存读写，改 import；判定与文案不动 |
| `src/tokenConfig.ts` | `saveToken` 的写入职责移交 `setTokenVerified` |
| `src/starCheck.ts` | `promptForToken` 两处直接 `gmSet(githubPat)` 改为调 `setTokenVerified` |
| `src/storage/tags.ts` | `getStorageUserId()` 改为 token 身份 → 回退登录者 + 3 行指纹快照兜底 |
| `src/storage/pendingDelete.ts` | `pendingDeleteKey()` + 两个存取函数的护栏；其余不动 |
| `src/constants.ts` | `pendingDelete` → `pendingDeletePrefix` |
| `src/cardState.ts` | 数据面 / 成员关系面判据注释对齐（行为不变） |
| `src/types.ts` / `src/fullSync.ts` | `FullSyncMeta.accountId?`；落 meta 时写 `accountId`（一处） |
| `src/ui/accountBanner.ts` | 文案补归属句；补登录切换场景的求值触发 |
| `src/index.ts` | 登录切换求值触发 |
| `tests/exportImport/prepare.cjs` / `run.cjs` | 依赖闭包补 `storage/accountIdentity.ts`；补场景 |
| `scripts/token-identity-probe.cjs` | 新增：细粒度 PAT 调 `GET /user` 的只读复测探针（默认 dry-run） |
| 文档 / `package.json` | 新增 fine-grained 取证与归属记录；4.17.0 → 4.18.0 |

## 状态

- **已实施，4.18.0**（提交 `ada93cc`「fix(ownership): 归属账号改为 token 账号并分区宽限期备份（风险 21，4.18.0）」）。`src/storage/accountIdentity.ts` 为新叶子模块，`accountGuard` 改用；`setTokenVerified` 统一保存 / 清空 token 并先写身份；`stars_pending_delete` 改为按归属 id 分区；横幅补归属句与 `visibilitychange` 触发；`full_sync_meta.accountId` 只写不判。
- **验证**：`pnpm test:exportimport` **153 通过 / 0 失败**，新增两组：`[15]` 归属解析（归属 = token 账号、键名落在 `stars_tags_999`、组合 B 仍归 token、未命中回退登录者、身份缓存为空时皆空则拒绝导出）；`[16]` `setTokenVerified` 契约（401 不落库 / 200 落库且身份先于 token，按 `GM_setValue` 写入顺序断言 / 网络异常与 5xx 与「200 但缺 id」仍保存且身份留空 / 前缀非法不落库 / 空串清空 / 端到端归属跟随）。跨账号键分区互不可见与「同一 repoId 的两条备份互不覆盖」在既有 `[6]`。A/B 反证三处均实测变红：`getStorageUserId` 退回只用登录者、分区键退回全局单键、401 分支反转成「也保存」。夹具 own / other-profile（`fetch=0`、`writes=0`）/ `#narrow`（`gsm-*` 节点 0）全绿，未破坏 [窄视口惰性](2026-10-02-narrow-viewport-lazy.md) 与 [他人页零网络](2026-10-03-other-stars-zero-network-grid.md)。外部依据见 [fine-grained GET /user 取证](2026-10-06-finegrained-getuser.md)，复测探针 `scripts/token-identity-probe.cjs`（默认 dry-run）。
- **夹具教训**：分区改键后，夹具生成器仍把宽限期种子写进旧的无分区键，而产品代码只读分区键 ⇒ `other-editstate` / `own-unstar` 的只读回归锁与 `other-logout-pending` 的防泄漏断言全部变成「读空假绿」（批量脚本只看 `_errors`，不看语义值 ⇒ 报绿）。已修：种子改到分区键，并在这三组里加 `*_seedIsOnPartitionedKey` / `*_legacyKeyUntouched` 两条非空转守卫；关键实现细节：守卫不能只做返回值——批量脚本只判各组的 `*_errors`，所以这三组把守卫结论折进 `_errors`（`seedGuardErrors()` → `withSeedGuards(window.__errors)`），A/B 把种子改回裸键 + 重生成 ⇒ `R21_errors` 出现 `SEED-NOT-ON-PARTITIONED-KEY` / `LEGACY-PENDING-KEY-PRESENT`。与「场景不生效的表现是断言全绿」同源。
- **剩余问题 / 已接受代价**：
  1. 关掉横幅后页面上再无任何归属痕迹（不加新 UI 的必然代价）；缓解 = 任一侧身份变化即重新武装；其余时间只能查存储（`stars_account_identity`、`stars_full_sync_meta.accountId`）与 console 告警。
  2. 指纹缓存不是安全边界：能读写 GM 存储的人可以伪造它 ⇒ 归属 id 可被伪造；任何判定类用途都不得依赖它（`accountIdentity.ts` 模块注释已写明）。
  3. 保存时身份确认失败仍会保存 token：那一瞬间归属回退登录者，且只在本次页面会话内被快照兜住（快照键 = 凭证指纹 + 登录者，不是「记住 id」）；下次加载若确认成功，命名空间会切到 token 账号 ⇒ 该窗口内写的标签会「看起来消失」。**触发面比保存那一刻宽**：任何「token 已存在、但身份缓存没有这条记录」的状态（4.18.0 之前就配好的 token、身份缓存被清 / 被迁移丢掉）都会在该页面会话首次 `getStorageUserId()`（如 `ensureStarsSetup` → `cleanupExpiredUnstarred`）就把归属快照在登录者上，且整会话不再翻转。派生后果：该会话标签 / 备份落在登录者命名空间；「身份冷缓存时导出、缓存变热后导入」会因包内 `user.id` 与当前归属不同而被拒绝（自己的包导不回来）。这是有意选择（宁可一个会话内不翻转，也不要中途换命名空间）；开发阶段 / 无已有用户前提下这些窗口不可达，前提失效时此条必须重判。
  4. 永久窗口：组合 B（有 token、无登录会话）+ 身份从未确认 ⇒ `getStorageUserId()` 恒为 `''`，存储读空 / 写 no-op，且没有任何自动路径去补确认（`accountGuard` 在无登录者时早退）；只能靠重新配置一次 token（或先用登录态配一次）。与「有登录会话」的组合不同：后者下次加载就能自愈。
  5. 不迁移旧数据：正常配置键不变、零影响；错号期写在旧键的数据不迁移也不删除。
  6. `stars_repo_cache` 仍不按账号分区（风险 14 未解）：本改动只保证标签 / 备注 / 备份与列表同账号，卡片集合本身的归属留待风险 14；`stars_full_sync_meta.accountId` 是将来做告警的依据。
  7. 每次 `getStorageUserId()` 多一次 `getToken()`（= 一次 `GM_getValue`）：逐卡渲染路径下按卡片数线性增长（30 条约 30 次）；同类成本已登记为待立项，本轮不加读缓存。
  8. 细粒度 PAT 调 `GET /user` 无官方权限表依据：结论由真机实测支持（可用），但属文档空白的依赖，GitHub 有权收紧；届时表现为归属退回登录者，不误报、不阻断。
  9. `GET /user` 的文档位置不显眼：它在 `docs.github.com/en/rest/users/users` 的「Fine-grained access tokens for "Get the authenticated user"」小节里，JS 渲染 + 折叠，readable 类提取器容易整段漏掉（本仓库的一次复核就漏过，见 [fine-grained GET /user 取证](2026-10-06-finegrained-getuser.md) §5）⇒ 需要复读时用原始 HTML 取证，别据此改文档。
- **真机未覆盖项**（需用户在自己账号上做）：错号场景下横幅重弹、跨账号取标签、关掉横幅后换号再弹。
- **后续**：4.19.0 的 [API 目标 ID 优先](2026-10-06-id-first-targets.md) 只统一仓库请求目标；本记录的 token 账号、浏览器登录者与存储归属分工保持，仓库 ID 不能用来选择操作账号。当前实现说明见 [../README.md](../README.md)。
