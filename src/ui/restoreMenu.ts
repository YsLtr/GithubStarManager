// TM 菜单「恢复已取消的 star」窗口（4.9.0，ADR 0003 / 0006 决策 D23）。
//
// 形态（用户裁定）：**可勾选列表 + 一键「恢复选中」**，并且**每行之后一个 star 按钮**
// 可直接单条恢复；两种入口都走同一个全局串行队列（相邻请求 ≥1s）。
//
// 其他定案：
// - 执行前 `confirm` 显示**条数与预估耗时**（串行 ≥1s/条）；
// - 执行中逐条显示进度（`3/15 · owner/repo`），**可取消**（只停后续，已发出的不回滚）；
// - **不自动重试**；
// - 只列**仍在 24h 宽限期内**的条目（超期即删除标签/备注，不留墓碑行）；
// - 每条显示**剩余时长**（列表按剩余时间升序，最该先处理的在前）。
// - 异常的 Star（墓碑）除了删除，还可通过 API 手动**检查**是否恢复可达（4.26.0 / D41）：
//   可达 ⇒ 通过全局变异队列**重新加星**，成功后才清墓碑并移出异常列表（恢复为正常卡）；
//   404/410/451 或写入失败保持异常；网络/401/403/429/5xx 无法判定、不改本地数据。
//   批量可勾选多条，与删除共用勾选集。
// - 每行的仓库名是**直链**（issue #6）：`owner/repo` ⇒ 新标签页打开仓库页，供二次确定。
//   必开新标签页 —— 同页跳转会把整个窗口（以及正在跑的批量恢复）一起带走；
//   解析不出 `owner/repo`（旧条目只剩数字 repoId）时退回纯文本，不造必然 404 的链接。
//   **只有高亮文字可点**：外层 span 吃满剩余宽度（保持行对齐），`<a>` 自己不当 flex 项，
//   否则链接盒子随 flex 撑开，名字右侧的空白也变成可点区域（用户反馈）。
//
// 样式全内联（同 exportImportMenu：TM 菜单可在任意 github.com 页面打开，不能依赖只有
// Stars 视图才注入的样式表）。**颜色/投影一律在打开时从页面现场解析**（`ui/theme.ts`）：
// GitHub 已删掉 `--color-*` 一代变量，写旧名就会在暗色主题下命中浅色兜底（issue #1）。
// 失败只报结果，不暴露写通道实现（ADR 0006）。

import { gmRegisterMenuCommand } from '../gm';
import { getToken } from '../tokenConfig';
import { getStorageUserId } from '../storage/tags';
import { applyFilters } from '../filters';
import { estimateBatchSeconds, restoreMany, restoreOne, type RestoreOutcome } from '../restore';
import { formatRemaining, listRestorable, type RestorableEntry } from '../storage/pendingDelete';
import { listTombstones, removeTombstones, type TombstoneEntry } from '../storage/tombstone';
import { checkTombstone, checkTombstones } from '../tombstoneCheck';
import { pushNotice } from './notifications';
import { borderCss, resolveUiTheme } from './theme';

let keyHandler: ((e: KeyboardEvent) => void) | null = null;
/** 当前打开的恢复窗口里，取消所有进行中的「检查」（关闭窗口时调用） */
let activeCheckCancel: (() => void) | null = null;
/** 4.27.0（R8）：恢复批次提升到模块级。批次在跑时用 TM 菜单重开窗口不能绕过“禁止关闭”并再起一批。 */
let restoreBatchRunning = false;
let restoreBatchAbort: AbortController | null = null;

function closeDialog(): void {
  if (keyHandler) {
    window.removeEventListener('keydown', keyHandler);
    keyHandler = null;
  }
  document.querySelector('.gsm-restore-overlay')?.remove();
  const cancel = activeCheckCancel;
  activeCheckCancel = null;
  cancel?.();
}

/**
 * 仓库名 → 仓库页地址。只接受 `owner/repo` 两段（且不含空白）；否则返回 null，
 * 调用方渲染成纯文本 —— 例如极早期条目 name 缺失、只剩数字 repoId 时，不能猜地址。
 */
function repoSiteUrl(name: string): string | null {
  const parts = name.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1] || /\s/.test(name)) return null;
  return `https://github.com/${parts.map(encodeURIComponent).join('/')}`;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  style: Partial<CSSStyleDeclaration>,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  Object.assign(node.style, style);
  if (text !== undefined) node.textContent = text;
  return node;
}

