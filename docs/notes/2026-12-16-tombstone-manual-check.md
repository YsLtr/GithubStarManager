# 2026-12-16 异常仓库手动检查

## 问题

- 墓碑（[2026-10-27 墓碑](2026-10-27-tombstone.md)）只记录**同步那一刻**的 404/410/451；整表同步为了省额度，对已在墓碑上的条目不再探测（`fullSync.ts` 的 suspects 排除 `tombstone`）。仓库之后可能恢复可达（删除被撤销、DMCA/451 解除、改回公开等），但恢复窗口的异常分区此前只有「删除」，用户没有任何复查入口。
- 用户请求：为异常的 Star 增加检查功能，与删除并立，经 API 检查异常仓库是否已恢复正常；恢复正常的移出异常列表并恢复正常状态；检查与删除一样支持多选。
- 用户随后补充语义：恢复可达的仓库**必须重新加星**。异常区里的仓库仍在列表里，说明用户没有删除它、仍然想 star 它；仓库不可访问期间 GitHub 会自动去掉 star，这不是用户主动取消。只清墓碑会造出「本地有星、远端无星」，违反「恢复必须打远端」（见 [同步简报与恢复](2026-10-01-sync-report-and-restore.md)）。确实不想要的仓库用「删除」——删除是纯本地移除，不会加星。
- 约束：不确定时不能谎报恢复；403/429/网络/无凭证等一律保留墓碑；检查通过现有写路径与队列，不新增权限或额外接口。

## 分析

- **一次调用同时完成可达性检查与重新加星**：`setStarState(wantStar=true)` 先按 [ID 优先寻址](2026-10-06-id-first-targets.md) 解析目标（数字 ID 优先，ID 404 才按名称回退并核验同一 ID），再经既有写通道（REST ↔ 网页端点，见 [2026-10-01 写路径](2026-10-01-write-paths.md)）加星。解析成功本身就说明仓库可达，因此不需要额外发一次存在性 GET，也不需要给 `ReadOptions` 增加检查专用的额度特例。
- **结果分派**：

| 检查/恢复结果 | 判定 | 去向 |
|---|---|---|
| `setStarState(wantStar=true)` 成功（解析可达 + 加星成功） | 仓库已恢复，星标已补回 | `clearRepoTombstone(repoId, 当前 fullName)` ⇒ 行移出异常列表、网格重绘为正常卡 |
| 404 / 410 / 451（解析或写入阶段） | 仍不可访问 | 墓碑原样保留（含 `at` / `status`），**不发写请求** |
| 401 / 403 / 429 / 网络 / 5xx / 写入失败 / 无可用凭证 | 无法判定或恢复失败 | **保留墓碑**并报告原因，不改任何本地状态 |

- **必须走全局变异队列**：写操作按 [写路径与变异队列](2026-10-01-write-paths.md) 的规则串行（相邻写请求 ≥1s），与卡片星按钮、恢复共用 `enqueueMutation()`；`beforeWrite` 再确认墓碑仍在，避免用户排队期间删除条目后仍发写。
- **清墓碑的唯一实现**是 `storage/tombstone.ts` 的 `clearRepoTombstone()`：只删除 `tombstone` 字段并可选刷新当前 `fullName`，不删条目、不碰标签/备注。检查路径不得调用 `removeTombstones()`——后者会连带删除标签与备注，是「删除」按钮的语义。
- **取消立即生效、不等待在途请求**（4.26.0 用户要求）：检查批次接受 `AbortSignal`。触发后 `checkTombstone()` 立刻返回 `cancelled`（不计入汇总、不回调进度），`checkTombstones()` 立即返回已获取的结果并丢弃剩余条目；当前条目若还在队列里就 `cancelQueued()`，已发出的请求不回滚，但结果不再写回本地（不 `clearRepoTombstone`），下一次整表同步按远端状态收口。界面上的「取消检查」只做 `abort()`，不再等 `checkTombstone`。
- **关闭窗口 = 取消 + 不显示结果**：检查批次运行中允许关闭（`关闭` 按钮、×、Esc、遮罩统一走 `requestClose()`），`closeDialog()` abort 所有进行中的检查并立即移除窗口；之后到达的结果只用于把已完成恢复的本地状态反映到网格（`applyFilters`），不再写 status、不弹 alert。恢复批次运行中仍禁用关闭（取消执行按钮不能随窗口消失）。
- **复用分区骨架**：`makeSection()` 增加可选 `alt` 第二批量动作，「检查选中」紧挨「删除选中」左侧，共用异常分区的勾选集、`全选`/`全不选` 与 `running` 互斥门；不复制一份分区骨架。批量检查前 `confirm` 显示条数与预估耗时（≥1s/条），与批量恢复同一口径。
- **窗口打开仍零网络**：被检查条目的名称取自本地缓存（与 [恢复窗口仓库名直链](2026-12-15-restore-window-repo-links.md) 同一口径）；只有用户点击「检查」/「检查选中」才发 API 请求。提示行写明「检查会重新加星」。
- **不变量**：加星成功（`outcome.ok`）才允许清墓碑；禁止只清墓碑或只做本地回滚；不确定绝不当作恢复。401 经 `notifyTokenIssue` 上报；401、限流、无可用凭证让整批停住后续。

