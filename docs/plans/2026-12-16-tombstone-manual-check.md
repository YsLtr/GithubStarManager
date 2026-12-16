# 异常仓库手动检查：实施与验证（4.26.0）

日期：2026-12-16。状态：**已实施**；决策见 [ADR 0018](../adr/0018-tombstone-manual-check.md)。

## 1. 需求

恢复窗口的「异常的 Star（仓库已无法访问）」分区增加「检查」功能：与删除并立、支持多选，
通过 API 复查墓碑仓库是否恢复可达；恢复的移出异常列表并恢复正常卡片状态。

随后用户明确修正了语义：**恢复的仓库需要重新加星** —— 异常区里的条目未被删除，代表用户仍想
star 它；仓库不可访问期间 GitHub 去掉 star 不是用户主动操作，恢复可达后必须补回。

## 2. 实现

| 文件 | 改动 |
|---|---|
| `src/tombstoneCheck.ts`（新） | `checkTombstone` / `checkTombstones`：经 `enqueueMutation()` 调 `setStarState(getToken(), target, true)`；加星成功才 `clearRepoTombstone(id, fullName)`；404/410/451 或写入失败保留墓碑；`beforeWrite` 确认墓碑仍在；401/限流/无凭证设 `stopBatch`；`AbortSignal` 触发后立刻返回 `cancelled`、丢弃当前条目、队列中未发出的 `cancelQueued()`，批量立即返回已获取结果 |
| `src/api/repositories.ts` | `isGoneStatus()` 从 `fullSync.ts` 上移导出（fullSync 与检查共用一份）；不新增读侧额度特例 |
| `src/storage/tombstone.ts` | `clearRepoTombstone(repoId, fullName?)`：清墓碑并可按写路径解析结果刷新全名，不动标签/备注 |
| `src/ui/restoreMenu.ts` | `makeSection()` 支持可选 `alt` 批量动作；异常分区新增「检查选中」、「检查」；新增「取消检查」与进度/汇总；批量检查先 `confirm`（条数 + 预估耗时）、恢复行即时移除并 `applyFilters({ keepPage: true })`；检查批次允许关闭（`requestClose()` → abort + 立即关窗，不显示结果）；恢复批次关闭仍禁用 |
| `tests/api/run.cjs` / `entry.ts` | 4 组 API 回归（41 通过） |
| `tests/diag/assert-tombstone-check.js`（新） | 浏览器夹具回归（含重新加星断言） |
| `package.json` | 版本 4.25.0 → 4.26.0 |

## 3. 逐条验证

### 3.1 单元/API（mock 网络层）

`npm run test:api` → **41 通过**，4 组：

1. 可达：`GET /repositories/12` → `PUT /user/starred/back/repo`，清墓碑、名称刷新为 `back/repo`、
   标签/备注保留；没有 DELETE。
2. 404 / 410 / 451：只有 GET、无写请求；墓碑 `{ at, status }` 原样保留，标签保留。
3. 网络错误（status 0）/ 401（`stopBatch: true`）/ 写入 403 / 无凭证（`stopBatch: true`、零请求）/
   排队期间条目被删（`beforeWrite` 放弃、无 PUT）：全部保留墓碑。
4. 批量：进度 `[[1,3,'recovered'],[2,3,'still-abnormal'],[3,3,'still-abnormal']]`、只对恢复项发一次
   PUT、只清恢复项；403 + `x-ratelimit-remaining: 0` → `stopped: true`、只发 1 个请求、两条墓碑都不动；
   两条都恢复时两次 PUT 的开始时刻间隔 ≥1000ms（全局变异队列）；取消令牌预置时不发请求。
   `AbortSignal` 预中止不发请求；请求在途时 abort ⇒ 立即返回 `cancelled`、结果丢弃、不发 PUT、墓碑保留。

### 3.2 浏览器夹具（`file://`，账号 997，测试内补 classic token）

跑法：

