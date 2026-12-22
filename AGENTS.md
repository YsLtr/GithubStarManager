# GithubStarManager — Agent Handoff

> **权威分工（本文件不重复它们的内容）**
> 架构 / 模块职责 / 数据流 / 存储模型 → **`DEVELOPER.md`**；历史过程 → **`git log`**；决策全文与依据 → **`docs/adr/0001`–`0019`**；实施计划与逐条验证 → **`docs/plans/`**（历史在 `archive/2026/`）；可复用的验证数字 / A/B 反证 → gbrain `people/me`。
> 本文件只留四样：**下一轮交接、当前状态、仍生效的硬口径、调试要点与下一步**。

---

## 本轮交接：4.27.0 —— 中断/崩溃鲁棒性加固（D42）

交接时间：**2026-12-22 15:40 +0800**；分支 `master`。

- **问题**：用户要求审计“进行中的操作”在取消、关窗、崩溃/断电下的中间状态与恢复/清理；审计报告 `docs/robustness-audit-2026-12-16.md`，方案 `docs/robustness-fix-proposals-2026-12-16.md`。核心结论：所有存储写入是多个 GM 键的顺序写，没有事务/日志/锁；恢复方向的写序、unstar 的覆盖、默认值回灌、无 Token 无对账、多标签 RMW 是主要风险。
- **用户裁定**（2026-12-22）：① 接受“24h 到期后等一次成功同步确认才删除”；② 合并按 **pending 优先 + 并集**；③ **不做**跨标签页锁/异步化；④ 换 token 后已排队/已打开的操作**用旧凭据完成**；⑤ **允许** `pagehide` 自动提交内联草稿。
- **数据交接**（`src/storage/pendingDelete.ts` 是唯一实现）：恢复改为“先并集补活区 → 写 cache → 最后删 pending”；`markRepoUnstarred` 合并式写 pending（保留未过期计时，空不覆盖非空，pending 优先并集）；`reconcilePending()` 在加载时收敛 `cache+pending`、孤儿活区，同步 C 段/清理路径复用同一合并规则就地收敛；全量同步 B/C 用 `findPendingKey` 支持数字键与名称键，C 段对 cache 已有且远端仍存在的 pending 补活区并删；`markRepoStarred` 不覆盖 cache 已有元数据、清旧墓碑，**并把名称键 cache 并入数字键**；卡片成功提交用远端解析出的数字 ID（名称键卡片也不会再新建名称键 cache），`markRepoUnstarred` 可带 `extraCacheKeys` 清源缓存/活区；`prepareResolvedRestore` 支持旧凭据/归属，并在提交时按源键/全名找 pending。
- **清理语义**：`listRestorable`/`getPendingInGrace` 不再按墙钟隐藏过期项；加载只做“重复安全”清理；完整删除只在成功且内容有变化的同步后（`cleanupExpiredUnstarred({confirmed:true, owner})`）；全 304 不算确认；无 Token 不删；名称键 pending 不自动删（只人工恢复）。
- **存储层**（`src/gm.ts`）：哨兵默认值判断 GM 缺键（合法 `{}` 不再被旧镜像复活）；LS 镜像改为**每键信封** `{__gsmMirror:1, dirty, value}`（dirty 与值同一个 LS 键，不再有“先镜像后标记”的崩溃窗）；GM 写失败/缺席时写 dirty 镜像，读取优先 dirty 并回写；GM 成功时 dirty 清除（崩溃在 GM 成功与清 dirty 之间时两者同值，无害）；GM+LS 双失败保留旧镜像；GM 读失败时不拿 LS 覆盖 GM；敏感键永不读写镜像；`gmSet` 返回 `{ok,gm,ls}`；编辑器/导入/Token 保存失败可见（`save-failed`/不报成功/保持编辑态）。
- **同步**：`buildLocalSlices` 排除墓碑（实测修复 hybrid 304 误清墓碑、计数错位）；meta 紧贴 cache 写入（先于通知/重绘）；提交失败抛错、不再谎称“未改动任何数据”；`isSyncRunning`/`waitForCurrentSync` 供导入协调；owner 在同步开始时捕获；归属中途切换时不发旧账号的简报/恢复通知、不重画网格；清理删除 pending 时补一次重绘（避免卡片停在只读）。
- **导入/导出**：导入先在内存规划四张最终 map、每键只写一次；新增 `stars_import_state` marker（成功清空、失败保留并在下次 Stars 页提示重导；当前归属为空时不消费别人的 marker）；墓碑段遇本地 pending 跳过；导入互斥、预同步等待在途同步；**确认导入时捕获 `pkg.user.id` 与 token，预同步也用它**（换 token 后不拿 B 的星标列表决定 A 的数据去向）；导入/导出按 `pkg.user.id`；导出固定 owner；`GM_download.onerror` 接入、导出整体 try/catch。
- **凭据/归属**：卡片、恢复窗口/逐条/批量、通知恢复、异常检查、导入、同步、编辑器、删除异常均捕获 `{token, owner}`；写回发起账号；归属切换不重画旧卡片/网格（卡片、编辑器、恢复窗口的检查/删除、同步简报与重绘都有 owner 守卫）。
- **UI**：恢复批次状态提升到模块级（批次运行中 TM 菜单重开窗口被拒绝）；单行检查行级 busy 禁删（批量检查也拒绝与单行检查并发）；批量恢复 AbortSignal 撤销排队项；`restoreOne` 开始确认 pending 仍在；恢复链路补 catch/finally；墓碑卡本地失败时回滚乐观星标；通知动作暂停 3s 计时；`pagehide` 提交内联草稿（随编辑器生命周期注册）；写请求 20s deadline **覆盖响应体**；身份查询 20s deadline **覆盖 JSON 响应体**；导出 onerror。
- **验证**：`npm run check` 绿、dist **276.63 kB**、`@grant` 恰 5 项；`npm run test:api` **47 通过**；`npm run test:exportimport` **240 通过**；浏览器夹具 `assert-tombstone-check` / `assert-restore-links` / `assert-keep-page` / `assert-defer-rerender` / `assert-edit-click` 全部 `errors: []`（`edit-click` 必须 `Page.bringToFront`/`document.hasFocus()` 为真，否则 E 会假失败）。新增测试见计划文档。
- **边界/残余**：未在真实 GitHub 页面/多标签/断电真机复验；跨标签页无锁（用户裁定不做，meta/cache 仍可能交错）；UI 新竞态（重开窗口、行级 busy、取消排队）无新浏览器回归用例；导入仍按 D39/0016 丢弃已过期条目，`buildGrace` 仍不导出过期项；名称键改名后不会自动匹配/删除；**旧版本留下的名称键 cache 不会被整表同步自动归一**（新写入已阻断；卡片写/恢复路径可自愈）；卡片 `cache+pending` 收敛前仍只读；R7/R22/R24 未做。
- 决策全文：`docs/adr/0019-robustness-hardening.md`（D42）；实施与逐条验证：`docs/plans/2026-12-22-robustness-hardening.md`。

---

## 本轮交接：4.26.0 —— 异常仓库手动检查（可达即重新加星）

交接时间：**2026-12-16 10:25 +0800**；分支 `master`。

- **问题**：墓碑（D38）只记录**同步那一刻**的 404/410/451，而整表同步为了省额度对已在墓碑上的条目**不再探测**（`fullSync.ts` 的 suspects 排除 `tombstone`）。仓库之后恢复可达时，恢复窗口的异常分区只有「删除」，用户没有复查入口（用户直接追加的要求）。
- **改动**（新 `src/tombstoneCheck.ts`）：`checkTombstone()` / `checkTombstones()` 经**全局变异队列**调 `setStarState(getToken(), repoTarget(id, name), true)`（D34：数字 ID 优先解析；写通道静默分派，ADR 0006）。**加星成功（`outcome.ok`）才** `clearRepoTombstone(repoId, 当前 fullName)`（顺带刷新改名后的全名）；**404 / 410 / 451 ⇒ 墓碑原样保留**（`at`/`status` 不改，不发写请求）；网络 / 401 / 403 / 429 / 5xx / 写入失败 ⇒ 保留墓碑、**不改本地数据**；401 经 `notifyTokenIssue` 上报，401、限流、无可用凭证让整批停住后续。`beforeWrite` 再确认墓碑仍在（用户排队期间删除则放弃写入）。检查不再只是只读。
- **为何必须重新加星（用户裁定）**：异常区里的仓库**仍在列表里** = 用户没有删除 = 用户仍想 star；仓库不可访问期间 GitHub 会自动去掉 star，这不是用户主动取消。只清墓碑会造出「本地有星、远端无星」，违反 D6/D7「恢复必须打远端」。确实不想要的仓库用「删除」（纯本地、不加星）。
- **API/队列细节**：`isGoneStatus()` 上移到 `src/api/repositories.ts`（fullSync 与检查共用一份）；**不再给 `ReadOptions` 加检查专用特例**（先前的 `minRemaining: 0` 已随「检查必须能写」撤回，额度不足按写路径既有规则保留墓碑）。`setStarState` 的解析阶段就是可达性检查，所以没有额外存在性 GET；加星走 `enqueueMutation()`（与卡片星按钮/恢复共用队列，相邻写 ≥1s）。
- **UI**（`src/ui/restoreMenu.ts`）：`makeSection()` 加可选 `alt` 批量动作 ⇒ 异常分区按钮行变成「全选 / 全不选 / **检查选中** / 删除选中 / 取消检查」，**检查选中紧挨删除选中左侧**；每行加「检查」（在「删除」左侧），与删除共用同一勾选集。批量检查先 `confirm`（条数 + ≥1s/条预估耗时）；**取消立即生效**：`checkTombstones` 接受 `AbortSignal`，`取消检查` 只 `abort()`，`checkTombstone` 立刻返回 `cancelled` 并丢弃当前条目（在队列里则 `cancelQueued()`，不发写；已发出的请求不回滚、结果不再写回本地），`checkTombstones` 立即返回已获取结果。**检查批次运行中允许关闭**（`关闭`/×/Esc/遮罩统一走 `requestClose()`）：`closeDialog()` abort 所有进行中的检查并立即移除窗口，不显示 status、不弹 alert（已完成恢复的本地状态仍 `applyFilters`）；恢复批次仍禁用关闭。
- **验证**：`npm run check` 绿、dist **249.21 kB**、`@grant` 恰 5 项；`npm run test:api` **41 通过**（新增 4 组：可达 GET+PUT 加星并清墓碑+刷新名称+保留标签/备注、404/410/451 不发写、网络/401/写入 403/无凭证/排队期间被删均保留墓碑、批量只对恢复项发一次 PUT 且限流停住、两条都恢复时两次 PUT 间隔 ≥1s、`AbortSignal` 预中止/在途中止立即返回 cancelled 且不发 PUT）；`npm run test:exportimport` **183 通过**。
- **回归守卫**：`tests/diag/assert-tombstone-check.js`（复用 `gen-tombstone-harness.cjs`，账号 997，测试内补 `github_pat` 走 REST 写路径并等自动同步的 2s 定时器空跑）：批量按钮并立且相邻、勾选 2+5 后 `GET /repositories/2 → PUT /user/starred/owner2/repo2 → GET /repositories/5`（`methods=[GET,PUT,GET]`）、只把 id=2 移出并清墓碑、网格 `id=2` 不再是灰卡、id=5（410）与未勾选 id=7 保留；单行检查把 5 改成 200 后重新加星并清墓碑、7（451）报告仍无法访问且按钮可再点；confirm 取消 ⇒ 零请求且墓碑不动；原有单条删除（连带标签/备注）与已取消分区的单条恢复仍正常（`delete7=true`、`restore9=true`）；挂起请求时点「取消检查」⇒ 立即显示 `（已取消，部分未检查）`、不等待、不产生 PUT；挂起请求时点「关闭」⇒ 立即关窗、挂起请求释放后不发 PUT、不弹结果（`cancelImmediate=true`、`closeDuringCheck=true`）。结果 `errors: []`。
- **边界**：夹具是 `file://`，**未在真实 GitHub 页面复验**；无 Token 且无登录会话 ⇒ `no-credential`，整批停止、保留墓碑（不能加星就不谎报恢复）；classic 无 `repo` scope 时私有仓库仍是 404（与同步同源）；不自动定时复查；**取消/关闭不等待在途请求**——已发出的写可能仍在 GitHub 完成，但其结果被丢弃、本地墓碑等下一轮同步收口；队列中未发出的条目撤销；关闭后不显示结果、不弹 alert。
- 决策全文：`docs/adr/0018-tombstone-manual-check.md`（D41）；实施与逐条验证：`docs/plans/2026-12-16-tombstone-manual-check.md`。