## 方案

- `src/tombstoneCheck.ts`（新）：`checkTombstone()` / `checkTombstones()`。经 `enqueueMutation()` 调 `setStarState(getToken(), repoTarget(id, name), true)`；`outcome.ok` 才 `clearRepoTombstone(repoId, 当前 fullName)`；404 / 410 / 451 不发写、墓碑不动；网络 / 401 / 403 / 429 / 5xx / 写入失败 / 无凭证保留墓碑；401、限流、无凭证设 `stopBatch`；`AbortSignal` 触发后立刻 resolve `cancelled`、丢弃当前条目、队列中未发出的 `cancelQueued()`，批量立即返回已获取结果。
- `src/api/repositories.ts`：`isGoneStatus()` 从 `fullSync.ts` 上移导出，`fullSync` 与检查共用一份；不新增读侧额度特例。
- `src/storage/tombstone.ts`：`clearRepoTombstone(repoId, fullName?)`，清墓碑并可按写路径解析结果刷新全名，不动标签/备注。
- `src/ui/restoreMenu.ts`：`makeSection()` 支持可选 `alt` 批量动作；异常分区新增行内「检查」（在「删除」左侧）、批量「检查选中」（与「删除选中」并立）、「取消检查」及进度/汇总；批量检查先 `confirm`（条数 + 预估耗时）；恢复行即时移除并 `applyFilters({ keepPage: true })`（编辑会话期间由 [挂起重绘](2026-10-22-defer-rerender-while-editing.md) 挂起）；检查批次运行中允许关闭且不显示结果；恢复批次关闭仍禁用。
- 版本 `package.json` 4.25.0 → 4.26.0。
- 测试：`tests/api/run.cjs` / `entry.ts` 新增 4 组 API 回归；`tests/diag/assert-tombstone-check.js`（新）浏览器夹具回归，复用 `gen-tombstone-harness.cjs`。

## 状态

- 已实施，版本 **4.26.0**（2026-12-16）；分支 `master`。
- API 回归：`npm run test:api` → **41 通过**，4 组：
  1. 可达：`GET /repositories/12` → `PUT /user/starred/back/repo`，清墓碑、名称刷新为 `back/repo`、标签/备注保留；没有 DELETE。
  2. 404 / 410 / 451：只有 GET、无写请求；墓碑 `{ at, status }` 原样保留，标签保留。
  3. 网络错误（status 0）/ 401（`stopBatch: true`）/ 写入 403 / 无凭证（`stopBatch: true`、零请求）/ 排队期间条目被删（`beforeWrite` 放弃、无 PUT）：全部保留墓碑；403 时名称不改。
  4. 批量：进度 `[[1,3,'recovered'],[2,3,'still-abnormal'],[3,3,'still-abnormal']]`、只对恢复项发一次 PUT、只清恢复项；403 + `x-ratelimit-remaining: 0` → `stopped: true`、只发 1 个请求、两条墓碑都不动；两条都恢复时两次 PUT 开始时刻间隔 ≥1000ms（全局变异队列）；`AbortSignal` 预中止不发请求；请求在途时 abort ⇒ 立即返回 `cancelled`、结果丢弃、不发 PUT、墓碑保留。
