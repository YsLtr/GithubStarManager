# 中断/崩溃鲁棒性加固：实施与验证（4.27.0）

日期：2026-12-22。状态：**已实施**；决策见 [ADR 0019](../adr/0019-robustness-hardening.md)；审计与修复方案：[审计](../robustness-audit-2026-12-16.md)、[修复方案](../robustness-fix-proposals-2026-12-16.md)。

## 1. 用户裁定

1. 接受宽限期“到期后等待一次成功同步确认再删除”的新语义；无 Token / 同步失败时过期 pending 保留并可见。
2. 合并按 **pending 优先 + 并集**（标签去重并集；备注并集，不同文本空行连接）。
3. **不做**跨标签页锁 / 异步化；接受 meta/cache 交错为已知残余。
4. 换 token 后已排队/已打开的旧账号操作用**旧凭据**完成。
5. **允许** `pagehide` 自动提交内联草稿。

## 2. 实现清单

| 文件 | 改动 |
|---|---|
| `src/storage/pendingDelete.ts` | 唯一的交接合并/收敛实现：`mergeTagLists`/`mergeNoteTexts`；`findPendingKey(s)` 支持数字键、名称键、源键；`markRepoStarred` 改为“先并集补活区 → 写 cache → 最后删 pending”，不覆盖 cache 元数据、清旧墓碑、归一名称键和名称键 cache；`markRepoUnstarred` 合并式写 pending（不重置未过期计时、空不覆盖非空、pending 优先并集），可带 `extraCacheKeys` 清除名称键缓存/活区；`reconcilePending()`；`prepareResolvedRestore` 接收显式 owner；`cleanupExpiredUnstarred({confirmed, owner})` 新语义；`listRestorable` 包含过期项并带 `expired`；`getPendingInGrace` 不再按墙钟隐藏，且正常路径不再逐卡读整表缓存（只有存在非数字键 pending 时才读）；`save*` 透传写入结果 |
| `src/starCheck.ts` | `confirmExternalUnstar` 复用 `markRepoUnstarred`（不再手写一套覆盖式写序）；`applyExternalUnstar` 接受 owner；归属切换时不重画旧卡片 |
| `src/fullSync.ts` | 操作级捕获 owner/token；B/C 用 `findPendingKey`（含名称键）；C 段对 cache 已有 + pending 的仓库补活区并删 pending；`saveRepoData/saveRepoCache/meta` 失败即抛错；meta 紧贴 cache 写入（先于通知/重绘）；成功且内容有变化的同步后 `cleanupExpiredUnstarred({confirmed:true, owner})`；304 分支只做重复安全清理；`buildLocalSlices` **排除墓碑**；`isSyncRunning`/`waitForCurrentSync` 导出；catch 文案不再声称“未改动任何数据”；归属切换时不发旧账号简报/不重画；清理删除 pending 后补重绘 |
| `src/storage/exportImport.ts` | 导入改为“最终 map 一次写”：先在内存规划 tags/notes/pending/cache，再每键写一次；新增 `stars_import_state` marker（全部成功后清空；无归属会话不消费别人的 marker）；墓碑段检查本地 pending；导入返回失败时抛错；owner 显式参数；导出固定 owner；`consumeImportIncompleteMarker` |
| `src/ui/exportImportMenu.ts` | 导入互斥（`importBusy`）；无缓存预同步先等待在途同步；确认时捕获 `pkg.user.id` 与 token，预同步也按它；应用时传 `pkg.user.id`；失败提示“可能已部分写入”；24h 文案改为“成功同步确认后才删除”；导出接 `GM_download.onerror`、整体 try/catch |
| `src/gm.ts` | 哨兵默认值判断 GM 缺键；LS 镜像改为每键信封 `{__gsmMirror,dirty,value}`（GM 失败/缺席写 dirty，读取优先 dirty 并补写；GM 成功清 dirty；双失败保留旧镜像；GM 读失败不用 LS 覆盖 GM）；敏感键永不读/写镜像；`gmSet` 返回 `{ok,gm,ls}`；`GM_download` 接 `onerror` |
| `src/storage/tags.ts` / `notes.ts` / `repoCache.ts` | `save*` 返回写入结果；owner 可选参数；新增 `saveAllTags`/`saveAllNotes` 供导入每键一次写 |
| `src/storage/tombstone.ts` | `markRepoTombstone`/`clearRepoTombstone` 返回实际写盘结果；`removeTombstones` 先删 cache 并落盘，再清标签/备注；owner 可选参数 |
| `src/storage/accountIdentity.ts` | `rememberTokenIdentity` 返回结果；身份缓存写失败按 `unknown`；Token 保存/清除检查 `gmSet` 结果并新增 `save-failed`；`/user` 查询 20s deadline（覆盖 JSON 响应体） |
| `src/restore.ts` | `restoreOne` 接受 `{signal, credential, owner}`；排队期 abort 触发 `cancelQueued`；写前再查 abort；`RestoreOutcome.cancelled`；`restoreMany` 取消时停后续；开始前确认 pending 仍在；commit 失败文案；归属切换不重画旧卡；队列内部异常不再伪装成取消；通知创建时捕获凭据/归属 |
| `src/ui/cards.ts` | 点击时捕获 token/owner；队列/提交用捕获值，本地提交用远端解析出的数字 ID（名称键卡片不再新建名称键 cache）；本地提交失败可见（alert）；墓碑卡纯本地失败回滚乐观星标；归属切换不重画旧卡 |
| `src/ui/restoreMenu.ts` | 恢复批次状态提升到模块级（重开窗口被拒绝）；单行检查行级 busy 并禁删，批量检查不与单行检查并发；批量恢复传 AbortSignal；批量删除检查行级 busy；删除异常失败提示；恢复等待过期项文案“已到期”；列表按窗口打开时的 owner 读取；窗口打开捕获 token/owner；旧操作引起的 `applyFilters` 先判 owner 是否仍为当前 |
| `src/ui/notes.ts` / `src/ui/tagFilter.ts` | 编辑器按渲染时 owner 读/写/重画；保存失败保持编辑态 + alert；标签删除失败不变更 DOM；整表/单仓保存传 owner；归属切换后不重画整张网格 |
| `src/tombstoneCheck.ts` | 可选 `credential`/`owner`（检查用窗口/批次捕获的 token） |
| `src/inlineEdit.ts` | 草稿合并按卡片 repoName 找名称键 pending；保存失败日志；`pagehide` 自动 `commitInlineEditors()`（只在编辑器存在期间注册，D18） |
| `src/starWrites.ts` | 变异请求 20s deadline（覆盖响应体，防止正文停滞占死队列） |
| `src/ui/notifications.ts` | 动作执行期间暂停 3s 自动消失计时；完成后恢复 |
| `src/tombstoneCheck.ts` | 检查后清墓碑写盘失败时保留行并提示，而不是报 recovered/移除 |
| `src/index.ts` | setup 时 `reconcilePending()` + 安全清理；消费未完成导入 marker 并提示；详情页同样收敛 |
| `src/constants.ts` | 新增 `stars_import_state` |
| `package.json` | 版本 4.26.0 → 4.27.0 |

