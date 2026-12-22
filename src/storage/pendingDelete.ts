import { gmGet, gmSet, type GmWriteResult } from '../gm';
import { GRACE_PERIOD, STORAGE_KEYS } from '../constants';
import { loadRepoCache, saveRepoCache } from './repoCache';
import { getStorageUserId, getTags, saveTags, loadAllTags } from './tags';
import { getNote, saveNote, loadAllNotes } from './notes';
import { numericRepoId, repoFullName, type ResolvedRepoTarget } from '../api/repoTarget';
import type { PendingDeleteEntry, PendingDeleteMap, RepoData } from '../types';

/**
 * 宽限期备份存储键。**按归属账号分区**（4.18.0，风险 21 的修复点之一）。
 *
 * 旧实现是**单份全局键** `stars_pending_delete`（`Record<repoId, entry>`）—— 两个账号对**同一 repoId**
 * 各有一条备份时，抢的是同一个位置：后写的把前一条整个顶掉。给条目加 `owner` 字段救不了这一点
 * （那只是把「静默覆盖」变成「有标记地覆盖」，位置仍然只有一个）。**换个键才是隔离**，
 * 与 `stars_tags_<id>` / `stars_notes_<id>` 同构；分区之后「所属」由键名承载。
 */
function pendingDeleteKey(userId: string): string {
  return STORAGE_KEYS.pendingDeletePrefix + userId;
}

/**
 * 读当前归属账号的宽限期备份。**取不到归属 id ⇒ 空表**（不回落裸键）。
 *
 * 归属 id 为空有两种情形：登出（无登录者）、以及「无 token 且页面取不到 meta」。
 * 两者都不得看到别人的数据 —— 旧实现下这里会读出**上一个登录者**的私密标签与备注。
 */
export function loadPendingDelete(owner?: string): PendingDeleteMap {
  const userId = owner ?? getStorageUserId();
  if (!userId) return {};
  return gmGet<PendingDeleteMap>(pendingDeleteKey(userId), {});
}

/** 覆盖写入当前归属账号的宽限期备份；取不到归属 id ⇒ no-op（不写裸键）。
 *  返回底层写入结果（4.27.0）：备份没写成功就不能继续删缓存/清活区。 */
export function savePendingDelete(all: PendingDeleteMap, owner?: string): GmWriteResult {
  const userId = owner ?? getStorageUserId();
  if (!userId) {
    console.warn('[github-star-manager] 取不到归属账号，已跳过宽限期备份写入（避免写进无隔离的旧键）');
    return { ok: false, gm: false, ls: false };
  }
  return gmSet(pendingDeleteKey(userId), all);
}

/* ================================================================
 * 4.27.0（D42）：本地权威数据交接的一致性
 *
 * 背景见 docs/robustness-audit-2026-12-16.md 与 docs/robustness-fix-proposals-2026-12-16.md：
 * - restore 方向原来 cache → tags/note → 删 pending，崩溃在 cache 已写/标签未写会丢数据；
 * - unstar 方向原来用当前活区无条件覆盖已有 pending，同步先到时会把备份清空；
 * - cache 已删而活区未清时留下永远不被清理的孤儿。
 *
 * 本文件是这些合并/收敛规则的**唯一实现**：
 * 1) 写序：恢复先写回活区、再写 cache、最后删 pending；unstar 先写 pending、再删 cache、最后清活区；
 * 2) 合并：`pending` 优先 + 并集（标签/备注都不丢），空值不覆盖非空；unstarredAt 不因合并而重置；
 * 3) `reconcilePending()`：加载时把 cache+pending、孤儿活区收敛到明确状态；同步 C 段/清理路径复用同一合并规则；
 * 4) 名称键 pending 在可确认数字 ID 时归一到数字键（B/C 段、markRepoStarred）。
 * ================================================================ */

/** 标签并集：pending 在前（优先级），active 在后；去重、保序。 */
function mergeTagLists(...lists: Array<string[] | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const tag of list || []) {
      if (seen.has(tag)) continue;
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

/** 备注并集：pending 优先。任一方为空取另一方；一方包含另一方取超集；两个不同的非空文本用空行连接。
 *  说明（用户 2026-12-22 裁定）：这里刻意做“并集”而不是“只补空”——冲突时保留两边文本，宁可脏也不丢。 */
function mergeNoteTexts(...texts: Array<string | undefined>): string {
  let out = '';
  for (const raw of texts) {
    const next = raw || '';
    if (!next.trim()) continue;
    if (!out.trim()) { out = next; continue; }
    if (out === next) continue;
    if (out.includes(next)) continue;
    if (next.includes(out)) { out = next; continue; }
    out = `${out}\n\n${next}`;
  }
  return out;
}

function sameTagList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((t, i) => t === b[i]);
}

