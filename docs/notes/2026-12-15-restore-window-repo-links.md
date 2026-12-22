# 2026-12-15 恢复窗口仓库名直链

## 问题

- issue [#6](https://github.com/YsLtr/GithubStarManager/issues/6)：TM 菜单「♻️ 取消/异常的 Star 仓库」窗口（4.22.0 起分「已取消」/「异常」两区）每行只把 `owner/repo` 渲染成 `<span>` 文本。用户要二次确认一个条目时，只能关窗、回到页面、手动拼地址。
- 异常分区尤其需要核对：HTTP 404 / 410 / 451 只是**同步那一刻**的判定，仓库之后可能恢复可达（详见 [墓碑](2026-10-27-tombstone.md)）。
- 约束：窗口是覆盖在当前页面上的内联层，勾选集、剩余时长与正在跑的批量恢复都在内存里；同页跳转会把这些一起卸载。

## 分析

- **必须新标签页**：恢复窗口在当前页面之上，同页跳转会卸载页面，勾选集、宽限期剩余时长、以及正在跑的批量恢复（`restoreMany` 的串行循环）一起消失，后续请求直接中断且拿不到汇总。因此链接用 `target="_blank"` + `rel="noopener noreferrer"`。
- **不猜地址**：仓库名只在能解析为恰好两段的 `owner/repo` 时才生成链接；两段各自 `encodeURIComponent`，不接受含空白。解析不出（极早期条目 `name` 缺失、`listRestorable()` 退回数字 repoId）⇒ 纯文本，避免造出必然 404 的链接。
- **不用整行链接**：同一行还有 checkbox、`☆ 恢复` / `删除` 按钮，整行可点会抢走这些控件的手势。
- **不用 `GM_openInTab` 代替 `<a>`**：原生链接保留中键、右键菜单与焦点语义；点击本来就是用户手势，不需要 TM 的绕弹窗通道。
- **不在变化简报通知或卡片里加同样的链接**：issue #6 只针对恢复窗口。
- **不做 API 重解析 / 可达性探测**：打开窗口保持零网络，名称取本地保存的数据；可达性判断只发生在同步与手动检查里。仓库改名后旧名通常由 GitHub 重定向，但这里不调用 `/repositories/{id}`（那是 [ID 优先寻址](2026-10-06-id-first-targets.md) 的 API 通路，本窗口刻意不引入请求）。
- **链接色**：只走 `theme.accentFg`（空串时保持继承），不写颜色字面量，做法与 [内联 UI 配色](2026-10-20-inline-ui-theme.md) 一致；常显下划线，因为内联样式没有 `:hover`，下划线是不依赖 JS 的唯一静态提示。
- **点击范围修正（2026-12-15 17:17，用户反馈）**：第一版把 `flex: 1 1 auto` 直接加在 `<a>` 上。为保持行内对齐，链接盒子吃满剩余宽度——实测 `owner2/repo2` 的锚点宽 **287.6px**，而文字只有 **77.8px**，点名字右侧的空白也会跳转。

## 方案

- `src/ui/restoreMenu.ts`：
  - 新增 `repoSiteUrl(name)`：只接受 `owner/repo` 恰好两段且不含空白，返回 `https://github.com/<owner>/<repo>`（两段各自 `encodeURIComponent`）；解析不出返回 `null`。
  - 新增 `repoNameEl(name)`，恢复窗口两区共用这一处实现。外层是 `<span>`（承载原来的 `flex` / `fontSize` / `wordBreak`，作为 `flex: 1 1 auto` 的项吃满剩余宽度以保持行对齐），里面放内联 `<a>`，只包住文字；`<a>` 自己不带 `flex: 1`。可解析时设置 `href`、`target="_blank"`、`rel="noopener noreferrer"`、`title="在新标签页打开仓库"`，颜色取 `theme.accentFg`、下划线常显；不可解析时返回纯 `<span>`。
  - 「已取消」与「异常」两个分区都改走 `repoNameEl()`。
  - 提示行补「点击仓库名可在新标签页打开仓库核对」。
- 执行批量恢复期间链接**不禁用**：新标签页不影响原页面的串行队列。
- 范围只改恢复窗口的行；`ui/notifications.ts` 的变化简报通知不在范围。
- `README.md` / `README.en.md`：菜单名改为现行「♻️ 取消/异常的 Star 仓库」（4.22.0 起就已过期），恢复段补「点仓库名在新标签页打开仓库核对」，功能表加「核对恢复 / 异常条目」一行。
- 版本 4.25.0（`package.json`）。
- 回归守卫 `tests/diag/assert-restore-links.js`：复用 `gen-tombstone-harness.cjs` 夹具，断言 4 条预置行都是「外层 span（`flex-grow: 1`）＋内联 `<a>`」且 href / target / rel 正确，锚点盒子宽度 ≤ 文字宽度 + 1.5px；原有按钮与勾选框仍在；临时塞入 `name: ''` 的宽限期条目退回纯 `<span>` 且无 href / 无 `<a>`。

## 状态

- 已实施，版本 **4.25.0**（2026-12-15，含 17:17 的点击范围修正）；分支 `master`。
- 验证：
  - `node tests/diag/gen-tombstone-harness.cjs` → `.diag/tombstone-harness.html?tab=stars`，`tests/diag/assert-restore-links.js` 返回 `errors: []`。steps 含：`rows=4 names=["owner9/pending","owner2/repo2","owner5/repo5","owner7/repo7"]`；`hit owner9/pending=91.0/91.0 holder=264.3`；`hit owner2/repo2=77.8/77.8 holder=287.6`；`hit owner5/repo5=77.8/77.8 holder=287.6`；`hit owner7/repo7=77.8/77.8 holder=287.6`；`fallback=SPAN href=null`；`closed=true`。
  - 受信任点击（CDP `Input.dispatchMouseEvent` 三连，不是合成事件）：点 `owner2/repo2` 文字 ⇒ 新标签页打开 `https://github.com/owner2/repo2`（Page not found），原标签页的窗口仍开着；点同一行、名字右侧的空白（holder 内、anchor 外）⇒ 事件目标是外层 `SPAN`，不新开标签页、窗口保持打开（`__evlog` 显示 `pointerdown/mousedown/mouseup/click` 都落在 `SPAN`）。合成 `element.click()` 不弹新标签页，不能用它验证「新标签页」。
  - 构建 / 测试（本机无 pnpm，用等价脚本实跑）：`npm run check` 绿（tsc + 主题守卫 + build）、dist **239.02 kB**、`@grant` 恰 5 项；`npm run test:api` 37、`npm run test:exportimport` 183。
- 边界：夹具是 `file://`，未在真实 GitHub 页面打开恢复窗口复验（改动不依赖页面专有 DOM）；暗色主题未单独复验（链接色走已由主题守卫覆盖的 `theme.accentFg`）；链接按本地保存的 `name` 生成、不做 API 重解析（窗口零网络）；变化简报通知里的仓库名不在范围。
