# 2026-10-04 清理迁移代码（4.16.0）

## 问题

用户 2026-10-04 给定前提：**本脚本处于开发阶段，不存在任何已有用户**；据此询问「其中冗余的迁移代码有哪些可以清理」。旧构建可能在磁盘上留下旧形态数据，不再视为需要承担的成本。目标版本 4.16.0（minor）；落地后对新装用户零可见变化，对曾装过旧构建的开发者本人，变化只是「自己存储里的旧形态数据不再被自动迁移 / 清洗」（残留无读者 ⇒ 零功能影响）。

**唯一入界判据**：其唯一存在理由 =「本脚本更早的构建可能已在磁盘上留下旧形态数据」。含三族：

| 族 | 形态 | 本仓实例 |
|---|---|---|
| ① 键形态迁移 | 旧键 → 命名空间键，一次性搬运 | `legacyTags` / `migrateTagsIfNeeded()` |
| ② 存量记录清洗 + 代次阀门 | 读取时剔死字段；代次不符则强制整表换血 | `DEAD_REPO_FIELDS` / `isPlausibleLangName` / `DATA_REV` / `typeFlagsComplete` |
| ③ 外部命名空间的残留清除 | 旧构建曾写进「不该写的地方」 | `src/gm.ts` 里清除 PAT 的 localStorage 镜像残留 |

看着像、实际不是迁移、一律不动的：

| 排除项 | 为什么不是迁移代码 | 证据 |
|---|---|---|
| GM 缺席 ↔ GM 可用的 `localStorage → GM` 回写 | 服务的是**环境转移**，且该失败模式在本项目会反复发生 | `src/gm.ts:9-11`；旧 `AGENTS.md`「dev 模式必须知道的四件事」第 4 条 |
| GitHub 页面**代际**兼容（旧代 / 新代 / `/stars/{login}` 三套骨架并存） | GitHub 同时服务多代骨架 = 活的兼容需求 | 2026-10-03 他人页记录 / 风险 17⑧；`src/domRepos.ts:16` |
| 本页会话的 DOM 回滚（`viewTeardown`） | 回滚的是本次会话自己注入的东西 | [他人页零网络网格](2026-10-03-other-stars-zero-network-grid.md) |
| 活功能：24h 宽限期 / 恢复菜单 / 语言色缓存 / 归属指纹缓存 | 功能与缓存，不是迁移 | `src/storage/pendingDelete.ts:82-110` |
| `EXPORT_SCHEMA_VERSION` 常量本身 | 有活消费者（`exportImport.ts:133-135` 的校验分支） | 仅其注释里的一句理由需改 |

## 分析

### 八项候选（写作前逐条复核过 `file:line`）

| # | 位置（当时行号） | 做什么 | 为何存在 | 消费者 | 判定 |
|---|---|---|---|---|---|
| A | `src/storage/tags.ts:97-106` + `src/index.ts:22,55` + `src/constants.ts:38-39` | 把无隔离键 `stars_tags` 搬到 `stars_tags_<登录者id>` | 4.12.0 引入命名空间隔离 | 读者仅 `tags.ts:62`；调用点仅 `index.ts:55` | 删 |
| B | `src/storage/repoCache.ts:21-23` `isPlausibleLangName` | 读取时剔掉不合字符类的 `lang` | 4.3.1 修 `extract.ts` 抓出 `Watch1 (1)` 当语言 | 仅 `repoCache.ts:40` | 删（且有害，见下） |
| C | `src/storage/repoCache.ts:25-31,34-52` `DEAD_REPO_FIELDS` + 清洗 + 写回 | 读取时剔 `updated` / `langColor` / `ts` 并持久化 | 4.8.0 / 4.15.0 扩表 | 读路径**写盘**副作用 | 删 |
| D | `src/fullSync.ts:409-417,448-459` `typeFlagsComplete` + dataRev 阀门 | 缓存代次 / 标志不全 ⇒ 强制一次无条件整表 | 4.2.0 / 4.8.0 字段语义变更 | 仅 `scanStarred` | 删 |
| E | `src/constants.ts:8-10` `DATA_REV` + `src/types.ts:74-76` + `fullSync.ts:789` | 代次常量 / 字段 / 写入 | 同 D | 仅 D 自身 | 删 |
| F | `src/gm.ts:65-79` GM 回写分支 | localStorage 有值而 GM 为默认值 ⇒ 写回 GM | 3.0.2 `gm.ts` 重写（`$` 导入捕获失效） | 该环境转移 | 保留 |
| G | `src/gm.ts:45-52,72-79` `SENSITIVE_KEYS` | ① 永久拒绝把 PAT 写进镜像 ② 清除历史镜像残留 | ① 安全不变量 ② pre-4.0.0 残留 | 两者都在写 / 读路径 | 保留（① 无条件；② 保留） |
| H | `src/starCheck.ts:119-123` pending+cache 自愈 | 已取关仓库若又被写回缓存则清掉 | 历史成因（详情页提取）已随 4.8.0 消失，但守的是**当前构建内**两存储区一致性 | `confirmExternalUnstar` | 保留 |

