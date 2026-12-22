// 墓碑（4.22.0，issue #5）：远端星标列表里消失的仓库，再探测仓库本身是否还可达。
// - 可达（200）= 用户手动取消 star → 走既有 24h 宽限期（starCheck.confirmExternalUnstar）；
// - 不可达（404 / 410 / 451）= 仓库异常 → 留在整表缓存里打 tombstone，卡片变灰。
//
// 「留在整表缓存」是墓碑能工作的全部前提：筛选、标签/备注编辑、导出里的 repoNames 都读这份缓存。
// 标签与备注**不动**（仍在活区），所以它们照常可编辑、照常随导出包走。
import { loadAllNotes, getNote, saveNote } from './notes';
import { loadRepoCache, saveRepoCache } from './repoCache';
import { getTags, loadAllTags, saveTags } from './tags';
import type { RepoData } from '../types';

/** 恢复窗口「异常」分区的一行 */
export interface TombstoneEntry {
  repoId: string;
  name: string;
  tags: string[];
  hasNote: boolean;
  /** 判定时刻（ms） */
  at: number;
  /** 探测到的 HTTP 状态 */
  status: number;
}

/** 打墓碑；已在墓碑上 / 缓存里没有该条目 ⇒ false（幂等，不重复写盘） */
export function markRepoTombstone(repoId: string, status: number): boolean {
  const cache = loadRepoCache();
  const entry = cache[repoId];
  if (!entry || entry.tombstone) return false;
  entry.tombstone = { at: Date.now(), status };
  return saveRepoCache(cache).ok;
}

/**
 * 仓库重新可达时清墓碑（fullSync 交集分支 / 恢复窗口的手动检查调用）；不在墓碑上 ⇒ false。
 *
 * `fullName` 可选：手动检查用 API 的 ID 解析结果把旧名称一并刷新（仓库可能改过名，
 * 旧名称本身就是 404 的来源）。只在该条目确实有墓碑时才写盘。
 */
export function clearRepoTombstone(repoId: string, fullName?: string): boolean {
  const cache = loadRepoCache();
  const entry = cache[repoId];
  if (!entry?.tombstone) return false;
  delete entry.tombstone;
  if (fullName && entry.name !== fullName) entry.name = fullName;
  return saveRepoCache(cache).ok;
}

/** 列出全部墓碑，最近判定的排前面 */
export function listTombstones(owner?: string): TombstoneEntry[] {
  const cache = loadRepoCache();
  const tags = loadAllTags(owner);
  const notes = loadAllNotes(owner);
  const out: TombstoneEntry[] = [];
  for (const repoId in cache) {
    const data: RepoData = cache[repoId];
    const t = data.tombstone;
    if (!t) continue;
    out.push({
      repoId,
      name: data.name || repoId,
      tags: tags[repoId] || [],
      hasNote: !!(notes[repoId] && notes[repoId].trim()),
      at: t.at,
      status: t.status,
    });
  }
  out.sort((a, b) => b.at - a.at);
  return out;
}

/**
 * 删除墓碑（不传 = 全部）。**连同标签与备注一起删**：留着会变成没有任何入口的孤儿数据，
 * 却仍随导出包走。返回实际删除条数。
 */
export function removeTombstones(repoIds?: string[], owner?: string): number {
  const cache = loadRepoCache();
  const ids = repoIds ?? Object.keys(cache).filter((id) => !!cache[id].tombstone);
  const removedIds: string[] = [];
  for (const id of ids) {
    if (!cache[id]?.tombstone) continue;
    delete cache[id];
    removedIds.push(id);
  }
  if (removedIds.length === 0) return 0;
  // 4.27.0（R12）：先删卡片（cache）并落盘，再清标签/备注。中途失败/崩溃只会留下“隐形的孤儿数据”，
  // 不会出现“灰卡还在但标签/备注已经没了”的可见半成品；孤儿数据可由后续删除/重导清理。
  if (!saveRepoCache(cache).ok) {
    console.error('[github-star-manager] 删除异常仓库：缓存写盘失败，本次未清理任何标签/备注');
    return 0;
  }
  for (const id of removedIds) {
    // 继承窗口打开时的归属；换 token 后删除仍清理发起账号的数据（R13）。
    if (getTags(id, owner).length > 0 && !saveTags(id, [], owner).ok) {
      console.warn(`[github-star-manager] 删除异常仓库后清理标签失败（${id}），已留在活区`);
    }
    if (getNote(id, owner) && !saveNote(id, '', owner).ok) {
      console.warn(`[github-star-manager] 删除异常仓库后清理备注失败（${id}），已留在活区`);
    }
  }
  return removedIds.length;
}
