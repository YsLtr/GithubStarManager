# 2026-10-04 按 ponytail 口径精简（4.15.0）

## 问题

用户问：「符合 ponytail 的教训，这个项目还可以如何优化精简？」并要求先只做规划；方案随后获批实施，作为 4.15.0 发布。

ponytail 的教训不是「把代码写短」，而是：① 先问这东西是否本该存在（YAGNI）；② 已有实现就复用，不要在多处各写一份；③ 删除优先于新增，文件越少越好；④ **绝不**简化信任边界的校验、防数据丢失的错误处理、安全与无障碍；⑤ 有意为之的简化要留记号与升级路径。

约束：

- **零用户可见行为变化**；只允许「删除 / 去重 / 抽一行 helper」。
- 主指标是 `src/**` 维护面行数净减（基线 TS 8836 行 + CSS 892 行）与「同一概念实现了几处」的处数减少（处数每减 1 = 消掉一个漂移点）。**不**用 dist 体积作指标：产物 189.1K / 4894 行，装一次由 TM 本地缓存，压体积对用户零收益，以它为标的只会诱导压缩注释。
- 验证硬约束：`pnpm check` 绿（`tsc --noEmit` + `build`）；动到 `RepoData` 字段或 `storage/exportImport.ts` 判空逻辑 ⇒ 加跑 `pnpm test:exportimport`；动到渲染分派 / 星按钮 / 卡片 ⇒ 重新生成夹具（`.diag/gen-otherstars-harness.cjs`，夹具内联 dist，**不跟随 build**）并跑既有场景，`__errors` 全空；只动 CSS ⇒ `node scripts/verify-css.cjs` EXIT 0；发布前核 dist 头部 `@grant` 恰 5 项。
- 采用 minor 4.15.0（与 4.9.0 / 4.10.0 / 4.11.0 / 4.13.0 / 4.14.0 的惯例一致；4.8.1 / 4.9.1 / 4.9.2 / 4.11.1 才是 patch）：用户 2026-10-04 认定这是「大规模优化」批次。一件一提交，逐项独立回滚；顺序为 A 删除 → B 单一真相收敛 → C 文档瘦身。

## 分析

### 基线（2026-10-04 实测）

| 项 | 实测值 | 来源 |
|---|---|---|
| `src/**/*.ts` | 44 文件 / 8836 行（含注释约 2486 行 ≈ 28%） | `wc -l`、`grep -c '^[[:space:]]*[/*]'` |
| `src/styles/*.css` | 4 文件 / 892 行（注释约 81 行 ≈ 9%） | 同上 |
| 最大三文件 | `fullSync.ts` 999 / `filters.ts` 963 / `index.ts` 615 | `.pi/tmp/ponytail-structure.md` §1 |
| 最长函数 | `openRestoreDialog` 284 行、`runFullSync` 180 行；>100 行 7 个；顶层函数 299 个 | 同上 §2 |
| 导入环 | 1 个 SCC，6 成员，10 条边，环内零顶层可执行语句 | 同上 §4.1 |
| 视口门 | `isDesktop()` 实测 24 处真实调用点（另 2 处只在注释里）；旧 `AGENTS.md` 明文要求「以 `grep -rn 'isDesktop()' src/` 为准，不要维护计数」 | `grep -rn 'isDesktop()' src/`，剔除 `utils.ts:27` 的定义与 `layoutStyles.ts:43`、`ui/tagFilter.ts:194` 两行注释 |
| 根文档 | 旧 `AGENTS.md` 1096 行 / 122880 B；旧 `DEVELOPER.md` 725 行 | `wc -l` |
| `docs/` | 28 文件 / 644637 B（其中研究文档 8 个 ≈ 291 KB） | `.pi/tmp/ponytail-docs.md` §3 |
| 死码候选 | 零消费者 export ×2、冗余 export ×8、死存储键 ×1、只写不读字段 ×1、悬空注释 ×3 | `.pi/tmp/ponytail-deadcode.md`，已逐条复核 |
| dist | 189.1K / 4894 行 | 不纳入指标 |

审计输入：`.pi/tmp/ponytail-deadcode.md`（41 行表格）、`.pi/tmp/ponytail-structure.md`（304 行）、`.pi/tmp/ponytail-docs.md`（223 行），均在 `.pi/` 内；方案中所有 `file:line` 在写方案前经逐条复核，未直接采信子代理结论。

