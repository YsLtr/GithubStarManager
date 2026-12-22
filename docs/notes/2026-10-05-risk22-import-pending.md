# 2026-10-05 风险 22：导入路径与宽限期备份的重叠（4.17.0）

## 问题

用户要求修复风险 22：**导入路径下点星按钮会抹掉已有宽限期备份的 tags / note**，并在方案中解释风险 21。用户同时追问「特别是**备份**在此是什么意思」。风险 21 本轮只解释、下一轮实现。

风险 22 的形状：导入会往 `stars_repo_cache` 补条目 ⇒ 与宽限期条目并存；此时点卡片星按钮走 `markRepoUnstarred`，它会把**活区**的标签 / 备注抄进备份并清空活区——如果活区是空的（标签 / 备注已被导入搬去宽限期），就会用空值覆盖那份唯一的备份。

用户 2026-10-05 前后给出的约束：

- **「备份」必须有确切定义**并写成固定交付物，否则整条风险会被误读成「导出文件被覆盖」。
- 归属口径：**备份条目应有归属标记；标签 / 备注只跟 token 账号走**。切换账号会触发既有的 token 与登录账号不一致警告，用户忽略该警告即视为知晓「这些内容不属于此登录账号，而属于 token 所属账号」。风险 21 留到下一轮。
- 风险 22 按 旧 `AGENTS.md` 的路线**由「消除前提」修复**——不改 `markRepoUnstarred` 的覆盖语义，而是让导入不再往 `stars_repo_cache` 补条目；重叠态的唯一生产者消失，那条「空覆盖非空」的分支随之不可达。
- 导出不再携带仓库元数据、导入按本地 star 确认逐仓库分派；版本目标 4.17.0（特性级：导入导出语义有可见变化）。
- 用户 2026-10-05 要求：标签合并由「取并集」改为「覆盖」；同一套胜负规则（包内归一化后非空 ⇒ 覆盖 / 空 ⇒ 保留）用于两条去向，标签归一化（去重 + 剔空白项）提前到分派之前。

## 分析

### 「备份」在这个项目里指什么

它不是文件、不是导出包、也不是任何副本文件，而是**同一份 TM（Tampermonkey）存储里的一个键里的一条条目**：

```
STORAGE_KEYS.pendingDelete = 'stars_pending_delete'
{
  "owner/repo": {
    ...仓库元数据（name / stars / lang / updatedAt …）,
    unstarredAt: 1730000000000,     // 进入宽限期的时刻（ms）
    _tags: ["我自己的标签"],          // ← 所谓「备份」的标签
    _note: "我自己的备注"             // ← 所谓「备份」的备注
  }
}
```

证据：`src/constants.ts:35`（键名）、`src/types.ts:27-31`（`PendingDeleteEntry extends RepoData` + 三个附加字段）。

| 时刻 | 发生什么 | 出处 |
|---|---|---|
| 取消 star 成功 | 把活区（`stars_tags_<账号id>` / `stars_notes_<账号id>`）里的标签 / 备注抄进条目，随即清空活区，并把整表缓存里的该条目删掉 | `src/storage/pendingDelete.ts:102-124`（清空活区 `:121-122`、缓存删除 `:116-119`） |
| 24h 内重新 star | 把 `_tags` / `_note` 抄回活区，把条目写回 `stars_repo_cache`，删除 pending 条目 | `src/storage/pendingDelete.ts:125-141` |
| 超过 24h 仍未 re-star | `cleanupExpiredUnstarred()` 把条目连同 `_tags` / `_note` 永久删除（不留墓碑行） | `src/storage/pendingDelete.ts:144-155`；`GRACE_PERIOD = 24h` |

所以「备份」= 一份 24 小时有效的暂存，且它是此刻标签 / 备注的**唯一副本**（活区已被清空）⇒ 任何覆盖它的写入都等于**数据丢失**，而不是「备份过期了而已」。

术语纪律（旧 `CONTEXT.md` 已成文）：`导出包` 条目明确避免「备份」——导出包是搬运物，pending 条目是临时状态；`宽限期备份` 条目写明「它是临时的，不属于可搬运的数据」「存量条目**无来源标记**」——后半句正是风险 21 的病根。

