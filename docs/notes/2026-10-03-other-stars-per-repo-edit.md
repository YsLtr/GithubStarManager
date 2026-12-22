# 2026-10-03 他人 stars 页按仓库三态可编辑

## 问题

用户报「他人 star 页面的卡片会因为点了 star 就变成可编辑状态」。根因不在只读本身，而在**「只读」被判成了页级单一布尔**，且分派写了两处、判据不一致：

- `filters.renderBrowsePage` 用 `readOnly ? renderTagsReadOnly : renderTags`（这一处是对的）；
- `starCheck.syncCardAfterStarChange` **无条件**调 `renderTags` / `renderNotes`（可编辑渲染器，直接绑 `saveTags` / `saveNote`），全函数没有任何只读判断。

于是「在他人页点一下 star」→ 写成功 → `syncCardAfterStarChange` → 标签/备注被换成带 `+` / `×` / `textarea` 的可编辑控件。两处判据不一致就是这个缺陷。

同时暴露的还有：unstar 后标签/备注立刻消失（`markRepoUnstarred` 把数据搬进备份并清空活区，而只读渲染器只读活区）；「24h 内仍显示」无任何实现；在他人页筛过东西后再点 star，会去改别人页面的原生筛选栏（`filterState` 是跨页共享模块态，进出他人页不清）。

用户场景：

1. 本人**已 star** 的仓库 → 卡片标签/备注可编辑（加标签、删标签、改备注）。
2. 本人**未 star** 的仓库 → 卡片只读（显示已有标签/备注文本，无任何编辑控件）。
3. 在卡片上点 star → 该卡片变为可编辑；点 unstar → 立刻变为不可编辑。
4. unstar 之后，若该仓库仍在 24 小时宽限期缓冲列表（`stars_pending_delete`）里 → 标签与备注继续显示（数据来自宽限期备份），但不可编辑。

一句话：可编辑性 = 「本人已 star」这个逐仓库事实；可见性 = 「数据还在（活区或宽限期备份）」这个逐仓库事实；两者解耦。

## 分析

### 缺陷证据

| 现象 | 根因 | 证据 |
|---|---|---|
| 「点了 star 就整页变成可编辑」 | 只读是视图级单一布尔，不是逐仓库状态 | `src/viewContext.ts:70-72` 的 `isReadOnlyView()` 只判 `otherPage !== null`；`src/filters.ts:261` 取一次、`:286-294` 用它决定全部卡片的标签/备注渲染器 |
| 点 star 后卡片真的换成可编辑控件 | 点击成功的副作用链无条件调可编辑渲染器，且全函数无只读判断 | `src/ui/cards.ts:185` → `src/starCheck.ts:147-150`（`renderTags` / `renderNotes`） |
| unstar 后标签/备注立刻消失 | `markRepoUnstarred` 把标签/备注搬进备份并清空活区 | `src/storage/pendingDelete.ts:98-112`（`:76-77` 备份、`:82-83` 清空、`:80-81` 从 cache 删除） |
| 「24h 内仍显示」无实现 | 没有任何渲染器从 pending 读数据 | `src/readonly.ts:82-102` 的只读渲染器只读 `getTags` / `getNote`（活区） |
| 在他人页筛过后再点 star，会改别人页面的原生筛选栏 | `applyFilters` 只有 `!isDesktop()` 一道门；`filterState` 跨页共享 | `src/filters.ts:431-442`（`:439` `updateLocalFilterControls` → `:584-595` 对原生菜单 `hideNativeNode`、`:442` `refreshTagFilterBar`、`:466` 信息条）；`src/starCheck.ts:154` 是唯一能间接激活它的路径 |

补充：`other-starstate` 夹具场景点了星也取消了星，但只断按钮状态，不查渲染器类型与写入增量 ⇒ 该缺陷在既有夹具下一路漏过。

### 卡片三态

| 状态 | 判据 | 数据来源 | 编辑控件 |
|---|---|---|---|
| `editable` | 本人 star 了它（内存覆盖表 → 本人整表缓存） | 活区 `stars_tags_*` / `stars_notes_*` | 有 |
| `locked-pending` | 不在缓存，但 `stars_pending_delete_<归属id>` 里有它且**未超 24h**（键名 4.18.0 起分区） | 宽限期备份的 `_tags` / `_note` | 无（数据仍显示） |
| `locked-empty` | 两者都不是 | 活区（多半为空；导入的标签可能在此） | 无 |