补充确认（均为否定式）：

- **零测试覆盖 A / D / E**：`grep -rln legacyTags tests/ .diag/` 只命中构建产物与夹具内联的 bundle；三个升级阀门无任何断言 ⇒ 删除后不会有任何测试变红（静默删除，必须靠文档留痕）。
- **写路径没有 B 的门**：`grep -rn isPlausibleLangName src/` 仅 `repoCache.ts:21,40`；`lang` 的写点 `fullSync.ts:334` 与 DOM 投影 `domRepos.ts:117-118` 都不过此门 ⇒ 它只是读路径的单向过滤器，不是防御。
- **导入路径从不写 `stars_full_sync_meta`**（`exportImport.ts` 只有 `loadRepoCache` / `saveRepoCache`）。就算导入一枚 4.7.x 时代的导出包，D 的阀门也看不见，其覆盖本就不完整。

### `isPlausibleLangName` 不只是死码，它有确认的假阳

```ts
src/storage/repoCache.ts:21  function isPlausibleLangName(lang: string): boolean {
src/storage/repoCache.ts:22    return /^[A-Za-z0-9+#'.\-_ ]{1,40}$/.test(lang);
```

字符类不含 `*`。linguist 顶层语言名里有两个含 `*`：`F*`（官方条目 `F*: / fs_name: Fstar / color: "#572e30"`——`fs_name` 正因 `*` 不是合法文件名而存在）与 `Pro*C`。每次 `loadRepoCache()` 都会把这两个合法语言的 `lang` 静默删掉（连那枚颜色也丢）⇒ 这块「清洗」是「读取时误删当前合法数据」。删除它是净修复。

### 两个升级阀门的可达性论证与审查修正

首稿的论证：`FULL_SYNC_TTL_MS = 48 * 60 * 60 * 1000`（`fullSync.ts:73`），`baselineOk` 要求 `lastFullSyncAt` 在 48h 内（`fullSync.ts:431-433`）；任何超过 48h 的缓存本就 baseline 不成立 ⇒ 走无条件整表，语义与类型标志一起换血；48h 内的缓存要带 `≤4.7.x` 语义，前提是 48h 内跑过 4.7.x 构建，而 dev loader 的 `mountGmApi` key 由脚本头注释算出，任何头字段变化（`@version` 最常触发）都必须重装 loader ⇒ 实际不可复现。另：新鲜安装时 `meta.dataRev` 为 `undefined`，阀门会打出「缓存代次旧（updatedAt 语义=updated_at，升级回补）」这条不成立的日志，删除即消掉一处误导输出。

**审查后修正**：上述「48h TTL 使阀门不可达」的论证过度——阀门在 `baselineOk` 判断之前、不受 TTL 约束，`typeFlagsComplete` 还有活的缺标志写入者（4.14.0 起的投影 seed 路径）。删除的真正决定性依据是用户给定的「开发阶段 / 无已有用户」，且该路径必然自愈。结论不变，理由不再依赖「已证明不可达」。

### 读路径的写盘副作用（本方案最大的设计收益）

```ts
// 删前：读函数里有写盘副作用
export function loadRepoCache(): RepoCache {
  const all = gmGet<RepoCache>(STORAGE_KEYS.repoCache, {});
  let dirty = false;
  for (const id in all) { …脏值判定…; if (…) { delete …; dirty = true; } }
  if (dirty) saveRepoCache(all);   // ← 读路径写存储
  return all;
}
// 删后：纯读
export function loadRepoCache(): RepoCache {
  return gmGet<RepoCache>(STORAGE_KEYS.repoCache, {});
}
```