### Tier A：删除（编译器 / 静态可证零引用或只写不读）

| # | 位置 | 症状 | 处置 | 预期 |
|---|---|---|---|---|
| A1 | `src/viewContext.ts:84` | `getOtherPageOwner()` 全仓零消费者 | 删函数 + 文档块 | −7 行 |
| A2 | `src/otherStarsView.ts:192` | `isOtherStarsViewMounted()` 零消费者 | 删函数 | −5 行 |
| A3 | `src/constants.ts:41` | `legacyNotes: 'stars_notes'` 零读取点 | 删该键 | −1 行 |
| A4 | `src/types.ts:23` + `src/storage/repoCache.ts:61` | `RepoData` 的 `ts` 字段（缓存写入时间戳）只写不读，且不在清洗名单 | 删写入点与字段声明 + `'ts'` 加入 `DEAD_REPO_FIELDS` | −2 行 |
| A5 | 8 处 | 冗余 `export` 关键字（零跨文件引用） | 删 `export` | −0 行，收窄公开面 |
| A6 | 3 处 | 悬空 / 重复 JSDoc | 删注释 | −4 行 |
| A7 | `legacy/github-stars-grid.v2.6.user.js` | 76.3 KB，零引用，git 历史可复原 | 删工作树文件 | −76.3 KB |

- **A1 / A2**：全仓 `grep` 只命中定义行本身（含 `.diag/`、`docs/`、`dist/` 均为 0）。`otherPage.ownerLogin` 本身仍有消费者（`getOtherPageRepos()` 返回整个对象），删的只是取值器。删后 `otherStarsView.ts` 公开面 = `enterOtherStarsView` / `exitOtherStarsView` / `exitOtherStarsViewIfActive`。
- **A3**：`legacyNotes: 'stars_notes'` 全 `src/` 零引用；同族 `legacyTags` 当时有唯一读者 `migrateTagsIfNeeded`（只做标签迁移）。备注从未有过「无隔离旧键 → 隔离键」的迁移路径；`storage/tags.ts` 的注释也明确不得回落 `stars_tags` / `stars_notes` 这类无隔离旧键 ⇒ 纯死码。该迁移本身随后在 4.16.0 整批删除，见 [清理迁移代码](2026-10-04-remove-migration-code.md)。
- **A4 `RepoData.ts` 的 `ts` 字段**：这里指 `RepoData` 接口上的一个字段 `ts`（13 位毫秒时间戳，语义 =「这条仓库缓存什么时候写进来」，与 `starredAt`、`updatedAt` 都不同），不是 `RepoData.ts` 文件。它随 3.0.9「外部 unstar 检测（到货快照 diff）」引入（`git show dceeef5:src/types.ts` 注明「缓存写入时间」），配套还有 `StarVerdict`（裁决时间戳）与 `shiftPending`（位移挂起时间戳）。整套机制在 4.0.10 被 commit `eef4f3e`（「死码簇拆除(snapshot/裁决缓存/shiftPending, 历史键一次性清理)」）整簇拆除：`src/snapshot.ts`（36 行）、`StarVerdict` 类型与两个历史存储键同批删除，星状态真相改由整表 diff 判定 ⇒ 读取点随簇消失，唯独写入点 `repoCache.ts:61` 被落下。三类证据同时成立：① 全提取消费者（`entry.ts` / `.ts ` / 解构 / 模板串四种形态）零命中；② 引入机制的载体已删除；③ 同族 `updated` / `langColor` 已按同样理由纳入 `DEAD_REPO_FIELDS`（4.8.0 先例），`ts` 是遗漏的第三个。删除时去掉 `{ ts: Date.now() }` 写入与 `types.ts:23` 声明，把 `'ts'` 加进 `DEAD_REPO_FIELDS`。导出走 `keptCache[repoId] = cache[repoId]`（`storage/exportImport.ts:75-83`）整条拷贝，故 `ts` 此前确实进导出包；删后条目少一个无人读取的可选字段，**不 bump `schemaVersion`**。若将来要做「按条目陈旧度刷新」，一行就加得回来，但届时应同时写清消费方。
- **A5 八处冗余 `export`**：`cardAreas.ts:42` `CardAreaView`（同文件 :41 用）、`cardState.ts:68` `CardDisplayData`（:114 用）、`domRepos.ts:63` `PageRepo`（:96、147、148、152 用）、`domRepos.ts:97` `extractRepoFromItem`（:152 用）、`pageScope.ts:34` `StarsScope`（:100 用）、`pageScope.ts:66` `getPageOwnerId`（:118 用）、`topPager.ts:20` `TOP_PAGER_CLASS`（:38、41 用）、`viewContext.ts:33` `OtherPageSource`（:38、69 用）。实现时必须逐个再跑 `grep -rn "<symbol>" src/`；`noUnusedLocals` 拦不住冗余 `export`。反例（必须保留 export）：`readCardDisplayData`、`isStarsListingPage`、`mountTopPager`、`setViewStarOverride`；`getCardState` 虽零跨文件消费者，但它是 `readCardDisplayData` 的语义入口且注释被 `viewContext.ts:77` 引用，只登记不删。
- **A6 悬空 / 重复注释**：`src/mutationQueue.ts:105` 的 `/** 未执行的排队条目数（不含正在执行的那条） */` 后没有任何函数（下一个是 `drain()`，语义不同）；`src/starCheck.ts:42-43` 两行连续 JSDoc 描述同一函数 `promptForToken`（:45）；`src/langColors.ts:95` 同类悬空 JSDoc。行号实现时以当前文件为准，判据 =「注释与下一行声明不匹配」。
- **A7 `legacy/`**：`legacy/github-stars-grid.v2.6.user.js`（76.3 KB）零引用；`grep -rn legacy src/` 只命中存储键名（`constants.ts:37,39`、`storage/tags.ts:62`）。旧 `DEVELOPER.md` §3 称它是「迁移前的单文件版本（冻结，仅供对照/回滚）」，内容完整保存在 git 历史，`git show <sha>:legacy/...` 可随时取回。