## 3. 验证

### 3.1 构建与守卫

- `npm run check` 通过（tsc + `scripts/verify-theme-tokens.cjs` + build）。
- `@grant` 仍为 5 项（未新增权限）。
- dist 大小：**276.63 kB**（`gzip 73.20 kB`）。
- 无新增颜色字面量（主题守卫通过）。

### 3.2 纯逻辑/API 测试

- `npm run test:exportimport` → **240 通过 / 0 失败**。新增：
  - `[18]` 恢复/unstar 的 pending 优先并集、空不覆盖、时间不重置、R2 竞态、R6 reconcile、恢复半途崩溃态的远端确认；
  - `[19]` 过期 pending 的可见性、加载时不删、确认删除、名称键不自动删、cache 有时的重复安全清理；
  - `[20]` 墓碑导入 + 本地 pending 跳过、显式 owner 写 111、marker 清空；
  - `[21]` GM 默认 `{}` 不回灌旧镜像、GM 失败/LS 成功返回 ok 并回读、敏感键忽略 LS；
  - `[22]` 未完成导入 marker 的归属匹配与消费、当前归属为空不消费非空归属的 marker；
  - `[18]` 名称键 cache/pending 归一到数字键（含无 pending 的 star 成功路径）、`[21]` 信封 dirty、双失败保留旧镜像、GM 读失败不覆盖 GM。