/**
 * 一个仓库在 pending 里的所有候选键：优先数字/调用方给的 key；另按 fullName 精确匹配**非数字键**
 * （历史/他人页回退产生的名称键）。不按名称去匹配别的数字键 —— 同名不同 ID 不能混。
 */
function findPendingKeys(pending: PendingDeleteMap, repoId: string, fullName = '', sourceKey = ''): string[] {
  const keys: string[] = [];
  if (repoId && Object.prototype.hasOwnProperty.call(pending, repoId)) keys.push(repoId);
  if (sourceKey && sourceKey !== repoId && Object.prototype.hasOwnProperty.call(pending, sourceKey)) keys.push(sourceKey);
  const names = new Set<string>();
  const n1 = repoFullName(fullName);
  if (n1) names.add(n1.toLowerCase());
  const n2 = repoFullName(repoId);
  if (n2) names.add(n2.toLowerCase());
  if (names.size > 0) {
    for (const key of Object.keys(pending)) {
      if (keys.includes(key)) continue;
      if (numericRepoId(key)) continue; // 数字键只认 ID，不能凭名称合并另一个 ID
      const name = repoFullName(pending[key].name || '');
      if (name && names.has(name.toLowerCase())) keys.push(key);
    }
  }
  return keys;
}

/** 供同步/检查/UI 共用的“这个仓库有没有 pending”判据（数字键或可确认的名称键）。 */
export function findPendingKey(pending: PendingDeleteMap, repoId: string, fullName = ''): string | null {
  return findPendingKeys(pending, repoId, fullName)[0] ?? null;
}

/** 读取若干键下的活区标签/备注，按“主键在前”合并（不写盘）。 */
function collectLive(keys: string[], owner?: string): { tags: string[]; note: string } {
  const tagLists: string[][] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const tags = getTags(key, owner);
    if (tags.length > 0) tagLists.push(tags);
    const note = getNote(key, owner);
    if (note) notes.push(note);
  }
  return { tags: mergeTagLists(...tagLists), note: mergeNoteTexts(...notes) };
}

/**
 * 单条查询：当前 pending 里的条目（**不再按墙钟隐藏过期项**）。
 *
 * 4.27.0 起：24h 只是“可以开始清理”的条件，不是“从 UI 消失”的条件。清理必须等一次成功同步
 * 确认远端仍未 star（或数据已在别处有副本），否则过期条目会继续留在窗口里（标“已到期，待同步确认”）。
 * 仍支持按数字键/名称键双查：缓存里已有该仓库时，用它的 name 去找名称键 pending。
 *
 * @returns 条目本身（可能已到期）；`null` = 没有 pending
 */
export function getPendingInGrace(repoId: string, _now = Date.now(), owner?: string): PendingDeleteEntry | null {
  if (!repoId) return null;
  const pending = loadPendingDelete(owner);
  const direct = pending[repoId];
  if (direct) return direct;
  // 不读整表缓存就能确认的匹配（源键/同名）先查；正常全是数字键时到这里就结束。
  const sameKey = findPendingKey(pending, repoId, '');
  if (sameKey) return pending[sameKey];
  // 只有确实存在“非数字键 pending”时才读整表缓存找名称提示（旧版/他人页回退产生的名称键）。
  // 否则每张卡都会多一次 loadRepoCache() 深拷贝（审计发现）。
  if (!Object.keys(pending).some((k) => !numericRepoId(k))) return null;
  const cacheName = loadRepoCache()[repoId]?.name || '';
  const key = findPendingKey(pending, repoId, cacheName);
  return key ? pending[key] : null;
}

/** 宽限期备份里的一条可恢复条目（恢复窗口用） */
export interface RestorableEntry {
  repoId: string;
  /** `owner/repo`（优先取缓存过的 name，缺失时退回 repoId） */
  name: string;
  /** 入宽限区的时刻（ms） */
  unstarredAt: number;
  /** 距 24h 宽限期结束的剩余毫秒数（到期后为 0；是否清理由同步确认决定） */
  remainingMs: number;
  /** true = 已到期、尚未被「确认删除」；仍可从窗口手动恢复 */
  expired: boolean;
  /** 备份下来的标签（用于窗口里的说明） */
  tags: string[];
  /** 备份下来是否有备注 */
  hasNote: boolean;
}