### Tier B：单一真相收敛（同概念多份实现 → 一份）

| # | 位置 | 现状 | 处置 | 预期 |
|---|---|---|---|---|
| B1 | `src/starCheck.ts:157-164` vs `src/ui/cards.ts:93-98` | 星按钮外观 4 行逐字重复 | 从 `ui/cards.ts` 导出 `setStarButtonVisual`，`starCheck` 调用它 | −6 行，−1 漂移点 |
| B2 | `src/filters.ts:104` 与 `:278` | 搜索词切分表达式逐字重复 | 抽模块内 1 行 helper | −1 行 |
| B3 | `src/starWrites.ts:105-111` vs `src/pageScope.ts:60-62` | 两处读 `meta[name="user-login"]` 判登录 | 先验证判据等价，等价才把 meta 那一腿委托 `getViewerLogin() !== ''`；不等价不改 | −4 行（条件性） |
| B4 | `src/ui/tagFilter.ts:124-135` 与 `:219-228` | 标签筛选 toggle 语义重复 | 收敛为一份 | −8 行 |

- **B1（最高价值单项）**：两侧逐字对照——`ui/cards.ts` 的 `setStarButtonVisual` 写 `btn.classList.toggle('starred', isStarred)` / `unstarred` / `btn.innerHTML = isStarred ? STAR_FILL_SVG : STAR_EMPTY_SVG` / `btn.title = isStarred ? 'Unstar' : 'Star'`；`starCheck.ts` 的 `syncCardAfterStarChange` 内联重画同样四行（外带 `currentlyStarred !== isStarred` 早退）。改为调用后，`if (current !== wanted)` 早退可留在调用侧。`starCheck.ts` 与 `ui/cards.ts` 已在同一个 SCC 内，不产生新的导入边方向冲突。星按钮外观当时有 3 处定义（`cards.ts` 的元素创建、`cards.ts` 的外观设置、`starCheck.ts` 的内联重画），与 2026-10-03 他人页可编辑性那类「同一概念两处实现」缺陷同型；[他人页只读网格记录](2026-10-03-other-stars-zero-network-grid.md) 已把「判据漂移」记为本项目最高优先缺陷类别。
- **B2**：重复表达式为 `filterState.searchQuery.toLowerCase().split(/\s+/).filter((t) => t.length > 0)`；在 `filters.ts` 内加 helper，两处调用，无跨模块影响，夹具已覆盖搜索路径。
- **B3（条件性）**：`starWrites.ts` 的 `hasWebSession()` 判 `body.logged-in` **且** `meta[name="user-login"]` trim 后非空；`pageScope.ts` 的 `getViewerLogin()` 判 `meta["user-login"]` **or 回退** `meta["octolytics-actor-login"]`，登出时 `''`。两侧不同构；`starWrites.ts:88-92` 的注释明确「只看 meta 是否存在是错的——未登录时该 meta 可能以空串存在」。唯一可接受形式是保留 `body.logged-in` 那条腿、meta 腿委托 `getViewerLogin() !== ''`，且必须先对比登出页、空串 meta、有回退元数据三种场景；默认先验证、等价才改、不等价就不改并记进不做清单。
- **B4**：`tagFilter.ts` 两处实现同一 toggle 语义（勾选 / 取消 + 同步 pill 态 + 触发 `applyFilters`）。`renderTags` 有 `opts.filterToggle` 上下文开关（4.14.0 为他人页加的），收敛时不得丢掉该开关——他人页点标签必须仍不切换筛选。

