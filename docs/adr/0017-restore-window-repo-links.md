# 0017 · 恢复窗口的仓库名直链（issue #6）

- 状态：已采纳（4.25.0，2026-12-15）
- 相关：`0003`（恢复与宽限期）、`0012`（内联 UI 配色）、`0015`（墓碑）、`src/ui/restoreMenu.ts`、`tests/diag/assert-restore-links.js`

## 背景

「♻️ 取消/异常的 Star 仓库」窗口（4.22.0 起两区）每行只把 `owner/repo` 渲染成 `<span>`。用户要
二次确定一个条目（尤其异常分区 —— HTTP 404 / 410 / 451 只是同步那一刻的判定）时，只能关窗、回页面、
手动拼地址；issue #6 要求条目可直接点击跳转。

## 决策

两个分区（已取消 / 异常）的行内仓库名在**可解析为 `owner/repo`** 时渲染成 `<a>`：

- `href = https://github.com/<owner>/<repo>`（两段各自 `encodeURIComponent`；只接受恰好两段、不含空白）；
- `target="_blank"` + `rel="noopener noreferrer"`。**必须新标签页**：恢复窗口是覆盖在当前页面上的
  内联层，同页跳转会卸载页面 —— 勾选集、剩余时长、以及正在跑的批量恢复（`restoreMany` 的串行
  循环）一起消失，后续请求直接中断且拿不到汇总；
- 解析不出 `owner/repo`（极早期条目 `name` 缺失、`listRestorable()` 退回数字 repoId）⇒ 退回纯文本，
  **不猜地址**，避免造出必然 404 的链接；
- 链接色只走 `theme.accentFg`（D35；空串时保持继承），不写字面量；常显下划线（内联样式没有 `:hover`，
  下划线是不依赖 JS 的唯一静态提示）；
- 两个分区共用 `repoNameEl()`，不得各写一份。
- **只有高亮文字可点**（用户反馈补的硬约束）：外层 `<span>` 才是 `flex: 1 1 auto` 的 flex 项
  （吃满剩余宽度，保持「元信息 / 剩余时长 / 按钮」靠右），`<a>` 放在里面当普通内联元素。
  **`<a>` 自己不得带 `flex: 1`** —— 那样链接盒子会随 flex 撑满整段空白，点名字右侧也会跳转
  （实测改前链接宽 287.6px、文字只有 77.8px）。点击范围只覆盖文字（换行时覆盖每一行文字）。

## 已知代价 / 边界

- 仓库名取自**本地保存的数据**（整表缓存 / 宽限期备份），打开窗口零网络；仓库改名后旧名通常由
  GitHub 重定向，但本实现不做 `/repositories/{id}` 重解析（那是 D34 的 API 通路，这里刻意不引入请求）。
- 异常分区的链接很可能打开一个 404 页 —— 这正是「二次确定」要看的；窗口不会因为跳转而关闭。
- 链接在执行批量恢复期间**不禁用**：新标签页不影响原页面的串行队列。
- 只改恢复窗口的行；变化简报通知里的仓库名不在范围（`ui/notifications.ts`）。
- 背景是 `file://` 夹具 + 受信任 CDP 点击；未在真实 GitHub 页面复验（改动只依赖标准 `<a>` 行为与
  已由 D35 把关的主题解析）。

## 验证

`tests/diag/assert-restore-links.js`（夹具 `gen-tombstone-harness.cjs`，账号 997）：已取消 1 条 +
异常 3 条全部是「外层 span（flex-grow:1）+ 内联 `<a>`」，href / target / rel 正确、链接尺寸非零，
且 **`<a>` 盒子宽度 == 文字宽度**（`hit owner2/repo2=77.8/77.8 holder=287.6`）；临时插入一条
`name: ''` 的宽限期条目 ⇒ 行内是 `<span>` 且无 href / 无 `<a>`。
**受信任 CDP 点击**（`Input.dispatchMouseEvent`）：点 owner2/repo2 **文字** ⇒ 新开标签页
`https://github.com/owner2/repo2`（Page not found），原标签页的窗口仍开着；点**同一行、名字右侧的
空白**（holder 内、anchor 外）⇒ 事件目标是外层 `SPAN`，不新开标签页。
`pnpm check`（等价的 `npm run check`）绿、`test:api` 37、`test:exportimport` 183、`@grant` 恰 5 项。
