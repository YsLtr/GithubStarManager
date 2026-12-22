// GM API 兼容层。
//
// 起因(2026-09-22 真机复现):@run-at document-start 时,vite-plugin-monkey 对
// `$` 导入的 GM_* 会在 bundle 顶部做一次性 typeof 捕获,而部分 Tampermonkey
// 环境此时 GM_* 尚未就绪,捕获结果被永久固化为 undefined,DOMContentLoaded
// 后调用即 "TypeError: GM_addStyle is not a function"（GM_addStyle 后来整条撤掉，
// 样式改由 gmAddStyle 用原生 DOM 插入 —— 它不需要任何 @grant，见本文件末尾）。
//
// 这里改为**调用时**判定:GM 可用就用 GM(与历史数据同一存储位置),不可用就
// 退到 localStorage 并双写;GM 恢复可用时,读取发现 GM 为默认值而 localStorage
// 有数据,会自动把数据迁移回 GM。任何"GM 晚到/永不到"的环境都能正常工作。

// 模块级 ambient 声明:运行时走裸标识符 typeof 查找(未定义也不抛错),
// 即使环境把 GM_* 绑在作用域而非 globalThis 也能命中。
declare const GM_getValue: (<T>(key: string, defaultValue: T) => T) | undefined;
declare const GM_setValue: ((key: string, value: unknown) => void) | undefined;
declare const GM_registerMenuCommand: ((name: string, fn: () => void, options?: { id?: unknown }) => unknown) | undefined;
declare const GM_openInTab: ((url: string, options?: { active?: boolean }) => unknown) | undefined;

/** GM_download（调用时判定）：TM 侧要求下载功能开启且文件扩展名在白名单内，
 *  失败原因经 onerror 的 download.error 回传（not_enabled/not_whitelisted/not_permitted/not_succeeded）。
 *  文档：https://www.tampermonkey.net/documentation.php?q=api:GM_download */
declare const GM_download:
  | ((details: {
      url: string | Blob | File;
      name: string;
      saveAs?: boolean;
      onload?: () => void;
      onerror?: (err: { error?: string; details?: string }) => void;
    }) => unknown)
  | undefined;

const LS_PREFIX = 'github-star-manager::';
/** 敏感键：只存 GM、绝不进 localStorage 镜像（PAT 已是强制 API 的硬门槛，泄露面必须收紧） */
const SENSITIVE_KEYS = new Set<string>(['github_pat']);
/** GM 写入结果（4.27.0）：调用方必须能区分“真的落盘了”和“只写进了镜像/两边都失败”。
 *  `ok` 表示至少一个持久通道成功（敏感键只有 GM 一个通道）。 */
export interface GmWriteResult {
  ok: boolean;
  gm: boolean;
  ls: boolean;
}
/** 用哨兵判断「GM 里到底有没有这个键」。不能用“值等于默认值”判断 —— 标签/备注/宽限期
 *  清空后的合法值就是默认的 `{}`，旧实现会把它误判成“GM 没有值”，再把旧镜像回灌回来。 */
const GM_MISSING = '\u0000__gsm_missing__';

/** localStorage 镜像信封（4.27.0）：dirty=true 表示这份镜像比 GM 新、是上次 GM 写失败时的落点。
 *  dirty 与 value 写在**同一个 LS 键**里 —— 不再有“先写镜像再写 dirty 标记”之间的崩溃窗。 */
interface MirrorEnvelope {
  __gsmMirror: 1;
  dirty: boolean;
  value: unknown;
}

function lsRemove(key: string): void {
  try {
    localStorage.removeItem(LS_PREFIX + key);
  } catch {
    /* 忽略 */
  }
}

/** 读镜像：新格式返回 { value, dirty }；旧版本写入的裸值按 dirty=false 兼容。 */
function lsReadEnvelope(key: string): { value: unknown; dirty: boolean } | undefined {
  try {
    const raw = localStorage.getItem(LS_PREFIX + key);
    if (raw === null) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && (parsed as Partial<MirrorEnvelope>).__gsmMirror === 1 && 'value' in parsed) {
      const env = parsed as MirrorEnvelope;
      return { value: env.value, dirty: env.dirty === true };
    }
    return { value: parsed, dirty: false };
  } catch {
    return undefined;
  }
}