### Tier C：文档瘦身（已完成的过程记录 → 指针）

| # | 位置 | 现状 | 处置 |
|---|---|---|---|
| C1 | `旧 AGENTS.md:39-98`（4.13.0 提要 39 行）、`:896-1065`（4.9.2 / 4.10.0 / 4.11.0 已完成验证记录 ≈170 行） | 已完成的过程记录，权威本在 `git log` 与既有记录 | 压成「当前口径 + 指针」；既有条目正文、真机调试要点、DOM 变更对照表与 dev 模式四件事一字不动 |
| C2 | `旧 DEVELOPER.md:579`、`旧 AGENTS.md:73`、`:76` / `:703`、`旧 DEVELOPER.md:86-204` | 4 条实测过期 / 自相矛盾 | 就地修正 |
| C3 | 当时的 4.9.0 计划（现拆入 [`2026-10-01-sync-report-and-restore.md`](2026-10-01-sync-report-and-restore.md) 与 [`2026-10-01-write-paths.md`](2026-10-01-write-paths.md)） | 当时唯一未归档方案 | 归位到 `archive/2026/` |
| C4 | 旧调研文档（8 个 ≈ 291 KB） | 无「已消化 / 已作废」状态索引 | 加状态索引；**不删任何研究文档** |

C2 的四处：`旧 DEVELOPER.md:579` 写「限流实测（尚未执行）」，而 `2026-10-01-ratelimit-measurement.md` 已记录 2026-10-01 执行（见 [限流实测](2026-10-01-ratelimit-measurement.md)）；`旧 AGENTS.md:73` 的 `@version` 4.13.0 与 `package.json:4` 的 4.14.0 不符；`旧 AGENTS.md:76` 与 `:703` 一处写「16 组场景」一处写「15 组场景」；`旧 DEVELOPER.md:86-204` §3 目录树 0 命中 4.14.0 新增的 `cardAreas.ts` / `cardState.ts`。C1 的判据：凡「下次仍必须这么做」的一律留（隐藏原生条目必须带 `!important`、改过 `@version` 后必须重装 dev loader、标签页 hidden 时 computedStyle 报起点值等），凡「某个已发布版本当时怎么验证的」压成指针。

## 方案

### 实施清单

按分析中的 Tier A / B / C 处置实施，全部零行为变化：删 A1–A7；B1 导出的 `setStarButtonVisual` 由 `starCheck` 调用；B2 抽 helper；B4 统一 toggle；B3 先验证、等价才改；C1 瘦身两段已完成的交接记录；C2 修 4 条失效断言；C3 归档；C4 加研究状态索引（不删研究文档）。

**不新增测试**：Tier A/B 全是删除与一行抽取，无新分支、新循环、新解析器；ponytail 的非平凡逻辑才留 check，YAGNI 也适用于测试。

### 有意不做