function openRestoreDialog(): void {
  if (restoreBatchRunning) {
    window.alert('恢复批次仍在执行，请等待完成；要中止剩余条目请刷新页面。');
    return;
  }
  closeDialog();
  // 4.27.0（R13）：打开窗口时捕获窗口所属的凭据与归属；之后换 token 也把恢复/检查写回发起账号。
  const windowToken = getToken();
  const windowOwner = getStorageUserId();

  // 主题现场解析（每次打开一次）：用户可能在两次打开之间切了 light / dark
  const theme = resolveUiTheme();

  const overlay = el('div', {
    position: 'fixed',
    inset: '0',
    zIndex: '9999',
    background: theme.backdrop,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  });
  overlay.className = 'gsm-restore-overlay';

  const box = el('div', {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    width: 'min(560px, 92vw)',
    maxHeight: 'min(640px, 86vh)',
    padding: '20px 22px',
    background: theme.canvas,
    border: borderCss('1px', theme.border),
    borderRadius: theme.radiusLarge,
    boxShadow: theme.floatingShadow,
    fontFamily: 'inherit',
    color: theme.fg,
  });
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', '取消 / 异常的 Star 仓库');

  const title = el('div', { fontSize: '18px', fontWeight: '600' }, '♻️ 取消 / 异常的 Star 仓库');
  const hint = el(
    'div',
    { fontSize: '13px', color: theme.fgMuted },
    '取消 star 的仓库：标签与备注保留 24 小时，期间可恢复。异常仓库：同步确认已无法访问（404/410/451），卡片显示为灰色，仍可筛选与编辑。可勾选异常仓库后点「检查选中」通过 API 复查：恢复可达的仓库会重新加星、移出异常列表并恢复正常卡片；仍不可达或无法恢复的保持原样。点击仓库名可在新标签页打开仓库核对。',
  );

  const status = el('div', { fontSize: '13px', color: theme.fgMuted, minHeight: '18px' });

  const listStyle: Partial<CSSStyleDeclaration> = {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
    overflowY: 'auto',
    border: borderCss('1px', theme.border),
    borderRadius: theme.radiusMedium,
    padding: '8px',
    minHeight: '80px',
  };
  const actionRowStyle: Partial<CSSStyleDeclaration> = {
    display: 'flex',
    gap: '8px',
    alignItems: 'center',
    flexWrap: 'wrap',
  };

  const btnPrimary: Partial<CSSStyleDeclaration> = {
    cursor: 'pointer',
    fontSize: '14px',
    padding: '6px 14px',
    borderRadius: theme.radiusMedium,
    border: borderCss('1px', theme.btnPrimaryBorder),
    background: theme.btnPrimaryBg,
    color: theme.btnPrimaryFg,
  };
  const btnPlain: Partial<CSSStyleDeclaration> = {
    cursor: 'pointer',
    fontSize: '14px',
    padding: '6px 14px',
    borderRadius: theme.radiusMedium,
    border: borderCss('1px', theme.btnBorder),
    background: theme.btnBg,
    color: theme.btnFg,
  };
  const btnDanger: Partial<CSSStyleDeclaration> = {
    cursor: 'pointer',
    fontSize: '14px',
    padding: '6px 14px',
    borderRadius: theme.radiusMedium,
    border: borderCss('1px', theme.btnDangerBorder),
    background: theme.btnDangerBg,
    color: theme.btnDangerFg,
  };

  /** 当前窗口内还活着的行（repoId → 行状态） */
  const rows = new Map<string, { entry: RestorableEntry; box: HTMLElement }>();
  /** 异常分区当前还活着的行（repoId → 行状态与节点） */
  const abnormalRows = new Map<string, { entry: TombstoneEntry; box: HTMLElement }>();

  let running = false;
  const cancelToken = { cancelled: false };
  /** 批量检查的取消控制器（非 null = 检查批次正在运行，此时允许关闭窗口） */
  let batchAbort: AbortController | null = null;
  const activeCheckAborts = new Set<AbortController>();
  /** 单行检查的“行级忙”集合：检查在途时禁止删除同一行（R9），直到检查结算（含取消/关窗）。 */
  const activeRowChecks = new Set<string>();
  activeCheckCancel = () => {
    for (const controller of activeCheckAborts) controller.abort();
  };

  /**
   * 两个分区**共用同一套骨架**（用户裁定，不允许两套平行实现）：标题 + 列表 + 一行
   * 「全选 / 全不选 / 批量动作」+ 空态行 + 勾选集。差异只剩：标题、批量动作语义
   * （异常分区另有可选的 `alt` 第二动作「检查选中」）、额外按钮（取消执行 / 取消检查）。
   * **行视图不共用** —— 两侧字段本就不同
   * （剩余时长 vs HTTP 状态），抹平它没有收益。
   */
  interface Section {
    titleEl: HTMLElement;
    list: HTMLElement;
    actions: HTMLElement;
    checked: Set<string>;
    emptyText: string;
    /** 分区里还活着的 repoId（「全选」与批量动作的取值域） */
    live: () => string[];
    btnAll: HTMLButtonElement;
    btnNone: HTMLButtonElement;
    btnRun: HTMLButtonElement;
    /** 可选的第二个批量动作（与批量按钮并立、共用勾选集） */
    btnAlt?: HTMLButtonElement;
    refresh: () => void;
  }
  const sections: Section[] = [];

  function syncEmpty(s: Section, isEmpty: boolean): void {
    const existing = s.list.querySelector('.gsm-restore-empty');
    if (!isEmpty) {
      existing?.remove();
      return;
    }
    if (existing) return;
    const empty = el('div', { fontSize: '13px', color: theme.fgMuted, padding: '8px' }, s.emptyText);
    empty.className = 'gsm-restore-empty';
    s.list.appendChild(empty);
  }

  function makeSection(o: {
    title: string;
    emptyText: string;
    /** 无选中时的批量按钮文字 */
    runLabel: string;
    /** 有选中时的批量按钮文字 */
    runLabelWithCount: (n: number) => string;
    /** 批量按钮的样式：恢复=主按钮，删除=危险（红色） */
    variant?: 'primary' | 'danger';
    run: (ids: string[]) => void;
    /** 与主批量按钮并立的第二个动作（异常分区的「检查选中」） */
    alt?: {
      /** 无选中时的按钮文字 */
      label: string;
      /** 有选中时的按钮文字 */
      labelWithCount: (n: number) => string;
      run: (ids: string[]) => void;
    };
    live: () => string[];
    extra?: HTMLButtonElement[];
  }): Section {
    const titleEl = el(
      'div',
      { fontSize: '13px', fontWeight: '600', color: theme.fg, marginTop: '2px' },
      o.title,
    );
    const list = el('div', listStyle);
    const actions = el('div', actionRowStyle);
    const checked = new Set<string>();
    const btnAll = el('button', btnPlain, '全选') as HTMLButtonElement;
    const btnNone = el('button', btnPlain, '全不选') as HTMLButtonElement;
    const runStyle = o.variant === 'primary' ? btnPrimary : o.variant === 'danger' ? btnDanger : btnPlain;
    const btnRun = el('button', runStyle, o.runLabel) as HTMLButtonElement;
    const btnAlt = o.alt ? (el('button', btnPlain, o.alt.label) as HTMLButtonElement) : undefined;
    btnAll.type = 'button';
    btnNone.type = 'button';
    btnRun.type = 'button';
    if (btnAlt) btnAlt.type = 'button';

    const setAll = (on: boolean): void => {
      if (running) return;
      checked.clear();
      if (on) for (const id of o.live()) checked.add(id);
      for (const cb of list.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) cb.checked = on;
      refreshButtons();
    };
    btnAll.addEventListener('click', () => setAll(true));
    btnNone.addEventListener('click', () => setAll(false));
    btnRun.addEventListener('click', () => {
      if (running) return;
      const live = o.live();
      const ids = [...checked].filter((id) => live.includes(id));
      if (ids.length > 0) o.run(ids);
    });
    btnAlt?.addEventListener('click', () => {
      if (running) return;
      const live = o.live();
      const ids = [...checked].filter((id) => live.includes(id));
      if (ids.length > 0) o.alt?.run(ids);
    });

    const refresh = (): void => {
      const n = checked.size;
      btnRun.textContent = n > 0 ? o.runLabelWithCount(n) : o.runLabel;
      btnRun.disabled = running || n === 0;
      if (btnAlt && o.alt) {
        btnAlt.textContent = n > 0 ? o.alt.labelWithCount(n) : o.alt.label;
        btnAlt.disabled = running || n === 0;
      }
      // 「全选 / 全不选」始终可见（用户裁定）：空分区下方也保留按钮位置，
      // 不做 hide —— 按钮忽隐忽现比一直可见更让人怀疑是不是坏了。
      for (const b of [btnAll, btnNone]) b.disabled = running;
      for (const b of [btnAll, btnNone, btnRun, ...(btnAlt ? [btnAlt] : [])]) {
        b.style.opacity = b.disabled ? '0.6' : '';
      }
    };

    actions.append(btnAll, btnNone, ...(btnAlt ? [btnAlt] : []), btnRun, ...(o.extra || []));
    const section: Section = {
      titleEl, list, actions, checked, emptyText: o.emptyText,
      live: o.live, btnAll, btnNone, btnRun, ...(btnAlt ? { btnAlt } : {}), refresh,
    };
    sections.push(section);
    return section;
  }

  const btnStop = el('button', btnPlain, '取消执行') as HTMLButtonElement;
  btnStop.type = 'button';
  btnStop.hidden = true;
  const btnCheckStop = el('button', btnPlain, '取消检查') as HTMLButtonElement;
  btnCheckStop.type = 'button';
  btnCheckStop.hidden = true;

  const btnClose = el('button', btnPlain, '关闭') as HTMLButtonElement;
  btnClose.type = 'button';

  const close = el('button', {
    position: 'absolute',
    top: '10px',
    right: '12px',
    border: 'none',
    background: 'transparent',
    cursor: 'pointer',
    fontSize: '20px',
    lineHeight: '1',
    color: theme.fgMuted,
  }, '×');
  (close as HTMLButtonElement).type = 'button';
  (close as HTMLButtonElement).setAttribute('aria-label', '关闭');
  // 执行中禁用关闭：否则窗口一关，「取消执行」按钮就跟着没了，而后续条目仍在发（ADR 0003）
  close.addEventListener('click', () => {
    requestClose();
  });

  const restorable = makeSection({
    title: '已取消的 Star（24 小时内可恢复）',
    emptyText: '当前没有可恢复的条目。',
    runLabel: '恢复选中',
    runLabelWithCount: (n) => `恢复选中（${n}）`,
    variant: 'primary',
    run: (ids) => runRestore(ids),
    live: () => [...rows.keys()],
    extra: [btnStop],
  });
  const abnormal = makeSection({
    title: '异常的 Star（仓库已无法访问）',
    emptyText: '当前没有异常仓库。',
    runLabel: '删除选中',
    runLabelWithCount: (n) => `删除选中（${n}）`,
    variant: 'danger',
    run: (ids) => runDelete(ids),
    alt: {
      label: '检查选中',
      labelWithCount: (n) => `检查选中（${n}）`,
      run: (ids) => runCheck(ids),
    },
    live: () => [...abnormalRows.keys()],
    extra: [btnCheckStop],
  });

  const list = restorable.list;
  const abnormalList = abnormal.list;
  const checked = restorable.checked;
  const abnormalChecked = abnormal.checked;

  function refreshButtons(): void {
    for (const s of sections) s.refresh();
    // 恢复批次执行中仍禁用关闭（取消按钮会跟着窗口消失）；检查批次允许关闭，
    // 关闭 = 取消并直接关窗（不显示结果）。
    btnClose.disabled = running && !batchAbort;
  }

  function removeRow(repoId: string): void {
    rows.get(repoId)?.box.remove();
    rows.delete(repoId);
    checked.delete(repoId);
    syncEmpty(restorable, rows.size === 0);
    refreshButtons();
  }

  /**
   * 行内的仓库名。`owner/repo` 可解析 ⇒ `<a target=_blank>` 直链（issue #6，供二次确定）；
   * 不可解析 ⇒ 纯文本。两个分区共用这一份，别各写一份 span/a。
   * 链接色走 `theme.accentFg`（D35：不许写颜色字面量；空串时保持继承）。
   *
   * 可点击范围只覆盖文字：**外层 `<span>` 才是 flex 项**（`flex: 1 1 auto` 吃满剩余宽度，
   * 保持「元信息/剩余时长/按钮」靠右），`<a>` 放在里面按普通内联元素排 ——
   * 给 `<a>` 直接加 `flex: 1` 会让它的盒子撑满整段空白，点名字右边也会跳转（用户反馈的缺陷）。
   */
  function repoNameEl(name: string): HTMLElement {
    const base: Partial<CSSStyleDeclaration> = {
      flex: '1 1 auto',
      fontSize: '14px',
      wordBreak: 'break-all',
    };
    const url = repoSiteUrl(name);
    if (!url) return el('span', base, name);
    const holder = el('span', base);
    const link = el('a', {
      color: theme.accentFg,
      textDecoration: 'underline',
      textUnderlineOffset: '2px',
    }, name);
    link.href = url;
    // 必须新标签页：同页跳转会把恢复窗口连同正在跑的批量恢复一起带走
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = '在新标签页打开仓库';
    holder.appendChild(link);
    return holder;
  }

  function bindRow(entry: RestorableEntry): void {
    const row = el('div', {
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      padding: '6px 8px',
      borderRadius: theme.radiusMedium,
      // `transparent` 是**几何占位**（与列表容器的 1px 描边对齐，不额外吃内边距），不是主题色。
      // D35 只禁颜色字面量；CSS 关键字的 transparent 表达「没有颜色」。这里没有任何状态会改它
      // （行不响应 hover，勾选态只体现在 checkbox 上）—— 别再照抄成「hover 用」。
      border: '1px solid transparent',
    });

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    // 原生 checkbox 的选中色由主题 token 决定：暗色主题下默认的亮蓝白勾会与深底打架
    cb.style.accentColor = theme.checked;
    cb.addEventListener('change', () => {
      if (cb.checked) checked.add(entry.repoId);
      else checked.delete(entry.repoId);
      refreshButtons();
    });

    const name = repoNameEl(entry.name);

    const marks: string[] = [];
    if (entry.tags.length > 0) marks.push(`${entry.tags.length} 个标签`);
    if (entry.hasNote) marks.push('备注');
    const extra = el(
      'span',
      { flex: '0 0 auto', fontSize: '12px', color: theme.fgMuted },
      marks.join(' · '),
    );

    const remain = el(
      'span',
      { flex: '0 0 auto', fontSize: '12px', color: theme.fgMuted, minWidth: '56px', textAlign: 'right' },
      entry.expired ? '已到期' : `剩 ${formatRemaining(entry.remainingMs)}`,
    );

    // 每行一个 star 按钮：单条直点，不必先勾选
    const one = el('button', {
      ...btnPlain,
      fontSize: '13px',
      padding: '3px 10px',
      flex: '0 0 auto',
    }, '☆ 恢复');
    (one as HTMLButtonElement).type = 'button';
    one.addEventListener('click', () => {
      if (running) return;
      (one as HTMLButtonElement).disabled = true;
      status.textContent = `正在恢复 ${entry.name}…`;
      void restoreOne({ repoId: entry.repoId, name: entry.name }, { credential: windowToken, owner: windowOwner }).then((r) => {
        if (r.ok) {
          if (overlay.isConnected) {
            status.textContent = `✓ ${entry.name} 已恢复`;
            removeRow(entry.repoId);
          }
        } else if (overlay.isConnected) {
          status.textContent = `✗ ${entry.name}：${r.message || '恢复失败'}`;
          (one as HTMLButtonElement).disabled = false;
          // ADR 0003：失败一律 alert 一行文字（不隐藏按钮、不代替用户判断状态）
          window.alert(`恢复失败：${entry.name} —— ${r.message || '未知原因'}`);
        } else {
          console.warn(`[github-star-manager] 单条恢复失败（窗口已关闭）：${entry.name} —— ${r.message || '未知原因'}`);
        }
      }).catch((err: unknown) => {
        console.warn('[github-star-manager] 单条恢复异常：', err);
        if (overlay.isConnected) {
          status.textContent = `✗ ${entry.name}：${err instanceof Error ? err.message : String(err)}`;
          (one as HTMLButtonElement).disabled = false;
        }
      });
    });

    row.append(cb, name, extra, remain, one);
    rows.set(entry.repoId, { entry, box: row });
    list.appendChild(row);
  }

  function removeAbnormalRow(repoId: string): void {
    abnormalRows.get(repoId)?.box.remove();
    abnormalRows.delete(repoId);
    abnormalChecked.delete(repoId);
    syncEmpty(abnormal, abnormalRows.size === 0);
    refreshButtons();
  }

  /** 异常分区的一行：可勾选（批量检查 / 批量删除用）＋单行检查 / 单行删除。 */
  function bindAbnormalRow(entry: TombstoneEntry): void {
    const row = el('div', {
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      padding: '6px 8px',
      borderRadius: theme.radiusMedium,
      border: '1px solid transparent',
    });

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.style.accentColor = theme.checked;
    cb.addEventListener('change', () => {
      if (cb.checked) abnormalChecked.add(entry.repoId);
      else abnormalChecked.delete(entry.repoId);
      refreshButtons();
    });

    const name = repoNameEl(entry.name);

    const marks: string[] = [];
    if (entry.tags.length > 0) marks.push(`${entry.tags.length} 个标签`);
    if (entry.hasNote) marks.push('备注');
    marks.push(`HTTP ${entry.status}`);
    const extra = el(
      'span',
      { flex: '0 0 auto', fontSize: '12px', color: theme.fgMuted },
      marks.join(' · '),
    );

    const del = el('button', {
      ...btnPlain,
      fontSize: '13px',
      padding: '3px 10px',
      flex: '0 0 auto',
    }, '删除');
    (del as HTMLButtonElement).type = 'button';
    del.addEventListener('click', () => {
      if (running) return;
      if (activeRowChecks.has(entry.repoId)) {
        window.alert('该仓库正在检查中，请等检查结束后再删除。');
        return;
      }
      if (!window.confirm(`删除异常仓库 ${entry.name}？\n其标签与备注也会一并删除，不可撤销。`)) return;
      if (removeTombstones([entry.repoId], windowOwner) > 0) {
        removeAbnormalRow(entry.repoId);
        // 4.27.0：窗口打开时的归属与当前不同 → 不拿当前账号的数据重画旧网格。
        if (windowOwner === getStorageUserId()) applyFilters({ keepPage: true });
      } else if (overlay.isConnected) {
        window.alert('删除失败：本地存储写入未成功，异常条目未改动。请稍后重试。');
      }
    });

    const check = el('button', {
      ...btnPlain,
      fontSize: '13px',
      padding: '3px 10px',
      flex: '0 0 auto',
    }, '检查');
    (check as HTMLButtonElement).type = 'button';
    check.addEventListener('click', () => {
      if (running || activeRowChecks.has(entry.repoId)) return;
      activeRowChecks.add(entry.repoId);
      (check as HTMLButtonElement).disabled = true;
      (del as HTMLButtonElement).disabled = true;
      status.textContent = `正在检查 ${entry.name}…`;
      const abort = new AbortController();
      activeCheckAborts.add(abort);
      void checkTombstone({ repoId: entry.repoId, name: entry.name }, { signal: abort.signal, credential: windowToken, owner: windowOwner })
        .then((r) => {
          if (r.cancelled) {
            if (overlay.isConnected) (check as HTMLButtonElement).disabled = false;
            return;
          }
          if (r.status === 'recovered') {
            if (overlay.isConnected) status.textContent = `✓ ${r.name} 已恢复访问并重新加星，已从异常列表移除`;
            removeAbnormalRow(entry.repoId);
            if (windowOwner === getStorageUserId()) applyFilters({ keepPage: true });
          } else if (overlay.isConnected) {
            status.textContent = `${r.status === 'still-abnormal' ? '✗' : '？'} ${entry.name}：${r.message}`;
            (check as HTMLButtonElement).disabled = false;
            if (r.status === 'unknown') {
              window.alert(`检查失败：${entry.name} —— ${r.message}`);
            }
          }
        })
        .catch((err: unknown) => {
          if (!overlay.isConnected) return;
          status.textContent = `✗ ${entry.name}：${err instanceof Error ? err.message : String(err)}`;
          (check as HTMLButtonElement).disabled = false;
        })
        .finally(() => {
          activeCheckAborts.delete(abort);
          activeRowChecks.delete(entry.repoId);
          if (overlay.isConnected) {
            (check as HTMLButtonElement).disabled = false;
            (del as HTMLButtonElement).disabled = false;
          }
        });
    });

    row.append(cb, name, extra, check, del);
    abnormalRows.set(entry.repoId, { entry, box: row });
    abnormalList.appendChild(row);
  }


  /** 批量删除选中的异常仓库：同步写盘，不需要队列（与恢复不同，这里没有远端请求）。 */
  function runDelete(ids: string[]): void {
    const live = ids.filter((id) => abnormalRows.has(id));
    if (live.length === 0) return;
    if (live.some((id) => activeRowChecks.has(id))) {
      window.alert('选中的仓库中有正在检查的条目，请等检查结束后再删除。');
      return;
    }
    const ok = window.confirm(
      `删除选中的 ${live.length} 个异常 Star 仓库？\n\n` +
        '· 仓库已无法访问，删除后不再出现在网格与恢复窗口；\n' +
        '· 它们的标签与备注也会一并删除；\n' +
        '· 操作不可撤销。\n\n确定删除吗？'
    );
    if (!ok) return;
    const removed = removeTombstones(live, windowOwner);
    if (removed > 0) {
      for (const id of live) removeAbnormalRow(id);
      status.textContent = `已删除 ${removed} 个异常仓库。`;
      if (windowOwner === getStorageUserId()) applyFilters({ keepPage: true });
    } else if (overlay.isConnected) {
      window.alert('删除失败：本地存储写入未成功，异常条目未改动。请稍后重试。');
    }
  }

  /**
   * 批量检查异常仓库：API 复查仓库是否恢复可达；恢复的**重新加星**（全局串行队列，≥1s/条），
   * 加星成功后才移出异常列表。仍不可访问 / 无法恢复的保持原样。
   * 取消立即结束：返回已获取的结果，后续条目不再执行（当前条目若尚未写星也会被撤销）；
   * 遇 401 / 限流 / 无凭证时提前停止后续。
   */
  function runCheck(ids: string[]): void {
    if (activeRowChecks.size > 0) {
      window.alert('有单行检查正在进行，请等它结束后再开始批量检查。');
      return;
    }
    const targets = ids
      .map((id) => abnormalRows.get(id)?.entry)
      .filter((e): e is TombstoneEntry => !!e);
    if (targets.length === 0) return;
    const seconds = estimateBatchSeconds(targets.length);
    const ok = window.confirm(
      `将检查选中的 ${targets.length} 个异常仓库，并把恢复可达的重新加星。\n\n` +
        `· 逐个执行，每次间隔至少 1 秒，预计约 ${seconds} 秒完成；\n` +
        `· 仍不可访问或无法恢复的保持异常；\n` +
        `· 执行中可以点「取消检查」立即结束，只显示已获取的结果（当前尚未发出的操作会被撤销）；\n` +
        `· 点「关闭」等同取消，但不再显示结果。\n\n确定开始吗？`
    );
    if (!ok) return;
    const abort = new AbortController();
    batchAbort = abort;
    activeCheckAborts.add(abort);
    running = true;
    btnCheckStop.hidden = false;
    refreshButtons();
    status.textContent = `0/${targets.length} 开始检查…`;
    const finish = (): void => {
      if (batchAbort === abort) batchAbort = null;
      activeCheckAborts.delete(abort);
      running = false;
      btnCheckStop.hidden = true;
      refreshButtons();
    };
    void checkTombstones(targets, {
      signal: abort.signal,
      credential: windowToken,
      owner: windowOwner,
      onProgress: (done, total, result) => {
        if (result.status === 'recovered') {
          status.textContent = `${done}/${total} ✓ ${result.name} 已恢复访问并重新加星`;
          removeAbnormalRow(result.repoId);
        } else if (result.status === 'still-abnormal') {
          status.textContent = `${done}/${total} · ${result.name} 仍不可访问（HTTP ${result.httpStatus}）`;
        } else {
          status.textContent = `${done}/${total} ？ ${result.name}：${result.message}`;
        }
      },
    }).then((summary) => {
      finish();
      if (summary.recovered > 0 && windowOwner === getStorageUserId()) applyFilters({ keepPage: true });
      // 关闭窗口等同于取消：不显示任何结果（已完成恢复的本地状态照常落盘）
      if (!overlay.isConnected) return;
      const stoppedText = summary.cancelled
        ? '（已取消，部分未检查）'
        : summary.stopped
          ? '（提前停止，部分未检查）'
          : '';
      status.textContent = `检查完成：已恢复并加星 ${summary.recovered} 个，仍异常 ${summary.stillAbnormal} 个，无法判定 ${summary.unknown} 个${stoppedText}`;
      if (summary.unknown > 0) {
        const lines = summary.results
          .filter((r) => r.status === 'unknown')
          .map((r) => `· ${r.name}：${r.message}`)
          .join('\n');
        window.alert(
          `检查完成：已恢复并加星 ${summary.recovered} 个，仍异常 ${summary.stillAbnormal} 个${stoppedText}\n\n无法判定 ${summary.unknown} 个：\n${lines}`
        );
      }
    }).catch((err: unknown) => {
      finish();
      if (!overlay.isConnected) {
        console.warn('[github-star-manager] 异常仓库检查失败（窗口已关闭）：', err);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      status.textContent = `检查失败：${message}`;
      console.warn('[github-star-manager] 异常仓库检查失败：', err);
    });
  }

  /** 关闭窗口：恢复批次执行中仍不允许；检查批次执行中 = 取消并直接关窗（不显示结果）。 */
  function requestClose(): void {
    if (running && !batchAbort) return;
    closeDialog();
  }

  /** 批量恢复：严格串行、可取消、失败不自动重试（ADR 0003）。 */
  function runRestore(ids: string[]): void {
    if (restoreBatchRunning) return;
    const targets = ids
      .map((id) => rows.get(id)?.entry)
      .filter((e): e is RestorableEntry => !!e);
    if (targets.length === 0) return;
    const seconds = estimateBatchSeconds(targets.length);
    const ok = window.confirm(
      `将恢复 ${targets.length} 个仓库的 star。\n\n` +
        `· 逐个执行，每次间隔至少 1 秒，预计约 ${seconds} 秒完成；\n` +
        `· 执行中可以点「取消执行」停住后续；当前尚未发出的排队条目也会撤销（已经发出的请求不会回滚）；\n` +
        `· 失败不会自动重试。\n\n确定开始吗？`
    );
    if (!ok) return;

    running = true;
    restoreBatchRunning = true;
    const abort = new AbortController();
    restoreBatchAbort = abort;
    cancelToken.cancelled = false;
    btnStop.hidden = false;
    refreshButtons();
    status.textContent = `0/${targets.length} 开始…`;

    void restoreMany(targets, {
      token: cancelToken,
      signal: abort.signal,
      credential: windowToken,
      owner: windowOwner,
      onProgress: (done, total, result: RestoreOutcome) => {
        status.textContent = `${done}/${total} ${result.ok ? '✓' : '✗'} ${result.name}${
          result.ok ? '' : `：${result.message || '失败'}`
        }`;
        if (result.ok) removeRow(result.repoId);
      },
    }).then((summary) => {
      if (!overlay.isConnected) return;
      const failedText = summary.failed.length > 0 ? `，失败 ${summary.failed.length} 个` : '';
      const cancelText = summary.cancelled ? '（已停止，部分未执行）' : '';
      status.textContent = `完成：成功 ${summary.succeeded}/${summary.total}${failedText}${cancelText}`;
      if (summary.failed.length > 0) {
        // 批量汇总也走 alert（ADR 0003 失败分支）：逐条列失败原因，3s 通知承载不了这个信息量
        const lines = summary.failed.map((f) => `· ${f.name}：${f.message || '失败'}`).join('\n');
        window.alert(`恢复完成：成功 ${summary.succeeded}/${summary.total}${cancelText}\n\n失败 ${summary.failed.length} 个：\n${lines}`);
      } else if (overlay.isConnected) {
        pushNotice(`恢复完成：成功 ${summary.succeeded}/${summary.total}${cancelText}`, 'success');
      }
    }).catch((err: unknown) => {
      console.warn('[github-star-manager] 批量恢复异常：', err);
      if (overlay.isConnected) {
        status.textContent = `恢复失败：${err instanceof Error ? err.message : String(err)}`;
      }
    }).finally(() => {
      if (restoreBatchAbort === abort) restoreBatchAbort = null;
      restoreBatchRunning = false;
      running = false;
      btnStop.hidden = true;
      if (overlay.isConnected) refreshButtons();
    });
  }

  (btnClose as HTMLButtonElement).addEventListener('click', () => requestClose());
  (btnStop as HTMLButtonElement).addEventListener('click', () => {
    cancelToken.cancelled = true;
    restoreBatchAbort?.abort();
    status.textContent = '正在停止…（已发出的请求不会回滚）';
  });
  (btnCheckStop as HTMLButtonElement).addEventListener('click', () => {
    if (!batchAbort) return;
    batchAbort.abort();
    status.textContent = '已取消，正在返回已获取的结果…';
  });
  const closeRow = el('div', actionRowStyle);
  closeRow.append(btnClose);
  box.append(
    title, hint,
    restorable.titleEl, restorable.list, restorable.actions,
    abnormal.titleEl, abnormal.list, abnormal.actions,
    status, closeRow, close,
  );
  overlay.appendChild(box);

  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) requestClose();
  });

  document.body.appendChild(overlay);

  keyHandler = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') requestClose();
  };
  window.addEventListener('keydown', keyHandler);

  // 填充列表
  for (const e of listRestorable(Date.now(), windowOwner)) bindRow(e);
  for (const e of listTombstones(windowOwner)) bindAbnormalRow(e);
  syncEmpty(restorable, rows.size === 0);
  syncEmpty(abnormal, abnormalRows.size === 0);
  refreshButtons();
}

/** TM 菜单注册（任意 github.com 页面可用） */
export function registerRestoreMenu(): void {
  gmRegisterMenuCommand('♻️ 取消/异常的 Star 仓库', () => {
    openRestoreDialog();
  });
}