- 判定层规则：可编辑性**只认「已提交」状态**，不读星按钮的 DOM class、不读在途请求。乐观翻转与「排队中撤销」都不改变可编辑性——否则写失败回滚后会留下「星星已回退、标签却已改过」的不一致。
- 前置条件 `hasApiData() && getViewerId()`：任一不满足 ⇒ 一律不可编辑（未登录访客、从无整表缓存），宁缺勿假。
- 宽限期判据渲染时现算（`getPendingInGrace`），不依赖 `cleanupExpiredUnstarred()` 是否跑过（它只在 `init()` 与导入后跑）。
- `locked-pending` 的 `_tags`/`_note` 在 `stars_pending_delete` 里，活区已被 `markRepoUnstarred` 清空；渲染器自己读活区会把这些卡片显示成空。
- 读侧统一为「活区优先，活区为空再看宽限期备份」；两者不会同时有值（`markRepoStarred` 会把备份还原进活区并删除备份条目）。

### 无障碍：有证据的「不做」

- 只读卡片不渲染任何编辑控件，也**不加** ARIA 只读语义：`aria-readonly` 只对 9 个 widget role 有效（把「标签 + 备注」这一簇编辑入口包进 `role="textbox"` 是错误语义）；`inert` 无默认视觉提示；`aria-disabled` 的禁用态会踩到低对比 / 不可聚焦 / 像坏了等全部负面项。
- 不加可见说明行、不加徽章（沿用既有用户要求）。唯一提示是只读节点上的原生 `title`，按状态分叉：`locked-pending` → 「已取消 star：标签与备注保留 24 小时，期间不可编辑」，其余为默认文案。
- 不做主动播报：不加 `aria-live` / `role="status"`（无 WCAG 条款要求「控件消失必须播报」，4.1.3 只约束已经存在的状态消息）。
- 焦点回收（最小必要）：重绘前记 `card.contains(document.activeElement)`，重绘后把焦点交还该卡片的星按钮（无按钮时交给卡片自身加 `tabindex="-1"`）；浏览器实测移除焦点元素会一律回退 `<body>`。
- 一条状态驱动样式：不可编辑卡片的备注区 `cursor: default`（`base.css`）。规则认 `[data-gsm-card-state='locked-*']`；4.14.0 时该属性只存在于他人页，4.16.2 起本人页也写。放 `base.css` 而非按需注入的 `readonly.css`，因为 `locked-empty` 也需要它。

### 不采用的做法

- **新写一份他人页专用可编辑渲染器**：两份实现必然漂移，而漂移就是本次要修的缺陷；复用既有渲染器加一个上下文开关。
- **把标签/备注区包进 `role="textbox"` + `aria-readonly`、加 `inert`、用禁用态控件**：语义错误 / 无视觉提示 / 禁用态负面项，见上。
- **可见状态说明行、程序化播报**：没有 WCAG 强制要求，且与既有「不加说明行」口径冲突。
- **让可编辑性跟随星按钮的乐观翻转**：会在写失败回滚后留下标签已改、星已回退的不一致。
- **在缓存里没有该条目时让 `markRepoUnstarred` 直接 return**：会让**他人页**「star → 加标签 → unstar」这条顺序既不备份也不清空，标签永久留在活区而只读卡片没有删除入口。

### 发布前独立审查（1 P1 + 4 P2）

