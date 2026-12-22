# 2026-11-01 安装/更新地址进产物头与 release 正文

## 问题

- 产物头里没有 `@updateURL` / `@downloadURL`，此前只靠 Tampermonkey「脚本头没声明时回退使用安装地址」这一未文档化行为。管理器最终记住哪个地址没有契约保证：实测 `https://github.com/YsLtr/GithubStarManager/releases/latest/download/github-star-manager.user.js` 返回 **302**，`Location` 钉死到 `releases/download/v<当前版本>/...`，之后还有一层跳转到 `objects.githubusercontent.com`。若管理器记下落地地址，就会永久盯着当前版本，之后静默不更新。
- 通过「在管理器里新建脚本再粘贴源码」安装的用户根本没有安装地址，也没有更新来源。
- release 正文由 `--generate-notes` 生成，只列提交与 issue，没有安装 / 更新说明；用户需要自己找地址。

## 分析

- **地址必须只有一个来源**：安装与更新是同一个 `latest` 地址，写进产物头后，release 正文也应引用它，而不是在 workflow 里再硬编码一遍。产物头里的 `@downloadURL` 因而同时是「构建是否真的写入了地址」的自检点。
- **dev loader 不能带这两个头**：Vite dev 产物与正式版同名（`github-star-manager.user.js`）且使用同一 `@version`；若 dev 脚本头里也声明 `latest` 地址，一有新 release 管理器就会把本地 dev 脚本自动替换成正式版，HMR 静默失效。因此头只在生产构建加入。
- `NODE_ENV` 在 Vite 加载配置之前已设定，依据是 `node_modules/vite/dist/node/chunks/node.js:36891`；据此把 `process.env.NODE_ENV === 'production'` 作为唯一判据。`pnpm dev` 未实拉一次 loader 确认头里没有这两行，这一条仍是推断。
- 发布流程里 `gh release create` 与 `gh release edit` 是两次操作：先建 release 再读 body、拼安装段、写回。`edit` 失败时作业会红，但 release 已存在且没有安装段。
- 地址目前固定为 `https://github.com/YsLtr/GithubStarManager/releases/latest/download/github-star-manager.user.js`。fork 构建会继续指向上游仓库，需要改 `vite.config.ts` 里的那一个常量。

## 方案

- `vite.config.ts`：新增 `RELEASE_SCRIPT_URL` 常量与 `UPDATE_HEADERS`；`UPDATE_HEADERS` 仅在 `process.env.NODE_ENV === 'production'` 时得到 `{ updateURL, downloadURL }`，并通过 `...UPDATE_HEADERS` 并入 `monkey` 的 `userscript`。产物头因此多出两行，值都是同一个 `latest` 地址。文件名仍由 `SCRIPT_SLUG` 生成。
- `.github/workflows/release.yml`：不再硬编码 URL，从构建产物头读取：
  `INSTALL_URL=$(sed -n 's|^// @downloadURL *||p' dist/github-star-manager.user.js)`，结果为空即 `exit 1`；这同时验证 `@downloadURL` 确实进了产物。随后 `gh release create "$TAG" ... --generate-notes`，再用 `gh release view "$TAG" --json body -q .body` 取正文，把「## 安装 / 更新」段（安装地址 + 重新打开同一地址即可更新）拼在自动生成的 notes 之前，最后 `gh release edit "$TAG" --notes-file release-body.md`。
- `README.md`：安装段改为「点地址即装，重开同一地址就是更新」，并明确脚本头已声明 `@updateURL` / `@downloadURL` 指向该 `latest` 地址，启用「自动检查更新」后由管理器提示。

## 状态

- 已实施，版本 **4.24.0**（2026-11-01）；分支 `master`。
- 验证：`pnpm check` 绿；dist **238.35 kB**；`@grant` 仍恰 5 项（`GM_getValue` / `GM_setValue` / `GM_registerMenuCommand` / `GM_openInTab` / `GM_download`）；实读产物头注释包含 `@downloadURL` 与 `@updateURL` 两行；`sed` 提取命令在本地 bash 实测得到正确 URL；`curl -sI` 确认 `latest/download` 302 到当版 tag。
- 边界：workflow 未实跑（本地无法触发 `gh release`）；`pnpm dev` 未实拉一次 loader 确认头里没有这两行（依据见上）；`gh release create` 成功而 `edit` 失败时，release 会存在但没有安装段落，作业为红、不静默；fork 构建需改 `vite.config.ts` 的 `RELEASE_SCRIPT_URL` 常量。
- 截至 2026-12-22 的现状：`vite.config.ts` 的 `RELEASE_SCRIPT_URL` / `UPDATE_HEADERS` 与 `release.yml` 的 `sed` 读取、正文前置逻辑仍在用；`README.md` 安装段仍是「点地址即装，重开同一地址即更新」并点明头里两个 URL。该改动不涉及存储键与数据迁移，回滚只需还原这两个文件。
