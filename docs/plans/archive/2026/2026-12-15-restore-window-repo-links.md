# 4.25.0 · 恢复窗口仓库名直链（issue #6）

- 决策：`docs/adr/0017-restore-window-repo-links.md`（D40）
- 前置：4.22.0 的墓碑与两区窗口（`docs/adr/0015`）、4.19.3 的内联 UI 主题（`docs/adr/0012`）

## 纳入项

1. `ui/restoreMenu.ts` 新增 `repoSiteUrl(name)`：只接受 `owner/repo` 恰好两段且不含空白，
   `href = https://github.com/<owner>/<repo>`（两段各自 `encodeURIComponent`）；解析不出 ⇒ `null`。
2. 新增 `repoNameEl(name)`（窗口内一处实现）：可解析 ⇒ `<a target="_blank" rel="noopener noreferrer">`
   + `title="在新标签页打开仓库"`，链接色取 `theme.accentFg`、常显下划线；不可解析 ⇒ 原样的 `<span>`。
   两个分区（已取消 / 异常）都改走它。**外层 `<span>` 才是 `flex: 1 1 auto` 的项，`<a>` 是里面的
   内联元素** —— 只有文字可点（见下方「点击范围修正」）。
3. 提示行补一句「点击仓库名可在新标签页打开仓库核对」。
4. 版本 4.25.0（`package.json`）。
5. 回归守卫 `tests/diag/assert-restore-links.js`：复用 `gen-tombstone-harness.cjs` 的夹具，断言
   4 条预置条目的 `<a>` 属性与尺寸、锚点宽度 == 文字宽度、原按钮/勾选框仍在、`name: ''` 的旧条目
   退回纯文本。
6. README（中 / 英）：菜单名改为现行「♻️ 取消/异常的 Star 仓库」（4.22.0 起即已过期），恢复段补
   「点仓库名可在新标签页打开仓库核对」，功能表加「核对恢复 / 异常条目」一行。

## 排除项

- 不把整行做成链接：同一行里还有 checkbox、`☆ 恢复` / `删除` 按钮，整行可点会抢走这些控件的手势。
- 不用同页跳转：恢复窗口会随页面卸载一起消失，正在跑的批量恢复也会被中断且没有汇总。
- 不用 `GM_openInTab` 代替 `<a>`：原生链接保留中键 / 右键菜单 / 焦点语义；点击本来就是用户手势，
  不需要 TM 的绕弹窗通道。
- 不在变化简报通知或卡片里加同样的链接（issue #6 只针对恢复窗口；范围外）。
- 不做 API 重解析 / 可达性探测：打开窗口保持零网络，可达性判断只在同步里（D38）。
- 不给链接加 `disabled` 的批量恢复态：新标签页不打断原页面的串行队列。

## 点击范围修正（2026-12-15 17:17，用户反馈）

用户反馈「可访问链接的点击范围过大，只应在高亮链接上点击才跳转」。第一版把
`flex: 1 1 auto` 直接加在 `<a>` 上：为保持行内对齐，链接盒子吃满剩余宽度 —— 实测
`owner2/repo2` 的锚点宽 **287.6px**、文字只有 **77.8px**，点名字右侧的空白也会跳转。

修法：`repoNameEl()` 改为「外层 `<span>`（携带原 `flex/fontSize/wordBreak`）＋里面的内联 `<a>`」。
外层继续吃满剩余宽度（行对齐不变），`<a>` 按内联元素只包住文字；链接色/下划线/`target` 不变。
回归断言新增「锚点 `getBoundingClientRect().width` ≤ Range 文字宽 + 1.5px」与「外层 `flexGrow === '1'`」。

## 验证

- 夹具（`node tests/diag/gen-tombstone-harness.cjs` → `.diag/tombstone-harness.html?tab=stars`）：
  `tests/diag/assert-restore-links.js` 返回 `errors: []`，
  `steps = ["rows=4 names=[\"owner9/pending\",\"owner2/repo2\",\"owner5/repo5\",\"owner7/repo7\"]",
  "hit owner9/pending=91.0/91.0 holder=264.3", "hit owner2/repo2=77.8/77.8 holder=287.6",
  "hit owner5/repo5=77.8/77.8 holder=287.6", "hit owner7/repo7=77.8/77.8 holder=287.6",
  "fallback=SPAN href=null", "closed=true"]`。
- 受信任点击（CDP `Input.dispatchMouseEvent` 三连）点 `owner2/repo2` 链接 ⇒ 新标签页打开
  `https://github.com/owner2/repo2`（Page not found），原标签页的窗口仍开着（合成 `element.click()`
  不弹新标签页，不能用它验证）。
- 同一组 CDP 点击改点在「名字右侧的空白」（holder 内、anchor 外）：事件目标为外层 `SPAN`，
  不新开标签页、窗口保持打开（`__evlog` 证实 `pointerdown/mousedown/mouseup/click` 都落在 `SPAN`）。
- 构建 / 测试（本机无 pnpm，用等价脚本实跑）：`npm run check` 绿（tsc + 主题守卫 + build）、
  `npm run test:api` 37、`npm run test:exportimport` 183、dist **239.02 kB**、`@grant` 恰 5 项。
- 边界：暗色主题未在真机复验（链接色走已由 D35 守卫的 `theme.accentFg`）；未在真实 GitHub 页面
  打开恢复窗口复验（改动不依赖页面专有 DOM）。