/**
 * 列出仍可恢复的条目（**包含已到期但尚未确认清理的条目**；`expired` 标记区分）。
 * 排序：剩余时间短的（含已到期）在前。
 */
export function listRestorable(now = Date.now(), owner?: string): RestorableEntry[] {
  const pending = loadPendingDelete(owner);
  const out: RestorableEntry[] = [];
  for (const repoId in pending) {
    const e = pending[repoId];
    const at = e.unstarredAt || 0;
    const rawRemaining = at + GRACE_PERIOD - now;
    out.push({
      repoId,
      name: e.name || repoId,
      unstarredAt: at,
      remainingMs: Math.max(0, rawRemaining),
      expired: rawRemaining <= 0,
      tags: e._tags || [],
      hasNote: !!(e._note && e._note.trim()),
    });
  }
  out.sort((a, b) => a.remainingMs - b.remainingMs);
  return out;
}

/** 剩余时长的可读文案（`23h 41m` / `41m` / `2m`）。UI 对 expired 条目使用单独文案。 */
export function formatRemaining(ms: number): string {
  const totalMinutes = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return '<1m';
}

/**
 * 记录 unstar：把数据移入待删除区（24h 宽限期），并备份标签与备注。
 *
 * 4.27.0 起合并而不是覆盖：
 * - 已有 pending（数字键或可确认的名称键）⇒ 保留既有 `unstarredAt`（未过期时）并**并集**合并标签/备注；
 *   入参为空不覆盖非空（同步先把仓库搬进 pending、清空活区后，卡片回调再跑一次也不会把备份清空）；
 * - 目标键统一为调用方给的 `repoId`（数字优先）；名称键候选会被删掉、数据搬到目标键；
 * - 写入顺序：pending（含合并结果）→ 删 cache → 清活区。任一步失败就不继续清后面的东西。
 *
 * @returns 是否完成本地提交（pending 已保存；cache/活区清理若失败会返回 false，但数据仍在 pending）。
 */
export function markRepoUnstarred(
  repoId: string,
  seed?: RepoData,
  owner?: string,
  extraCacheKeys: string[] = [],
): boolean {
  if (!repoId) return false;
  const cache = loadRepoCache();
  const cacheKeys = [...new Set([repoId, ...extraCacheKeys].filter(Boolean))];
  const existingKey = cacheKeys.find((k) => !!cache[k]);
  const existing = existingKey ? cache[existingKey] : undefined;
  const pending = loadPendingDelete(owner);
  const nameHint = seed?.name || existing?.name || repoFullName(repoId) || '';
  const keys = findPendingKeys(pending, repoId, nameHint);
  const entries = keys.map((k) => pending[k]).filter((e): e is PendingDeleteEntry => !!e);
  const live = collectLive([repoId, ...keys, ...extraCacheKeys], owner);
  if (!existing && !seed && entries.length === 0 && live.tags.length === 0 && live.note === '') return true;

  const now = Date.now();
  const liveTimes = entries
    .map((e) => e.unstarredAt || 0)
    .filter((at) => at > 0 && at + GRACE_PERIOD > now);
  // 不续命：已有未过期备份时取最早的时刻；没有活条目（或全部已过期）时按新 unstar 重新计时。
  const unstarredAt = liveTimes.length > 0 ? Math.min(...liveTimes) : now;
  const primary = entries[0];
  const base = existing || seed || primary || {};
  const entry: PendingDeleteEntry = Object.assign({}, base, {
    name: seed?.name || existing?.name || primary?.name || nameHint,
    unstarredAt,
    _tags: mergeTagLists(...entries.map((e) => e._tags), live.tags),
    _note: mergeNoteTexts(...entries.map((e) => e._note), live.note),
  });
  // 墓碑只是「远端列表里消失」的标记；用户已主动取消这张卡，恢复后不该继续是灰的。
  delete entry.tombstone;

  const nextPending: PendingDeleteMap = { ...pending };
  for (const key of keys) delete nextPending[key];
  nextPending[repoId] = entry;
  const savedPending = savePendingDelete(nextPending, owner);
  if (!savedPending.ok) return false;

  {
    const fresh = loadRepoCache();
    let cacheChanged = false;
    for (const key of [...cacheKeys, ...keys]) {
      if (fresh[key]) {
        delete fresh[key];
        cacheChanged = true;
      }
    }
    if (cacheChanged && !saveRepoCache(fresh).ok) return false;
  }

  let ok = true;
  for (const key of [...cacheKeys, ...keys]) {
    if (getTags(key, owner).length > 0) {
      const r = saveTags(key, [], owner);
      if (!r.ok) ok = false;
    }
    if (getNote(key, owner)) {
      const r = saveNote(key, '', owner);
      if (!r.ok) ok = false;
    }
  }
  return ok;
}