- **P1（已修）：只读卡片的备注区仍可点开编辑器并写盘**。备注的编辑入口是挂在**容器本身**上的 click 监听，而容器在重绘之间复用（`innerHTML = ''` 只换内容），`renderNotesReadOnly()` 摘不掉监听 ⇒ 从 `editable` 切到 `locked-*` 后点一下照样弹 `textarea`，blur 后真的写盘，随后重绘又只按只读渲染 ⇒ 用户输入被静默吞掉（re-star 时还会被宽限期备份覆盖）。修法：`ui/notes.ts` 用 `WeakMap<HTMLElement, handler>` 记住监听并导出 `disposeNotesEditor(container)`，每次渲染前先摘旧监听（顺带修掉反复重绘在同一容器上叠加监听）；`cardAreas.renderCardTagAndNoteAreas()` 在唯一分派点上不论哪个分支都先摘。既有断言全绿是因为它们都是静态快照（只看「此刻 DOM 里没有控件」），缺陷只在点了之后才显现；新增动态断言组 R25 覆盖。
- **P2（已修）：登出页显示了 `stars_pending_delete` 里的私密数据**。该键是单份全局键、不按账号分片，属上一个登录的人；未登录访客照常查它 ⇒ 「登出页无徽章」被破坏。修法：`cardState.hasViewerIdentity()`（= `!!getViewerId()`）作唯一身份判据，没有它时 `getCardState` 判 `locked-empty`、`readCardDisplayData` 也不看备份。夹具场景 `other-logout-pending` + R26 锁住（修复后 `R26_leaksPendingTags/Note=false`、`roBadges=0`；钳合 `hasViewerIdentity()` 恒为 true 时两条泄露为 true、`roBadges=2`）。
- **P2（已修）：`isStarredByViewer` 有两份实现**（`filters.ts` 内联一份、`cardState.ts` 一份），正是本次要修的缺陷模式；`filters` 改为直接 import `cardState` 的版本，`canShowStar` 也由 `loadViewerCacheForView()` 的结果派生。
- **P2（登记，未改）：逐卡存储读取次数偏多**——实测约 5 次 `GM_getValue` / 卡（`getTags` + `getNote` + `loadPendingDelete`，各自还会读一次 localStorage 镜像），30 条约 150+ 次同步 IPC。要省得给三个存储模块加读缓存 + 写失效，会改动全脚本共用的存储层新鲜度语义。
- **P2（登记，未改）：他人页上「同步后立即重渲染」不生效**——`rerenderAfterSync` 走 `applyFilters()`，被 `isReadOnlyView()` 早退门挡住。这是净收益（他人页的筛选栏/分页器本就不该被脚本驱动），已注明该旧规则只适用于本方自己的 stars 页；他人页刷新数据的路径是重新投影原生条目（`domRepos` + `queryRepos`），不由同步驱动。

## 方案

- **判定层** `src/cardState.ts`（纯判定：不碰 DOM、不发请求、不写存储）：`editable` / `locked-pending` / `locked-empty` 三态；`isStarredByViewer(repoId) = getViewStarOverride(repoId) ?? !!viewerCache?.[repoId]`；`getCardState` 按「可编辑 → 宽限期 → 空」判定；`hasViewerIdentity()` 作为唯一身份判据；`readCardDisplayData(repoId, state, now)` 只负责取数（活区优先；活区为空且 state 为 `locked-*` 时读备份；`editable` 时活区为空就返回空，不许去读备份）。
- **渲染分派** `src/cardAreas.ts`：唯一入口 `renderCardTagAndNoteAreas(card, 'own' | 'other', viewerCache)`；`filters` 与 `starCheck` 都只走它。禁止再出现第二处 `readOnly ? A : B`。分派点每次渲染前先 `disposeNotesEditor`，写 `data-gsm-card-state`（两态都写、两个视图都写），并做焦点回收。
- **只读渲染器** `src/readonly.ts`：`renderTagsReadOnly` / `renderNotesReadOnly` 改为接受调用方传入的数据（而不是自己读活区）；`BADGES_TITLE` 拆成 pending / 默认两条文案。
- **写路径**：
  - `renderTags(container, opts?)` 增加 `filterToggle` 上下文开关（默认 `true`，本方自己的页逐字不变）；他人页传 `false`：胶囊不绑「切换筛选」点击、不加 `stars-tag-active`、保存后不调 `applyFilters()` / `refreshTagPillStates()`。
  - `syncCardAfterStarChange` 改为视图感知：按钮外观照旧 → 调唯一分派 → 他人页直接 return（不调 `applyFilters`）。
  - `applyFilters` 首部增加 `if (isReadOnlyView()) return;`（与既有 `!isDesktop()` 门并列）——`filterState` 跨页共享，此前「在自己页筛过标签 → Turbo 切到别人的页 → 点 star」会往页面主人的原生筛选行插脚本控件、把原生菜单设成 `display:none`；此前唯一的防护是「他人页入口刻意直调 `renderBrowsePage`」这一实现约定。
  - `markRepoUnstarred(repoId, seed?)` 的建立判据从「缓存里有它」改为「**有东西要保全**」：缓存有该条目 / 调用方给了 `seed`（他人页卡片的投影数据）/ 该仓库当下有非空标签或备注；三者皆无才什么都不做。连带变化：在他人页 unstar 一个从未进入整表缓存的仓库会产生一条 pending 条目；若随后 re-star，该仓库会进入本人整表缓存（`markRepoStarred` 的既有行为）——此刻「我」确实 star 了它。
  - `getPendingInGrace(repoId, now?)`：与 `listRestorable` 同判据的单条查询。
  - `hasApiData` 由 `fullSync` 迁到 `storage/repoCache`（`fullSync` 以同名 re-export 转发，调用方不变），打断 `cardState → fullSync → starCheck → cardAreas → cardState` 的导入环。
