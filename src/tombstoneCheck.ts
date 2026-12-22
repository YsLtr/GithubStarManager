// 异常（墓碑）仓库的手动检查与星标恢复（4.26.0）：恢复窗口「异常的 Star」分区里的「检查」按钮。
//
// 墓碑的判定（D38 / ADR 0015）只说明**同步那一刻**仓库不可访问（404/410/451）。
// 仓库之后可能恢复可达（删除撤销、DMCA 解除、改回公开……），而整表同步为了省额度
// 不会重复探测墓碑（`fullSync.ts` 的 suspects 明确排除 tombstone）。本模块补上
// 「用户主动要求复查」这一条路，并在仓库恢复可达后把 star 重新加回去：
//
// - 走既有写路径 `setStarState(wantStar=true)`（D34 的 ID 优先解析 + 写通道静默分派）：
//   它在写入前先解析仓库，因此**一次调用同时完成可达性检查与重新加星**；
// - 仓库仍不可访问（404/410/451）⇒ 在解析阶段就失败，**不发写请求**，墓碑原样保留；
// - 仓库可达 ⇒ 加星成功（已 star 时 PUT 幂等）才清墓碑并移出异常列表；写入失败则保留墓碑；
// - 网络 / 401 / 403 / 429 / 5xx ⇒ 无法判定或恢复失败，**不改本地状态**；401、限流、
//   无可用凭证会让整批停住后续。
//
// 为什么必须「重新加星」而不是只清墓碑（用户裁定，4.26.0）：
// - 异常区里的仓库**仍在列表里** = 用户没有删除它 = 用户仍然想 star 它；
// - 仓库消失时 GitHub 会自动去掉 star，这不是用户主动取消，所以恢复可达后必须把 star 加回来；
// - 若只清墓碑，本地会显示成已 star 而远端没有 —— 正好违反 D6/D7「恢复必须打远端」。
// - 写入走全局串行变异队列（D10：串行是硬要求、相邻请求 ≥1s），与卡片星按钮、恢复共用队列。

import { isGoneStatus } from './api/repositories';
import { repoTarget, repoTargetKey } from './api/repoTarget';
import { enqueueMutation } from './mutationQueue';
import { setStarState, writeFailureMessage, type StarWriteOutcome } from './starWrites';
import { loadRepoCache } from './storage/repoCache';
import { clearRepoTombstone } from './storage/tombstone';
import { getToken, notifyTokenIssue } from './tokenConfig';

export type TombstoneCheckStatus = 'recovered' | 'still-abnormal' | 'unknown';

/** 一条异常仓库的检查结果（界面用；也用于批量汇总） */
export interface TombstoneCheckResult {
  repoId: string;
  name: string;
  status: TombstoneCheckStatus;
  /** 失败/不可访问的 HTTP 状态（0 = 没有拿到响应，如网络错误） */
  httpStatus?: number;
  /** 面向用户的原因 / 结果说明 */
  message: string;
  /** true = 后续条目不必再检查（401 / 限流 / 无可用凭证） */
  stopBatch?: boolean;
  /** true = 等待被取消，结果已丢弃（不进入汇总 / 进度） */
  cancelled?: boolean;
}

export interface TombstoneCheckOptions {
  /** 取消令牌：在执行下一条之前检查；置 true 后不再发起新请求 */
  token?: { cancelled: boolean };
  /** 4.27.0：操作级捕获的凭据（换 token 后仍用旧账号完成检查）。未传则用当前 token。 */
  credential?: string;
  /** 4.27.0：操作级捕获的归属（仅用于日志/一致性；墓碑 cache 是全局键）。 */
  owner?: string;
  /**
   * 取消信号：触发后**立即**返回已获取的结果，不再等待正在进行的条目；
   * 当前条目若还在队列里会被撤销（`cancelQueued`），已经发出的请求不回滚、
   * 其结果也不再写回本地（下一次同步按远端状态收口）。
   */
  signal?: AbortSignal;
  /** 每条结束后的回调（含成功与失败），用于进度显示与移除已恢复的行 */
  onProgress?: (done: number, total: number, result: TombstoneCheckResult) => void;
}

export interface TombstoneCheckSummary {
  total: number;
  recovered: number;
  stillAbnormal: number;
  unknown: number;
  /** 用户取消（只停后续，已发出的请求不回滚） */
  cancelled: boolean;
  /** 因 401 / 限流 / 无可用凭证提前停止（后续条目未检查） */
  stopped: boolean;
  results: TombstoneCheckResult[];
}

/**
 * 检查单个墓碑仓库是否已恢复可达；可达则**重新加星**，成功后才清墓碑。
 *
 * 写入走全局串行变异队列（D10），与卡片星按钮 / 恢复共用同一条队列。
 * 入队前不单独做存在性探测：`setStarState` 的解析阶段就是检查（ID 优先，D34）。
 * `beforeWrite` 再确认条目的墓碑仍在（用户可能在排队期间把它删了），否则放弃写入。
 */
