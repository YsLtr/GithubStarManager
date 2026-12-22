import { FORK_META_SVG, STAR_EMPTY_SVG, STAR_FILL_SVG, STAR_META_SVG } from '../constants';
import { getLangColor } from '../langColors';
import { enqueueMutation, type MutationHandle } from '../mutationQueue';
import { pushRestoreNotice } from '../restore';
import { syncCardAfterStarChange } from '../starCheck';
import { setStarState, writeFailureMessage, type StarWriteOutcome } from '../starWrites';
import { markRepoStarred, markRepoUnstarred } from '../storage/pendingDelete';
import { getToken, notifyTokenIssue } from '../tokenConfig';
import { getStorageUserId } from '../storage/tags';
import { pushNotice } from './notifications';
import { setViewStarOverride } from '../viewContext';
import { escapeHtml, formatRelative } from '../utils';
import type { RepoData } from '../types';
import { repoTarget, repoTargetKey } from '../api/repoTarget';


/** 用缓存数据构建卡片（跨页筛选时使用） */
export function buildCardFromCache(repoId: string, data: RepoData): HTMLDivElement {
  const card = document.createElement('div');
  card.className = 'stars-grid-card stars-grid-card-cached';
  card.dataset.repoId = repoId;
  // 墓碑（4.22.0）：仓库已不可访问，整卡灰色但仍参与筛选/编辑。样式见 base.css。
  if (data.tombstone) {
    card.classList.add('stars-grid-card-tombstone');
    card.title = `仓库已无法访问（HTTP ${data.tombstone.status}），已标记为异常 Star`;
  }

  const repoHref = '/' + (data.name || '');
  card.dataset.repoName = '/' + (data.name || '');

  // 拆出 owner/repo 以匹配页面卡片结构：<span class="text-normal">owner / </span>repo
  const nameParts = (data.name || '').split('/');
  const owner = nameParts[0] || '';
  const repo = nameParts[1] || data.name || 'Unknown';

  let cardHTML = '<div class="stars-card-header">';
  cardHTML += `<h3><a href="${repoHref}"><span class="text-normal">${escapeHtml(owner)} / </span>${escapeHtml(repo)}</a></h3>`;
  cardHTML += '</div>';

  if (data.desc) {
    cardHTML += `<p class="stars-card-desc">${escapeHtml(data.desc)}</p>`;
  } else {
    cardHTML += '<p class="stars-card-desc" style="opacity:0.5;font-style:italic;">No description</p>';
  }

  // 标签容器
  cardHTML += `<div class="stars-card-tags" data-repo-id="${repoId}"></div>`;

  // 元信息
  cardHTML += '<div class="stars-card-meta">';

  let mainParts = '';

  // 语言（匹配页面卡片结构：<span class="ml-0 mr-3"> + <span itemprop="programmingLanguage">）
  if (data.lang) {
    const colorStyle = `background-color: ${getLangColor(data.lang)}`; // 4.3.0：全局 Linguist 映射（未命中灰、获取落地后原地重涂）
    mainParts += `<span class="ml-0 mr-3">` +
      `<span class="repo-language-color" data-gsm-lang="${encodeURIComponent(data.lang)}" style="${colorStyle}"></span> ` +
      `<span itemprop="programmingLanguage">${escapeHtml(data.lang)}</span></span>`;
  }

  // Star 数
  if (data.stars !== undefined) {
    const starsFormatted = Number(data.stars).toLocaleString();
    mainParts += `<a class="Link--muted mr-3" href="/${data.name}/stargazers">${STAR_META_SVG} ${starsFormatted}</a>`;
  }

  // Fork 数
  if (data.forks !== undefined && data.forks > 0) {
    const forksFormatted = Number(data.forks).toLocaleString();
    mainParts += `<a class="Link--muted mr-3" href="/${data.name}/forks">${FORK_META_SVG} ${forksFormatted}</a>`;
  }

  if (mainParts) cardHTML += `<span class="stars-meta-main">${mainParts}</span>`;
  // 4.8.0：updated（缓存的相对时间文本）字段已删——展示文本一律从 updatedAt 现算，
  // 老数据在等待全量回补期间可能暂无 updatedAt，此时不显示（与旧版缺 updated 的表现一致）
  const updatedText = data.updatedAt ? 'Updated ' + formatRelative(data.updatedAt) : '';
  if (updatedText) cardHTML += `<span class="stars-meta-updated">${escapeHtml(updatedText)}</span>`;

  cardHTML += '</div>';

  cardHTML += `<div class="stars-card-notes" data-repo-id="${repoId}"></div>`;

  card.innerHTML = cardHTML;
  return card;
}