---

## 上一轮交接：4.25.0 —— 恢复窗口仓库名直链（issue #6）

交接时间：**2026-12-15 17:25 +0800**（含 17:17 的点击范围修正）；分支 `master`。

- **问题**（issue #6）：TM 菜单「♻️ 取消/异常的 Star 仓库」两个分区的每行只有 `owner/repo` 文本。想二次确定一个条目（尤其异常分区的 404/410/451 只是**同步那一刻**的判定）只能关窗、回页面、手动拼地址。
- **改动**（`src/ui/restoreMenu.ts`）：两个分区的行内仓库名换 `repoNameEl()` —— `owner/repo` 可解析 ⇒ `<a href="https://github.com/<owner>/<repo>" target="_blank" rel="noopener noreferrer">`（`repoSiteUrl()` 校验恰好两段、不含空白，两段各自 `encodeURIComponent`）；不可解析（旧条目 `name` 缺失、`listRestorable()` 退回数字 repoId）⇒ 纯文本、**不猜地址**。链接色走 `theme.accentFg`、常显下划线，不写字面量；提示行补「点击仓库名可在新标签页打开仓库核对」。
- **点击范围只覆盖高亮文字（用户反馈，已修）**：第一版把 `flex:1 1 auto` 直接加在 `<a>` 上 ⇒ 为保持行对齐链接盒子吃满剩余宽度，实测 `owner2/repo2` 锚点宽 **287.6px**、文字仅 **77.8px**，点名字右侧空白也跳转。现在 `repoNameEl()` 返回**外层 `<span>`（承载 flex/fontSize/wordBreak）＋里面的内联 `<a>`**：外层继续吃满剩余宽度（行对齐不变），`<a>` 按内联元素只包文字。**`<a>` 自己不得带 `flex:1`**（D40 第 ⑤ 条）。
- **为何必须新标签页**：同页跳转会卸载页面 ⇒ 恢复窗口（勾选集、剩余时长）与正在跑的批量恢复（`restoreMany` 串行循环）一起没了，后续请求直接中断且拿不到汇总。链接在执行中**不禁用**（新标签页不影响原页面的队列）。
- **README（中英）**：菜单名改为现行「♻️ 取消/异常的 Star 仓库」（4.22.0 起就已过期），恢复段补「点仓库名在新标签页打开仓库核对」，功能表加「核对恢复 / 异常条目」一行。
- **回归守卫**：`tests/diag/assert-restore-links.js`（复用 `gen-tombstone-harness.cjs` 夹具，账号 997）：4 条预置行都是「外层 span（`flex-grow:1`）＋内联 `<a>`」且 href/target/rel 正确，**锚点盒子宽度 == Range 文字宽度**（`hit owner2/repo2=77.8/77.8 holder=287.6`），原有按钮与勾选框仍在；临时塞入 `name: ''` 的宽限期条目 ⇒ 退回 `<span>` 且无 href / 无 `<a>`。结果 `errors: []`。
- **受信任点击**（CDP `Input.dispatchMouseEvent` 三连，不是合成事件）：点 `owner2/repo2` **文字** ⇒ 新标签页打开 `https://github.com/owner2/repo2`（Page not found），原标签页的恢复窗口仍开着；点**同一行、名字右侧的空白**（holder 内、anchor 外）⇒ 事件目标是外层 `SPAN`、不新开标签页、窗口保持打开。**注**：`agent-browser-cli click` 那一发的 click 是 `isTrusted:false`，合成点击不弹新标签页 —— 不能用它验证「新标签页」。
- **验证**：`npm run check` 绿（本机无 pnpm，脚本等价：tsc + 主题守卫 + build）、dist **239.02 kB**、`@grant` 恰 5 项；`npm run test:api` 37；`npm run test:exportimport` 183。
- **边界**：夹具是 `file://`，**未在真实 GitHub 页面**开窗复验；暗色主题也未单独复验（链接色走已由 D35 守卫的 `theme.accentFg`）；链接按本地保存的 name 生成、不做 API 重解析（窗口零网络）；变化简报通知里的仓库名不在范围。
- 决策全文：`docs/adr/0017-restore-window-repo-links.md`（D40）；实施与逐条验证：`docs/plans/archive/2026/2026-12-15-restore-window-repo-links.md`。

---

## 本轮交接：4.24.0 —— 安装/更新地址进产物头与 release 正文

交接时间：**2026-11-01 17:00 +0800**；分支 `master`。

- **问题**：此前产物头里没有 `@updateURL` / `@downloadURL`，只靠 TM「没声明时回退用安装地址」的未文档化行为。实测 `releases/latest/download/github-star-manager.user.js` 是 **302**，`Location` 钉死到 `releases/download/v<当前版本>/...`，之后还有一层跳 `objects.githubusercontent.com` —— 管理器记哪个地址无契约保证，记落地地址就永久盯着当前版本、静默不更新；粘贴源码安装的用户更是没有安装地址。
- **改动**（`vite.config.ts`）：`RELEASE_SCRIPT_URL` 单一常量 + `UPDATE_HEADERS`，只在 `NODE_ENV === 'production'` 时并入 `userscript`，产物头多出 `@downloadURL` / `@updateURL`（同一个 `latest` 地址）。**dev loader 绝不能带**：它与正式版同名同 `@version`，带上后一有新 release 就会把 dev 脚本自动换成正式版、HMR 静默失效。
- **地址只有一个来源**：`.github/workflows/release.yml` 不再硬编码 URL，改为从构建产物头读出 `INSTALL_URL=$(sed -n 's|^// @downloadURL *||p' dist/...user.js)`，为空即 `exit 1` —— 顺带成了「`@downloadURL` 到底有没有进产物」的自检。release 正文把「安装 / 更新」段落前置到 `--generate-notes` 生成的 notes 之前（`gh release create` → 读 body → 拼 → `gh release edit --notes-file`）。
- **README**：安装段改为「点地址即装，重开同一地址即更新」，并点明头里已声明两个 URL。
- **验证**：`pnpm check` 绿、dist **238.35 kB**、`@grant` 仍恰 5 项、头注释实读包含两行 URL；`sed` 提取在本地 bash 实测得到正确 URL；`curl -sI` 确认 `latest/download` 302 到当版 tag。
- **边界**：workflow 未实跑（本地无法触发 `gh release`）；`pnpm dev` 未实拉一次 loader 确认头里**没有**这两行（依据是 Vite 在加载 config 前已设好 `NODE_ENV`，`node_modules/vite/dist/node/chunks/node.js:36891`）。若 `gh release create` 成功而 `edit` 失败，release 会存在但没有安装段落（作业红，不静默）。fork 构建会指向上游仓库，需改 `vite.config.ts` 那一个常量。

---

## 上一轮交接：4.23.0 —— 墓碑与宽限期随导出包走（能跨设备复现），导入按原状态重建

交接时间：**2026-10-27 19:30 +0800**；分支 `master`。

- **问题**：4.22.0 之后「卸载 star」有三条去向，导出包只覆盖第一条。墓碑卡片的元数据与宽限期条目的标签/备注**都没有任何别的重建路径**（墓碑的定义就是「不在远端星标列表里」，同步永远拉不回来）⇒ 旧包里它们凭空消失：墓碑退化成普通卡（描述/语言/star 数全丢），宽限期条目的标签与备注**直接蒸发且零提示**。
- **改动**（`src/storage/exportImport.ts`）：`data` 新增两段**可选**载荷，只在非空时写入（`schemaVersion` 仍 1，无墓碑无宽限期的包形状与 4.22.0 完全一致）：
  - `tombstones[repoId] = { name, desc, lang, stars, forks, updatedAt, starredAt, private, fork, isTemplate, mirror, at, status }` —— 够复现整张灰卡；标签/备注**不重复带**（它们在活区，已在 `tags`/`notes`）。
  - `grace[repoId] = { name, tags, note, unstarredAt }` —— 带**原始** `unstarredAt`；已超期的不进包。
- **导入分派顺序不可换**（先墓碑 → 再宽限期 → 最后标签/备注主循环）：
  ① 墓碑：本地缓存**已有**该仓库 ⇒ 跳过（本地权威，可能已 re-star）；没有 ⇒ 建条目 + `tombstone`，主循环随后把标签/备注写进**活区** ⇒ 灰卡完整复现。
  ② 宽限期：**本地已 star（缓存在）⇒ 标签/备注直接写活区**（本次要求的那条）；否则 `restorePendingFromExport()` 按包里的 `unstarredAt` 重建，**已超时直接丢弃**（不建、不续命）。
  ③ 同一 `repoId` 同时出现在 `grace` 段与 `tags`/`notes` 段 ⇒ **以宽限期段为准**（主循环跳过它），避免两套规则各写一次。
- **唯一实现**：写活区的胜负规则抽成 `applyToActive()`（普通分派与「宽限期但本地已 star」共用）—— 风险 23 的成因就是同一条规则有两份实现。
- **新函数**：`src/storage/pendingDelete.ts` 的 `restorePendingFromExport()`（与 `addPendingFromImport()` 的唯一区别：**新条目也用包里的时刻**，不写 `now`；已有活条目时取**较早**的 `unstarredAt`）。
- **校验**：`validateTombstones()` / `validateGrace()` 逐字段类型校验，任一项错整包拒绝（`lang` 是渲染路径唯一会 `.trim()` 的字段，与 `validateRepoCache` 同一条理由）。
- **验证**：`pnpm test:exportimport` **183 通过**（新增组 `[17]`，30 条断言：两段导出内容与超期筛选、空机器重建、本地已有不覆盖、超时丢弃、本地已 star 直接写活区、两段类型错误拒绝）；`pnpm test:api` **37 通过**；`pnpm check` 绿、dist **236.79 kB**、`@grant` 恰 5 项。
- **边界**：`restorePendingFromExport` 的前提是「包里的 `unstarredAt` 与导出机时钟同源」—— 两端系统时间差很大时剩余时间会偏；导入**已 star** 的宽限期仓库不做可达性探测（判据仍是「本地整表缓存里有没有它」，缓存陈旧时标签先进活区，下次同步按正常规则收口）。
- 决策全文：`docs/adr/0016-export-tombstones-and-grace.md`。

---

## 上一轮交接：4.22.0 —— 墓碑：仓库消失不再被当成手动取消 star

交接时间：**2026-10-27 18:40 +0800**；分支 `master`。