### 风险 21 的内容（本轮只解释）

一句话：`stars_pending_delete` 是整个存储里唯一一个**不按账号分片**的键，条目里也不记录归属；而读它的身份门只判「**有没有**登录者」，不判「这条属于谁」。

归属口径（用户 2026-10-05 给出）：备份条目应有归属标记；标签 / 备注只跟 **token 账号**走。它修正了初稿的一处实质错误：初稿把「归属 = 登录者」当既定前提，而**读路径（网格显示的是哪些 star）本来就是 token 账号的**——`src/fullSync.ts:199` 带 `Authorization: Bearer ${tok}` 打 `api.github.com/user/starred`。展示与归属必须同一个账号，否则屏幕上显示 A 的列表、标签却记在 B 名下——那正是风险 21 的形状。这与 4.12.0 起「隔离账号 = 登录者」的存储键（`src/storage/tags.ts:18-19` → `pageScope.getViewerId()` → `octolytics-actor-id`；消费点 `src/storage/notes.ts:14,23`、`src/storage/exportImport.ts:58,152`）方向相反；正常情况（token 主人 == 登录者）两侧 id 数值相等 ⇒ 存储键不变、零数据迁移；只在双账号错号场景键不同。

风险 21 的修复必须满足四条：

1. **归属 id 的来源**：token 账号 id 只能来自 `GET /user`（异步），而 `getStorageUserId()` 被存储层**同步**调用（`tags.ts:30,37`、`notes.ts:14,23`、`exportImport.ts:58,152`）⇒ 不能在那里 await。唯一可行形态是复用已存在的指纹缓存 `STORAGE_KEYS.accountIdentity = { [token指纹]: { id, login } }`（`src/constants.ts:46-48`），按当前 token 指纹同步查表。不得改成「读取时顺手发一次身份请求」——那会破坏他人 stars 页的零网络硬约束与省额度口径。
2. **必须键分区，不是加字段**：`PendingDeleteMap` 是 `Record<repoId, entry>`（`src/types.ts:36`），两个账号对同一 repoId 各有一条备份时会互相顶掉；加 `owner` 字段只是让顶掉「有标记地」发生。唯一可行形态是键分区 `stars_pending_delete_<归属id>`（与 tags / notes 同构）。
3. **无 token / 登出的缺省**：无 token ⇒ 读路径账号退化为登录会话；无登录者身份 ⇒ 一个字符都不读。
4. **写通道的镜像错配要写清**：`setStarState` 在 classic 下写 token 主人、fine-grained / 无 token 下写登录者、classic 遇 403 还回落网页端点（`src/starWrites.ts:283-288`）⇒「有 fine-grained token 的用户 unstar」这次写落在登录者名下；本口径仍把该备份记在 token 账号下，代价由归属横幅文案承担。

两处「照字面实现会坏」与一处永久性缺口：

- 「所属标记」照字面实现不能达成隔离 ⇒ 必须落成键分区。
- 「忽略警告 = 已知晓」在当时披露面上不成立：归属横幅可被**永久关闭**（`stars_account_banner_dismissed = <tokenId>#<sessionId>`，同组合不再重弹，`src/constants.ts:49-51`）且只在本人页出现 ⇒ 错号是持续状态，「一次性知晓」承担不了持续告知。当时拟了①横幅写明归属、②增加一处不可关闭的归属显示；②在下一轮被用户明确否定（「不新增任何 UI」），最终只做①，见 [归属账号 = token 账号](2026-10-06-ownership-account-token.md)。
- **组合 B 的永久缺口**：`accountGuard.run()` 在 `!hasWebSession()` 时直接返回 unknown 且完全不发身份请求（`src/accountGuard.ts:154`）⇒ 该组合下指纹缓存永不填充，而 `getViewerId()` 有值（今天标签读得到）⇒ 若改成「只认 token、查不到读空」，这批用户的标签会永久读不到。