- 浏览器夹具（`file://`，账号 997，测试内补 classic token 走 REST 写路径并等自动同步的 2s 定时器空跑）：
  ```bash
  npm run build
  node tests/diag/gen-tombstone-harness.cjs
  agent-browser-cli open --focus "file:///home/ysltr/builds/GithubStarManager/.diag/tombstone-harness.html?tab=stars"
  agent-browser-cli exec --tab <id> --file tests/diag/assert-tombstone-check.js
  ```
  结果 `errors: []`，关键 steps：
  ```
  batch=检查选中 then 删除选中
  row2 buttons=["检查","删除"]
  selectedLabel=检查选中（2）
  batchDone=true status=检查完成：已恢复并加星 1 个，仍异常 1 个，无法判定 0 个
  batchRequests=["https://api.github.com/repositories/2","https://api.github.com/user/starred/owner2/repo2","https://api.github.com/repositories/5"]
  batchMethods=["GET","PUT","GET"]
  unselected7=not-requested
  single5=true status=✓ owner5/repo5 已恢复访问并重新加星，已从异常列表移除
  single7Remains=true status=✗ owner7/repo7：仓库仍无法访问（HTTP 451），星标未恢复
  delete7=true
  restore9=true
  cancelImmediate=true status=检查完成：已恢复并加星 0 个，仍异常 0 个，无法判定 0 个（已取消，部分未检查）
  closeDuringCheck=true
  ```
  同一守卫还断言：id=2 的网格卡片不再带 `stars-grid-card-tombstone`、标签未被删改；仍异常的 id=5 与未勾选的 id=7 没有 PUT；id=7 不发请求；没有 DELETE。另验证：`confirm` 取消 ⇒ 零请求且墓碑不动；原有单条删除（连带标签/备注）与已取消分区的单条恢复仍正常。
- 取消/关闭场景：挂起当前请求（fetch 不返回）时点「取消检查」→ 1.5s 内 UI 已显示「已取消，部分未检查」、不发 PUT；挂起请求时点「关闭」→ 窗口立即消失、释放挂起请求后仍不发 PUT、不弹结果。
- 静态与构建：`npm run check` 绿（tsc + 主题守卫 56 文件 + build）；dist **249.21 kB**（gzip 66.99 kB）；`@grant` 恰 5 项（`GM_getValue` / `GM_setValue` / `GM_registerMenuCommand` / `GM_openInTab` / `GM_download`）；`npm run test:exportimport` **183 通过**。
- 回归守卫全跑：`assert-tombstone-check`、`assert-restore-links`、`assert-keep-page`、`assert-defer-rerender`、`assert-edit-click` 全部 `errors: []`。
- 边界：
  - 夹具是 `file://` + mock fetch，未在真实 GitHub 页面点击验证。
  - 检查会重新加星（写请求、≥1s/条）；写入失败或仍不可访问都保留墓碑，绝不只清本地。
  - 无 Token 且无 github.com 登录会话 ⇒ `no-credential`，不探测也不清墓碑；classic 无 `repo` scope 的私有仓库仍返回 404（判「仍异常」）；403/429/网络一律不判恢复。
  - 不自动定时复查，必须用户发起。
  - 取消/关闭不等待在途请求：已发出的写可能仍在 GitHub 完成，但结果被丢弃、本地墓碑等下一轮同步收口；队列中未发出的条目被撤销；关闭后不显示结果、不弹 alert。
  - 基线对照：`tests/smoke/fixture.html` + `assert-transform.js` 在改动前后都得到 `gridExists=false` / `cached 0`（夹具的 `stars_repo_cache` 为空），属预先存在的夹具漂移，与 4.26.0 无关。
