# GithubStarManager

把 GitHub Stars 页从列表改成可搜索、筛选、打标签的卡片网格的用户脚本（Tampermonkey / Violentmonkey）。TypeScript + Vite；入口 `src/index.ts`，产物 `dist/github-star-manager.user.js`，版本号只在 `package.json`。用户功能说明见 `README.md` / `README.en.md`。

## 文档位置

- 当前实现、术语、待办与日志索引：`docs/README.md`
- 每次改动的问题 / 分析 / 方案 / 状态：`docs/notes/YYYY-MM-DD-<主题>.md`
- 原始实测数据：`docs/data/`
- 历史过程：`git log`

## 如何记录每次更改

1. 在 `docs/notes/` 新增 `YYYY-MM-DD-<英文短主题>.md`，日期取改动当天；同日多篇用更具体的主题区分。不要新建独立的取舍记录、计划或交接文件，也不要保留旧文件。
2. 只写四节：`## 问题`、`## 分析`、`## 方案`、`## 状态`。不写谁拍板、为什么拍板或编号引用这类内容；需要引用旧事时直接链接到对应日期的日志。
3. `## 状态` 写清：已实施 / 已回退 / 未实施、涉及版本、验证命令与结果、剩余问题与回滚方法。
4. 同步更新 `docs/README.md`：当前实现变了改对应章节，待办变了改 §14，并在 §15 日志索引登记新篇；用户可见行为变了同步改 `README.md` / `README.en.md`。
5. 改 `src/` 后至少跑 `npm run check`（含 typecheck、配色守卫、build）；纯逻辑改动再加 `npm run test:exportimport`，ID 寻址/写路径/同步改动再加 `npm run test:api`；数字写进该篇的 `## 状态`。
6. 不把进度、下一步、交接写进本文件；本文件只保留项目说明与记录规则。
