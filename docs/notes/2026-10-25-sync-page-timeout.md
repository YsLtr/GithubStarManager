# 2026-10-25 同步拉取每页超时

## 问题

整表同步拉取时，单页请求可能**挂死**，把整轮同步无限期停在 `running`。

- 同步的分页拉取走 `src/fullSync.ts` 的 `fetchStarredPage()`，并发由 `runWaves()` 驱动。
- `runWaves` 的 `ctrl`（`AbortController`）只负责「任一波次要失败 ⇒ 中止全部在途」，`parentSignal` 自己**不会到期**；没有这层计时，一页既不返回也不报错时，整轮同步就一直等下去。
- 超时必须以「整轮放弃」收口：分页不完整时不能落半张表（既有的完整性红线）。

## 分析

- **`fetch` 兑现时机**：`fetch()` 在响应头到达时就兑现，只对 `fetch` 计时等于没管正文读取；必须把超时覆盖到 `resp.json()` 完成。实现上计时器放在包住整个 `fetchStarredPageOnce()` 的 `try` 外面，覆盖整次请求 + 正文解析。
- **中止如何传播**：每个页请求用本地 `AbortController`，并与 `runWaves` 传入的 `parentSignal` 联动 —— 父信号 abort 时本地 `ctrl.abort()` 立即中止该页。超时触发本地 `ctrl.abort()` 后，`fetch` 以 `AbortError` 拒绝；包装函数捕获后改为抛 `Error("第 N 页 … 内未取回，整体放弃")`。
- **为什么超时不能抛 `AbortError`**：`pickRealError()` 会把 `AbortError` 当「我们自己的中止」跳过，转而选其它错误；超时改成普通 `Error` 才能被选为根因，文案里也带得出页号。
- **为什么不用 `AbortSignal.timeout()`**：构建目标 `cssTarget` 含 `safari15`，与 `langColors.ts` 同一处理，手搓 `AbortController` + `setTimeout`。
- **为什么整轮放弃**：超时让该页所在波次判失败，`runWaves` 的 `ctrl.abort()` 连带中止同波其余页，随后抛出错误；调用方按既有红线整轮放弃、不落半张表。
- **它覆盖的调用点**：无条件整表拉取的首页（`pullAllUnconditional` 的 `fetchStarredPage(tok, 1, …)`）与第 2..N 页波次（`runWaves` 内 `fetchStarredPage(tok, page, …)`），以及带 ETag 条件扫描的逐页调用（`scanStarred` 的 `runWaves` 内）—— 三条路径共用同一包装。

## 方案

- `src/fullSync.ts`：把原 `fetchStarredPage` 的主体改名为 `fetchStarredPageOnce(tok, page, signal, ifNoneMatch)`；新增包装 `fetchStarredPage(tok, page, parentSignal, ifNoneMatch)`：
  - 常量 `const PAGE_TIMEOUT_MS = 30_000;`（4.20.2 引入时）；
  - 本地 `AbortController` + `parentSignal.addEventListener('abort', onParentAbort, { once: true })`；
  - `window.setTimeout` 到期置 `timedOut = true` 并 `ctrl.abort()`；
  - `catch` 时若 `timedOut` 抛 `new Error(\`第 ${page} 页 30s 内未取回，整体放弃\`)`，否则原样重抛；
  - `finally` 里 `window.clearTimeout(timer)` 并移除父信号监听，避免定时器与监听残留。
- 注释同时写明四条约束：超时让该波失败并连带中止同波；计时覆盖到 `resp.json()`；超时抛 `Error` 而非 `AbortError`；不用 `AbortSignal.timeout()`。
- `package.json`：版本 4.20.1 → 4.20.2。
- 改动规模（commit `6bbff7e`，2026-10-25 22:42:57 +0800）：`package.json` 1 行、`src/fullSync.ts` 36 行改动，合计 **+35 / -3**；提交信息「fix: 同步拉取每页 30s 超时，避免单页挂死拖住整轮同步（4.20.2）」。
- **当晚跟进**：commit `41f9836`（2026-10-25 23:16:29 +0800，4.20.3）把超时从 30s 改为 **15s** —— `PAGE_TIMEOUT_MS = 15_000`，错误文案改为「第 N 页 15s 内未取回，整体放弃」，其余机制不变。

## 状态

- **已实施**：4.20.2（30s，commit `6bbff7e`）；4.20.3（15s，commit `41f9836`）。仅改 `package.json` 与 `src/fullSync.ts`，无新文件。
- **当前源码读数**（docs 重构时回读）：`src/fullSync.ts:240` 为 `const PAGE_TIMEOUT_MS = 15_000;`；包装函数在第 242–260 行附近；超时错误文案在第 254 行；三个调用点在 `pullAllUnconditional`（约 394、410 行）与 `scanStarred`（约 496 行）。
- **验证情况**：两个提交都只含 `package.json` 与 `src/fullSync.ts`，**没有新增测试**，也没有留下验证命令或实测数字；仓库现有 `tests/` 里没有针对该超时的专门用例（`tests/api/.build/api.cjs` 只是编译产物里的同一常量）。本次只能给出代码级依据：超时由 `AbortController` + `setTimeout` 实现、错误经 `pickRealError` 上抛、`finally` 清理定时器与监听。
- **边界 / 剩余问题**：
  - 15s 是经验值，没有慢网络/真实挂起请求的实测数据；如果 GitHub 正常返回某页确实超过 15s，会触发整轮放弃。
  - 该超时只覆盖**同步拉取的页**；既有变异请求与元数据读取的超时是另外的机制（元数据读取已覆盖 20 秒超时），不在此处。
  - 没有回归锁防止以后把超时改回「无超时」或改错错误类型；新增测试需要在 `tests/api` 的 sync 场景里构造一个迟迟不 resolve 的 fetch 桩。
  - 超时拒绝是 `Error` 而非 `AbortError` 这一点依赖 `pickRealError` 的现状；若以后改 `pickRealError` 的过滤规则，需复读本日志的这条约束。
- **回滚**：`git revert` `6bbff7e`（4.20.2）与 `41f9836`（4.20.3）即回到无每页超时的行为（不推荐：会重新出现单页挂死拖住整轮同步）；只调时长改 `PAGE_TIMEOUT_MS` 一处即可。