export async function checkTombstone(
  entry: { repoId: string; name: string },
  opts: { signal?: AbortSignal; credential?: string; owner?: string } = {},
): Promise<TombstoneCheckResult> {
  const cancelledResult = (): TombstoneCheckResult => ({
    repoId: entry.repoId,
    name: entry.name,
    status: 'unknown',
    message: '已取消检查',
    cancelled: true,
  });
  if (opts.signal?.aborted) return cancelledResult();
  const target = repoTarget(entry.repoId, entry.name);
  if (!repoTargetKey(target)) {
    return {
      repoId: entry.repoId,
      name: entry.name,
      status: 'unknown',
      message: '仓库地址缺失，无法检查。',
    };
  }
  /** 排队期间用户删除了异常条目 ⇒ 放弃这次加星（不再代表用户意愿） */
  let aborted = false;
  const handle = enqueueMutation<StarWriteOutcome>({
    key: repoTargetKey(target),
    label: entry.name,
    run: () => setStarState(opts.credential ?? getToken(), target, true, () => {
      // 取消发生在「解析/排队」之后、真正写星之前 ⇒ 放弃这次写（不发 PUT/POST）
      if (opts.signal?.aborted) return false;
      const cache = loadRepoCache();
      if (!cache[entry.repoId]?.tombstone) {
        aborted = true;
        return false;
      }
      return true;
    }),
  });
  if (!handle) {
    return {
      repoId: entry.repoId,
      name: entry.name,
      status: 'unknown',
      message: '该仓库已有操作，请稍候。',
    };
  }
  const outcome = await new Promise<StarWriteOutcome | null | 'cancelled'>((resolve) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      // 还在队列里（尚未发出）：撤掉它；已在执行（请求已发出）：只能等它自然结束，
      // 但结果被本函数丢弃（不写回本地，不进入汇总）。
      handle.cancelQueued();
      resolve('cancelled');
    };
    const finish = (value: StarWriteOutcome | null): void => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    void handle.done.then(finish);
  });
  if (outcome === 'cancelled') return cancelledResult();
  if (outcome === null) {
    return {
      repoId: entry.repoId,
      name: entry.name,
      status: 'unknown',
      message: '已取消排队。',
    };
  }
  if (outcome.ok) {
    // 名称可能已变化：写路径的 ID 解析返回当前全名，顺手刷新（旧名称本身可能就是 404 的来源）。
    const cleared = clearRepoTombstone(entry.repoId, outcome.target.fullName);
    if (!cleared) {
      const stillThere = !!loadRepoCache()[entry.repoId]?.tombstone;
      if (stillThere) {
        // 远端已加星成功，但本地墓碑写盘失败：不要报“已移出异常列表”（下次开窗它又会回来）。
        return {
          repoId: entry.repoId,
          name: outcome.target.fullName,
          status: 'unknown',
          httpStatus: 200,
          message: '仓库已恢复访问并重新加星，但本地异常状态写入失败；请稍后重新检查或同步。',
        };
      }
    }
    return {
      repoId: entry.repoId,
      name: outcome.target.fullName,
      status: 'recovered',
      httpStatus: 200,
      message: '仓库已恢复访问并重新加星，已从异常列表移除',
    };
  }
  if (aborted) {
    return {
      repoId: entry.repoId,
      name: entry.name,
      status: 'unknown',
      message: '异常条目已不存在，本次未恢复星标。',
    };
  }
  if (isGoneStatus(outcome.status)) {
    return {
      repoId: entry.repoId,
      name: entry.name,
      status: 'still-abnormal',
      httpStatus: outcome.status,
      message: `仓库仍无法访问（HTTP ${outcome.status}），星标未恢复`,
    };
  }
  const stopBatch = outcome.reason === 'unauthorized' || outcome.reason === 'rate-limited' ||
    outcome.reason === 'no-credential';
  if (outcome.reason === 'unauthorized') notifyTokenIssue('401 Bad credentials：Token 已失效或被撤销');
  return {
    repoId: entry.repoId,
    name: entry.name,
    status: 'unknown',
    httpStatus: outcome.status,
    message: writeFailureMessage(outcome.reason, outcome.status),
    ...(stopBatch ? { stopBatch: true } : {}),
  };
}

/**
 * 批量检查/恢复：逐条 await（写入由全局队列保证相邻 ≥1s），可取消，
 * 遇到 401 / 限流 / 无可用凭证就停住后续条目。每条结果都通过 `onProgress` 回调交给界面，
 * 调用方据此立即把已恢复的行从异常列表移除（与批量恢复一致）。
 */
export async function checkTombstones(
  entries: Array<{ repoId: string; name: string }>,
  opts: TombstoneCheckOptions = {},
): Promise<TombstoneCheckSummary> {
  const total = entries.length;
  const results: TombstoneCheckResult[] = [];
  let recovered = 0;
  let stillAbnormal = 0;
  let unknown = 0;
  let cancelled = false;
  let stopped = false;
  let done = 0;

  for (const entry of entries) {
    if (opts.token?.cancelled || opts.signal?.aborted) {
      cancelled = true;
      break;
    }
    const result = await checkTombstone(entry, { signal: opts.signal, credential: opts.credential, owner: opts.owner });
    if (result.cancelled) {
      // 被取消：当前条目的结果丢弃，不再计入汇总，也不回调进度
      cancelled = true;
      break;
    }
    done += 1;
    results.push(result);
    if (result.status === 'recovered') recovered += 1;
    else if (result.status === 'still-abnormal') stillAbnormal += 1;
    else unknown += 1;
    opts.onProgress?.(done, total, result);
    if (result.stopBatch) {
      stopped = done < total;
      break;
    }
  }

  console.log(
    `[github-star-manager] 异常仓库检查结束：恢复并加星 ${recovered}、仍异常 ${stillAbnormal}、` +
      `无法判定 ${unknown}/${total}${cancelled ? '（已取消，后续未检查）' : ''}${stopped ? '（提前停止，后续未检查）' : ''}`
  );
  return { total, recovered, stillAbnormal, unknown, cancelled, stopped, results };
}