连带：导出包身份随之改语义（`exportImport.ts:58,152` 同源 `getStorageUserId()`）；决定「有哪些卡片」的是 `stars_repo_cache`，只给 pending 加归属仍答不了「这个网格是谁的列表」⇒ 完整修复包含改 `stars_full_sync_meta`（与既有风险 14 同源）。4.16.0 删除迁移代码的前提（开发阶段 / 无已有用户）一旦失效，上述「免迁移」依据立即作废，见 [清理迁移代码](2026-10-04-remove-migration-code.md)。

### 风险 22 的修复路线纠正

旧 `AGENTS.md` 既定处置：「顺带消除风险 22：它的触发前提是『导入会往 `stars_repo_cache` 补条目 ⇒ 与宽限区条目并存』；新策略不再写缓存 ⇒ 重叠不复存在」。此前几轮方案错在两处：

1. **位置错了**：改的是破坏点（`markRepoUnstarred` 覆盖语义），而既定路线是消除状态生产者（导入写缓存）。重叠态的唯一生产者就是导入写缓存——正常 unstar 必删缓存条目（`pendingDelete.ts:116-119`）、同步分支 B 走 `markRepoStarred` 会删 pending（`fullSync.ts:716-728`）、`confirmExternalUnstar` 有 `if (!existed)` 门且同样删缓存（`starCheck.ts:105-119`）；只有 `applyImportPackage` 第 3 段会只补空缺地往缓存加条目（`exportImport.ts:219-228`）。导入一改，那条「空覆盖非空」分支不可达，为它写合并语义等于写死代码。
2. **撞上歧义**：「『空活区该覆盖还是该保留』本身是宽限期语义的选择（空活区也可能是用户真的删光了标签，那时覆盖才对）」⇒ 需要自己的判据与验收。初稿直接判「空活区不表达用户意图」，在「用户真删光」那一支上是错的。消除前提后该歧义整体消失。

但「**不得用空值覆盖非空备份**」这条纪律不随破坏点一起丢：本轮新引入的宽限期写入者（导入分派）必须遵守它，否则就是把同一个缺陷模式复制到新入口上；差别只是修在新代码上，而不是修在即将不可达的旧分支上。

### 导入分派与现有行为

- 导出：`buildExportPackage()` 删掉 `keptCache` 段（`exportImport.ts:75-81`）与 `data.repoCache` 构造（`:86`）⇒ 包只留 `tags` + `notes`（+ 协议元信息）。带 repoCache 的唯一收益是「导入后立刻有完整卡片」；本地没有的仓库现在进宽限期、不建卡片，新设备真正该做的是同步一次。`ImportReport.repoCacheAdded` 失去读者 ⇒ 删除。
- 导入按「本地 star 确认」逐仓库分派：确认已 star（`stars_repo_cache[repoId]` 存在）→ 活区；确认未 star（有完整缓存、该仓库不在缓存里）→ 宽限期（新入口写入 `_tags` / `_note`，`unstarredAt = now`）；无法确认（无完整缓存）→ 先自动同步一次；该仓库已在宽限期 → 合并进已有条目，空不覆盖非空、保留原 `unstarredAt`（不续命）。
- 新入口的两条纪律：**空不覆盖非空**（包内该仓库无标签 / 备注 trim 后为空 ⇒ 保留已有条目的 `_tags` / `_note`）；**合并而不重置**（目标已有条目 ⇒ 合并、保留原 `unstarredAt`）。不得复用 `markRepoUnstarred`（它会删缓存、清活区，且无条件覆盖）。写盘沿用「按仓库逐个写、只在有实际变化时落盘」；纯逻辑层不碰 DOM。
- 标签胜负规则在 4.17.0 当天进一步统一：包内该字段归一化（去重 + 剔空白项）后非空 ⇒ 覆盖目标；为空 / 缺省 ⇒ 保留目标；活区与宽限期两条去向共用同一条规则（把早期的「活区取并集、宽限期覆盖」收成一条）。因此本记录下文关于「空不覆盖非空」的表述只保留给空值方向；完整规则、活区标签改「覆盖」的取舍与验证见 [导入分派与仓库名](2026-10-05-import-dispatch-and-repo-names.md)。
- 无缓存 ⇒ 自动同步一次（「确认本地 star 状态」的唯一手段）：成功 → 用刚拿到的缓存逐仓库分派；失败（未配 token / 401 / 网络 / 完整性红线 / 被并发丢弃）→ 一律按「未确认」进宽限期。编排在 UI 层（[导出导入格式](2026-09-25-export-import.md) 明写纯逻辑层不触发同步）；`runFullSync()` 的**签名**与既有五个调用点不变（新增调用点），不改它本身；被并发丢弃的同步不算失败 ⇒ 按「未能完成确认」走宽限期分支。失败时不退回写活区：写活区会让「未确认」的仓库以已 star 的样子出现在网格里（网格来自缓存，而这些仓库根本不在缓存里 ⇒ 渲染不出来、也没有 UI 入口，等于静默丢弃）；进宽限期至少有 24h 窗口 + 恢复入口 + 同步发现已 star 时自动移出。24h 必须写进提示：「请在 24 小时内完成一次同步，否则这些标签 / 备注将被删除」——宽限期超期即永久删除，不写就是静默删除承诺。
- 「下次同步成功发现已 star ⇒ 直接从宽限区移出」是既有行为，本轮只加断言：`fullSync` 分支 B（`src/fullSync.ts:709-721`）在 `pending[it.repoId]` 时 `markRepoStarred(it.repoId)`（`_tags` / `_note` 抄回活区 + 条目写回缓存 + 删 pending）并 `saveRepoData(it.repoId, patch)` 用远端元数据补齐；这类恢复会计入同步简报的「恢复 N」。导入产生的 pending 条目没有元数据，`saveRepoData` 补齐这点很关键。
- 已知退化（接受）：导入产生的宽限期条目没有仓库元数据（包不再带 repoCache，且这些仓库本就不在本地缓存）⇒ 恢复窗口里 `RestorableEntry.name` 回退成 `repoId`；下一次同步成功由分支 B 的 `saveRepoData` 补齐。
- 导出契约：`EXPORT_SCHEMA_VERSION` 保持 1；`ExportPackage.data.repoCache` 转可选，旧包仍可导入，`validateRepoCache` 只在字段存在时校验、不再写入缓存。