/** 只改按钮外观（不含任何存储/网络副作用）——创建、乐观翻转、回滚、外部同步共用这一处 */
export function setStarButtonVisual(btn: HTMLButtonElement, isStarred: boolean): void {
  btn.classList.toggle('starred', isStarred);
  btn.classList.toggle('unstarred', !isStarred);
  btn.innerHTML = isStarred ? STAR_FILL_SVG : STAR_EMPTY_SVG;
  btn.title = isStarred ? 'Unstar' : 'Star';
}

/** 创建星星按钮（仅按钮本身，不含事件） */
function createStarButtonElement(isStarred: boolean): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.className = 'stars-star-btn';
  btn.type = 'button';
  setStarButtonVisual(btn, isStarred);
  return btn;
}




/**
 * 为缓存卡片创建星星按钮（4.9.0 重写）。
 *
 * 一次点击的完整语义（ADR 0003 / 0006）：
 * 1. **乐观翻转**：立刻改按钮外观，不等网络；
 * 2. **入全局串行队列**（间隔 ≥1s）——卡片按钮与恢复共用同一个队列；
 * 3. **排队中再次点击 = 撤销排队**（请求不会发出，外观回滚）；执行中点击忽略；
 * 4. 写通道由 `setStarState` 静默分派（REST 或浏览器会话），调用方不感知；
 * 5. 成功 → 落本地权威数据（标签/备注随宽限期备份进出）+ 刷新卡片；
 *    取消 star 还额外推一条带「撤销」按钮的通知；
 * 6. 失败 → 回滚外观 + 结果导向的通知（不暴露通道细节；401 照旧上报配置面板）。
 */