/**
 * 记录 re-star：从待删除区恢复数据、标签与备注，并写回缓存。
 *
 * 4.27.0 起的顺序与语义（D42）：
 * 1. 先找 pending（数字键，或可确认的名称键）——找不到就只做原来的“更新缓存名称”；
 * 2. **先补齐活区**：标签取 pending ∪ 活区（去重，pending 在前），备注取并集；不清空任何已有值；
 * 3. 再写 cache：cache 已有该仓库时保留现有元数据（只更新 name），没有才从 pending 建条目；
 * 4. 最后删 pending（重新读一遍，避免旧快照覆盖并发新增）；
 * 5. 若 pending 键是名称键而目标为数字 ID，顺带把源键的活区清掉并归一到数字键。
 *
 * @returns 数据是否已安全落到活区/cache（pending 删除失败只记录，由 reconcile/同步清理）。
 */
export function markRepoStarred(repoId: string, resolvedName?: string, sourceKey?: string, owner?: string): boolean {
  if (!repoId) return true;
  const pending = loadPendingDelete(owner);
  const keys = findPendingKeys(pending, repoId, resolvedName || '', sourceKey || '');
  if (keys.length === 0) {
    // 没有 pending 时只做 cache 的收尾：名称键缓存并入数字键（源键来自卡片回退名），
    // 以及刷新名称。恢复/重启源键的缓存不会在这里新建条目。
    const cache = loadRepoCache();
    let cacheChanged = false;
    const srcKey = sourceKey && sourceKey !== repoId ? sourceKey : '';
    if (srcKey && cache[srcKey]) {
      if (!cache[repoId]) {
        const moved = Object.assign({}, cache[srcKey]);
        if (resolvedName) moved.name = resolvedName;
        cache[repoId] = moved;
      } else if (resolvedName && cache[repoId].name !== resolvedName) {
        cache[repoId].name = resolvedName;
      }
      delete cache[srcKey];
      cacheChanged = true;
    } else if (resolvedName && cache[repoId] && cache[repoId].name !== resolvedName) {
      cache[repoId].name = resolvedName;
      cacheChanged = true;
    }
    return cacheChanged ? saveRepoCache(cache).ok : true;
  }
  const entries = keys.map((k) => pending[k]).filter((e): e is PendingDeleteEntry => !!e);
  const primary = entries[0];
  const pendingTags = mergeTagLists(...entries.map((e) => e._tags));
  const pendingNote = mergeNoteTexts(...entries.map((e) => e._note));
  const live = collectLive([repoId, ...keys], owner);
  const targetTags = mergeTagLists(pendingTags, live.tags);
  const targetNote = mergeNoteTexts(pendingNote, live.note);

  if (!sameTagList(getTags(repoId, owner), targetTags)) {
    if (!saveTags(repoId, targetTags, owner).ok) return false;
  }
  if (getNote(repoId, owner) !== targetNote) {
    if (!saveNote(repoId, targetNote, owner).ok) return false;
  }

  const cache = loadRepoCache();
  let cacheChanged = false;
  if (!cache[repoId]) {
    // 源键（名称键）里可能有一份缓存（旧版/他人页回退产生）；优先用它保留元数据，然后清掉源键条目。
    const sourceCacheKey = keys.find((k) => k !== repoId && cache[k] && !cache[k].tombstone);
    const sourceCache = sourceCacheKey ? cache[sourceCacheKey] : undefined;
    const entry: PendingDeleteEntry = Object.assign({}, sourceCache || primary);
    delete entry.unstarredAt;
    delete entry._tags;
    delete entry._note;
    delete entry.tombstone;
    entry.name = resolvedName || sourceCache?.name || primary.name || repoFullName(repoId) || '';
    cache[repoId] = entry;
    cacheChanged = true;
  } else {
    // cache 已有该仓库：保留本地元数据，但恢复成功意味着“已 star”，旧的墓碑判定不再成立。
    if (cache[repoId].tombstone) { delete cache[repoId].tombstone; cacheChanged = true; }
    if (resolvedName && cache[repoId].name !== resolvedName) { cache[repoId].name = resolvedName; cacheChanged = true; }
  }
  // 源键（名称键）的缓存条目并入数字键后删除，避免同一仓库出现两张卡（审计发现）。
  for (const key of keys) {
    if (key === repoId) continue;
    if (cache[key]) { delete cache[key]; cacheChanged = true; }
  }
  if (cacheChanged && !saveRepoCache(cache).ok) return false;

  // 名称键的旧活区已并入目标键，清掉以避免同一数据出现两份；失败只记录（数据仍在目标键）。
  for (const key of keys) {
    if (key === repoId) continue;
    if (getTags(key, owner).length > 0 && !saveTags(key, [], owner).ok) {
      console.warn(`[github-star-manager] 恢复后清理源标签失败（${key}），已留在源键`);
    }
    if (getNote(key, owner) && !saveNote(key, '', owner).ok) {
      console.warn(`[github-star-manager] 恢复后清理源备注失败（${key}），已留在源键`);
    }
  }

  // 最后删 pending：重新读，只删仍存在的那几个键，避免用旧快照覆盖并发写入的其他条目。
  const latest = loadPendingDelete(owner);
  let changed = false;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(latest, key)) {
      delete latest[key];
      changed = true;
    }
  }
  if (changed) {
    const r = savePendingDelete(latest, owner);
    if (!r.ok) console.error('[github-star-manager] 恢复成功后删除宽限期备份失败；数据已在缓存/活区，等待下次收敛', r);
  }
  return true;
}