- `npm run test:api` → **47 通过**。新增/调整：
  - hybrid 304 切片排除墓碑（墓碑保留、条目不增不减、count 正确）；
  - 同步 B 按名称键恢复 pending 并归一到数字键；
  - 全 304 不删除过期 pending；有内容变化的同步确认后才删除；
  - 批量恢复测试为 R17 的 pending 存在性检查补种子；
  - 写请求响应体停滞/`/user` 身份 JSON 正文停滞的 20s deadline（两条新回归）；
  - 排队中的恢复被 `AbortSignal` 取消时不会发出请求（新回归）。

### 3.3 浏览器夹具（file://）

以下在 Chrome + agent-browser-cli 中执行，均 `errors: []`：

- `assert-tombstone-check.js`：批量检查/取消/关闭/删除/恢复（原有行为）。
- `assert-restore-links.js`：恢复窗口行内直链（4 行 + fallback + 关闭）。
- `assert-keep-page.js`：第 2 页标签增删后页码保持。
- `assert-defer-rerender.js`：编辑会话挂起重绘 + 兑现 + teardown + unstar 只读。
- `assert-edit-click.js`：A–E 五个受信任/合成点击场景。**必须前台聚焦**：`document.hasFocus() === false` 时 E 会假失败（textarea 不获焦），需先 `Page.bringToFront`（`allowFocus: true`）再跑；这与既有文档的“后台标签页失真”一致。

### 3.4 未验证 / 残余

- 未在真实 `github.com` 页面端到端复验；夹具均为 `file://`。
- 未做多标签页并发（Web Locks 明确不做）、断电/杀进程真机、浏览器扩展存储撕裂。
- UI 新竞态修复（恢复批次重开、行级 busy、取消排队）无新的浏览器回归用例（纯逻辑部分有 API 测试覆盖取消信号；UI 行为未自动化）。
- 真实 `GM_download` 的 `onerror` 回调未在 TM 侧真机触发验证。
- 旧版本名称键 cache 的整表同步归一未做（新写入已阻断，卡片写/恢复路径可自愈）；编辑器的 owner 是渲染时捕获而非点击时。
- `pagehide` 自动提交草稿未在真机验证；只在编辑器存在期间注册监听。

## 4. 已知残余（与决策一致）

- 无 Token / 无成功同步时过期 pending 长期保留（可见）。导入仍按 `0016` 丢弃包内过期条目，`buildGrace` 仍不导出过期条目；本地过期条目在导入时仍按“不存在”参与合并（D39 未改）。
- 跨标签页无锁：整表读写可能丢更新；同步 meta/cache 仍可能交错（用户裁定不做锁）。
- 导入仍以共享 cache 的成员关系为判据（风险 14）；预同步失败或 cache 属于别的账号时，数据去向仍可能按旧 cache。
- `syncing`/冷却仍只在本标签页。
- 名称键 pending 若仓库改名且从未手动恢复，不自动匹配/删除，会一直留在窗口；旧版本留下的名称键 cache 不会被整表同步自动归一（新写入已阻断，卡片写/恢复路径可自愈）。
- GM 与 LS 仍是两个持久通道：信封把 dirty 与值放在同一 LS 键，消除了写入路径的标记窗口；极端双通道/跨标签页竞态仍不是事务。
- 卡片的 `cache+pending` 在自动收敛前仍可能是只读（本轮未采纳“cache 存在即允许编辑”）。
- R7（同步简报持久化）、R22（分页输入纳入编辑判据）、R24（探测冷却持久化）未做。