- **现象/触发**（issue #5）：刷新同步时，「本地缓存有、远端星标列表没有」一律被当成**用户手动取消 star** —— 搬进 24h 宽限期并清空标签/备注。但同一个现象也可能是仓库本身已删除 / 下线 / 无权访问：用户没做任何事，数据和恢复入口都不该按「取消」处理。
- **判定**（`src/fullSync.ts` A 段）：每个嫌疑条目先探测仓库本身 —— 200 ⇒ 手动取消（沿用既有 `applyExternalUnstar` 走 24h 宽限期）；**404 / 410 / 451** ⇒ 墓碑（`RepoData.tombstone = { at, status }`，条目**留在** `stars_repo_cache`）；网络 / 403 / 限流 ⇒ 本轮不动。全正文模式只查存在性（`collectStarredChecks(..., { existenceOnly: true })`，少一发 `/user/starred`）；**已在墓碑上的条目不重复探测**；仓库重新出现在星标列表 ⇒ 交集分支清墓碑（灰卡变回正常卡）。
- **墓碑卡**：`buildCardFromCache` 加 `.stars-grid-card-tombstone` + 标题提示；`base.css` 把背景 / 边框 / 名称 / 描述 / 标签 / 语言点 / 星标 / 备注与标签输入框边框 / 各种 hover 压到 muted 灰。标签与备注仍在**活区** ⇒ 筛选、编辑照旧；`stars_repo_cache` 是 GM 存储（自动镜像 localStorage）且条目不被删除 ⇒ 元数据保留、导出包的 `repoNames` 照常可用。
- **再次 unstar**：墓碑卡点击**不发写请求**（必然 404），直接 `markRepoUnstarred` → 与其他仓库一样进入 24h 宽限期；搬备份时剔除 `tombstone`，恢复后不再灰。
- **恢复窗口**：TM 菜单改为「♻️ 取消/异常的 Star 仓库」，两个分区。异常分区可单条删除或「删除全部异常」（连同标签/备注一起删，不可撤销）。
- **验证**：`pnpm check` 绿、dist **229.59 kB**、`@grant` 恰 5 项；`pnpm test:api` **37 通过**（新增 5 条：墓碑生成 / 可达仓库仍走普通 unstar / 已墓碑不重复探测 / 仓库回归清墓碑 / 批量删除连带标签备注）；`pnpm test:exportimport` **153 通过**。
- **边界**：证据在 mock 网络层与纯逻辑，**真机未复验**（真机要造一个已删除仓库）；classic token 无 `repo` scope 时私有仓库的 404 会落成墓碑（有意：比「清标签」保守，仓库恢复可达后自动清墓碑）；全正文模式每个嫌疑新增 1–2 次请求，额度不足时整轮同步放弃（与切片核对同一条红线）。
- 决策全文：`docs/adr/0015-tombstone-abnormal-stars.md`。

---

## 上一轮交接：4.21.0 —— 编辑器收尾避开「按下到松开」，点另一处不再被吃掉

交接时间：**2026-10-27 16:15 +0800**；分支 `master`。

- **现象**（用户报告，issue #4「退出编辑->新的交互少一步」）：编辑中打了字，再点**另一处**（另一张卡的备注、另一张卡的「+」、另一个标签胶囊）那一击被吃掉，效果等同点空白 —— 只有 tag/备注生效。点**上方筛选栏**则正常。
- **根因（夹具受信任点击 + `__evlog` 实测，非推测）**：`click` 的目标按规范 = 「mousedown 与 mouseup 目标的最近公共祖先」。`commit()` 原先在 `blur` 里**同步**重画（`renderTags` / `renderNotes` / `applyFilters` → `renderBrowsePage` → `replaceChildren`），而 blur 发生在 mousedown **之后**、mouseup **之前** ⇒ 按下的那个节点在松手前离场 ⇒ 公共祖先为空，Chrome **连 click 都不派发**。日志原文：`pointerdown → mousedown(card2 notes) → blur(tag-input) → pointerup → mouseup`，**没有 click**。备注编辑框还有第二重：`min-height:40px`，退出编辑态后卡片高度缩回（实测 208→183），mouseup 落到别的元素上，click 被重定向到共同祖先。上方筛选栏在 `.stars-grid-container` **之外**，换网格时它本体不动 —— 所以它一直是好的。
- **修法**：`src/inlineEdit.ts` 新增按压跟踪与 `finishInlineEdit(fn)` —— **落盘仍同步**（这一击可能立刻导航走），只把**改 DOM 的收尾**排到 `pointerup` 之后的一拍；没按住指针时立即执行（与 4.20.1 同义）。两个编辑器（`ui/notes.ts` / `ui/tagFilter.ts`）在编辑框创建时 `armPressTracking()`，收尾走 `finishInlineEdit()`。`filters.ts` 的 `pointerHeld` 让位给 `isPressInFlight()`（判据只剩一份），并订阅 `onInlineEditSettled` 补跑挂起重绘（推迟收尾后不会再有 blur/keyup 来敲门）。两个回滚点调 `disarmPressTracking()`（D18）。
- **回归锁**：`tests/diag/gen-edit-click-harness.cjs`（新，6 仓库单页、每卡预置标签+备注）→ `agent-browser-cli open --focus "file:///<repo>/.diag/edit-click-harness.html?tab=stars"` → `exec --tab <id> --file tests/diag/assert-edit-click.js`。五个场景 A–E 断言「按下到 click 之间目标仍在文档里且几何不变」，并要求落盘同步发生、网格与卡片高度收尾正确。**反证**：`finishInlineEdit` 改成立即执行、重编重跑 ⇒ 7 条断言变红（含 A 的「目标离场」与 E 的「位移 -11px」），还原后复绿。
- **验证**：三个守卫全绿（edit-click `errors:[]`、A–E 全过；`assert-defer-rerender.js` 全 steps 原样、`flushVia=blur`；`assert-keep-page.js` `2/3 ▸ 2/3 ▸ 2/3 ▸ 1/1`）。`pnpm check` 绿、dist **221.32 kB**、`@grant` 恰 5 项。
- **受信任点击端到端（夹具，非合成事件）**：标签编辑框里打 `trusted-draft` → CDP 真实点击另一张卡的备注区 ⇒ `__evlog` = `pointerdown → mousedown → pointerup → click`（click **落在原目标上**，修复前这一串里没有 `click`）；卡 2 备注编辑框打开且获焦、卡 1 输入框已摘、`stars_tags_998['1']` 含 `trusted-draft`。**注**：`assert-edit-click.js` 里的 A–E 是合成事件链，它只能证明「逻辑接对了」；浏览器真的这么派发，靠的是这一发受信任点击。
- **夹具互相污染（本轮踩到并修好）**：三个夹具都是 `file://` 同源，本夹具原先用账号 `999` 种 `stars_tags_999` ⇒ 写下的 localStorage 镜像被 `gm.ts:66-68` 的迁移搬进 jump 夹具的命名空间，`assert-keep-page.js` 的起点变成 `tags=["tag-6-a",…,"press-draft-3"]`（断言仍全绿 ⇒ 最难发现的那种坏）。现改为**每夹具独立账号 id**（edit-click 用 `998`，生成器与断言两处同步），并验证 jump 夹具恢复 `tags=[]`。**新增夹具一律挑一个没人用的 id**。
- **边界**：仍是 `file://` 夹具；备注编辑态比文本态高约 20px 这「跳一下」仍在（进入编辑态在 click 之后，不再抢点击）；按住不放期间编辑框留在屏上（无光标），松手后一拍才收尾。
- 决策全文：`docs/adr/0014-inline-edit-teardown-after-gesture.md`（D37）；实施与逐条验证：`docs/plans/archive/2026/2026-10-27-inline-edit-teardown-after-gesture.md`。

---

## 上一轮交接：4.20.1 —— 脚本重绘摘编辑器时，blur 不算用户提交

交接时间：**2026-10-22 11:45 +0800**；分支 `master`。是 4.20.0（D36）的收尾修正。

- **现象**（用户提问引出）：编辑中卡片被 unstar（`syncCardAfterStarChange(repoId, false)`）后，卡片确实变只读了，但**点一下又能在只读卡片上进编辑态**。
- **根因（推翻了 4.20.0 写进文档的那句「移除时补发的 blur 会被 `isConnected` 挡掉」）**：Chromium 在把聚焦元素**摘出 DOM 之前**就派发 `blur` —— 夹具三处独立探针一致：派发那一刻 `isConnected === true`、`parentNode` 非 null、`document.contains()` 为 true。于是从可编辑翻只读的那次重绘里，编辑器把 blur 当成用户提交：
  1. 草稿被写回**活区**（外部取关后活区该为空 ⇒ 孤儿数据，re-star 时被备份覆盖）；
  2. `commit` 末尾的 `renderNotes()` 又把「点击进编辑」的监听**重新绑上** ⇒ 只读卡片又能点开、又能写字 —— 正是用户看到的那一幕。
- **修法**：判据只能是「这次重绘是谁发起的」。`src/inlineEdit.ts` 新增 `suppressInlineCommit(fn)` / `isInlineCommitSuppressed()`（深度计数，同步作用域）；`ui/notes.ts`、`ui/tagFilter.ts`、`readonly.ts` 在清空容器处把自己包进去，由此产生的 blur 一律不算提交。两个编辑器另加 `finished` 一次性闸（同一次编辑只提交一次），标签的 `Escape` 先落闸再摘节点。
  **`commitInlineEditors()` 不做抑制** —— 销毁路径要的就是提交。
- **回归锁**：`tests/diag/assert-defer-rerender.js` 新增步骤 ⑦（编辑中点星 → 写桩 → 断言 `state=locked-pending`、`grace=草稿`、`live` 为空、`reopened=false`、`tagAdd=false`）。**反证**：撤掉 `notes.ts` / `readonly.ts` 的两处包裹重编重跑 ⇒ `live="unstar-…"` + `reopened=true` 两条变红，装回复绿。
- **验证**：两个守卫全绿（⑦ `unstar={"state":"locked-pending","grace":"unstar-…","live":null,"reopened":false,"tagAdd":false}`；`assert-keep-page.js` 无回归 `2/3 ▸ 2/3 ▸ 2/3 ▸ 1/1`）。另在 `own-unstar` 场景手验正常编辑路径未被抑制误伤：备注 blur 落盘、Escape 取消不落盘、标签 Enter 入库、标签 Escape 不落库。`pnpm check` 绿、dist **219.11 kB**、`@grant` 恰 5 项。
- **边界**：仍是 `file://` 夹具（真机复验只覆盖了挂起/兑现，没覆盖这一条）；网页端点写桩只到「HTTP 204 成功」这一层。

---

## 上一轮交接：4.20.0 —— 编辑会话期间挂起重绘（D36）

交接时间：**2026-10-22 10:40 +0800**；分支 `master`。

- **现象**（用户报告）：「刷新后重渲染页面会让用户从编辑（tag/note）状态退出并丢掉内容」。最典型的一条是**进页自动同步**：`transformAndReveal` 成功后 2s 发 `runFullSync('auto')`，任一可见元数据变化就重绘整张网格 —— 恰好落在「刚刷新完、正在改备注」的那几秒，且这条路径**没有任何用户手势**。
- **口径（用户裁定）**：采用**挂起重绘**（方案 C），并把旧的 D12「同步后立即重渲染，不问是否刷新」与 D12 补**整条删除**（避免两套口径冲突）。**不做**「重绘前 flush 提交」、**不做**「快照 + 重绘后重开编辑器」、不做 keyed 增量渲染（后者留作长期方向）。
- **根因（两条初判被实测推翻，务必照新口径记）**：
  1. Chromium 移除聚焦元素**会补发** `blur`（夹具 `premise_blurOnRemove=true`），但事件目标已在文档外 ⇒ `blur`/`focusout` **传播不到 document**。**第一版实现挂在 `focusout` 上，挂起后再也等不到「编辑结束」，网格永久停在旧画面** —— 夹具当场抓到。现改为 document **捕获**相位的 `blur`。
  2. 草稿不是「彻底丢」，而是「**屏上**丢、存储里可能已经写了」：分片在 `replaceChildren` **之前**按旧值建好，重绘其间的提交只写存储，此后没有第二次渲染。A/B 实测（关掉挂起门）：`stored: 'draft-y'`、`onCard: '添加备注…'`。