/** 名称键恢复：写前预检并返回写后提交函数，两次均拒绝覆盖任何既有数字 ID 数据。
 * 这是当前恢复操作的目标规范化，不是旧版本存储迁移。数字 ID 入口沿用原恢复行为。
 *
 * 4.27.0：提交改为调用 `markRepoStarred(target.repoId, target.fullName)` —— 它会按名称找到
 * 源 pending、并集合并、写数字键并从名称键删除源条目。写前/提交时的占用检查保持不变（先检查再动）。
 */
export function prepareResolvedRestore(sourceKey: string, target: ResolvedRepoTarget, ownerArg?: string): (() => boolean) | null {
  const owner = ownerArg ?? getStorageUserId();
  if (sourceKey === target.repoId) return () => {
    // 4.27.0：提交前确认备份仍在（另一个标签页的清理可能刚把它删掉）；没了就不能假装恢复成功。
    if (!findPendingKey(loadPendingDelete(owner), sourceKey, target.fullName)) return false;
    return markRepoStarred(sourceKey, target.fullName, undefined, owner);
  };
  if (!repoFullName(sourceKey) || !numericRepoId(target.repoId)) return null;
  const inspect = () => {
    if (!owner) return null;
    // 显式 owner（4.27.0）：操作开始时捕获的归属优先；换 token 后仍把数据写回发起账号。
    // 未显式指定时才保留原来的“当前归属已变则拒绝”保护。
    if (ownerArg === undefined && getStorageUserId() !== owner) return null;
    const pending = loadPendingDelete(owner);
    const cache = loadRepoCache();
    const tags = loadAllTags(owner);
    const notes = loadAllNotes(owner);
    const has = (map: object, key: string) => Object.prototype.hasOwnProperty.call(map, key);
    if (!has(pending, sourceKey) || [cache, pending, tags, notes].some((map) => has(map, target.repoId)) ||
      [cache, tags, notes].some((map) => has(map, sourceKey))) return null;
    return { pending, cache };
  };
  if (!inspect()) return null;
  return () => {
    // 网络在途可能有同步/导入写入目标；冲突时原备份原样保留，不猜测合并。
    if (!inspect()) return false;
    // sourceKey 可能是旧名称：仓库改名时它和远端解析出的新全名不同，必须显式传入。
    return markRepoStarred(target.repoId, target.fullName, sourceKey, owner);
  };
}