### 审查发现的实质问题

- **「风险 22 已消除」的首版论证不成立**（两轮审查独立跑到同一结论）：分派条件写成 `hasApiData() && cache[repoId]`，而 `hasApiData()` 读 `stars_full_sync_meta`（`!lastFullSyncAt || count<=0 ⇒ false`），与「缓存里有没有这个仓库」是两个可背离的量。`markRepoStarred()`（恢复窗口 / 他人页 re-star 的落点）只写缓存、不写 meta，于是「缓存里已有该仓库、`hasApiData()` 仍为假」可达 ⇒ 已在缓存里的仓库被判成「未确认」而进宽限期 ⇒ 缓存条目 + 宽限期条目并存复活。审查员最小复现：无 meta 导入 ⇒ `markRepoStarred` ⇒ 再导入 ⇒ 并存态 = true；继续走「同步补上 meta → 卡片出现 → 点 unstar」⇒ `_tags: ['x']` 被空活区覆盖成 `[]`。归谬教训：证明「某状态不可达」必须穷举它的构造者，而不是列举已知流程。修法：判据收敛为缓存成员关系（`if (!localCache[repoId])`），`cacheAvailable` 降级为纯展示标志，不参与分派。回归锁 `[12]` 复现「缓存有、meta 缺」的背离态；A/B 反证改回带 `hasApiData()` 的形式时 4 条断言变红。
- **导入条目在恢复菜单里永远恢复不了**：`name` 缺省成数字仓库 id，而 `restoreOne` 的守卫要求 `name` 含 `/` ⇒ 「☆ 恢复」按钮点了必然报「仓库名缺失，无法恢复」；确认框却承诺「重新 star…即自动恢复」。原计划把它记为「已知退化（接受）」，实际低估了——不是观感退化，而是一个不可能成功的按钮。首版修在 UI 层（`isRestorableName()`，隐藏按钮）；**用户指出这是未经讨论的行为改动、方向也错**（正确落点是数据层，UI 层只是把入口藏起来）。改为在导出侧增加最小仓库名 `data.repoNames`，UI 层修法整体回退。
- **只在 notes 出现的仓库会多写一次 `stars_tags_*`**：`repoIds` 取 `tags ∪ notes`，只在 notes 里出现的仓库带着 `incomingTags = []` 进入活区分支，旧代码会原样写回本地标签。修法：只在真的有新增时落盘（`merged.length > before`）。
- 文档假断言 12 条：数字过时（交接块 82/0 与正文 88/0）、绝对词不成立（「`runFullSync` 调用点未改」——实际新增了一个，签名未改）、论据说反（「超期条目按不存在处理，因为 `cleanupExpiredUnstarred()` 会在导入收尾时跑」——导入链路并不调用它；改写成「否则会造出出生即超期的条目 ⇒ 数据既不在恢复窗口也不在卡片上，等于写进谁也读不到的地方」）、JSDoc 与实现打架、用户可见文档未跟上（`README.md` / `README.en.md` 仍写「仓库元数据只补空缺」「导入后不会自动同步」）、旧 `DEVELOPER.md` 导出样例仍带 repoCache、2026-10-03 他人页只读网格记录第 6 条仍写「现行行为是留在活区」等。
- 夹具验证踩到假绿：`agent-browser-cli open` 把 URL 里的 `&scenario=X` 整段丢掉（实测 `location.href` 只剩 `…?tab=stars`）⇒ 夹具静默回退成隐式 `own` 场景 ⇒ 18 组断言全部「全绿」，但跑的根本不是那些场景。修正跑法：每次 exec 前先读 `window.__gsmScenario` + `location.hash` 与请求值比对，不一致即作废结果。