- **改动面**：`src/inlineEdit.ts`（新：`hasInlineEditor` / `mergeDraftIntoGraceBackup` / `commitInlineEditors`）、`src/filters.ts`（挂起槽 + 三个结束信号 + `deferApply` / `renderBrowsePageDeferred` / `cancelDeferredApply`）、`src/starCheck.ts`（正在编辑的卡不重画区域；外部取关先并备份再刷只读）、`src/ui/notes.ts` + `src/ui/tagFilter.ts`（提交加 `isConnected` 守卫）、`src/viewTeardown.ts` + `src/otherStarsView.ts`（撤挂起态 + 销毁前提交草稿）、`src/index.ts`（他人页导入后重绘改走 `renderBrowsePageDeferred`）。
- **回归守卫**（**生成器已入库**）：`tests/diag/gen-defer-rerender-harness.cjs`（70 仓库 / 3 页，内联当前 `dist`）→ `agent-browser-cli open --focus "file:///<repo>/.diag/defer-rerender-harness.html?tab=stars"` → `agent-browser-cli exec --tab <id> --file tests/diag/assert-defer-rerender.js`。断言链：编辑态成立 → **无手势**触发整表重绘后编辑框仍在/值不变/网格节点未被换/页码仍第 2 页 → blur 后挂起兑现一次且草稿落盘显示 → 全程网格子节点数从未为 0 → 收窄回滚前草稿已按失焦语义提交。**守卫自带两道环境保险**（收尾时补的）：内部 `until(fn, 3000)` 轮询代替固定短睡眠（后台标签页把 `setTimeout(60)` 钳到 661ms）、④ 的结束信号在 `blur` 没兑现时退到 document `keyup` 并把选择记进 `flushVia` —— 因此**看到红之前先回读 `premise_blurOnRemove` 与 `visibilityState`**，两者为 `false`/`hidden` 时是「标签页没有前台焦点」，不是实现坏了。
- **验证**：守卫全绿（`held={sameCardNode:true,stillEditing:true,value:'draft-…',focused:true,page:2/3}`、`flushed={rebuilt:true,noteShown:'draft-…',stored:'draft-…',editors:0}`、`teardown={saved:'teardown-…',gsmNodesLeft:0}`，`errors: []`）。**反证**：`deferApply` 改成 `if (true) return false;` 重编重跑 ⇒ 5 条断言当场变红（编辑框被摘、草稿 null、焦点丢、网格被重建），还原后复绿。既有 `assert-keep-page.js` 无回归（`2/3 ▸ 2/3 ▸ 2/3 ▸ 1/1`）。`pnpm check` 绿、dist **218.50 kB**、`@grant` 恰 5 项。
- **真机复验（收尾补做，已通过）**：真实 `github.com/YsLtr?tab=stars`（30 张真实卡片）上注入当前 `dist`，用**真实入口**触发整表重绘（点 `#stars-custom-dir-button` 的排序 handler，它调 `applyFilters()` 不传 `keepPage`）⇒ `held={sameCardNode:true,editor:true,value:'draft-real-…',focused:true}`、`flushed={rebuilt:true,editors:0,firstCard 已换}`、`emptyGridHits=0`、控制台各一条挂起与补跑。**零数据污染**：结束编辑用 `Escape`（`notes.ts` 的取消分支），事后回读 `stars_notes_*` / `stars_tags_*` 确认 `polluted=false`、条数不变 —— 真机验证必须这样收尾，否则会把测试草稿写进用户数据。**一处偏离**：注入时把 `matchMedia('(min-width: 768px)')` 答成 `true`（当时窗口只有 604px，按 D18 脚本会完全惰性）；被验证的是挂起/兑现逻辑，布局观感不在内。
- **边界**：真机上**没有**端到端复验「进页自动同步触发重绘」（需真 token + 一次会写远端的真同步）；单卡路径（`syncCardAfterStarChange` 正在编辑 / 外部取关并备份）无夹具覆盖（需真实网络判定外部取关）—— **4.20.1 已用写桩补上夹具步骤 ⑦，见下方本轮交接**。Turbo 换帧（用户点导航）不在保护范围：节点由 Turbo 删除，脚本收不到信号。
- 计划与逐条验证：`docs/plans/archive/2026/2026-10-22-defer-rerender-while-editing.md`；决策全文：`docs/adr/0013-defer-rerender-while-editing.md`。

---

## 上一轮交接：4.19.3 —— 内联 UI 主题从页面现场解析（issue #1）

交接时间：**2026-10-20 22:05 +0800**；分支 `master`。

- **现象与根因**（<https://github.com/YsLtr/GithubStarManager/issues/1>「恢复已取消的 star 弹出菜单暗黑模式不兼容」）：TM 菜单的三个内联 UI（恢复窗口 / 导入大窗 / 通知栈）把颜色写成 `var(--color-canvas-default, #fff)` 这一代变量 + 浅色兜底。GitHub 已把这代变量整体改名成 `--bgColor-*` / `--fgColor-*` / `--borderColor-*`；真机实测（暗色 stars 页）这批 `--color-*` 在 `:root` 上**全部为空**，于是每个 `var()` 都命中硬编码浅色 ⇒ 暗色主题下弹窗白底黑字。
- **口径（用户裁定）**：主题**从原始页面取，禁止自己写**。新增 `src/ui/theme.ts` 的 `resolveUiTheme()`：每次打开 UI 现场解析 —— ① 读页面真实存在的当前一代 token；② token 缺失时**采样 GitHub 原生节点**（`[role=dialog]` / `.Box` / `.btn` / `.Overlay-backdrop` / `.flash*`）的 computed style；③ 两者都取不到 ⇒ 该项留空、调用方**不写**该属性（继承页面），**不编颜色**。遮罩/投影/圆角一并改成页面 token（`--overlay-backdrop-bgColor` / `--shadow-floating-large` / `--borderRadius-*`）。
- **改动面**：`ui/theme.ts`（新）、`ui/restoreMenu.ts`、`ui/exportImportMenu.ts`、`ui/notifications.ts`（`KIND_STYLE` 拆成 `KIND_ICON` path 表 + `theme.notice[kind]`）。
- **回归守卫**：`scripts/verify-theme-tokens.cjs`（**已接入 `pnpm check`**）：禁止已删除的 `--color-(canvas|fg|border|btn|accent|…)` 旧名进入 `src/`，并禁止 `src/ui/` 出现颜色字面量（`#hex` / `rgb()` / `hsl()`）。决策全文见 `docs/adr/0012`，实施与踩坑记录见 `docs/plans/archive/2026/2026-10-20-inline-ui-dark-mode-theme.md`。
- **验证**（真实 <https://github.com/YsLtr?tab=stars> 页，`agent-browser-cli exec` 注入真实 `dist`，`.diag/` 内工装不入库）：暗色下修复前 `boxBg=rgb(255,255,255)` / `boxFg=rgb(31,35,40)`（白底黑字，复现 issue）；修复后 `boxBg=rgb(1,4,9)` / `boxFg=rgb(240,246,252)`，普通按钮 `rgb(33,40,48)`、主按钮 `rgb(35,134,54)`、checkbox accent `rgb(31,111,235)`、遮罩 `rgba(33,40,48,.4)`；同页强制切 light ⇒ 全部回到 `#fff` / `#f6f8fa` / `#0969da`。通知栈实测 info：暗色 `rgba(56,139,253,.1)` + 图标 `rgb(68,147,248)`，亮色 `rgb(221,244,255)` + `rgb(9,105,218)`。截图 `.diag/stars-{before,after}-dark.png` / `stars-after-light.png`。`pnpm check` 绿、dist 214.51 kB、`@grant` 恰 5 项。
- **边界**：`confirm()` / `alert()` 是浏览器原生对话框，主题由浏览器决定，脚本管不到（issue 若要「整窗一致」，需把它们换成页面内弹窗，属另一次决策）。降级路径（token 全缺 → 采样原生节点）未单独构造用例：把 token 置无效会同时打断 GitHub 自己的整页配色，测出来只是黑底，无判别力。
- **审查后加固**（四路代理 + 实机复测，逐条已修，详见计划文档末节）：跨弹窗**自采样**（两个弹窗的关闭函数只删各自遮罩 ⇒ 后开的会采到先开那个写进去的旧主题，issue #1 现象复活）→ `OWN_UI` 子树整棵跳过（两个弹窗 / 通知栈 / 两个横幅 / 标签筛选浮层 / 三个筛选浮层；判据 = 脚本自建**且**会命中 `NATIVE` 某个选择器）；`a[href]` 首个命中是**跳过导航链接**（实测 `rgb(255,255,255)`）→ 强调色改以 `.Link` 优先并排除它，`checked` **禁止**拿文本色兜（会造白勾压白面板）；**主按钮底/前景必须同域配对** —— 底退到 `btnBg` 时前景整个留空，否则只缺 `--button-primary-bgColor-rest` 就会白字压近白底（约 1.05:1，比 issue #1 更难发现，因为按钮看起来「没坏」只是读不出来）；`borderTopColor` 对无边框元素返回 `currentColor` → 采样前查 `border-style`；`sample()` 改**逐元素**推进；导入窗补 `color`（否则中途切主题 → 深底深字）；**语义色不能直接当底色**（暗色 `--bgColor-*-muted` / `-accent-muted` 的 token 原值是 8 位 hex，如 `#388bfd1a`=10%；压在亮色图上是浅字压浅底，旧实现不透明 ⇒ 那是对比度回退）→ 统一走 `theme.ts` 的 `tintOver(base, tint)`，**通知底与拖拽高亮两处都用它**；`canvas` 采样链末位补 `body`（页面画布色），使最差形态不是透明面板。**守卫改成「默认拒绝 + 白名单放行」**：名单式枚举必然漏（`topic-tag` / `diff-blob` / `select-menu` / `state` / `markdown` / `label` / `pr-state` / `avatar` / `alert` / `counter` / `tabnav` 共 11 个前缀都曾漏过，issue #1 的原始写法能原样过闸），白名单只保留实测仍活在 `:root` 上的 62 个变量所属的组（ansi / prettylights / marketing / project / workflow-card / …，全都没有弹窗配色用途）；另补 `#${` 模板拼接、常见具名色、`#0000`/`#fff8` 四位带 alpha 的十六进制，修掉 `--color-marketing-*` 与行尾注释 `#123` 的误报，注释剥离改成**引号感知**（`'a // b --color-x'` 不再假阴性、`'https://…'` 不再被切断），扫描后缀扩到 `.tsx/.js/.jsx/.mjs/.cjs`。

---

## 上一轮交接：4.19.1 —— 本地数据编辑保页码（D12 补）

交接时间：**2026-10-20 17:15 +0800**；分支 `master`。

- **现象与根因**：在第 N（N>1）页增删卡片标签后网格回到第 1 页。根因是 `src/ui/tagFilter.ts` 的删除与提交两个处理器调用 `applyFilters()` 未传 `keepPage`，走默认分支渲染第 1 页；违反既有不变式（`DEVELOPER.md` §7）。修复为两处改传 `applyFilters({ keepPage: true })`。
- **规范落点**：不变式写入 `docs/filters-sort-design-2026-09-23.md` §4.2；调用点名单原在 D12 补与 `DEVELOPER.md` §7 —— **D12 补已于 4.20.0 整条删除**，现行判据见 D36 与 `DEVELOPER.md` §7 的判据表。
- **回归守卫**：`tests/diag/assert-keep-page.js`（手工注入式，与 `tests/diag/selectors.js` 同约定，不随 `pnpm check` 运行）；生成器 `tests/diag/gen-keep-page-harness.cjs` **已入库**（70 仓库 / 3 页，内联当前 `dist`，产物写入被忽略的 `.diag/jump-harness.html`）。跑法：`pnpm build` → `node tests/diag/gen-keep-page-harness.cjs` → `agent-browser-cli open --focus "file:///<repo>/.diag/jump-harness.html?tab=stars"` → `agent-browser-cli exec --tab <id> --file tests/diag/assert-keep-page.js`。夹具开局清掉 `github-star-manager::` 前缀的全部 localStorage 镜像键，使 `src/gm.ts:66-68` 的镜像迁移不会把上次的 `probe-*` 标签带进本次运行。
- **验证**：守卫全绿（`page2=2/3`、`afterAdd=2/3`、`afterDelete=2/3`、`afterPillClick=1/1`、`cleanup=2/3`，`errors` 为空）；反证为撤掉两处修复重编重跑得到 `1/3`、首卡 `owner41/repo41 → owner27/repo27`。`pnpm check` 通过，dist 210.44 kB，`@grant` 恰 5 项。
- **边界**：`tests/smoke/` 不随快速构建期运行；真机 TM 复验未执行。守卫只在可见标签页可信（后台节流下 `setTimeout(60)` 实测 661ms）。
- **本轮审查**：四轮代理审查（static / tests / adversarial / real），末轮裁定不修复并接受 6 条残余风险，见「未决问题」。