/** 写镜像信封。敏感键永不调用（见 gmSet/gmGet 的敏感分支）。返回是否真的写入。 */
function lsWriteEnvelope(key: string, value: unknown, dirty: boolean): boolean {
  try {
    const env: MirrorEnvelope = { __gsmMirror: 1, dirty, value };
    localStorage.setItem(LS_PREFIX + key, JSON.stringify(env));
    return true;
  } catch (e) {
    console.error('[github-star-manager] localStorage 写入失败', e);
    return false;
  }
}

export function gmGet<T>(key: string, defaultValue: T): T {
  const sensitive = SENSITIVE_KEYS.has(key);
  // 敏感键不接受任何镜像来源（历史上曾写入的残留也清掉）
  if (sensitive) lsRemove(key);
  if (typeof GM_getValue === 'function') {
    let gmValue: unknown;
    let gmReadOk = true;
    try {
      gmValue = GM_getValue<unknown>(key, GM_MISSING);
    } catch (e) {
      gmReadOk = false;
      console.error('[github-star-manager] GM_getValue 失败，回退 localStorage', e);
      gmValue = GM_MISSING;
    }
    const mirror = sensitive ? undefined : lsReadEnvelope(key);
    if (!sensitive && mirror?.dirty) {
      // 上次 GM 没写成功、LS 是更新值（可能是 GM 缺席期间的写入，也可能是 GM 瞬时失败）。
      // 读 LS 并尽量补写 GM；补写失败则保持 dirty，本次仍返回 LS 的新值。
      if (typeof GM_setValue === 'function') {
        try {
          GM_setValue(key, mirror.value);
          // 同一份值写回 GM 后把 dirty 清掉；这一步写失败也无害（dirty 镜像的值与 GM 相同）。
          lsWriteEnvelope(key, mirror.value, false);
        } catch {
          /* 继续返回 LS 的新值，dirty 保留 */
        }
      }
      return mirror.value as T;
    }
    if (gmReadOk && gmValue !== GM_MISSING) {
      // GM 有值且镜像不新（或没有镜像）→ GM 权威。缺键（GM_MISSING）才允许迁移。
      return gmValue as T;
    }
    if (!gmReadOk) {
      // GM 读失败：不要拿 LS 去覆盖 GM（它可能比 GM 旧）；本次只读回退。
      return (mirror ? mirror.value : defaultValue) as T;
    }
    if (!sensitive && mirror) {
      // GM 真正缺键、LS 有值（此前 GM 缺席期间写入）→ 迁回 GM
      if (typeof GM_setValue === 'function') {
        try {
          GM_setValue(key, mirror.value);
          lsWriteEnvelope(key, mirror.value, false);
        } catch {
          // GM 仍写不进去：把镜像标成 dirty，后续读取继续优先它
          lsWriteEnvelope(key, mirror.value, true);
        }
      } else {
        lsWriteEnvelope(key, mirror.value, true);
      }
      return mirror.value as T;
    }
    return defaultValue;
  }
  // GM 缺席（非 TM / dev 挂载失败）→ 退到 localStorage 镜像。注意 PAT 因安全设计**不进镜像**，
  // 故这里读不到 token，症状是「同步报未配置 token」而用户明明配过 —— 必须显式说明。
  warnMissingGmApi('GM_getValue');
  if (sensitive) return defaultValue;
  const mirror = lsReadEnvelope(key);
  return mirror === undefined ? defaultValue : (mirror.value as T);
}