- **不拆 `fullSync.ts` / `filters.ts` / `index.ts`**：999 行是 6 个真实关注点（状态机 52–127 / HTTP 层 130–255 / 并发原语 257–289 / 完整性阀门 313–430 / 单遍扫描 432–567 / 差异应用与编排 571–816 / TM 菜单 820–879 / Sync 按钮与调度 882–996），963 行是 5 个，615 行是 4 个；拆开只把 1 个文件变 4 个、增加导出面。没有改动摩擦的证据。
- **不打破 6 成员 SCC**（`cardAreas` / `filters` / `ui/cards` / `restore` / `starCheck` / `ui/tagFilter`，10 条边）：全在函数体内调用，零顶层可执行语句（唯一模块级副作用在 `index.ts:599-605`）。4.14.0 把 `hasApiData` 从 `fullSync.ts` 迁到 `storage/repoCache.ts` 是为了消除真实依赖，不是为了消环本身；为一个无害的环动 6 个模块是投机性工作。
- **不合并两条 unstar 保全管线**：`markRepoUnstarred(repoId, seed?)`（`storage/pendingDelete.ts:83-118`）是用户主动 unstar，备份创建是条件式（缓存有 / 给了 `seed` / 当下有非空标签备注），`seed` 专为他人 stars 页的内存投影条目存在，判据是 `if (!existing && !seed && tags.length === 0 && !note) return;`（4.14.0 从 `if (!cache[repoId]) return` 改来；旧判据在他人页会导致不备份且不清空活区）；`confirmExternalUnstar`（`starCheck.ts:93-127`）是远端权威确认，无条件建备份并做幂等自愈（已在宽限区仍要清缓存回写脏态，否则每轮同步恒报同一个外部取关，实例 `zai-org/ZCode`）。合并会抹掉其中一条防护的语义。
- **不合并两个只读判据**：`isReadOnlyScope()`（`index.ts:81`）纯 URL/DOM 派生、无状态，决定入口分流；`isReadOnlyView()`（`viewContext.ts:79`）是模块态，决定渲染分派与 `applyFilters` 门。二者是两阶段不变量（入口决定接管 → 接管成功投影才存在）；4.14.0 修的缺陷来自混淆视图级与逐卡片判据（见 [他人页逐仓库可编辑](2026-10-03-other-stars-per-repo-edit.md)），与这两个判据的分工无关。
- **不批量删注释**：TS 注释约 28%，但 `src/lifecycle.ts:1-14`、`src/dom.ts:6-8`、`src/storage/repoCache.ts:7-13`、`src/styles/persistent.css:15-27` 这类注释承载实测与官方依据，无法从代码恢复。只删 A6 三处，不设百分比目标。
- **不为手工测试工装造运行器**：`tests/smoke/fixture.html` 是活输入，被 5 个 `.diag/gen-*.cjs`（account / jump / otherstars ×2 / readonly / viewport）`readFileSync` 消费；`tests/smoke/assert-*.js`（3 个 / 157 行）与 `tests/diag/selectors.js`（78 行）是 `agent-browser-cli exec --file` 手工注入用的，本就不需要运行器。`package.json` 只有 5 个脚本，无测试运行器；旧 `AGENTS.md` 也明确快速构建期不跑 smoke。
- **不实现存储层读缓存**：旧 `AGENTS.md` 已登记的 P2——逐卡约 5 次 `GM_getValue`（30 条约 150+ 次同步 IPC）；加读缓存 + 写失效会改动全脚本共用的新鲜度语义，与精简主题无关，独立立项。
- **不「统一」CSS 选择器的不对称**：`persistent.css` 的过渡规则刻意不带 `gsm-stars-layout` 标记，而 base/wide 的尺寸规则必须带。夹具 A/B 实录：认标记时退出后匹配 transition 的规则数 = 0、不认时为 1；撤尺寸规则与摘标记在 `exitStarsView` 的同一个同步任务里，过渡若认标记就没有 after-change 声明 ⇒ 回弹不启动、尺寸瞬跳。两个要求方向相反。
- **不改归档文档里的历史口径**：例如 `?page=N` 对 HTML stars 页无效等实测结论；归档文档是历史记录，`git log` 是权威。

### 执行顺序与验证矩阵

1. A 全部（零风险，先清噪音）；2. B1 → B2 → B4 → B3（先验证）；3. C2 → C1 → C3/C4；4. 发布提交只动 `package.json` 的 `version` → 4.15.0，跑完整验证矩阵。