## 方案

### 4.17.0 实际改动

| 文件 | 改动 |
|---|---|
| `src/storage/exportImport.ts` | 导出不再带 `repoCache`（类型转可选）；`validateRepoCache` 改为「存在才校验」；`applyImportPackage()` 重写为逐仓库分派；`ImportReport` 换字段（`pendingAdded` / `cacheAvailable`，删除 `repoCacheAdded`）；导出增加可选 `data.repoNames` |
| `src/storage/pendingDelete.ts` | 新增 `addPendingFromImport()`（空不覆盖非空 / 不重置 `unstarredAt` / 超期按不存在）；`markRepoUnstarred` / `markRepoStarred` / `confirmExternalUnstar` 一行未动 |
| `src/ui/exportImportMenu.ts` | 无缓存 ⇒ `await runFullSync('button')` 后再导入；在 `confirm` 之前算 `needSync`；`confirmText` / `reportText` / 结果 alert 的新文案；同步进行中的可见状态 |
| `tests/exportImport/prepare.cjs` | `FILES` 闭包补 `storage/pendingDelete.ts` |
| `tests/exportImport/run.cjs` | 新增 `[7]`–`[11]` 五组断言（导出契约 / 无缓存 / 旧包兼容 / 合并纪律 / 移出宽限期），审查轮补 `[12]` 回归锁，随后补 `[13]` / `[14]` 与 `[2]` 的 `repoNames` 类型守卫 |
| 文档 | [导出导入格式](2026-09-25-export-import.md)、[导入不自动同步](2026-10-01-import-no-auto-sync.md) 各追加修订；`README.md` / `README.en.md` / 旧 `DEVELOPER.md` / 旧 `CONTEXT.md` / 旧 `AGENTS.md` 同步；`package.json` 4.16.2 → 4.17.0 |

### 数据层修复：`repoNames`

| 项 | 内容 |
|---|---|
| 包格式 | `data.repoNames?: Record<repoId, "owner/repo">`（新增，可选）。值取自整表缓存的 `RepoData.name`（= GitHub `full_name`）；查不到就不写这个键（不编造） |
| `EXPORT_SCHEMA_VERSION` | 仍为 1 ⇒ 旧包照常导入（只是没名字） |
| 导入侧 | 名字只写进宽限期条目的 `name` 字段；绝不写 `stars_repo_cache`（否则风险 22 的触发前提就回来了，有专门断言钉住） |
| 合并纪律 | 已有条目的 `name` 优先，包里的名字只用来补空（与标签 / 备注的「非空覆盖」相反） |
| 校验 | `repoNames` 缺省放行；存在则必须是「字符串 → 字符串」（非字符串 = 整包拒绝）；值里没有 `/` 属语义问题，在导入侧按「没有名字」降级，不为一个标签挡住真正的标签 / 备注 |
| 已回退 | `restore.ts` 与 `ui/restoreMenu.ts` 的 UI 层改动整体撤销，两文件与 HEAD 逐字一致；恢复菜单回到原样：按钮照常显示，遇到没名字的条目如实报「仓库名缺失，无法恢复」 |