export function gmSet(key: string, value: unknown): GmWriteResult {
  const sensitive = SENSITIVE_KEYS.has(key);
  if (sensitive) {
    // 敏感键没有镜像通道：GM 成功才算成功；无论成败都清历史镜像
    let gmOk = false;
    if (typeof GM_setValue === 'function') {
      try {
        GM_setValue(key, value);
        gmOk = true;
      } catch (e) {
        console.error('[github-star-manager] GM_setValue 失败', e);
      }
    }
    lsRemove(key);
    return { ok: gmOk, gm: gmOk, ls: false };
  }
  if (typeof GM_setValue !== 'function') {
    // GM 完全不可用：镜像就是唯一落点；dirty=true 保证下次 GM 可用时优先它并回写
    const lsOk = lsWriteEnvelope(key, value, true);
    return { ok: lsOk, gm: false, ls: lsOk };
  }
  // GM 可用：先把新值写成 dirty 镜像（与值同一 LS 键），再写 GM，最后清 dirty。
  // - 崩溃在“镜像已写、GM 未写”：下次读取优先 dirty 镜像并补写 GM（等于把这次写完成）；
  // - 崩溃在“GM 已写、dirty 未清”：dirty 镜像与 GM 是同一个值，再次读取/回写无害；
  // - 镜像写失败：删掉旧镜像（避免旧 dirty 值在 GM 写成功后反超），GM 仍尝试。
  const mirrorPrimed = lsWriteEnvelope(key, value, true);
  let gmOk = false;
  try {
    GM_setValue(key, value);
    gmOk = true;
  } catch (e) {
    console.error('[github-star-manager] GM_setValue 失败', e);
  }
  if (gmOk) {
    // GM 已成功：把 dirty 清掉。若本次 dirty 镜像没写成功，再尝试写/删旧镜像，
    // 避免旧 dirty 值在后续读取时反超这份成功的 GM 值。
    const mirrorFinal = lsWriteEnvelope(key, value, false);
    if (!mirrorFinal && !mirrorPrimed) lsRemove(key);
    return { ok: true, gm: true, ls: mirrorFinal || mirrorPrimed };
  }
  // GM 失败：新 dirty 镜像若写成功，它就是唯一落点；若这次没写成，**保留旧镜像**（可能才是上一份最新副本）。
  if (mirrorPrimed) return { ok: true, gm: false, ls: true };
  return { ok: false, gm: false, ls: false };
}

/** 原生 DOM 插入样式(不依赖 GM_addStyle;document.head 未就绪时挂到 html 上)。返回节点供调用方持有句柄。 */
export function gmAddStyle(css: string): HTMLStyleElement {
  const style = document.createElement('style');
  style.textContent = css;
  (document.head || document.documentElement).appendChild(style);
  return style;
}

/**
 * 诊断「GM API 为什么不在」。
 *
 * 两种情况在代码里长得**一模一样**（`typeof GM_xxx !== 'function'`），但成因与出路完全不同：
 *  1. 真·非 TM 环境（或 TM 没给该脚本授权）——无解，属预期。
 *  2. **dev 模式 mountGmApi 失败**：页面域 `document` 上有 `__monkeyWindow-*` 属性（TM 里的 dev loader
 *     确实跑过），但该 key ≠ 本地 dev server 现在按**脚本头注释**算出的 key —— 于是
 *     `__vite-plugin-monkey.gm.api.js` 读不到 sandbox window，直接 return，一个 GM_* 都挂不上。
 *     **改过任何头字段（`@version` 最常触发）后必现**，因为 key 就是头注释的 md5 + base64url 前 16 位。
 *
 * 历史上这条日志把情况 2 报成「非 TM 环境」，把排查带偏过一次（现象是「TM 菜单消失了」，
 * 但脚本分明在 TM 里跑着）。故这里显式区分，并直接给出修复动作。详见 DEVELOPER.md §2。
 */
function missingGmApiReason(): string {
  const loaderKeys = Object.keys(document).filter((k) => k.startsWith('__monkeyWindow-'));
  if (loaderKeys.length > 0) {
    return (
      `dev loader 与本地产物的 window key 不一致（页面是 ${loaderKeys[0]}）——` +
      '改过脚本头（如 @version）后必现，导致 mountGmApi 读不到 sandbox window。' +
      '重新安装 http://127.0.0.1:5173/__vite-plugin-monkey.install.user.js 即可恢复。'
    );
  }
  return '非 TM 环境，或 TM 未给该脚本该授权（@grant 缺项）';
}