### 保留清单（硬理由，防止下轮重复讨论）

| # | 保留项 | 硬理由 |
|---|---|---|
| K1 | `src/gm.ts:65-79` GM 回写分支 | ① 服务环境转移而非版本迁移；② 「GM 一时全部缺席」是被文档记录且会反复发生的失败模式（改脚本头后 dev loader key 对不上）；③ 删它造出真实静默丢数据链：GM 缺席期写入的数据只在镜像 → GM 恢复后 `gmGet` 返回 GM 默认值（该分支是唯一的桥）→ 下一次 `saveTags` 先 `gmGet(key,{})` 得 `{}` 再写盘 ⇒ 覆盖掉该窗口内全部标签 |
| K2 | `src/gm.ts:45-52` 的「敏感键拒写镜像」 | 安全不变量：PAT 一旦进 localStorage，任何同源脚本 / 扩展可读；与「旧构建残留」无关的一半不可删 |
| K3 | `src/starCheck.ts:119-123` pending+cache 自愈 | 守的是当前构建内「宽限期区 vs 缓存」两区一致性，不是跨构建迁移；仅 3 行，换来「同一仓库每轮同步恒报 1 个外部 unstar」这类重复误报的抑制（实测案例 `zai-org/ZCode`） |
| K4 | `src/ui/cards.ts:70` `updatedAt` 缺失容忍 | 不是旧数据容忍：`domRepos.ts:129-136` 在 `/stars/{login}` 路由下当下就不产出 `updatedAt` |
| K5 | GitHub 骨架代际兼容 / `isDesktop()` 门 / `viewTeardown` 回滚 | 活需求（多代骨架并存 / 视口 / 会话回滚） |
| K6 | `EXPORT_SCHEMA_VERSION` 常量 + 校验分支 | 有活消费者（`exportImport.ts:133-135`）；只改注释里的错误理由 |

## 方案

### 删除清单（三个 DEL 单元互不依赖，可分别 revert）

- **DEL-1 · 无隔离标签键迁移**：`src/storage/tags.ts` 删 `migrateTagsIfNeeded()`（59-68），原处留 2 行墓碑（说明曾用过什么 / 何时删 / 为何删）；`src/index.ts` 删 `:22` 的 import 与 `:55` 的调用；`src/constants.ts` 删 `:36-37`（注释 + `legacyTags: 'stars_tags'`）。
- **DEL-2 · 读期清洗**：`src/storage/repoCache.ts` 删 `isPlausibleLangName`（21-23，含 4.3.1 注释）、`DEAD_REPO_FIELDS`（25-31）、`loadRepoCache` 里的清洗循环 + `dirty` + `if (dirty) saveRepoCache(all)`（34-52），`loadRepoCache` 收敛为 `return gmGet<RepoCache>(STORAGE_KEYS.repoCache, {});`，留墓碑注释。`src/constants.ts:82-84` 的注释改为实情（未知字段原样保留、无读者、不会被任何代码读取）。`tests/exportImport/run.cjs` §7 删 6 条断言，保留「导出包不带无标签无备注的 r2」（属导出契约），该节改名为「导出包只含有标签或有非空备注的仓库」。
- **DEL-3 · 两个升级阀门**：`src/fullSync.ts` 删 `typeFlagsComplete`（422-430）、dataRev 阀门块与 3 行注释（448-454）、typeFlags 阀门块与注释（456-459）、`outMeta` 里的 `dataRev: DATA_REV`（789）、`:31` 的 import 项，更新 `scanStarred` JSDoc；`src/constants.ts` 删 `DATA_REV`（8-10）；`src/types.ts` 删 `FullSyncMeta.dataRev`（66-68）；`src/filters.ts` 改 `:76-77` 注释（四标志由 `parseItem` 在同步时写入，正常路径必有值，缺省按 `false`）。
- **DEL-4 · 夹具去种**：`.diag/gen-{otherstars,jump,account,viewport}-harness.cjs` 去掉 7 处 `dataRev: 2` 种子（`otherstars` 4 处、其余各 1 处）；属 gitignored，不进产物。
- **NEW-1 · 锁住新不变量的夹具场景**：`.diag/gen-otherstars-harness.cjs` 新增 `own-deadfields`（R28）：预置带 `updated` / `langColor` / `ts` 的缓存条目，断言渲染后 `__gmWrites` 不含 `stars_repo_cache`（读路径不写存储）、三个字段原样保留（已无清洗）。理由：4.15.0 的布局夹具 `R2_writes=1` 正是被读时回写触发，值得钉住。
- **DOC-1 · 文档同步**：旧 `AGENTS.md` 新增迁移删除的判据条目与删除 / 保留两张清单；`旧 AGENTS.md:301-303` 把「`tags` / `notes` 旧键迁移删了会丢用户数据」改成新口径；旧 `DEVELOPER.md` 同步 tags.ts、目录树、`stars_full_sync_meta` 示例、`updatedAt` 语义、迁移先例、导出导入契约等共 9 处（实际 10 处，多的一处是 `LEGACY_STORAGE_KEYS` 先例段）。`旧 DEVELOPER.md:207` 另删掉已不存在的 `legacy/github-stars-grid.v2.6.user.js` 行（该文件已在 4.15.0 的 `deab0d2` 删除）。