| 改动 | 必跑 |
|---|---|
| A1 / A2 / A3 / A5 / A6（纯删除） | `pnpm check` |
| A4（`RepoData`） | `pnpm check` + `pnpm test:exportimport` |
| A7 / C1–C4（文档与遗留物） | 不参与构建；发布前核对 dist 头部 `@grant` 恰 5 项 |
| B1 / B4（渲染分派） | `pnpm check` + 重新生成 `.diag/gen-otherstars-harness.cjs` + 跑既有场景（`__errors` 全空；重点覆盖 `own` / `other-editstate` / `other-starstate`） |
| B2（搜索词） | `pnpm check` + 夹具搜索路径 |
| B3（条件性） | `pnpm check` + 登出页 / 空串 meta / 有回退元数据三场景对照 |
| 任何 CSS 改动 | `node scripts/verify-css.cjs`（EXIT 0） |

### 当时可按偏好调整的选项

| 项 | 默认值 | 依据 |
|---|---|---|
| 是否直接执行 | 只交方案；批准后另起一轮逐项实现 | 用户原话「仅进行规划」 |
| 旧 `AGENTS.md` 瘦身力度 | 只压 `:39-98` 与 `:896-1065` 两段已完成记录 → 指针；既有条目正文、调试要点、DOM 对照表不动 | `.pi/tmp/ponytail-docs.md` 的精确行号区间 |
| 删除 `ts` 字段 | 删写入点 + 字段声明 + `'ts'` 进 `DEAD_REPO_FIELDS`；导出包少一个未被读取的字段，不 bump `schemaVersion` | 唯一写入 `repoCache.ts:61`、唯一声明 `types.ts:23`、零读取点 |
| `legacy/*.user.js` | 删除工作树文件 | 全仓零引用，git 历史可取回 |
| 旧调研文档 | 全部保留，只加状态索引 | 承载不可重建的实测数据 |
| 发布策略 | minor 4.15.0；一件一提交，发布单独一次只动 `version` | 用户指示；`package.json` 为单一版本源；`vite.config.ts:4` 读 `pkg.version` |
| 登录判据合并 | 先验证再决定；不等价就不改并记录 | `getViewerLogin()` 带回退分支，与 `hasWebSession()` 不同构 |

已知局限：本方案不追求代码更短（TS 8836 行里约 28% 是注释且承载实测依据）；零行为变化意味着不改善用户可感知的问题，收益全部是「将来每次改动更不容易改错」；B3 可能以「不改」收尾，属预期成功；A6 行号可能随代码移动，实现时以「注释与下一行声明不匹配」重新定位；旧 `AGENTS.md` 登记的 P2 存储读取次数、他人页重渲染净收益、GHES/SAML 下身份 meta 行为、`?scopes=repo` 预填不可判定均未纳入。

## 状态

- **已实施，4.15.0**（minor，零用户可见行为变化；提交 `4914bb7`）。分层提交：`deab0d2` Tier A 删除死码与遗留物、`b19d339` Tier B 单一真相收敛、`e387859` Tier C 文档瘦身与归档。`legacy/github-stars-grid.v2.6.user.js` 随 `deab0d2` 删除（后一份记录据此修正了 旧 `DEVELOPER.md` 目录树里残留的该行）。
- **审查轮（2026-10-04）**：用户要求「审查 4.15 + 4.16 两次修改，确保没有引入新问题」。三名审查员并行：① 4.15 Tier A/B 回归；② 4.16 迁移删除的证伪；③ 跨批次交互 / 测试工装 / 文档假断言。对 4.15 的四条零行为变化主张逐条证伪未果：星按钮外观逐字段相同、`hasWebSession` 真值表门未放宽、搜索词切分与标签 toggle 语义一致；新增的 `starCheck → ui/cards` 导入边落在既有 SCC 内部，未造环。该轮发现的唯一真缺陷（`lang` 类型校验缺口）属 4.16 的清洗删除批次，见 [清理迁移代码](2026-10-04-remove-migration-code.md)。
- 本方案不新增测试；验证按上表矩阵执行，审查轮承担行为层的独立复核。
- **剩余问题**：P2 存储读取次数（逐卡约 5 次 `GM_getValue`）、他人页重渲染净收益、GHES/SAML 身份 meta、`?scopes=repo` 预填等均属独立议题，未混入本次。三份子代理报告在 `.pi/tmp/`（已 gitignore），长期留存应复制进 `docs/`。
- **回滚**：每个 Tier 项独立提交，可单独 `git revert`；无数据格式变更。当前实现说明见 [../README.md](../README.md)。