仍然不可手动恢复的两种情形（降级，不是缺陷）：① 导出方本地也查不到该仓库的名字（有标签但从未 star）；② 导入的是旧包（无 `repoNames`）。两者都会在下一次成功同步（`fullSync` 分支 B 的 `saveRepoData` 补齐 `name`）后变成可恢复。

### 明确不做

不实现风险 21（留到下一轮，已在 [归属账号 = token 账号](2026-10-06-ownership-account-token.md) 完成）；不改 `markRepoUnstarred` 的覆盖语义（路线是消除前提，且纪律由新入口承担）；不新建独立记录（改为追加导出导入与导入同步两份既有记录）；无 CHANGELOG；不改存储键名；不动卡片状态判定（本人页只读记录）；不在本轮给风险 21 加任何实现。

### 验证计划

- 纯逻辑断言（主门）：导出包不再含 `repoCache`、`schemaVersion` 仍 1、`ImportReport` 字段变化；已 star ⇒ 写活区、不进宽限期；未 star ⇒ 进宽限期且带 `_tags` / `_note`；缓存不可用 ⇒ 不进活区、进宽限期；已在宽限期 + 包内 tag 为空 ⇒ 旧 `_tags` 保留、`unstarredAt` 不变；包内 tag 非空 ⇒ 覆盖；旧包（带 `repoCache`、`schemaVersion: 1`）仍能导入且不写 `stars_repo_cache`；分支 B 恢复 ⇒ 同步后该仓库回到缓存、标签回活区、pending 条目消失。
- A/B 反证：禁用分派（把条件临时改成 `if (false)`）⇒ 未 star 断言变红并因没有条目进宽限期而报错；恢复「导入写整表缓存」旧行为 ⇒ 5 红（含「风险 22 的前提不复存在」）。两轮改动后还原，`rg 'A/B|saveRepoCache' src/storage/exportImport.ts` 无残留。
- 静态：`pnpm check` 绿；`pnpm test:exportimport` 全过（项数以实际输出为准，不写死）；`verify-css` EXIT 0；dist 头部 `@grant` 恰 5 项、`@version` 4.17.0。
- 夹具：重新生成后跑 18 组（含 `other-profile#narrow`），所有 `*_errors` 数组全空，基线键逐项未变。跑法必须先核对 `__gsmScenario` 与 `location.hash`。
- 真机（用户侧）：① 导出 → 文件里没有 `repoCache`；② 有缓存时导入未 star 的仓库 → 提示「x 个仓库本地不存在」，TM 存储出现带 `_tags` 的分区键 `stars_pending_delete_<归属id>` 条目（10-05 当时仍是无分区键，10-06 改为分区）；③ 删掉 `stars_full_sync_meta` 模拟无缓存 + 已配 token → 导入会自动同步一次；④ 未配 token 时导入 → 同步失败，条目全部进宽限期，提示写出 24h；⑤ 随后在 GitHub 上 star 其中一个仓库并手动同步 → 该仓库自动移出宽限期、标签回到卡片。

## 状态