```bash
npm run build
node tests/diag/gen-tombstone-harness.cjs
agent-browser-cli open --focus "file:///home/ysltr/builds/GithubStarManager/.diag/tombstone-harness.html?tab=stars"
agent-browser-cli exec --tab <id> --file tests/diag/assert-tombstone-check.js
```

结果 `errors: []`，steps：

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

同一守卫还断言：id=2 的网格卡片不再带 `stars-grid-card-tombstone`；id=2 标签未被删改；
仍异常的 id=5 与未勾选的 id=7 没有 PUT；id=7 不发请求；没有 DELETE。
另外验证了 **confirm 取消 ⇒ 零请求、墓碑不动**，以及原有的**单条删除**（连带标签/备注）与
已取消分区的**单条恢复**仍正常（makeSection 的 alt 扩展没有改坏原路径）。
**取消/关闭场景**：挂起当前请求（fetch 不返回）时点「取消检查」→ 1.5s 内 UI 已显示
「已取消，部分未检查」（证明不等待在途请求）、不发 PUT；挂起请求时点「关闭」→ 窗口立即消失、
释放挂起请求后仍不发 PUT、不弹结果。

### 3.3 静态与构建

- `npm run check`：tsc + 主题守卫（56 文件）+ build 全绿。
- 产物 `dist/github-star-manager.user.js`：**249.21 kB**（gzip 66.99 kB）。
- `@grant` 仍恰 5 项：GM_getValue / GM_setValue / GM_registerMenuCommand / GM_openInTab / GM_download。
- `npm run test:exportimport`：**183 通过**（未受本次改动影响）。

## 4. 边界与未做

- 未在真实 GitHub 页面点击验证；夹具是 `file://` + mock fetch。
- 检查会重新加星（写请求、≥1s/条）；写入失败或仍不可访问都保留墓碑，绝不只清本地。
- 无 Token 且无 github.com 登录会话 ⇒ `no-credential`，不探测也不清墓碑；classic 无 `repo` scope 的
  私有仓库仍返回 404（判「仍异常」）；403/429/网络一律不判恢复。
- 不自动定时复查；**取消/关闭不等待在途请求**（已发出的写可能仍在 GitHub 完成，但结果被丢弃、
  本地墓碑等下一轮同步收口）；检查批次运行中可关闭且不显示结果；恢复批次关闭仍禁用。

## 5. 完整性与回归审查（2026-12-16）

- **触发路径**：批量「检查选中」、单行「检查」、队列已占用（`enqueueMutation` 返回 null）、
  用户取消排队、排队期间删除条目（`beforeWrite` 放弃）、`confirm` 取消、401/限流/无凭证提前停止、
  写入失败、401 上报、成功清墓碑/更新名称/`applyFilters`、批量结束汇总与未知原因 alert、
  **取消检查（AbortSignal）/关闭窗口（检查中允许）**。
- **复用而非另造**：写路径 = `setStarState`（D34 解析 + ADR 0006 通道分派），队列 = `enqueueMutation`（D10），
  清墓碑 = `clearRepoTombstone`，不可达判定 = `isGoneStatus`（`fullSync` 共用），
  UI 骨架 = `makeSection()`（异常分区只加 `alt` 第二批量动作）。
- **回归守卫全跑**：`assert-tombstone-check`、`assert-restore-links`、`assert-keep-page`、
  `assert-defer-rerender`、`assert-edit-click` 全部 `errors: []`；`test:api` 41、`test:exportimport` 183；
  `npm run check` 绿（dist 249.21 kB、`@grant` 5 项）。
- **基线对照**：`tests/smoke/fixture.html` + `assert-transform.js` 在 `HEAD` 基线与本次改动下**同样**
  `gridExists=false` / `cached 0`（fixture 的 `stars_repo_cache` 为空，API 主模式不转换），
  属预先存在的夹具漂移，与 4.26.0 无关；`assert-search.js` 同样在空夹具上全绿。