/** 首次发现 GM API 缺席时打一条**完整可执行**的诊断；后续调用静默（菜单有 8 项，否则刷屏）。 */
let gmApiWarned = false;
function warnMissingGmApi(missing: string): void {
  if (gmApiWarned) return;
  gmApiWarned = true;
  console.warn(
    `[github-star-manager] GM API 不可用（首个缺失的调用：${missing}）：${missingGmApiReason()}\n` +
      '· 后果：TM 菜单项消失；PAT 读不到（安全设计上 PAT 不写 localStorage 镜像）；' +
      'GM_openInTab / GM_download 退化为本地回退或失效。\n' +
      '· 页面渲染不受影响：缓存等非敏感数据仍经 localStorage 镜像可用。'
  );
}

/** 注册/更新 Tampermonkey 菜单命令（调用时判定；dev/非 TM 环境静默降级为日志）。
 *  options.id（TM **5.0**+）传入既有 id = 原地更新该菜单项的标签（刷新开关态用，避免 unregister+register 的
 *  历史缺陷面；同一 id 找不到时 TM 会**新建**一条而非报错）；不传 = 新建，返回值 = 菜单项 id。 */
export function gmRegisterMenuCommand(name: string, fn: () => void, options?: { id?: unknown }): unknown {
  if (typeof GM_registerMenuCommand === 'function') {
    try {
      return GM_registerMenuCommand(name, fn, options);
    } catch (e) {
      console.error('[github-star-manager] GM_registerMenuCommand 失败', e);
    }
  } else {
    // 曾经这里写死「非 TM 环境」——正是这个误报把排查带偏（实为 dev mountGmApi 失败）。
    warnMissingGmApi('GM_registerMenuCommand');
  }
  return undefined;
}


/** 打开新标签页（调用时判定）：TM 菜单回调没有用户激活，window.open 会被弹窗拦截器
 *  静默吞掉（无报错无跳转）；GM_openInTab 不走弹窗拦截。非 TM 环境回退 window.open。 */
export function gmOpenInTab(url: string): void {
  if (typeof GM_openInTab === 'function') {
    try {
      GM_openInTab(url, { active: true });
      return;
    } catch (e) {
      console.error('[github-star-manager] GM_openInTab 失败，回退 window.open', e);
    }
  }
  window.open(url, '_blank', 'noopener');
}

/** 触发文件下载（调用时判定）：**只用 GM_download，不做原生兜底**。
 *  - 返回 true = 已交给 TM 下载器；false = GM_download 不存在或同步抛错（调用方须提示）。
 *  - TM 侧「下载」未开 / 扩展名不在白名单 / 缺 downloads 权限时**不抛错、不返回**，只走 onerror
 *    回调（TM 文档：GM_download 返回 { abort }，只有 GM.download 才是 promise）。
 *    故这类失败在此**不可观测**，只能由调用方的 alert 引导用户去 TM 设置加白名单。
 *  - 刻意不写 Blob + <a download> 兜底：那等于绕过 TM 的扩展名安全设置（用户已明确否决）。
 *  文档：https://www.tampermonkey.net/documentation.php?q=api:GM_download */
export function gmDownloadFile(
  data: Blob,
  filename: string,
  callbacks: { onload?: () => void; onerror?: (error: string) => void } = {},
): boolean {
  if (typeof GM_download !== 'function') {
    warnMissingGmApi('GM_download');
    return false;
  }
  try {
    GM_download({
      url: data,
      name: filename,
      onload: callbacks.onload,
      onerror: (err) => {
        // TM 在“下载未开启/扩展名不在白名单/缺权限”时不抛错、只走 onerror；必须接住才能给用户反馈。
        callbacks.onerror?.(err?.error || err?.details || 'unknown');
      },
    });
    return true;
  } catch (e) {
    console.error('[github-star-manager] GM_download 调用失败', e);
    return false;
  }
}
