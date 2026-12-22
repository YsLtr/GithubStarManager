# 2026-12-22 文档结构改为按日期日志

## 问题

- `docs/` 同时存在 17 个顶层主题、19 篇编号架构记录（另有 README）、3 篇进行中计划与 18 篇归档计划、多份调研/架构评审/鲁棒性审计，以及根目录的 `旧 AGENTS.md`（88 KB 的逐轮交接）、`旧 DEVELOPER.md`（116 KB 的当前实现）和 `旧 CONTEXT.md`（术语表）。
- 同一行为在五处重复：`旧 AGENTS.md` 的硬规则、`旧 DEVELOPER.md` 的当前实现、编号记录的取舍叙述、计划里的逐条验证、调研里的实测证据；查一个行为要在多份文件之间跳转。
- 用户要求：模仿本地 `/home/ysltr/archconf/` 的结构，把编号架构记录、计划等都改成按日期记录的日志；日志只保留**问题、分析、方案、状态**，不保留谁拍板、为什么拍板的叙述；`旧 AGENTS.md` 只留最小项目说明与记录规则，不再作为交接；移除 `旧 CONTEXT.md` 与 `旧 DEVELOPER.md`，内容并入文档。

## 分析

- archconf 的形状是「根 README 记当前环境 / 待办 / 最近变更 + `notes/YYYY-MM-DD-主题.md` 记每次变更」。对应到本项目：当前实现、术语、待办进 `docs/README.md`；每次改动与调研进 `docs/notes/`；原始实测数据进 `docs/data/`。
- 19 篇编号架构记录与 21 篇计划描述的多是同一件事：4.9.0 的变化简报/恢复、4.11.0 的 Token 归属、4.20.0 的编辑挂起等。按事件合并成一篇即可，引用、理由与验证都在一篇里。
- 同一主题有多个版本修订，必须按事件日期拆开，否则一篇会横跨数月、日期失去意义：导出导入拆成 4.7.0 初始（09-25）、4.17.0 分派与 `repoNames`（10-05）、4.19.0 ID 目标（10-06）、4.23.0 墓碑/宽限期（10-27）。
- 调研与设计文档也有当前证据价值，但旧结构把它们与变更记录分开放置。改成按日期日志后，统一套「问题 / 分析 / 方案 / 状态」，状态里写清落地版本与是否仍有效。
- `旧 DEVELOPER.md` 记录的是当前实现状态；把它拆进每日日志会丢掉「当前唯一真相」。按 archconf 的 README 角色，内容归入 `docs/README.md`，术语表作为其中的 §13。
- `旧 AGENTS.md` 的交接内容（版本进度、下一轮验证清单）与 `docs/README.md` 的待办、各日志的状态重复。交接删除；当前仍待做的真实页面复验与功能项收进 `docs/README.md` §14。
- 仓库里的 `README.md` / `README.en.md`、`src/`、`tests/`、`scripts/` 有大量 `docs/adr/*`、`docs/plans/*`、`旧 AGENTS.md`、`旧 DEVELOPER.md`、`旧 CONTEXT.md` 的引用；只改 `docs/` 会留下死链接。

## 方案

- `docs/README.md`：
  - 顶部目录说明与文档入口；
  - §1–§12 当前实现（由 `旧 DEVELOPER.md` 迁入，旧文档路径改为新日志链接，取舍式措辞改为事实陈述）；
  - §13 术语（由 `旧 CONTEXT.md` 迁入，并按 4.17.0/4.23.0 的现状更新导入覆盖规则、导出包与宽限期说明，新增「墓碑」）；
  - §14 待办（功能项 + 真实页面复验清单）；
  - §15 日志索引（按日期倒序，链接全部 `notes/` 文件）。
