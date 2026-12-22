# 2026-10-06 零权限 fine-grained PAT 调 `GET /user` 取证

## 问题

问题：**零权限 fine-grained PAT 能否调 `GET /user` 拿到账号 `id`？**

这不是细节，是 4.18.0「归属账号 = token 账号」的地基：标签 / 备注 / 宽限期备份的归属从页面登录者改为 token 账号，做法是在**保存 token 时**调一次 `GET /user` 拿数字 `id` 并以凭证指纹为键持久化（见 `src/storage/accountIdentity.ts` 的 `setTokenVerified` / `rememberTokenIdentity`，以及 [归属账号 = token 账号](2026-10-06-ownership-account-token.md)）。若 fine-grained PAT 拿不到身份，这条路径对「配了 fine-grained token 的用户」不成立，就得退回「归属 = 登录者」并接受风险 21 在这批用户身上继续存在。方案评审时用户明确要求：零权限 fine-grained PAT 能否调 `GET /user` **必须实测**。

另一个问题：既有 [token 账号比对](2026-10-02-token-account-match.md) 记录第 45 行把 `GET /user` 的免权限要求引为「官方端点页原文」；4.18.0 方案评审期间，一名联网复核的 researcher 子代理报告**未能复现**该引文，据此计划「修正那条依据」。需要独立复核是文档变了、抓取失败，还是引文本来就不存在。

## 分析

### 官方依据（原文取证）

出处：<https://docs.github.com/en/rest/users/users>。

在 `GET /user`（Get the authenticated user）的 fine-grained 小节下，官方原文：

> **Fine-grained access tokens for "Get the authenticated user"**
> …
> **The fine-grained token does not require any permissions.**

取证方式（可复现，不依赖浏览器渲染）：该页是 JS 渲染的，直接用 `curl` 抓原始 HTML 再剥标签定位即可。

```bash
curl -sSL https://docs.github.com/en/rest/users/users -o users-doc.html
# 剥标签后按出现顺序，看每句之前最近的端点标题 → 第 1 处 = "Get the authenticated user"
# （末 1 处落在内嵌 JSON 数据模板里，剥标签后会看到 "no_permission_sets" 之类字段名）
```

**计数要分清两件事**（2026-10-06 复核）：原始 HTML 里该句出现 **5 次**，但其中 1 次位于页面内嵌的数据模板（`"no_permission_sets":"…"`）里、不属于任何端点小节；**渲染后的正文里只有 4 次**，分属 4 个端点的小节（`GET /user`、`GET /users/{username}`、`GET /users`、`GET /user/{account_id}`）。属于 `GET /user` 的那一次紧跟在标题 `Fine-grained access tokens for "Get the authenticated user"` 之后。

同一页 classic 侧另有明文「A token without scopes still authenticates as the token's owner」。⇒ **两类已支持凭证（`ghp_` / `gho_` 与 `github_pat_`）都拿得到身份，不存在权限缺口。**

### 官方汇总页为什么「看起来没有它」

`endpoints-available-for-fine-grained-personal-access-tokens` 的 users 章节里没有 `GET /user`。解释（沿用既有 token 比对记录的交叉验证，非本次新增证据）：该页只收录**需要至少一项权限**的端点，声明「不需要权限」的端点一律不收录 ⇒ **漏列 ≠ 不可用**。以逐端点的参考页为准。

`GET /user` 的文档位置不显眼：它藏在端点页的「Fine-grained access tokens for "Get the authenticated user"」小节里，JS 渲染 + 折叠，readable 类提取器容易整段漏掉（本项目的一次复核就漏过，见下文方法学记录）⇒ 需要复读时用原始 HTML 取证，别据此改文档。

### 真机实测（2026-10-06）

方法：在 github.com 页面控制台里对一个**零权限 fine-grained PAT** 发一次 `GET /user`（只读、单次、token 不落盘）。

结果：**HTTP 200，响应带 `id`** ⇒ 归属解析对 fine-grained 凭证可用。

复测方式（本仓库自带探针，默认 dry-run 不发请求）：

```bash
node scripts/token-identity-probe.cjs --token-file ~/.pat        # 只打印计划
node scripts/token-identity-probe.cjs --token-file ~/.pat --run  # 真的发一次 GET /user
```