- **口径**：零网络不变（连间接的 linguist 色表请求仍被 `setLangColorFetchEnabled(false)` 关掉）；「零存储写入」收窄为「**页面加载与渲染路径零写入**」——只有用户显式动作（点星、增删标签、写备注）才写，且只写登录者自己的命名空间（`stars_tags_<登录者 id>` / `stars_notes_<登录者 id>`）；不写 `stars_repo_cache`（除既有 `markRepoUnstarred` / `markRepoStarred` 语义）、不写 `stars_full_sync_meta`、不新增他人页专属缓存键；页面投影仍只存内存。
- **版本与文件**：4.13.0 → 4.14.0。改 `src/filters.ts`、`src/readonly.ts`、`src/starCheck.ts`、`src/ui/cards.ts`、`src/ui/tagFilter.ts`、`src/ui/notes.ts`、`src/viewContext.ts`、`src/storage/pendingDelete.ts`、`src/starWrites.ts`、`src/styles/base.css`、`package.json`；新增 `src/cardState.ts`、`src/cardAreas.ts`。

## 状态

已实施，版本 4.14.0。验证：`pnpm check` 绿；`node scripts/verify-css.cjs` exit 0；`pnpm test:exportimport` 51/0；dist `@grant` 恰 5 项、`@version` 4.14.0；夹具 15 组场景 + 2 组窄视口全绿，`__errors` 全空，他人页 `fetch`/`writes` 为 0，窄视口 `grid=0` 且 `gsm` 节点为 0。新增场景 `other-editstate`、`other-pending-expired`、`other-nocache-edit`、`other-logout-pending`；断言 R25（点只读卡片备注区：编辑器 0、控件 0、文本仍在、写入 0；对照组点可编辑卡片必须真的进编辑态，Escape 取消不留写入，全程零网络）、R26（登出页零泄露）、R27（自有页备注写路径仍完好，恰 1 次 `stars_notes_999` 写入）；R16 正面断言点 star ⇒ `locked-empty → editable`、再点 unstar ⇒ `editable → locked-pending`、控件归零、pending 出现该仓库、存储写入恰为 `stars_pending_delete` + `stars_tags_999` + `stars_notes_999`、`fetch` 增量 0；R21（混合态）、R22（star/unstar/24h 边界）、R23（他人页零筛选污染）、R24（他人页零网络不变）。

边界与已知局限：

1. 可编辑性依赖本人整表缓存时效：他人页不在我缓存里但已被我在别处 star 的仓库会显示为只读；重新全量同步可修正。
2. 本页新 star 且从未在缓存里的仓库：可编辑性只在本次页面会话有效（内存覆盖表），刷新页面后回到只读——直到下一次全量同步把它写进缓存。
3. 陈旧数据窗口仍在：不引入任何请求，宽限期判据用本地时钟现算；系统时钟被改会造成窗口偏移。
4. `data-gsm-card-state` 是新增的身份属性，只挂自造节点、随节点销毁；它不参与回滚，跟着节点走。
5. 夹具 `__gmWrites` 的断言口径改为「按场景表达」后，既有场景的零写入断言不能被削弱。
6. 导入路径下点一次星按钮可能抹掉已有的宽限期备份（`markRepoUnstarred` 无条件用当前活区覆盖 `_tags` / `_note`；「既在缓存里又已有非空 pending」只经 import 可达）——本次未修，4.18.0 起 `stars_pending_delete` 按归属分区后该前提进一步变化，见 [归属账号](2026-10-06-ownership-account-token.md)。
7. 4.18.0 起宽限期备份按归属账号分区；4.16.2 起本人 stars 页 unstar 后也按三态显示只读数据（见 [本人页取消 star 后的只读显示](2026-10-05-own-page-unstar-readonly.md)）；4.17.0 起导入按缓存成员关系分派（见 [导入分派](2026-10-05-import-dispatch-and-repo-names.md)）。

回滚：本次不新增任何页面级持久状态、不写 GitHub 原生节点属性；新增卡片内节点随 `.stars-grid-container` 被 viewTeardown 删除，只读样式表沿用 `readonly.ts` 的 `styleEl` 句柄 + `exitReadOnlyMode()`。代码回滚为 `git revert` 4.14.0 提交；风险 19（导入路径覆盖备份）当时未修。