---

## 当前状态

版本 **4.27.0**（`package.json` 是单一版本源，`vite.config.ts` 读它写脚本头）。

本轮落点 = 4.27.0（中断/崩溃鲁棒性加固，`docs/adr/0019` / D42）。版本演进与每轮改了什么查 `git log`，决策依据查 `docs/adr/`。
唯一需要跨版本记住的四条实测结论：
- **主题 token**：GitHub 的 `--color-*` 一代已整体改名（`--bgColor-*` / `--fgColor-*` / `--borderColor-*`）；真机暗色页实测旧名在 `:root` 上**全为空**。内联 UI 一律走 `ui/theme.ts` 的 `resolveUiTheme()`，**不写死颜色**（`scripts/verify-theme-tokens.cjs` 把关）。
- **事件在节点离场后不可用**：移除聚焦元素**会**派发 `blur`，但目标要么已在文档外（`blur`/`focusout` 都传播不到 `document`），要么——**4.20.1 实测，三次一致**——派发发生在**摘除之前**：那一刻 `isConnected` 仍是 `true`、`parentNode` 还在、`document.contains()` 也 true。两个后果都要记住：① 任何「靠 document 上的收尾事件兜住被删节点」的写法都会挂死 ⇒ 要挂在**捕获相位** `blur` 上，或者干脆别删（D36 的做法）；② **`isConnected` 挡不住「脚本重绘摘掉编辑器」** ⇒ 想区分「用户失焦」与「重绘副作用」只能靠发起方标志（`src/inlineEdit.ts` 的 `suppressInlineCommit()`）。
- **限流**（D1）：写入 = 1 点/请求、余量 15× ⇒ **不据此改 1000ms 默认值**（`docs/research-ratelimit-measurement.md`）。
- **网页写端点通道**已双向实测成立（`docs/research-web-star-endpoints.md` 附录 A）。

---

## 仍生效的硬口径

编号**不连续**（D13–D17 无定义，新增决策从 D22 起编）。每条只留最易踩的判据，全文与理由见 `docs/adr/`。