/**
 * 导入路径专用：把「某仓库 + 它的标签/备注」放进 24h 宽限期（4.17.0）。
 *
 * ## 为什么不复用 `markRepoUnstarred()`
 *
 * 那个函数的语义是「用户在本脚本里取消了 star」：它**删掉整表缓存条目**、**清空活区**，且
 * **无条件用活区覆盖备份**。导入没有这些前提（导入的仓库本就不在整表缓存里，活区里也不该有它的
 * 数据），复用会把别处的数据一起搅进来；更要紧的是「无条件覆盖」正是**风险 22 的缺陷形态**。
 *
 * ## 三条纪律
 *
 * 0. **不做归一化**：`tags` 由**调用方**先 `dedupe` + 剔空白项后再传进来（唯一调用方 `applyImportPackage` 已在
 *    分派前做一次）。本函数按传进来的数组原样落盘 —— 若直接调用并传 `['  ']`，会被 `length > 0` 判成「有标签」。
 * 1. **空不覆盖非空**：包内该仓库没有标签 / 备注（trim 后为空）⇒ 保留已有条目里的 `_tags`/`_note`。
 *    与活区那条同源（「文件里没给」不构成「清空」的指令）—— 见 `docs/adr/0001` 的覆盖规则。
 * 2. **非空覆盖 · 不续命**：目标已有条目 ⇒ 把非空的 `_tags` / `_note` / `name` **整体替换**进去
 *    （**不是并集** —— 与活区 D9 的规则**相同**：导入的内容更新，理应覆盖；用户 2026-10-05 裁定），
 *    并**保留原 `unstarredAt`** —— 否则一次导入就把一条即将到期的备份重新计时 24h。
 * 3. **名字同理**（4.17.0 随 `data.repoNames` 加入）：已有条目的 `name` 优先，包里的名字只用来**补空**
 *    —— 空名字不得抹掉已有名字（数字 ID 仍可独立解析恢复地址）。
 *
 * **例外（重要）**：已有条目**已超期**时按「不存在」处理（新条目 + `unstarredAt = now`）。这条 D39 规则
 * 产生时，超期条目在恢复窗口/卡片上都不可见（`listRestorable` 曾跳过超期，`getPendingInGrace` 曾按墙钟隐藏）；
 * 若保留旧的 `unstarredAt`，导入的标签/备注会写进一个谁也读不到的地方。4.27.0 起窗口/卡片已不再按墙钟隐藏
 * 过期未确认条目，但导入合并仍沿用这条已有规则（未改）；新条目重新起 24h 计时，避免导入把“已到期”状态
 * 直接带进来。
 *
 * @returns 该仓库此刻是否处于宽限期；`false` = 无物可接管且此前没有条目（什么都没做）
 */
export function planAddPendingFromImport(
  pending: PendingDeleteMap,
  repoId: string,
  tags: string[],
  note: string,
  name = '',
  now = Date.now()
): boolean {
  if (!repoId) return false;
  const existing = pending[repoId];
  const live = existing && (existing.unstarredAt || 0) + GRACE_PERIOD > now ? existing : undefined;

  const hasTags = tags.length > 0;
  const hasNote = !!(note && note.trim());
  // 无物可接管时不该造一个空条目去走 24h 倒计时（也不该覆盖已有条目的元数据）
  if (!live && !hasTags && !hasNote) return false;

  const entry: PendingDeleteEntry = Object.assign({ name: '' }, live || {}, {
    // repoNames 只作展示/名称降级提示；缺名字但有数字 ID 也能在恢复执行时解析。
    // **空不覆盖非空**（与标签/备注同一条纪律）：已有名字用它、没有才用包里的，绝不用空串抹掉。
    name: live?.name || name || '',
    unstarredAt: live ? live.unstarredAt ?? now : now,
    _tags: hasTags ? tags : live?._tags || [],
    _note: hasNote ? note : live?._note || '',
  });
  pending[repoId] = entry;
  return true;
}

export function addPendingFromImport(repoId: string, tags: string[], note: string, name = '', owner?: string): boolean {
  const pending = loadPendingDelete(owner);
  if (!planAddPendingFromImport(pending, repoId, tags, note, name)) return false;
  return savePendingDelete(pending, owner).ok;
}