- **已实施，4.17.0**（提交 `bbe3137`「feat(export): 导入按本地 star 分派，标签/备注合并统一为『覆盖』」）。生产改动 `git diff --stat`：5 个文件，+276 / −96；`ImportReport` 用 `pendingAdded` + `cacheAvailable`（方案里写的 `unconfirmed` 实现时改名：UI 真正需要的是「本地有没有缓存」这个布尔信号）。
- **验证**：`pnpm check` 绿；`pnpm test:exportimport` 最终 **120 通过 / 0 失败**（本记录所据计划在数据层修复阶段记为 105 / 0；标签改「覆盖」与后续补充后最终为 120 / 0；从 88 / 0 起步，审查轮补 `[12]`，数据层修复补 `[13]` 7 条 + `[14]` 4 条，另给 `[2]` 补 4 条 `repoNames` 类型守卫）；`verify-css` EXIT 0；dist 头部 `@grant` 恰 5 项、`@version` 4.17.0；夹具重新生成后最终 19 组全绿（本记录所据计划记录 18 组：17 个显式场景 + 隐式 `own`；标签改「覆盖」后新增到 19 组），`*_errors` 全空，`R7_*` / `R16_*` / `R21_*` / `R26_*` / `R27_*` / `R28_*` / `R29_*` / `R10_*` 逐项与记载一致，`logout` / `unknown` 网格在、无星按钮 / 徽章、`fetch: 0`。
- **A/B 反证**：(1) 禁用分派 ⇒ 2 条直接变红 + 后续 `TypeError`（没有条目进宽限期），分派与宽限期断言非空转；(2) 恢复「导入写整表缓存」旧行为 ⇒ 5 红，含「风险 22 的前提不复存在」；(3) `buildRepoNames` 恒返回空 ⇒ 5 红；(4) 导入时不传名字 ⇒ 3 红；(5) 让导入把名字写进整表缓存 ⇒ 1 红（正是「名字不写整表缓存」）。每轮均 `cp` 备份 → 改 → 跑 → `cp` 还原，不用 `git checkout`。标签改「覆盖」另做了 6 轮反证（改回并集 8 条变红 / 宽限期改回并集 2 条变红 / 去掉 dedupe 2 条 / 去掉空白项过滤 2 条 / 空数组当清空 3 条 / 去掉幂等门 2 条），见 [导入分派与仓库名](2026-10-05-import-dispatch-and-repo-names.md)。
- **发布前独立审查轮（3 名审查员，互不通气）**：实现正确性 / 对抗性反证 / 文档与实现一致性。2 个真缺陷（分派判据 `hasApiData()` 背离、导入条目不可恢复）均已修；4 处文档 / 声称问题已修；3 处可忽略项登记不修。之后用户指出 UI 层修法方向错误，改为数据层 `repoNames`；`restore.ts` / `ui/restoreMenu.ts` 已整体回退。
- **已知覆盖缺口 / 登记不修**：`[11]` 只钉住 `markRepoStarred` 的搬运契约、不驱动 `fullSync` 分支 B（把分支 B 整段删掉 `[11]` 仍绿；要真覆盖得把 `fullSync` 拉进夹具依赖闭包，代价大于收益）；`await runFullSync()` 外的 `try/catch` 是死分支（该函数从不抛，失败 / 丢弃 / 未配 token 全 `return null`）；`pendingAdded` 会为「已在宽限期且包内无新内容」的仓库计数，提示文案略夸大；进宽限期分支不再计入 `notesSkippedEmpty`。
- **剩余问题**：风险 21 原样存在，下一轮按 token 账号归属 + 键分区实现（已于 2026-10-06 的 4.18.0 完成，见 [归属账号 = token 账号](2026-10-06-ownership-account-token.md)）；同步失败时标签 / 备注进入 **24h 倒计时**（缓解三层：提示写死 24h 与补救动作、24h 内任意一次成功同步会把已 star 的仓库自动移出宽限期、恢复窗口始终可用；再往后超期按设计永久删除）；导入现在可能阻塞数秒到数十秒（等一次全量同步），必须有可见状态与「失败也继续」的确定性路径；导入的标签若落在「本人没 star」的仓库上，行为从「留在活区、不渲染、无 UI 入口」变为「进宽限期 → 同步发现已 star 则移出，否则 24h 后删除」，文档需同步；导入条目在恢复窗口的名称在同步前可能退回数字 id。
- **回滚**：按提交整体 revert；`EXPORT_SCHEMA_VERSION` 仍为 1、导出包字段集只在可选段上变化（新增 `repoNames`、移除 `repoCache`），旧包仍可导入；不改存储键名（分区键在 4.18.0 才出现）。当前实现说明见 [../README.md](../README.md)。
