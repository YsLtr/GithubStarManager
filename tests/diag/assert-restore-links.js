// 回归守卫（issue #6）：恢复窗口「♻️ 取消/异常的 Star 仓库」每行仓库名可点击跳转。
//
// 用法：
//   pnpm build
//   node tests/diag/gen-tombstone-harness.cjs
//   agent-browser-cli open --focus "file:///<repo>/.diag/tombstone-harness.html?tab=stars"
//   agent-browser-cli exec --tab <id> --file tests/diag/assert-restore-links.js
//
// 覆盖：① 两个分区（已取消 / 异常）的全部预置条目，行内仓库名 = 外层 span（吃满剩余宽度）
// 里的内联 <a>，href = https://github.com/<owner>/<repo>，target=_blank 且 rel 含 noopener；
// ② **<a> 的盒子宽度 == 文字宽度**（点击范围只覆盖高亮文字，名字右侧的空白不跳转 —— 用户反馈）；
// ③ 名称解析不出 owner/repo（只剩数字 repoId）时退回纯文本，不造必然 404 的链接；
// ④ 窗口原有的关闭 / 勾选 / 恢复按钮仍在（加链接没有把行结构改坏）。
// 夹具 URL 必须带 ?tab=stars，否则脚本不转换；链接断言不依赖卡片网格，但需要菜单已注册。
return (async function () {
  const out = { errors: [], steps: [] };
  const q = (s) => document.querySelector(s);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const menu = (window.__gmMenus || []).find((m) => m.name.includes('取消/异常'));
  if (!menu) return { errors: ['没有注册「取消/异常的 Star 仓库」菜单'], steps: out.steps };

  const dialog = () => q('.gsm-restore-overlay [role="dialog"]');
  /** 两个分区里的数据行：以 checkbox 为首个子节点（标题/提示/按钮行都没有 checkbox） */
  const rows = () => {
    const d = dialog();
    if (!d) return [];
    return Array.from(d.querySelectorAll('div')).filter((el) =>
      Array.from(el.children).some((c) => c.tagName === 'INPUT' && c.type === 'checkbox')
    );
  };
  /** 行内第二个子节点 = 仓库名（第一个是 checkbox） */
  const nameNode = (row) => row.children[1];

  try {
    menu.fn();
    await wait(80);
    if (!dialog()) return { errors: ['菜单回调没有打开恢复窗口'], steps: out.steps };

    const expected = ['owner9/pending', 'owner2/repo2', 'owner5/repo5', 'owner7/repo7'];
    const got = rows();
    out.steps.push('rows=' + got.length + ' names=' + JSON.stringify(got.map((r) => nameNode(r).textContent)));
    if (got.length !== expected.length) out.errors.push('行数不是 4: ' + got.length);
    for (const want of expected) {
      const row = got.find((r) => nameNode(r) && nameNode(r).textContent === want);
      if (!row) {
        out.errors.push('缺少预置条目: ' + want);
        continue;
      }
      const holder = nameNode(row);
      const n = holder.querySelector('a');
      if (!n) {
        out.errors.push(want + ' 不是链接（行内没有 <a>）');
        continue;
      }
      if (holder.tagName !== 'SPAN') {
        out.errors.push(want + ' 的外层不是 span，而是 ' + holder.tagName);
      }
      // 外层 span 是吃满剩余宽度的 flex 项；<a> 不能自己当 flex 项（否则点右侧空白也跳）
      if (getComputedStyle(holder).flexGrow !== '1') {
        out.errors.push(want + ' 的外层容器没有 flex-grow:1（holder=' + getComputedStyle(holder).flexGrow + '）');
      }
      if (n.parentElement !== holder) out.errors.push(want + ' 的 <a> 不在外层 span 里');
      const href = n.getAttribute('href');
      if (href !== 'https://github.com/' + want) out.errors.push(want + ' href 不对: ' + href);
      if (n.getAttribute('target') !== '_blank') out.errors.push(want + ' 没有在新标签页打开（target）');
      if (!/\bnoopener\b/.test(n.getAttribute('rel') || '')) out.errors.push(want + ' rel 缺 noopener');
      if (!/\bnoreferrer\b/.test(n.getAttribute('rel') || '')) out.errors.push(want + ' rel 缺 noreferrer');
      // 链接必须真的在当前窗口里、可被键盘/鼠标点到（不是 display:none 或零尺寸）
      const rect = n.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) out.errors.push(want + ' 链接尺寸为 0');
      // 点击范围锁：<a> 的盒子宽度只能等于它的文字（单行夹具里两者相等；多行时是各行并集）
      const range = document.createRange();
      range.selectNodeContents(n);
      const textRect = range.getBoundingClientRect();
      const holderRect = holder.getBoundingClientRect();
      out.steps.push(
        'hit ' + want + '=' + rect.width.toFixed(1) + '/' + textRect.width.toFixed(1) +
          ' holder=' + holderRect.width.toFixed(1)
      );
      if (rect.width > textRect.width + 1.5) {
        out.errors.push(
          want + ' 链接盒子宽 ' + rect.width.toFixed(1) + ' > 文字宽 ' + textRect.width.toFixed(1) +
            '（点击范围超出高亮文字）'
        );
      }
    }

    // 窗口原有结构未被改坏：4 个恢复/删除按钮 + 4 个勾选框 + 关闭按钮
    const d = dialog();
    const checkboxes = d.querySelectorAll('input[type="checkbox"]').length;
    if (checkboxes !== expected.length) out.errors.push('勾选框数量变了: ' + checkboxes);
    if (!Array.from(d.querySelectorAll('button')).some((b) => b.textContent === '关闭')) {
      out.errors.push('找不到关闭按钮');
    }
    if (!Array.from(d.querySelectorAll('button')).some((b) => b.textContent.trim() === '☆ 恢复')) {
      out.errors.push('找不到单条恢复按钮');
    }

    // ② 解析不出 owner/repo ⇒ 纯文本，不造链接。
    // 预置数据里「已取消」分区只给了一个 owner/repo 名；这里临时塞一条 name 为空、只剩数字
    // repoId 的旧条目（`name` 字段缺失时 listRestorable 会退回 repoId）。
    const key = 'stars_pending_delete_997';
    const store = window.__gmStore;
    if (!store || !store[key]) return { errors: out.errors.concat(['夹具缺少 ' + key]), steps: out.steps };
    const fallbackId = '10';
    store[key][fallbackId] = { name: '', unstarredAt: Date.now(), _tags: [], _note: '' };
    try {
      menu.fn(); // 内部先 closeDialog() 再重开
      await wait(80);
      const row = rows().find((r) => nameNode(r) && nameNode(r).textContent === fallbackId);
      if (!row) {
        out.errors.push('临时条目没有出现在恢复窗口: ' + fallbackId);
      } else {
        const n = nameNode(row);
        out.steps.push('fallback=' + n.tagName + ' href=' + (n.getAttribute('href') || 'null'));
        if (n.tagName !== 'SPAN') out.errors.push('无 owner/repo 的条目应渲染为纯文本，实际 ' + n.tagName);
        if (n.hasAttribute('href')) out.errors.push('无 owner/repo 的条目不应带 href');
        if (n.querySelector('a')) out.errors.push('无 owner/repo 的条目不应包含 <a>');
      }
    } finally {
      delete store[key][fallbackId];
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await wait(40);
      out.steps.push('closed=' + !q('.gsm-restore-overlay'));
    }

    return out;
  } catch (e) {
    return { errors: out.errors.concat(['异常: ' + (e && e.message)]), steps: out.steps };
  }
})();