/**
 * 导出包回灌（4.23.0）：把包里的宽限期条目原样重建，**保留原始 `unstarredAt`**（剩余时间不重算）。
 *
 * 与 `addPendingFromImport()` 的区别只有一点、但它是本函数存在的理由：那个函数对**新条目**写
 * `unstarredAt = now`（导入时重新起 24h 计时）。宽限期回灌必须用包里的时刻，否则「导出 → 隔天导入」
 * 会让一条本该过期的备份重新活 24h，与「超时直接消失」的语义冲突。
 *
 * 三条纪律与 `addPendingFromImport()` 一致：空不覆盖非空、非空整体替换、不续命（已有活条目时取
 * **较早**的 `unstarredAt`）。已超时的包内条目一律当作不存在 ⇒ 返回 `'expired'`，什么都不写。
 */
export function planRestorePendingFromExport(
  pending: PendingDeleteMap,
  repoId: string,
  e: { name: string; tags: string[]; note: string; unstarredAt: number },
  now = Date.now()
): 'restored' | 'expired' | 'empty' {
  if (!repoId) return 'empty';
  const at = e.unstarredAt || 0;
  if (at + GRACE_PERIOD <= now) return 'expired';

  const existing = pending[repoId];
  const live = existing && (existing.unstarredAt || 0) + GRACE_PERIOD > now ? existing : undefined;
  const hasTags = e.tags.length > 0;
  const hasNote = !!(e.note && e.note.trim());
  if (!live && !hasTags && !hasNote) return 'empty';

  const entry: PendingDeleteEntry = Object.assign({ name: '' }, live || {}, {
    name: live?.name || e.name || '',
    unstarredAt: Math.min(live?.unstarredAt ?? at, at),
    _tags: hasTags ? e.tags : live?._tags || [],
    _note: hasNote ? e.note : live?._note || '',
  });
  pending[repoId] = entry;
  return 'restored';
}

export function restorePendingFromExport(
  repoId: string,
  e: { name: string; tags: string[]; note: string; unstarredAt: number },
  now = Date.now(),
  owner?: string
): 'restored' | 'expired' | 'empty' {
  const pending = loadPendingDelete(owner);
  const result = planRestorePendingFromExport(pending, repoId, e, now);
  if (result !== 'restored') return result;
  return savePendingDelete(pending, owner).ok ? result : 'empty';
}

/* ================================================================
 * 收敛（4.27.0，D42）
 * ================================================================ */

/**
 * 把“cache 与 pending 并存 / cache 已删而活区有数据”这两种非稳定态收敛到明确状态。
 * **不删除 pending**（远端确认由 fullSync C 段 / 清理负责），只搬数据：
 *
 * - cache 有该仓库（非墓碑）：pending 是备份、cache 说明本地已 star ⇒ 把 pending 并集补进活区，保留 pending；
 * - cache 是墓碑：pending 优先（用户已取消或导入重建了宽限期）⇒ 删掉灰卡条目，按“cache 不存在”处理；
 * - cache 没有：pending 是唯一权威 ⇒ 活区数据并集进 pending，然后清空活区（消除孤儿）。
 *
 * 只使用当前账号；调用点：ensureStarsSetup（同步前）、cleanup、必要的同步收尾。
 */