每个 DEL 单元必须**跨文件原子完成**再跑 `pnpm check`：`tsconfig.json` 开了 `noUnusedLocals` / `noUnusedParameters`，半删会被 tsc 抓住。三个单元分别留墓碑注释。

### 明确不做

- **不删 GM 回写分支**：环境兼容，删它造出真实静默丢标签链。
- **不删 `SENSITIVE_KEYS` 的「永久拒镜像」半**：安全不变量，与旧数据无关；「清 PAT 历史镜像残留」半也保留（删它把活凭证永久留在代码声明「禁入」的命名空间）。
- **不删 `starCheck.ts` 的 pending+cache 自愈**：当前构建内的两区一致性守卫，非迁移。
- **不删 `cards.ts` 的 `updatedAt` 缺失容忍**：是当下 DOM 投影差异容忍，不是旧数据容忍。
- **不加 `GM_deleteValue` 授权 / 一次性清键助手**：会让用户可见权限清单从 5 项涨回 6 项，既有口径不允许为清键加授权。
- **不给导入路径补字段级白名单**：YAGNI——脏字段无读者、无 XSS、无崩溃，导入来源已由 `kind` + `schemaVersion` + `user.id` 三重校验限死。
- **不顺手删 / 改 `starCheck.ts` 里把已删代码写成功因的注释**：属陈年注释时效性问题，单独一轮做更干净。
- **不动 `EXPORT_SCHEMA_VERSION`**：仍为 1，导出包字段集不变，导入校验不变。

### 提交与回滚

按 3 个提交：① DEL 代码（DEL-1 → check；DEL-2 → check + `test:exportimport`；DEL-3 → check）；② 测试与文档（NEW-1、DEL-4、DOC-1，重新生成夹具并跑全套场景）；③ 发布（`package.json` → 4.16.0，跑完整矩阵）。三个 DEL 单元互不依赖，任一可单独 `git revert`；不涉及数据格式变更，回滚不需要数据迁移。唯一不可自动回滚的是 dev 自己 TM 存储里的惰性 `stars_tags`（保留代价为零，无读者）。

### 验收目标

`pnpm check` 绿；`pnpm test:exportimport` 预期 46 / 0（删 6 条后，以实际输出为准）；`node scripts/verify-css.cjs` EXIT 0；夹具 16 组 + 1 窄视口 + 新 `own-deadfields` 的 `__errors` 全空、他人页 `fetch=0` / `writes=0`、窄视口 `gsm` 节点 0 且 `grid=0`；dist 头部 `@version` 4.16.0、`@grant` 恰 5 项；dist 内 `migrateTagsIfNeeded` / `legacyTags` / `DATA_REV` / `dataRev` / `isPlausibleLangName` / `DEAD_REPO_FIELDS` 零命中；反向断言 GM 回写、`SENSITIVE_KEYS`、两区自愈仍在（dist 会剥注释，改用运行时标记 `GM_setValue` / `SENSITIVE_KEYS` / `unstarredAt`）。

## 状态