- **D3 · 写路径**：REST 只支持 classic PAT；拿不到时走网页端点通道，`setStarState()` **静默分派但不静默失败**。scope 取 `repo`（`public_repo` 会漏私有仓库而被整表 diff 误判取关）。403 提示**不得**指向「Starring 权限」。
- **D5 · 搜索**：自由文本只搜 作者 / 仓库名 / 描述 / 标签 / 备注；**语言不参与全文匹配**。
- **D6/D7 · 数据权威**：`hasApiData()`（有 `lastFullSyncAt` 且 `count > 0`，与有无 token 无关）⇒ 网格主模式。远端权威 = 成员关系 / 时间 / 元数据；本地权威 = 标签 / 备注（同步绝不写）。**完整性红线**：分页中断 / 解析失败 / 超 200 页 / 速率余量不足 ⇒ 整表放弃。**恢复必须打远端**（只本地回滚会造出「本地有星、远端无星」）。
- **D8 · 同步入口**：TM 菜单与标题行 Sync 按钮等价；界面不出现开发阶段表述。GitHub 无创建 PAT 的 API。
- **D9 · 导入导出**：导出只含本地权威数据 + `repoNames`；下载**只用 `GM_download`**。`storage/exportImport.ts` 是**纯逻辑**（不碰 DOM、不弹框、不触发同步），交互全在 `ui/exportImportMenu.ts`。
- **D10 · 变异队列**：**串行是硬要求、1s 是建议间隔**；卡片星按钮与恢复共用同一队列；点击 → 乐观翻转 → 入队；排队中再点 = 撤销；`.then` 里必须做 handle 身份校验；**不自动重试**；失败文案不暴露通道。
- **D11 · 通知栈**：容器常挂 `document.body`；观感 = GitHub `.flash` 族（**不要**用 Primer `Toast`）。**DOM 顺序铁律**：动作按钮必须在 `box.append(icon, label)` **之后**追加。
- **D12 · ~~同步后立即重渲染~~**：**整条已删除**（4.20.0）。原文「`changed > 0` 且在网格 ⇒ 直接 `applyFilters({keepPage: true})`，不问『是否刷新』」与 D36 直接冲突（D36 要求编辑会话期间挂起）。其中的**唯一仍生效的部分**「重绘期间网格不得出现空态」已并入 D36。原「D12 只适用于本方自己的 stars 页」一条随他人页不跑自动同步而失去对象。
- **D12 补 · ~~页码保持的不变式~~**：**整条已删除**（4.20.0），内容并入 D36 的第三条。
- **D18 · 窄视口（<768px）完全惰性**：语义 = 「脚本没装过」（不注入样式、不建节点、不改 DOM、不弹 UI、不发进页自动同步）。CSS 会自动失效、**JS 不会** ⇒ 门必须开在注入之前（`transformAndReveal()` 首行）；**挂在原生节点上的监听也是写入**，必须由 `lifecycle` 持有并在 teardown 解绑。**TM 菜单项在任何视口都注册**。
- **D19 · 断点单一真相**：只用 `matchMedia('(min-width: 768px)')`（`utils.isDesktop()`），**禁止** `window.innerWidth`；跨断点实时双向切换（150ms debounce）。
- **D20 · 回滚**：`src/viewTeardown.ts` 是唯一回滚点、幂等，只认脚本自有 class 与两类 `data-gsm-*` 标记；**隐藏原生节点必须同时打标记属性**（判据与属性名见 `DEVELOPER.md`）。「隐藏 Lists」属页面级偏好，离开 Stars 去别的 profile 标签时必须原样保留，只在窄视口清干净。
- **D21 · 清理与权限**：没有实测/文档证明救回过场景的兜底就删（原地留一句「曾用过什么」）。**`@grant` 只剩 5 项**（TM 能力徽标按声明的 `@grant` 生成，不做调用分析）。
- **D22 · 分页可跳页**：`N / M` 是 `<button>`，点击后在**同一单元格内原位**换 `<input>`（不做浮层：顶部是 `cloneNode` 克隆件，Popover 超出 `cssTarget=safari15`）。交互走 window-capture 委托（`cloneNode` **不复制事件监听**）。输入类型、宽度实测值、失焦延后一拍等实现细节见 `DEVELOPER.md`。
- **D23 · 同步状态单一真相**：入口多处、状态一处（`fullSync.ts` 的 `SyncState`）、视图一处。**按钮 DOM 形状与文字恒定**，只切 `aria-busy`/`aria-disabled`/`title`（换形状会丢焦点）。**挂载即对齐**；订阅必须显式注销。
- **D24 · 窄视口通知**：门开在 `notifications.ensureContainer()`；绕过 `pushNotice` 直接建节点的路径不受保护。
- **D25 · Token 归属校验**：比对键 = **数字 ID**（`octolytics-actor-id` **登录者** vs `GET /user` 的 `id`；**不取** `octolytics-dimension-user_id`）。只在「有 token + 有登录会话 + 两侧 id 都取到」时判定，其余一律 `unknown`；**只告警不阻断**。UI = `div.gsm-account-banner`（**不复用** `.gsm-setup-banner`）。求值点全部 fire-and-forget；**异步返回后必须复判世代 + 视口**。横幅上**不放**深链按钮。
- **D26 · 他人 star 页零网络**：数据只来自页面**已渲染**原生条目的一次投影（`src/domRepos.ts`）。必须同时关掉语言色拉取（否则色表未命中会间接发 linguist 请求，零网络断言必挂）。只藏原生条目、**不动**原生分页器与筛选栏。**布局接管只认 `gsm-stars-layout` 标记**（登出页有两个 `.Layout`）；尺寸规则认标记、过渡规则不认。`viewContext` 是模块态 ⇒ 回自己页必须复位。
- **D29 · 他人页逐仓库可编辑**：三态判定**只在** `src/cardState.ts`；可编辑性**只认「已提交」状态**。**唯一分派入口** `src/cardAreas.ts` 的 `renderCardTagAndNoteAreas()` —— **禁止**再出现第二处 `readOnly ? A : B`（两处判据不一致就是该缺陷本身）。前置 = `hasApiData() && getViewerId()`，缺则全部只读（**宁缺勿假**）。只读卡片不渲染任何编辑控件。
- **D30 · 迁移代码已整批删除**：前提 = **开发阶段 / 不存在任何已有用户**（2026-10-04 裁定）。**刻意保留**：`gm.ts` 的 localStorage → GM 回写（服务环境转移）、`SENSITIVE_KEYS` 的永久拒镜像半。
- **D31 · 本人页只读显示 = 二态**：`getOwnPageCardState(repoId)`；`readCardDisplayData()` 接受已算好的 state、只负责取数。本人页不引入 `locked-empty`（依赖无官方契约的页面 meta）；`editable` 时活区为空**不许**读备份。卡片状态属性两态都写、两个视图都写。
- **D32 · 导入导出改版**（4.23.0 由 D39 追加两段可选载荷）：导出**去掉** `data.repoCache`（旧包照旧校验、内容一律忽略）。导入按 `stars_repo_cache` 成员关系分派 —— ⚠️ **判据不许再带 `hasApiData()`**。胜负规则：**归一化后非空 ⇒ 覆盖；为空 / 缺省 ⇒ 保留**（标签与备注；**`name` 相反 —— 已有名字优先**）。归一化在分派之前只做一次，单条标签文本本身不 trim。`repoNames` 只作名称提示：**查不到就不写**、绝不写进缓存、**空不覆盖非空**。其余细则见 `DEVELOPER.md` §7。
- **D33 · 归属账号 = token 账号**（改写 D27）：取 `GET /user` 的 `id`，取不到才回退登录者，两者皆空 ⇒ **读空表 / 写 no-op + console warn**，**仍不回落**无隔离旧键。四条不可动的形状：① **身份在保存 token 时确定**，顺序钉死「先写身份缓存 → 再落库 token」；401 拒绝保存，网络/5xx/429/**403** **仍保存**（**不得**改成「查不到就拒绝保存」，那是把网络抖动变成「token 没存上」）。② **宽限期备份必须键分区**。③ **两个面不许混**：数据面 = 归属谁；成员关系/可编辑性面 = 浏览器里有没有「我」。④ **配置面板的空输入不清除 token**（「留空 = 清除」只在 TM 菜单那条 prompt 里）。披露只用既有归属横幅（**不新增任何 UI**，用户裁定）：「归档 chip」方案已被显著否定，别再提议。已接受代价：关掉横幅后页面再无归属痕迹；`stars_repo_cache` 仍不分区（风险 14），只落了 `full_sync_meta.accountId`（**只写不判**）。求值点、关闭态键、三道门等细则见 `docs/adr/0010`。
- **D34 · API 目标 ID 优先**：寻址全链路保留数字 ID；`/repositories/{id}` 解析当前全名，ID 404 才可名称查找且必须核验同 ID。星标继续用名称端点（数字候选实测失败）。Cookie 路径用同 ID 原生行 + 精确表单确认目标。元数据 404 ≠ 已取关；限流/401 整轮放弃。细则见 `docs/adr/0011`。
- **D35 · 内联 UI 配色只从页面取**（issue #1）：TM 菜单的内联 UI（`ui/restoreMenu.ts` / `ui/exportImportMenu.ts` / `ui/notifications.ts`）**不许出现任何颜色字面量，也不许引用 `--color-*` 旧一代变量**。一律 `resolveUiTheme()` 现场解析（token → 采样原生节点 → 取不到就**不写该属性**）。判据由 `scripts/verify-theme-tokens.cjs` 在 `pnpm check` 里把关；新增内联 UI 时把新 token 加进 `UiTheme`，不要就地写 `#hex`。**危险按钮取实心红**：GitHub 的 `--button-danger-bgColor-rest` 实测是 `#f6f8fa`（灰底红字的 rest 态），要红必须取 `--bgColor-danger-emphasis`（#cf222e）+ `--fgColor-onEmphasis` + `--borderColor-danger-emphasis`。`confirm`/`alert` 是浏览器原生对话框，不在本约束内（脚本改不了）。
- **D36 · 编辑会话期间挂起重绘**（4.20.0；4.20.1 补第四条，取代 D12 与 D12 补）：卡片里存在未提交的编辑会话（`.stars-card-notes-edit` / `.stars-tag-input`，判据只在 `src/inlineEdit.ts` 的 `hasInlineEditor()`）⇒ **整条 `applyFilters` 挂起**（不碰任何 DOM，避免「控件刷了、网格没换」的半应用态），编辑结束后补跑一次。**不做**抢救式提交、**不做**快照重开。三条不可动的形状：① **结束信号挂在 document 捕获相位的 `blur`**（不是 `focusout`）—— 提交处理器就地摘节点，摘掉后 `focusout` 目标已在文档外、传播不到 document，靠它收尾会让挂起永久挂死；另配 `keyup` 与 `pointerup`/窗口失焦。② **重绘期间网格不得出现空态**：`renderBrowsePage` 是唯一拆建点，必须分片建好再一次 `replaceChildren`。③ **页码保持**：重绘不改变筛选条件时调用方必须显式传 `applyFilters({ keepPage: true })`（遗漏的表现 = 在第 N 页操作后回第 1 页）；筛选/排序条件变更**不传**，回第 1 页属预期；越界由 `renderBrowsePage` 夹取。挂起槽单例、合并规则「任一方要求回第 1 页则以它为准」。**新增直调 `renderBrowsePage` 的入口必须先确认自己不可能发生在编辑会话期间**；他人页走 `renderBrowsePageDeferred`。销毁路径（`viewTeardown` / `exitOtherStarsView`）必须 `cancelDeferredApply()` 并 `commitInlineEditors()`。唯一例外是**外部取关**：卡片将转只读，草稿改由 `mergeDraftIntoGraceBackup()` 并入宽限期备份，编辑器的 `isConnected` 守卫保证落盘不写进活区。④ **脚本自己发起的重绘不算用户提交**（4.20.1）：Chromium 在**摘除之前**就派发 blur（`isConnected` 仍为 true），所以 `ui/notes.ts` / `ui/tagFilter.ts` / `readonly.ts` 清空容器处必须包 `suppressInlineCommit()`，否则草稿写回活区、且 `commit` 里的 `renderNotes()` 会把编辑监听重新绑上 ⇒ 只读卡片又能点开编辑框。`commitInlineEditors()` 相反，**不做**抑制。第三条的完整判据是一张表（哪种重绘传 `keepPage`），见 `DEVELOPER.md` §7 —— 4.20.0 起不再有「前件包含排序、后句又排除排序」的自相矛盾。
- **D37 · 编辑器的 DOM 收尾排到「按下到松开」之后**（4.21.0，全文 `docs/adr/0014`）：编辑器提交时**落盘同步**（这一击可能导航走），但**改 DOM 的收尾**（拆编辑框 / 重画本卡区域 / `applyFilters`）必须走 `inlineEdit.finishInlineEdit()` —— 按着指针就排到 `pointerup` 之后的一拍，没按着就立即执行。判据 `isPressInFlight()` **只有一份实现**在 `src/inlineEdit.ts`（`pointerdown` / `pointerup` / `pointercancel` / 窗口 `blur` 四信号），任何模块都**不许**再自己记「指针按着」的标志。原因：`click` 派发给「mousedown 与 mouseup 目标的最近公共祖先」，在 blur 里同步重画会让按下的节点在松手前离场 ⇒ Chrome **连 click 都不派发**（夹具实录里一条 click 都没有），用户那一下点击静默失效。四条不可动的形状：① 监听只在**编辑框被创建时** `armPressTracking()`（D18：窄视口一行都不碰），两个回滚点（`viewTeardown` / `exitOtherStarsView`）调 `disarmPressTracking()`，它**必须连状态与队列一起复位**（留一个 `true` 会让此后每次重绘都判成「用户还按着」而永不兑现）；② 收尾跑完发 `onInlineEditSettled` —— 挂起重绘可能正等「页面上没有编辑器」，推迟收尾后不会再有 blur/keyup 来敲门；③ 收尾里先查容器 `isConnected`（视图可能已被拆掉）；④ **新增卡片内联编辑器**必须同样 `armPressTracking()` + `finishInlineEdit()`，否则它会把用户的下一击吃掉（与 D36 第 3 条残余同一件事）。

- **D38 · 墓碑（仓库不可访问）**（4.22.0，全文 `docs/adr/0015`；④ 由 D41 扩展）：同步发现「本地有、远端星标列表无」的条目时，**必须先探测仓库本身**再决定去向。仓库可达（200）⇒ 手动取消 star，走既有 24h 宽限期（`applyExternalUnstar`）；**404 / 410 / 451** ⇒ 墓碑：条目**留在** `stars_repo_cache` 并写 `tombstone: { at, status }`，**标签/备注留在活区**（仍可筛选、可编辑、随导出）；其余状态（网络/403/限流）⇒ 本轮不动，**绝不**把不确定当墓碑。四条不可动的形状：① 已在墓碑上的条目**不重复探测**（它本就不在远端列表里，每轮探测纯浪费额度）；② 仓库重新出现在星标列表 ⇒ 交集分支**清墓碑**；③ 墓碑卡再次 unstar **不发写请求**（必然 404），直接 `markRepoUnstarred` 进 24h 宽限期，搬备份时剔除 `tombstone`；④ 恢复窗口的「异常」分区可**删除**（单条 / 勾选若干 / 全部；删除是**不加星的纯本地移除**，会连同标签与备注清掉，不可撤销），**4.26.0 起**还可**手动检查并恢复星标**（D41：仓库可达 ⇒ 重新加星，**写成功才**清墓碑并恢复正常卡；仍不可达 / 写入失败保持异常）。两个分区**各自带一行按钮**（都是「全选 / 全不选 / 批量动作」，批量动作分别是恢复选中、检查选中+删除选中）—— 混在一排会让人以为「恢复选中」对异常仓库生效。**这套骨架只有一份实现** `makeSection()`：标题 / 列表 / 按钮行 / 勾选集 / 空态 / 禁用口径全部共用，差异只走参数（标题、批量动作、可选 `alt` 第二批量动作、`variant: 'primary' | 'danger'`、额外按钮 `btnStop`/`btnCheckStop`）；**按钮永不 hidden**（空分区下方也保留「全选 / 全不选 / 批量动作」，只切 disabled）—— 按钮忽隐忽现比一直点不动更可疑；**行视图刻意不共用**（剩余时长 vs HTTP 状态）。新增分区一律走 `makeSection()`，不要再复制一份「全选/全不选 + 一段 refresh」——那样空态与禁用口径会再次分叉。新增读取 `tombstone` 的视图必须先确认它仍走 `stars_repo_cache`（不要另存一份成员关系）。

- **D39 · 墓碑与宽限期随导出包走**（4.23.0，全文 `docs/adr/0016`）：`data` 段新增两段**可选**载荷 `tombstones` / `grace`，**只在非空时写入**（`schemaVersion` 仍 1）。它们承载的是「网格上已经看不到的仓库」—— 墓碑的元数据与宽限期的标签/备注**没有任何别的重建路径**（同步永远拉不回来），不带就是永久丢失。四条不可动的形状：① **导入顺序不可换**：先墓碑 → 再宽限期 → 最后 `tags`/`notes` 主循环（墓碑先进缓存，主循环才会把它的标签/备注写活区而不是判成「本地没有」丢进宽限期）；② 墓碑遇到**本地缓存已有**的仓库一律**跳过**（本地权威，可能已 re-star / 已重新同步，绝不拿旧快照覆盖，也不给它补打墓碑）；③ 宽限期条目按包里的**原始 `unstarredAt`** 重建（`restorePendingFromExport`，**已超时就丢弃**，不建也不续命）；但**本地已 star 时改成把标签/备注直接写活区**；④ 写活区的胜负规则**只有一份实现**（`applyToActive()`），新增去向必须复用它 —— 风险 23 的成因就是同一条规则有两份实现。同一 `repoId` 同时出现在 `grace` 段与 `tags`/`notes` 段时以**宽限期段为准**。

- **D40 · 恢复窗口的仓库名是直链**（4.25.0，issue #6，全文 `docs/adr/0017`）：TM 菜单「♻️ 取消/异常的 Star 仓库」两个分区的行内仓库名，在可解析为 `owner/repo` 时必须是 `<a href="https://github.com/<owner>/<repo>">`，**`target="_blank"` + `rel="noopener noreferrer"`** —— 同页跳转会卸载页面、连正在跑的批量恢复（`restoreMany` 串行循环）一起中断。解析不出（旧条目只剩数字 repoId）⇒ 纯文本、**不猜地址**。五条不可动的形状：① 两个分区共用 `repoNameEl()`，不得各写一份；② 链接色只走 `theme.accentFg`（D35），不写字面量；③ 执行批量恢复期间链接**不禁用**（新标签页不影响原页面的队列）；④ 窗口打开**零网络** —— 名称取本地保存的数据，不做 `/repositories/{id}` 重解析（D34 的 API 通路不在这里用）；⑤ **点击范围只覆盖高亮文字**：外层 `<span>` 才是 `flex: 1 1 auto` 的项（吃满剩余宽度保持行对齐），`<a>` 在里面当内联元素、**不得自己带 `flex:1`** —— 否则链接盒子随 flex 撑开，点名字右侧空白也会跳转（实测改前 287.6px vs 文字 77.8px）。新增列表/分区若展示仓库名，复用这份实现。

- **D41 · 异常仓库的手动检查与重新加星**（4.26.0，全文 `docs/adr/0018`）：恢复窗口异常分区每行有「检查」、批量按钮行有「检查选中」（与「删除选中」并立、共用同一勾选集）。检查 = 经 `enqueueMutation()` 调 `setStarState(getToken(), target, true)`（D34 解析；写通道静默分派）：**加星成功才** `clearRepoTombstone(repoId, 当前 fullName)`（可刷新改名后的全名）+ 移出行 + `applyFilters({ keepPage: true })`；**404/410/451（解析或写入阶段）⇒ 墓碑原样保留**（`at`/`status` 不改，不发写）；网络/401/403/429/5xx/写入失败/无凭证 ⇒ 保留墓碑、**不改本地数据**；401 经 `notifyTokenIssue` 上报，401、限流、无凭证让整批停住后续。`beforeWrite` 再确认墓碑仍在（用户排队期间删除则放弃写入）。**取消立即生效**（用户裁定）：`AbortSignal` 触发后 `checkTombstone` 立刻 resolve `cancelled`（不等待在途条目），`checkTombstones` 返回已获取结果、丢弃剩余；队列中未发出的条目 `cancelQueued()`，已发出的请求不回滚但结果不再写回本地。**关闭窗口 = 取消 + 不显示结果**：检查批次运行中 `关闭`/×/Esc/遮罩都走 `requestClose()`，abort 所有进行中的检查并立即关窗；之后只把已完成恢复的本地状态 `applyFilters`，不写 status、不弹 alert（恢复批次仍禁用关闭）。六条不可动的形状：① **检查必须重新加星**（用户裁定：未删除 = 用户仍想 star；GitHub 在仓库不可访问时去掉的 star 要补回），**禁止只清墓碑/只本地回滚**（D6/D7「恢复必须打远端」）；② 清墓碑唯一实现是 `clearRepoTombstone()`，**不得**在检查路径用 `removeTombstones()`（它会删除条目连带标签/备注，是删除按钮的语义）或复制一份 `delete cache[id].tombstone`；③ 判据与 D38 共用 `isGoneStatus()`（在 `api/repositories.ts`），不确定绝不当作恢复；④ 写入走全局串行变异队列（D10：串行硬要求、相邻写 ≥1s），与卡片星按钮/恢复共用队列；⑤ 检查与删除共用 `running` 互斥门、勾选集与 `makeSection()` 骨架（`alt` 批量动作），批量先 `confirm`（条数 + 预估耗时）、可取消、进度写 status 行；⑥ 窗口打开仍零网络（直链名称取自本地），只有点击检查才发 API 请求。

- **D42 · 中断/崩溃鲁棒性**（4.27.0，全文 `docs/adr/0019`）：本地权威数据交接以 `pendingDelete.ts` 为唯一合并/收敛实现。**pending 优先 + 并集**（标签去重并集 pending 在前；备注并集，不同非空文本空行连接；`unstarredAt` 不因合并重置）；恢复写序 = 先并集补活区 → 写 cache → 最后删 pending，unstar = 写 pending → 删 cache → 清活区；**任何方向不先删唯一副本**。加载时调用 `reconcilePending()`（同步 C 段与清理路径用同一合并规则就地收敛）：cache 非墓碑 + pending → 补活区保留 pending；cache 墓碑 + pending → pending 优先删灰卡；cache 无 + pending → 活区并入 pending 后清空。宽限期 **24h 到期 ≠ 立即删**：加载只做重复安全清理；完整删除只在成功且内容有变化的同步之后（304 不算确认）；无 Token/同步失败保留；过期未确认仍在窗口显示（`expired`），名称键不自动删。存储层：`gmGet` 用哨兵判断 GM 缺键（合法 `{}` 不再被旧镜像复活）；LS 镜像是每键信封 `{__gsmMirror:1, dirty, value}`，GM 失败/缺席写 dirty、读取优先 dirty 并回写；GM 成功清 dirty；GM+LS 双失败保留旧镜像；GM 读失败不拿 LS 覆盖 GM；敏感键永不读写镜像；`gmSet` 返回 `{ok,gm,ls}`、关键写入失败可见。同步：`buildLocalSlices` 排除墓碑；meta 紧贴 cache 写；提交失败抛错；归属切换不重画/不弹旧账号简报；清理删除 pending 后补重绘。导入：先规划最终 map、每键一次写，`stars_import_state` marker（成功清空/失败保留提示重导），墓碑段检查本地 pending；导入互斥/等待在途预同步；确认导入时捕获 `pkg.user.id` 与 token，预同步也按该账号；按包归属显式写。**操作级捕获 `{token, owner}`**：卡片/恢复/检查/导入/同步/编辑器/删除异常等用开始时的凭据与归属完成（换 token 后仍写回发起账号），旧操作引起的重画先判归属是否仍为当前；`prepareResolvedRestore` 显式 owner 时不因当前 token 变化而拒绝。UI：恢复批次状态模块级（重开窗口被拒）、单行检查行级 busy（批量检查不与单行并发）、批量恢复取消撤销排队项、`restoreOne` 确认 pending 仍在、墓碑卡本地失败回滚乐观星标、通知动作暂停计时、`pagehide` 自动提交草稿；写请求/身份查询 20s deadline 覆盖正文；导出 onerror。**不做**：跨标签页锁/异步化、cacheRev、草稿 sessionStorage 持久化（用户裁定/未采纳）；meta/cache 交错、整表 RMW 丢更新、单键原子性仍为已知残余。

---

## dev 模式必须知道的四件事

1. **dev 下 GM API 不可见**：dev 代码经动态 `import()` 跑在 `unsafeWindow` 作用域，无 GM_api。已用 `server.mountGmApi: true` 解决（仅 dev，产物不变）。
2. **GitHub CSP 拦 dev loader**：`script-src` 白名单不含 `127.0.0.1`，需装 CSP 放行扩展 + 允许 Local Network Access（见 `DEVELOPER.md` §2）。
3. **两个脚本不能同时启用**：正式版先跑会让 dev 版「改了没反应」。
4. **改过脚本头（`@version` 最常触发）后必须重新安装 dev loader** —— 否则 TM 菜单整体消失。机制：`mountGmApi` 靠**由头注释算出的 key**（`md5(头注释).base64url[0:16]`）在两侧传窗口。表现是「TM 菜单空了」**且**「同步说未配置 token」。修：重开 <http://127.0.0.1:5173/__vite-plugin-monkey.install.user.js> 让 TM 原地更新。

---

## 真机调试要点（只留最贵的坑）

- **验证页要选用户真正会用的那一页**：TM 菜单的内联 UI 虽然能在任意 github.com 页面打开，但它实际被点开的地方是 `https://github.com/<me>?tab=stars`（那里同时有脚本接管后的网格与弹窗）。在 issue 详情页验证，主题**结论不受影响**（token 与原生节点采样全站同源），但「真实使用场景下对不对」不成立 —— 我这一轮就先在 issue 页测、被用户纠正过。
- **别新开一堆标签页**：复用已在的 stars 页（`agent-browser-cli tabs` 找一个 connected 的 id）。反复 `open` 同一 URL 会留下一串同标题页面，且新页可能立刻 `未连接`。
- **必须前台标签页**：后台标签的测量/交互/定时器全部失真（定时器节流到 1 次/分钟，CDP 受信任点击静默失效）。先 `{"method":"Page.bringToFront","params":{},"allowFocus":true}`（`allowFocus` 是 **`method` 的同级参数**），每次量测前回读 `document.visibilityState`。
- **冻结标签页会给出过期 `computedStyle`**：判据 —— **「连 inline `!important` 都改不动 computed 值」= 标签页被冻结**。可靠做法是 `agent-browser-cli open --focus <url>` 新开一页并确认 `visibilityState === 'visible'`。过渡冻结则先 `document.getAnimations().forEach(a => { try { a.finish(); } catch {} })` 再读。
- **`agent-browser-cli` 的 `tab_id` 不可信**：只用 `agent-browser-cli tabs` 按 URL **靠前的片段**（如 `.diag/`）找 id —— 它把 URL 截断到约 65 字符。`open` 返回的 id 可能立刻失效（`会话ID … 未连接`），此时重列 `tabs` 换一个 connected 的 id。
- **`screenshot --out` 必须给绝对路径**：给相对路径时它按**守护进程自己的工作目录**解析，会打印 `status: success` + `path`，但文件不在仓库里 —— `Test-Path` 一定要复核，别只信返回 JSON。
- **夹具必须自带 `svg { fill: currentColor }`**（2026-10-27 实测）：GitHub 页面本身有这条全局规则，`tests/smoke/fixture.html` 没有 ⇒ octicon 的 `<path>` 退回 SVG 默认填充**黑**，`color` 完全不生效。表现是「所有卡片的星星都是黑的，看着像墓碑样式串了整页」—— 实际是夹具缺规则，不是 `base.css` 的问题。同理：任何靠 `color` 上色的图标类断言，在夹具里都得先确认这条规则在。
- **夹具 URL 必须带 `?tab=stars`**，否则脚本不转换，`grid: 0` 会被**误读成全绿**。改 `src/` 后必须重跑生成器（夹具内联 dist）。场景数以 `grep -o "scenario === '[a-z-]*'"` 为准，别在此维护数量。
- **批量跑夹具的三道门**：① 场景名必须在生成器里有对应分支；② 回读 `window.__gsmScenario` + `location.hash`（`open` 经 `python subprocess` 会丢 `&scenario=X`，静默退化成 `own`）；③ 按 `title` 精确匹配标签页，**禁止 `tail -1`**。`fail` 计数也含 NO TAB / 场景不符 / 解析失败。**改工装后先用探针确认夹具活着**：**场景不生效的表现是「断言全绿」**。
- **未提交改动做破坏性 A/B 时禁止 `git checkout -- <file>` 还原**：`cp` 到 `.pi/tmp/` → 改 `src/` → 跑 → `cp` 还原 → 核对 `git diff --stat` 与实验前一致。
- **清数据要「双清」**：GM_setValue 与 localStorage 镜像（`gmGet` 的迁移路径会自愈单边清理）。

### DOM 变更对照（GitHub 2026 改版，改选择器前先看）

| 位置 | 要点 |
|---|---|
| stars 列表项 | 类里有 `d-block` ⇒ `.d-block{display:block!important}` 压过内联 `display:none`（逐条隐藏必须 `setProperty(...,'important')`） |
| repoId | `user-list-menu[data-repository-id]`；**登出页没有它** ⇒ 退回仓库全名 |
| 原生筛选栏 | 锚点 `#stars-language-filter-menu-button`；上边距在包装节点上（克隆件需抄计算外边距） |
| 详情页 | React + CSS-module；4.9.0 起脚本**完全不碰**详情页 |
| 网页写端点 | **精确**匹配 `form[action="/{o}/{r}/star"]`（`action$="/star"` 不会误命中 `/unstar`） |
| 他人页星标状态 | `div.starring-container` 是否有类 `on`；**`aria-label`/按钮文字/两表单都不能判**（两表单永远并存，靠 CSS 显隐） |
| stars 页骨架 | **两代并存**：旧代 `#user-starred-repos > .col-lg-9` + `.col-lg-3`；新代 `> .col-lg-12`（无 topics 列）⇒ 选择器必须有退路 |
| 条目内部 | 标题 `div.d-inline-block.mb-1 h3 a[href]`、描述 `div.py-1`、元信息 `div.f6.color-fg-muted.mt-2`（按**直接子节点**取） |
| 「时间」语义 | `?tab=stars` 是 `Updated`、`/stars/{login}` 是 `Starred` ⇒ 读 `relative-time` 前一个文本节点分派 |
| URL 形态 | 另有 `/stars`（本人新版）与 `/stars/{login}`（200，**缺** `octolytics-dimension-user_id`）；`/{login}/stars` 是 404。`?page=N` 被**忽略**，真实翻页是 `after=`/`before=` 游标 |

---

## 已知风险 / 未决问题

- **D36/D37 的已接受残余**（4.20.0 / 4.20.1 / 4.21.0 裁定，不修）：① 编辑框挂着不动（用户把窗口丢在那儿）时挂起不自愈，网格停在旧画面直到下次失焦/按键；② Turbo 自己换掉整帧（点导航链接）时节点由 Turbo 删除，脚本收不到信号 —— 鼠标点击会先失焦提交，键盘导航（如 Alt+←）例外；③ 判据是「页面上有编辑器」这一 DOM 事实，**新增第五种卡片内联编辑控件时必须把类名加进 `src/inlineEdit.ts`**，否则它不受保护；④ 分页器的页码输入框**有意排除**（该节点被整体搬进分片、重绘后原样带回）；⑤ 第五种内联编辑器若直接改 `innerHTML` 而不经 `suppressInlineCommit()`，会重演 4.20.1 那个缺陷；⑥ **按住鼠标不放期间编辑框留在屏上**（无光标），松手后一拍才收尾 —— 这是 D37 的确定代价；⑦ 备注编辑态比文本态高约 20px 的「跳一下」仍在（进入编辑态在 click 之后，不再抢点击）；⑧ 拖选（mousedown 后拖动再松开）同属被推迟的那一段，未见问题但无用例。
- **未决问题（4.19.1 审查裁定不修复，逐条接受）**：
  ① ~~`DEVELOPER.md` §7 前件「筛选条件未变的重绘」字面上包含**仅改排序**的重绘，与同段「排序条件的变更不传」矛盾~~ —— **4.20.0 已修**：§7 换成一张「哪种重绘传 `keepPage`」的表，前件不再包含排序（`src/filters.ts` 的排序 handler 确实不传）。
  ② 守卫缺起点断言：`tests/diag/assert-keep-page.js` 只把起点首卡与标签写进 `steps`，不写 `errors`；向 localStorage 镜像注入 `probe-leak` 后重载，起点读数异常而 `errors` 仍为空 ⇒「夹具封闭」这一性质无断言守护。
  ③ 夹具镜像清理按前缀全清，含 `stars_lang_colors`（`src/constants.ts:45`，不在 `SENSITIVE_KEYS` 内），每次运行会令 `src/langColors.ts:39` 缓存未命中并触发一次 linguist 请求。④ 该清理失败被 `catch {}` 静默吞掉，无 console 痕迹。
  ⑤ `tests/smoke/fixture.html` 自带的 GM stub 块在生成器注入 head 覆盖后成为死代码（既有问题）。⑥ `assert-keep-page.js` 那条守卫的结论仍只在 `file://` 夹具上（D36 那条已在真机复验，见「本轮交接」）。
- **异常仓库手动检查的边界（4.26.0 / D41）**：检查 = 重新加星（经全局变异队列、相邻写 ≥1s、批量先 `confirm`）；**写成功才清墓碑**，写入失败/404/410/451/网络/401/403/429/5xx 一律保留墓碑；无 Token 且无 github.com 登录会话 ⇒ `no-credential`，不探测也不清墓碑；无 Token / classic 无 `repo` scope 时私有仓库仍是 404（与同步同源）；不自动定时复查；**取消/关闭不等待在途请求**（已发出的写可能仍在 GitHub 完成，但其结果被丢弃、本地墓碑等下一轮同步收口），队列中未发出的条目撤销；检查批次运行中可关闭，关闭后不显示结果、不弹 alert；恢复批次关闭仍禁用。
- **dev HMR 需浏览器放行 CSP**。**classic token + 私有仓库**：无 `repo` scope 时可能把私有仓库误判 unstar（D3）。
- **`GitHub-Verified-Fetch: true` 是玻璃地板**：无文档无契约（公开来源仅 2 次观测），GitHub 随时可收紧 ⇒ 只作观察项。
- **既有变异请求没有显式 deadline**：可能长时间占用串行队列（元数据读取已覆盖 20 秒超时）。
- **网页通道均无法靠原生表单复核方向**（两种表单同时存在），只能以 HTTP 成功为准。
- **TM 菜单标签不跨标签页同步**；**老版 TM（< 5.0）下「隐藏 Lists」菜单项会累积重复**（功能不受影响）。
- **一键批量恢复会代发请求**，落在 AUP §4 的邻域（缓解 = 严格串行 ≥1s + 进度可见 + 可取消 + 确认弹窗）。「写通道不向用户披露」与 RDA §4(v) 的偏差记在 `docs/adr/0006`。
- **通知栈无条数上限**。**底部份页器提交后焦点会掉到 `BODY`**（有意留下）。（原「兜底颜色是浅色硬编码」已由 4.19.3 的 D35 消除：取不到就留空、不再兜浅色。**注意**：留空的真实后果不是「继承页面」—— `background` 不可继承；`canvas` 有 `body` 画布色兜底所以最差是「页面色的实心面板」，其余字段留空则是透明 + `currentColor` 描边，且遮罩仍拦点击。）
- **D35 的四条已接受残留**（4.19.3 审查裁定，不修）：① `confirm()` / `alert()` 是浏览器原生对话框，亮系统 + 暗页面时流程中途仍会弹白框；② 弹窗配色是**打开那一刻的快照**，批量恢复（≥1s/条，可开几分钟）期间切主题不会跟随；③ 通知是**每条各自解析**，两条通知之间切主题会让栈里出现两种底色（有意选「各自正确」而非「整栈一致」）；④ GitHub 原生 `<dialog showModal>`（如 cmd-K）在 top layer，会把脚本的 `zIndex:9999` 遮罩压在下面且不在其焦点/inert 作用域内 —— 任何 z-index 都赢不了。另：采样依赖 `.Box` / `.btn` / `.Link` 等无官方契约的类名，GitHub 改版时降级方向是「取不到就不写」。
- **归属校验与登录者回退都依赖无官方契约的页面 meta**（`octolytics-actor-id` / `user-login`）：被改名时归属校验**静默失效**（判 `unknown`，有意的降级方向），`getStorageUserId()` 的回退支路也失效。已确认过身份的 token 用户不受影响（走指纹缓存），但 `saved-unverified` 那一支仍依赖 meta。**GHES / SAML SSO 下行为未确证**。
- **归属解析的「快照窗口」**：任何「有 token 但指纹缓存无该凭证」的状态都会在会话首次 `getStorageUserId()` 把归属快照在登录者上、整会话不翻转（有意的取舍）；「身份冷缓存时导出、缓存变热后导入」还会被归属校验拒绝。
- **夹具的非空转守卫**：分区键一改名，夹具若仍种在旧键上会让断言「因读空而全绿」（批量脚本只看 `_errors`）。已为 `other-editstate` / `own-unstar` / `other-logout-pending` 加守卫并把结论折进 `_errors` —— 再改分区键时先确认这三组。
- **关掉归属横幅后，页面上再无「数据属于哪个账号」的痕迹**（不加新 UI 的必然代价）：任一侧身份变化即重新武装。
- **细粒度 token 调 `GET /user` 的文档位置很偏**（在端点页的 fine-grained 折叠小节里）：复读请用原始 HTML 取证。
- **「无 token + 有登录会话」组合不做归属校验**（有意收窄）⇒ 属**风险 14**。`stars_full_sync_meta` 已记 `accountId`（只写不判），做告警时才用它判定。
- **他人页网格的真实局限**（设计属性，非缺陷）：① 可编辑性依赖本人整表缓存时效；② 徽章只在我有数据时出现；③ 只有本页数据，无跨页筛选/搜索；④ DOM 里没有的字段即降级；⑤ `viewContext` 模块态必须复位；⑥ 依赖 GitHub 条目结构，改版即退化为「不接管」；⑦ 呈现层接管了页面框架，功能层未接管；⑧ GitHub 有**三套并存**的 stars 骨架 ⇒ 选择器必须有退路。
- **他人页两条已登记未修**（4.14.0）：① 逐卡约 5 次 `GM_getValue`（30 条约 150+ 次同步 IPC）；② 原 D12「同步后立即重渲染」在他人页不生效 —— 该条已删除（4.20.0），他人页本就**不跑自动同步**，现状是「他人页只在导入后重绘一次，且走 `renderBrowsePageDeferred`」。
- **布局接管的两点残留**：① `.container-xl{max-width:none}` 是布局祖先，会随视口铺开（登出页页头容器也会被加宽，纯宽度；网格列数因此不设上限）；② `/stars/{login}` 上没有 `.Layout` ⇒ 从不进入三栏接管。
- **本人页 unstar 后的只读态是「临时显示态」**：下一次整页重绘即消失；有激活筛选/搜索时是「立即消失」。已被裁定为预期，不为此把宽限期条目注入 `queryRepos()`。

---

## 下一步

1. **升级 4.25.0 后，用 dev 脚本的人必须重装 dev loader**（机制见「dev 模式」第 4 条）；正式版不受影响。
2. **D36 的剩余真机确认**：挂起/兑现本身已在真机通过（见「本轮交接」），还差**进页自动同步**这一条真实触发源 —— 刷新 `github.com/<me>?tab=stars` 后 2s 内打开某张卡的备注编辑框并打字，看编辑框是否仍在、字还在；点别处后网格补跑一次、备注已落盘。控制台应各有一条「卡片正在编辑：本次重绘推迟到编辑结束后（D36）」与「编辑已结束：补跑挂起的重绘（D36）」。
3. **风险 21 的真机确认**：换一份属于另一个账号的 token ⇒ 横幅应点名两个账号并含归属句；错号期间的标签落在 token 账号命名空间；关掉横幅后换 token 或换登录账号应重新弹出；配置面板留空点「保存并同步」应只报提示、不清除 token。
4. **keepPage 守卫的真机确认**：按「本轮交接」的跑法在真实 github.com 上于第 2 页加/删标签确认页码不变；顺带处理「未决问题」②–④（起点断言、`stars_lang_colors` 被连带清理、清理失败静默）。
5. **`tests/smoke/` 不属于快速构建期**：要跑请按 `DEVELOPER.md` §11（**不随 `pnpm check` 跑**）。
6. **D32 覆盖语义的真机确认**：导入较旧的包 ⇒ 确认框写明「覆盖」、报告出现被替换条数；导入只给备注的包 ⇒ 已有标签必须原样保留（「空不清空」的反向锁）。`name` 合并是已有名字优先。
7. **4.14.0 的真机确认**：点 star ⇒ 只有那张卡变可编辑；点 unstar ⇒ 立即不可编辑但标签与备注仍在；进入/渲染他人页时 DevTools Network **零 `api.github.com` 请求**；TM 安装页授权清单恰 5 项。
8. **`docs/adr/0006` 剩余两项不可观测项**：`?scopes=repo` 预填是否真的勾上（**不得**声称可用或不可用）、`context=user_stars` 服务端是否据其分支。
9. **后续阶段**（见 `todo`）：GraphQL 分页调研、周期自动同步；要让他人页跨页/全量则需 `GET /users/{u}/starred` 匿名 60/hr + 游标翻页 + 独立缓存键，动手前先重估额度与价值。未消化的架构建议：单遍 facet 计算、响应式漏斗。
10. **原生 `fetch` 语言色通道的观察项**：受页面 CSP `connect-src` 约束，失败静默降级为灰圈；GitHub 若收紧 CSP，表现为语言色全灰 ⇒ 届时把 `gmFetchText` 加回来。
11. **两条仍生效的验证纪律**：① 归属校验不可能产生「相符」的可见证据（相符时零痕迹），真机验证只能真换另一个账号的 token，或改本地缓存 `stars_account_identity` —— 这是特性；② **工装自身缺陷比被测代码的缺陷更值得记住**（夹具缺 `octolytics-actor-id` 会让全绿掩盖取错身份字段），改工装后**先用探针确认夹具状态**。
12. **issue #6 的真机确认**：在真实 `github.com/<me>?tab=stars` 打开 TM 菜单的恢复窗口，亮/暗主题各看一次链接颜色，并点一条仓库名确认在新标签页打开、原窗口仍开着、批量恢复中的勾选/进度不丢。

---

## 常用命令

```bash
pnpm check     # tsc --noEmit + 内联 UI 配色守卫 + build（改完必跑）
pnpm build     # → dist/github-star-manager.user.js
pnpm dev       # HMR，需先解决上面 CSP 那条；入口 http://127.0.0.1:5173/__vite-plugin-monkey.install.user.js
pnpm build && node scripts/verify-css.cjs   # 产物 CSS 与源 CSS 等价性
pnpm test:api            # ID 寻址/队列/恢复/同步回归（mock 网络）
pnpm test:exportimport   # 导入导出纯逻辑断言（无需浏览器；项数以实际输出为准）
node scripts/ratelimit-probe.cjs --repo <me/repo>   # 限流实测探针（默认 dry-run）
```

**静态验收口径**：`pnpm check` 绿、`test:exportimport` 全过、动 CSS 时 `verify-css` EXIT 0、dist 头部 `@grant` 恰 5 项；夹具各组 `__errors` 全空、他人页 `fetch = 0` / `writes = 0`、窄视口 `gsm-*` 节点与标记全 0。**快速构建期不跑 `tests/smoke/`**，由用户在真实页面判断。

**建议技能**：`agent-browser-cli`（真机 DOM 探查/注入/截图/受信任点击）—— 用前先读上面「真机调试要点」。夹具与断言可重复运行：`node .diag/gen-otherstars-harness.cjs` → `file://.../?tab=stars&scenario=<名>` → `agent-browser-cli exec --tab <id> --file .diag/assert-otherstars.js`。**生成器已入库**的三组：① `node tests/diag/gen-keep-page-harness.cjs` → `file://.../.diag/jump-harness.html?tab=stars` → `agent-browser-cli exec --tab <id> --file tests/diag/assert-keep-page.js`；② `node tests/diag/gen-defer-rerender-harness.cjs` → `file://.../.diag/defer-rerender-harness.html?tab=stars` → `agent-browser-cli exec --tab <id> --file tests/diag/assert-defer-rerender.js`（D36 挂起重绘守卫）；③ `node tests/diag/gen-edit-click-harness.cjs` → `file://.../.diag/edit-click-harness.html?tab=stars` → `agent-browser-cli exec --tab <id> --file tests/diag/assert-edit-click.js`（4.21.0「编辑中点别处不能被吃掉」守卫）。三个生成器都要先 `pnpm build`，且改 `src/` 后必须重跑。**用 CDP 受信任点击验证点击类缺陷时，必须先前置 `Emulation.setFocusEmulationEnabled`**：窗口不在前台时 `document.visibilityState` 是 `hidden`，受信任点击与 `blur` 都会失真（这一轮踩过，表现为「守卫全绿但 bug 还在」）。