- `docs/notes/`：42 篇，文件名为 `YYYY-MM-DD-<英文短主题>.md`，标题为 `# YYYY-MM-DD 主题`，每篇只有 `## 问题`、`## 分析`、`## 方案`、`## 状态` 四个二级标题。原编号架构记录与实施计划合并；4.17.0/4.23.0 等后修变更写到各自日期。调研文档同样处理。
- `docs/data/`：原始数据按日期改名——`2026-10-01-ratelimit-measurement.jsonl`、`2026-10-06-api-target-*.json`（5 个）。
- 删除 `docs/adr/`、`docs/plans/`、`docs/INDEX.md`、`docs/research-index.md`，以及旧顶层 research / design / review / audit 文件；删除 `旧 CONTEXT.md`、`旧 DEVELOPER.md`。
- `旧 AGENTS.md` 缩到 19 行：一段项目说明、文档位置、六条记录规则；不写进度、下一步、交接。
- 同步修改（仅文档）：
  - `README.md` / `README.en.md`：旧编号记录链接改到新日志；开发入口改指 `docs/README.md`、`docs/notes/`；更新「标签按登录账号隔离」「导出包不含宽限期」等已过期描述。
  - 按用户要求，本次提交**不修改 `src/`、`tests/`、`scripts/` 与 `.github/`**；这些文件里仍保留指向旧 `docs/adr`、`docs/plans`、`旧 AGENTS.md` 等的注释引用，留待后续单独清理。
- 旧文件名到新日志的映射：
  - 旧编号 0001–0006 → `2026-09-25-export-import.md`、`2026-09-25-rename.md`、`2026-10-01-sync-report-and-restore.md`、`2026-10-01-write-paths.md`、`2026-10-01-import-no-auto-sync.md`；
  - 旧编号 0007–0011 → `2026-10-02-token-account-match.md`、`2026-10-03-other-stars-readonly-mode.md`、`2026-10-03-other-stars-zero-network-grid.md`、`2026-10-06-ownership-account-token.md`、`2026-10-06-id-first-targets.md`；
  - 旧编号 0012–0019 → `2026-10-20-inline-ui-theme.md`、`2026-10-22-defer-rerender-while-editing.md`、`2026-10-27-inline-edit-teardown.md`、`2026-10-27-tombstone.md`、`2026-10-27-export-tombstones-and-grace.md`、`2026-12-15-restore-window-repo-links.md`、`2026-12-16-tombstone-manual-check.md`、`2026-12-22-robustness-hardening.md`；
  - 21 篇计划按实施日期并入同主题日志；调研 / 评审 / 审计各自成篇（`2026-09-21-github-gui-coverage.md` 等）。

## 状态

- **已完成**（2026-12-22）。`docs/notes/` 42 篇，`docs/data/` 6 个原始数据文件，`docs/README.md` 的 §15 登记全部日志。
- **验证**：
  - 每篇日志恰好 4 个二级标题（问题 / 分析 / 方案 / 状态），标题日期与文件名一致；
  - 对 `docs/notes/` 执行禁用词扫描 0 命中（不写谁拍板、不写旧编号、不用旧格式标题）；
  - 全部 `docs/notes/` 内相对 Markdown 链接（同目录日志、`../data/`、`../README.md`）逐条存在；
  - `docs/`、`README.md` / `README.en.md`、`AGENTS.md` 内不再有指向已删除文档的新链接；代码 / 测试 / 脚本中的旧注释引用按本次要求保持原样；`CONTEXT.md`、`DEVELOPER.md` 已删除；
  - `npm run check` 通过（typecheck、内联 UI 配色守卫、build；dist 276.63 kB）；`npm run test:exportimport` 240 通过 / 0 失败，`npm run test:api` 47 通过；`旧 AGENTS.md` 19 行。
- **回滚**：本次只改文档与文档内链接，不改运行逻辑；回滚为恢复旧 `docs/adr/`、`docs/plans/`、`docs/` 顶层文档、`DEVELOPER.md`、`CONTEXT.md`、`AGENTS.md` 与 README。
- **剩余问题**：`docs/README.md` 的 §1–§12 仍保留 `DEVELOPER.md` 时代的细节密度（约 1000 行），本次只做结构与措辞转换，没有进一步压缩；旧日志里提到旧 `AGENTS.md`、旧 `DEVELOPER.md` 时是历史指代，不再有链接；源码 / 测试 / 脚本注释中的旧文档路径引用仍未改（本次提交限定为文档）。