探针会打印 HTTP 状态、`id` / `login` 是否存在、以及 `x-ratelimit-remaining` / `-limit`（供确认额度成本）；**它绝不打印 token 本身**。探针纪律对齐既有只读探针：显式 `--run` 才发请求、token 从 `--token-file` 或环境变量读且绝不打印、只打这一个端点、打印状态 + id / login 是否在 + 限流头。

### 额度与降级

- 额度：`GET /user` 在 primary 限流下按**请求数**计 1（官方「1 点 / 5 点」表属 secondary 限流，不作用于 primary；与本仓既有 [限流实测](2026-10-01-ratelimit-measurement.md) 独立吻合）。4.18.0 起它只在**保存 token 时**调用一次，之后归属解析走指纹缓存（同步查表）⇒ 稳态零请求。
- 降级：身份查询失败（网络 / 5xx / 429）时不阻断——`setTokenVerified` 仍保存 token、身份留空，归属回退登录者并记录一条 console 警告；401（失效）则走既有失效上报链且不保存；403 也归入「仍保存」一支（同样只说明这次查不到，不足以判定 token 已死）。这条降级路径保留的意义不是「怕细粒度不可用」（已证可用），而是**怕临时故障变成「token 没存上」**。

### 方法学记录（避免下次改错文档）

4.18.0 方案评审期间，联网复核（researcher 子代理）曾报「**未能复现**既有 token 比对记录的那句官方原文」，并据此在方案里写下「修正该记录第 45 行的依据表述」。后续用**原始 HTML 剥标签定位**复核，证明**该引文确实存在**（见上节），子代理的判断是**抓取失败**（该页 JS 渲染 + 小节折叠，readable 抽取漏掉了该段）。

教训：文档类事实的「查不到」必须再换一种取数方式确认（原始 HTML / 另一种提取器）才能当作「不存在」；否则会以「纠错」之名把一条**正确**的依据改坏。因此既有 token 比对记录**第 45 行那条依据未做任何修改**（该记录本轮只改了一处：局限 2 补「4.18.0 字段已加」的注记）。

## 方案

- **结论：能。** 官方文档有明文（藏在端点页的 fine-grained 小节里），并且 2026-10-06 已真机实测。因此零权限 fine-grained PAT 与 classic 一样走「保存时绑定身份」路径，不为细粒度凭证引入 unknown 兜底分支。
- 实现落点：`src/storage/accountIdentity.ts` 的 `setTokenVerified(raw)` 在保存时调 `resolveTokenIdentity(raw)`（`GET /user`）→ 先 `rememberTokenIdentity(fp, id)` 再落库 token；身份查询失败仍保存并回退登录者；401 拒绝保存。
- 复测工装：`scripts/token-identity-probe.cjs`，默认 dry-run，供以后复核同一事实。
- 文档：保留既有 token 比对记录的官方原文依据；把本次实测与新证据写成这份取证；`../README.md` 的当前实现说明按 [归属账号 = token 账号](2026-10-06-ownership-account-token.md) 的口径引用。

## 状态

- **已证实并落地，随 4.18.0 生效**（提交 `ada93cc`）。依据由官方原文 + 2026-10-06 真机实测两部分组成；`scripts/token-identity-probe.cjs` 已入库（默认 dry-run）。
- **验证**：4.18.0 的 `pnpm test:exportimport` 153 通过 / 0 失败，其中 `[16]` 锁住 `setTokenVerified` 的写入顺序与失败分支（含 401 不落库、网络 / 5xx / 429 / 403 仍保存、200 但缺 id 仍保存且身份留空）；真机证据为一次零权限 fine-grained PAT 的 `GET /user` 返回 200 且带 `id`。
- **剩余问题**：细粒度 PAT 调 `GET /user` 不在任何官方权限表里，属**文档空白**的依赖，GitHub 有权收紧；届时表现为「该组合的归属退回登录者」（有 token 也可能按登录者分区），即「标签看起来没跟着 token 走」。不误报、不阻断，与归属校验的降级方向一致（见 [token 账号比对](2026-10-02-token-account-match.md)）；这是归属方案唯一一处依赖未文档化行为的读路径。另：官方页面是 JS 渲染且会改版，原文计数与位置只代表 2026-10-06 的快照；复读时以原始 HTML 为准。真机只验证了「零权限 fine-grained PAT 能拿到 id」这一件事，错号场景下的横幅重弹、跨账号取标签等仍需用户在自己账号上确认。