- **已实施，4.16.0**。T1 提交 `4e367b8`（DEL-1/2/3 全部落地，各单元 `pnpm check` 绿；dist **193.13 → 191.60 kB**；墓碑注释在 `storage/tags.ts` / `storage/repoCache.ts` / `fullSync.ts` 的 `scanStarred` / `constants.ts`）。T2 提交 `af09f7d`（测试 / 文档同步与 A/B 反证过的夹具守卫）。发布提交 `0a790b7`（`package.json` → 4.16.0）。审查轮修复提交 `d01e05d`。
- **与方案的偏差**：① 验收期望 `test:exportimport` 46 / 0 实际为 **47 / 0**——删 6 条陈旧断言后，为保留的导出契约补了一条正向断言（「导出包带上有标签有备注的 r1」），使该节正反成对；② 反向断言机制改为运行时代码标记（dist 剥注释，搜「迁移回 GM」永远为 0，不构成证据）：`src/gm.ts:70` 的 `GM_setValue(key, lsValue)`、`SENSITIVE_KEYS`、`unstarredAt` 在 dist 内均命中；③ 方案漏列两处随删除失效的注释（`constants.ts` 的 `fullSyncMeta` 形状注释里的 `dataRev`、`filters.ts` 的 `typeMatches` 注释），已一并修。
- **验证**：T2 `tests/exportImport` **47 / 0**；审查轮给 `validateRepoCache` 的 `lang` 类型校验补 4 条断言后为 **51 / 0**（该项数经历 51→52→47→51 两次过时，此后按实际输出为准）；夹具全量复跑 16 组场景 + 1 组窄视口（`#narrow`）+ 新场景 `own-deadfields`（R28），`__errors` 全空；他人页 `fetch=0` / `writes=0`；窄视口 `gsm` 节点 0、`grid` 0、布局样式表 0。`own-deadfields` 做了双向 A/B 反证：把清洗加回去时断言变红（`cacheWrites=['stars_repo_cache']` / `fieldsKept=[]`），确认不是空转。
- **发布前独立审查轮（2026-10-04）**：用户要求审查 4.15 + 4.16。三名审查员并行（4.15 Tier A/B 回归、4.16 迁移删除证伪、跨批次交互 / 工装 / 文档假断言）。两批「零行为变化」的主张在行为层成立；**1 个真缺陷**与 6 处文档 / 注释问题被指出并已修：① `lang` 类型校验缺口——清洗曾顺带挡住对象型 `lang`，删掉后导入这样的包会让 `getLangColor` 抛 `TypeError`、整页转换中断 ⇒ 空网格；修在信任边界（`validateRepoCache` 补 `lang` 必须字符串或缺省）+ 4 条断言，**不恢复清洗**。审查员用自写 patch 独立复现 R28 的 A/B。② 本文前述「两阀门不可达」的过度论证。③ 文档 / 注释 6 处：场景数 `16` / `17` 自相矛盾、保留集「6 类」实为 5、旧 `DEVELOPER.md` 的「48h TTL」实为三条触发条件、`cardState.ts` 与 `index.ts` 共 4 处失效注释、第 5 个夹具生成器的 `dataRev` 种子。④ 删除零引用却会覆盖 `src/langColors.ts` 的地雷 `.diag/gen-lang-colors.cjs`。
- **可复用教训（审查记录）**：夹具守卫必须做 A/B 反证；删除类改动的主要风险不是「删错」，而是「删后留下的信任边界缺口」（清洗顺带承担了类型校验）；不要把「在某个前提下不可达」写成「已证明不可达」；计数不要写死（`test:exportimport` 项数曾 51→52→47→51，已改为以实际输出为准）。
- **剩余问题**：L1 dev 自己的 TM 存储里可能留下无读者的 `stars_tags` 以及 `stars_repo_cache` 里的 `updated` / `langColor` / `ts`；想清干净在 TM 里清一次本脚本存储即可（不加 `GM_deleteValue`）。标签逃生口：手工把 `stars_tags` 的 JSON 粘到 `stars_tags_<自己的登录者 id>`。L2 将来若真发布后再次需要字段语义迁移，需重新引入代次阀门（约 6 行：常量 + 判据 + 写入），判据要重新证明可达性。L3 导入含死字段的异源包时字段会落盘并在再次导出时往返（无读者、无 XSS、无崩溃），不为此加字段级校验。L4 删除 `isPlausibleLangName` 后 `F*` / `Pro*C` 不再被静默剔除，属修复而非回退。本次删除的前提（开发阶段 / 无已有用户）一旦失效，迁移类结论立即作废。
- **回滚**：三个 DEL 单元按提交分层，任一可单独 revert；无数据格式变更。当前实现说明见 [../README.md](../README.md)。