export function createStarButtonForCached(card: HTMLElement, data: RepoData, isStarred?: boolean): void {
  const repoId = card.dataset.repoId || '';
  const requestTarget = repoTarget(repoId, data.name);
  if (!repoTargetKey(requestTarget)) return;
  const fullName = data.name || repoId;
  // `isStarred` 显式给出时以它为准：他人页卡片的状态来自**本人缓存成员关系**（`data.unstarredAt`
  // 是「本方自己的表」的语义，投影条目根本没有这个字段 ⇒ 不显式传就会全判成已加星）
  const btn = createStarButtonElement(isStarred ?? !data.unstarredAt);

  /** 本卡片当前在途的一次操作（null = 空闲）；用于「排队中再点撤销」与「执行中忽略」 */
  let inflight: { handle: MutationHandle<StarWriteOutcome>; target: boolean } | null = null;

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();

    // 排队中再点 = 撤销排队（ADR 0003：用户改主意时不必等它发出）
    if (inflight && inflight.handle.isQueued()) {
      const target = inflight.target;
      inflight.handle.cancelQueued();
      inflight = null;
      setStarButtonVisual(btn, !target); // 回滚乐观翻转
      pushNotice(`已取消排队：${fullName}`, 'info');
      return;
    }
    if (inflight) return; // 已在执行：不支持中途撤销（请求已发出）

    const target = !btn.classList.contains('starred');
    // 4.27.0：操作级捕获凭据与归属。排队/网络期间换 token 也仍用发起时的账号完成（R13）。
    const credential = getToken();
    const owner = getStorageUserId();
    setStarButtonVisual(btn, target); // 乐观翻转

    // 墓碑（4.22.0）：仓库已不可访问，写请求只会 404。取消 star 是纯本地动作 ——
    // 与普通 unstar 一样把元数据/标签/备注搬进 24h 宽限期（markRepoUnstarred 会剔除墓碑标记）。
    if (!target && data.tombstone) {
      if (!markRepoUnstarred(repoId, data, owner)) {
        // 纯本地动作失败：远端没变、本地也还在 star 状态 → 把乐观外观翻回去，避免下一次点击变成反向写远端。
        setStarButtonVisual(btn, !target);
        window.alert('取消 star 的本地保存未完成；请刷新后再试（下一次同步/打开会重新收敛）。');
        return;
      }
      if (owner === getStorageUserId()) {
        setViewStarOverride(repoId, false);
        syncCardAfterStarChange(repoId, false);
        pushRestoreNotice(repoId, fullName, 'manual', { token: credential, owner });
      }
      return;
    }

    const handle = enqueueMutation<StarWriteOutcome>({
      key: repoTargetKey(requestTarget),
      label: fullName,
      run: () => setStarState(credential, requestTarget, target),
    });
    if (!handle) {
      setStarButtonVisual(btn, !target);
      pushNotice('该仓库已有操作，请稍候。', 'info');
      return;
    }
    inflight = { handle, target };

    void handle.done.then((outcome) => {
      // 身份校验（必须）：用户可能已「取消排队 → 重新点击」开了新一次操作。
      // 若这里无条件清空/回滚，会把**新操作**的护栏与外观一起搞坏
      // （后果：同一仓库被重复入队并真的发两条写请求，违反 ADR 0003）。
      const isCurrent = inflight !== null && inflight.handle === handle;
      if (isCurrent) inflight = null;
      if (outcome === null) {
        // 排队期被撤销：请求从未发出，回滚外观即可（仅当仍是本操作在管这张卡）
        if (isCurrent) setStarButtonVisual(btn, !target);
        return;
      }
      if (!outcome.ok) {
        if (isCurrent) setStarButtonVisual(btn, !target);
        const message = writeFailureMessage(outcome.reason, outcome.status);
        console.warn(`[github-star-manager] 星标写入失败：${fullName}｜${outcome.reason}｜${outcome.detail || ''}`);
        // ADR 0003「失败分支：一律只 alert 一行文字」——失败通知不能自行消失
        if (isCurrent) window.alert(`${target ? '加星' : '取消 star'}失败：${message}`);
        if (outcome.reason === 'unauthorized') notifyTokenIssue('401 Bad credentials：Token 已失效或被撤销');
        return;
      }
      // 成功：先落本地权威数据（宽限期备份进出），再刷新卡片
      data.name = outcome.target.fullName;
      requestTarget.fullName = outcome.target.fullName;
      // 4.27.0：存储目标用远端解析出的数字 ID（即使卡片来自名称键回退/他人页投影）。
      // 卡片 DOM/视图覆盖仍用卡片自己的 repoId；旧的名称键 cache/pending 由 markRepo* 合并清掉。
      const storageId = outcome.target.repoId || repoId;
      if (storageId) {
        // 本地提交会返回是否成功；远端已改而本地没写成时不能静默（数据仍安全，
        // 但必须提醒用户并由下一次同步收敛）。unstar 时把卡片数据一并交出去：他人页上新 star 过
        // （只在内存覆盖里）的仓库不在整表缓存，少了这份数据就没东西可备份。
        const localOk = target
          ? markRepoStarred(storageId, outcome.target.fullName, repoId !== storageId ? repoId : undefined, owner)
          : markRepoUnstarred(storageId, data, owner, repoId !== storageId ? [repoId] : []);
        if (!localOk) {
          window.alert(
            `${target ? '加星' : '取消 star'}已在远端生效，但本地保存未完成；` +
              '下次同步/重新打开页面时会自动收敛，未完成的部分不会丢。'
          );
          return;
        }
      }
      // 归属已切换时不拿当前账号的数据去重画旧卡片（数据已写回发起账号的键；下次进页/同步对齐）。
      if (owner === getStorageUserId()) {
        if (repoId) {
          // 他人页：把本次写入的结果记进视图内存，供后续重渲染沿用（非他人页是 no-op）
          setViewStarOverride(repoId, target);
        }
        syncCardAfterStarChange(repoId, target);
        if (!target) pushRestoreNotice(storageId, outcome.target.fullName, 'manual', { token: credential, owner });
      }
    });
  });

  const header = card.querySelector('.stars-card-header');
  if (header) header.appendChild(btn);
}