export function reconcilePending(owner?: string): void {
  const pending = loadPendingDelete(owner);
  const keys = Object.keys(pending);
  if (keys.length === 0) return;
  const cache = loadRepoCache();
  let cacheChanged = false;
  let pendingChanged = false;
  const clearKeys: string[] = [];

  for (const key of keys) {
    const entry = pending[key];
    if (!entry) continue;
    const cacheEntry = cache[key];
    const liveTags = getTags(key, owner);
    const liveNote = getNote(key, owner);
    if (cacheEntry && !cacheEntry.tombstone) {
      // 本地已 star：把备份并集进活区（pending 在前）；pending 保留等远端确认。
      const tags = mergeTagLists(entry._tags, liveTags);
      const note = mergeNoteTexts(entry._note, liveNote);
      if (!sameTagList(tags, liveTags)) {
        if (!saveTags(key, tags, owner).ok) console.warn(`[github-star-manager] 收敛时写回标签失败（${key}）`);
      }
      if (note !== liveNote) {
        if (!saveNote(key, note, owner).ok) console.warn(`[github-star-manager] 收敛时写回备注失败（${key}）`);
      }
      continue;
    }
    if (cacheEntry && cacheEntry.tombstone) {
      // pending 优先：灰卡条目只是“远端不可访问”的旧判定，用户已取消 star（或导入出 pending）。
      delete cache[key];
      cacheChanged = true;
    }
    // cache 没有（或刚删掉墓碑）：pending 是唯一权威，把活区并集进去，之后再清空活区。
    const tags = mergeTagLists(entry._tags, liveTags);
    const note = mergeNoteTexts(entry._note, liveNote);
    if (!sameTagList(tags, entry._tags || []) || note !== (entry._note || '')) {
      entry._tags = tags;
      entry._note = note;
      pendingChanged = true;
    }
    if (liveTags.length > 0 || liveNote) clearKeys.push(key);
  }

  // 先落 pending（并集结果），成功后才清活区；失败则保留活区，数据不丢。
  if (pendingChanged) {
    const r = savePendingDelete(pending, owner);
    if (!r.ok) {
      console.error('[github-star-manager] 收敛：pending 写入失败，暂不清空活区');
      return;
    }
  }
  if (cacheChanged) {
    if (!saveRepoCache(cache).ok) console.warn('[github-star-manager] 收敛：删除墓碑条目写盘失败');
  }
  for (const key of clearKeys) {
    if (getTags(key, owner).length > 0 && !saveTags(key, [], owner).ok) {
      console.warn(`[github-star-manager] 收敛：清空孤儿标签失败（${key}）`);
    }
    if (getNote(key, owner) && !saveNote(key, '', owner).ok) {
      console.warn(`[github-star-manager] 收敛：清空孤儿备注失败（${key}）`);
    }
  }
}

/**
 * 清理超过宽限期（24h）的待删除条目。
 *
 * 4.27.0（用户 2026-12-22 裁定）起不再“到期即删”：
 * - `confirmed=false`（加载时）：只删除**数据已在别处有副本**的条目（cache 存在且非墓碑；先并集写回活区再删）；
 *   其余过期条目保留（继续可见、可手动恢复）。
 * - `confirmed=true`（一次成功且内容有变化的同步之后）：此时 A/B/C 已处理所有远端仍存在的仓库，
 *   剩余过期 pending 即“远端确认未 star”，可以按 24h 规则删除。
 * - 无 Token / 同步失败 ⇒ 从不调用 confirmed 路径，过期备份不会因墙钟被删。
 */
export function cleanupExpiredUnstarred(opts: { confirmed?: boolean; owner?: string } = {}): boolean {
  const owner = opts.owner;
  const pending = loadPendingDelete(owner);
  const now = Date.now();
  const expired = Object.keys(pending).filter((key) => {
    const at = pending[key].unstarredAt || 0;
    return at > 0 && now - at > GRACE_PERIOD;
  });
  if (expired.length === 0) return false;
  const cache = loadRepoCache();
  const protectedKeys = new Set<string>();
  let didChange = false;

  for (const key of expired) {
    const entry = pending[key];
    if (!entry) continue;
    const cacheEntry = cache[key];
    if (cacheEntry && !cacheEntry.tombstone) {
      // 重复安全：markRepoStarred 会先并集写回活区、再删 pending；cache 已有，所以删了也不丢数据。
      // 不传 pending 的旧名字：cache 已存在时 markRepoStarred 会保留 cache 的名字，避免把旧名写回去。
      if (!markRepoStarred(key, undefined, undefined, owner)) {
        protectedKeys.add(key);
        console.warn(`[github-star-manager] 过期备份的活区写回失败（${key}），暂不清理`);
      } else {
        didChange = true;
      }
    }
  }
  if (!opts.confirmed) return didChange;

  // 同步确认后：重新读一遍，删除剩余过期条目；刚才写回失败的受保护条目不动。
  const latest = loadPendingDelete(owner);
  let changed = false;
  for (const key of Object.keys(latest)) {
    if (protectedKeys.has(key)) continue;
    // 4.27.0：名称键 pending 无法用数字 ID 证明“远端确认未 star”（可能只是仓库改名没匹配上），
    // 自动删除只对数字键（或历史短键）生效；合法的 owner/repo 名称键继续保留在窗口里，等用户恢复/手动处理。
    if (repoFullName(key)) continue;
    const at = latest[key].unstarredAt || 0;
    if (at > 0 && now - at > GRACE_PERIOD) {
      delete latest[key];
      changed = true;
    }
  }
  if (changed) {
    const r = savePendingDelete(latest, owner);
    if (!r.ok) console.error('[github-star-manager] 清理过期宽限期备份失败', r);
    else didChange = true;
  }
  return didChange;
}
