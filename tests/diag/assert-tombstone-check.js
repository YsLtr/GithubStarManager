// 回归守卫（4.26.0）：恢复窗口「异常的 Star」分区的「检查」功能。
//
// 用法：
//   npm run build
//   node tests/diag/gen-tombstone-harness.cjs
//   agent-browser-cli open --focus "file:///<repo>/.diag/tombstone-harness.html?tab=stars"
//   agent-browser-cli exec --tab <id> --file tests/diag/assert-tombstone-check.js
//
// 夹具预置 3 个墓碑：2 (404)、5 (410)、7 (451)。本守卫把网络桩换成可控的 API 响应：
// ① 异常分区的批量按钮行里「检查选中」与「删除选中」并立（顺序相邻、共用勾选集）；
//    每行有「检查」与「删除」两个并立按钮；
// ② 勾选 2 与 5 后点「检查选中」：2 返回 200 ⇒ **重新加星**（PUT 204）、清墓碑、行移出异常列表、
//    网格卡片恢复正常；5 仍 404 ⇒ 墓碑原样保留、不发 PUT；未勾选的 7 不发请求；
// ③ 写请求只有 PUT（对恢复的仓库），没有 DELETE；标签/备注不被删除；
// ④ 单行「检查」：5 返回 200 ⇒ 同样重新加星并清墓碑/移除行；7 返回 451 ⇒ 保持异常且按钮可再次点击。
//
// 注意：夹具为 file://，必须开 --focus 前台页，否则定时器/异步轮询会失真。
return (async function () {
  const out = { errors: [], steps: [] };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, timeout = 4000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (fn()) return true;
      await wait(30);
    }
    return false;
  };
  const menu = (window.__gmMenus || []).find((m) => m.name.includes('取消/异常'));
  if (!menu) return { errors: ['没有注册「取消/异常的 Star 仓库」菜单'], steps: out.steps };
  if (!window.__gmStore) return { errors: ['夹具缺少 __gmStore'], steps: out.steps };
  // 批量检查现在会先 confirm（恢复可达的会重新加星）
  window.confirm = () => true;
  window.__alerts = [];
  window.alert = (message) => { window.__alerts.push(String(message)); };
  window.__gsmHoldId = null;
  window.__gsmReleaseHold = null;

  const dialog = () => document.querySelector('.gsm-restore-overlay [role="dialog"]');
  /** 带勾选框的数据行（与 assert-restore-links.js 同一判据） */
  const rows = () => {
    const d = dialog();
    if (!d) return [];
    return Array.from(d.querySelectorAll('div')).filter((el) =>
      Array.from(el.children).some((c) => c.tagName === 'INPUT' && c.type === 'checkbox')
    );
  };
  const rowName = (row) => {
    const holder = row.children[1];
    return holder ? holder.textContent : '';
  };
  const rowNamed = (name) => rows().find((r) => rowName(r) === name);
  const buttonText = (b) => (b.textContent || '').trim();
  const buttonsIn = (root) => Array.from(root.querySelectorAll('button'));

  /** 可切换的 API 桩：默认 2=200 / 5=410 + 名称回退 404 / 7=451；override[id]=status 可改写 */
  const requests = [];
  window.__gsmCheckOverride = {};
  window.__gsmSetFetch(async (input, init) => {
    const url = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
    const method = (init && init.method) || 'GET';
    requests.push({ url, method });
    const json = (status, body) => new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
    if (method === 'PUT' && url.startsWith('https://api.github.com/user/starred/')) {
      return new Response(null, { status: 204 });
    }
    const idMatch = url.match(/\/repositories\/(\d+)$/);
    if (idMatch) {
      const id = idMatch[1];
      if (window.__gsmHoldId === id) {
        await new Promise((resolve) => { window.__gsmReleaseHold = resolve; });
      }
      const override = window.__gsmCheckOverride[id];
      if (override === 200) return json(200, { id: Number(id), full_name: `owner${id}/repo${id}` });
      if (override) return json(override, { message: 'overridden' });
      if (id === '2') return json(200, { id: 2, full_name: 'owner2/repo2' });
      if (id === '5') return json(410, { message: 'Gone' });
      if (id === '7') return json(451, { message: 'Unavailable For Legal Reasons' });
      return json(404, { message: 'Not Found' });
    }
    if (url.endsWith('/repos/owner5/repo5')) return json(404, { message: 'Not Found' });
    return json(404, { message: 'Not Found' });
  });

  // 等进页自动同步的 2s 定时器在没有 token 时先空跑掉，避免它和检查并发污染请求断言。
  await wait(2400);
  // 写路径需要凭证：fixture 没有 github 会话，给检查补一个 classic token 让 PUT 走 REST。
  window.__gmStore.github_pat = 'ghp_test';

  const cache = () => window.__gmStore.stars_repo_cache;
  const tags = () => window.__gmStore.stars_tags_997 || {};
  const statusText = () => {
    const d = dialog();
    if (!d) return '';
    const nodes = Array.from(d.querySelectorAll('div')).filter((el) => el.children.length === 0);
    const hit = nodes.reverse().find((el) => /检查|恢复访问|无法访问|无法判定/.test(el.textContent || ''));
    return hit ? hit.textContent : '';
  };

  try {
    menu.fn();
    await wait(80);
    if (!dialog()) return { errors: ['菜单回调没有打开恢复窗口'], steps: out.steps };

    // ① 按钮并立与初始禁用态
    const d = dialog();
    const allButtons = buttonsIn(d);
    const checkBatch = allButtons.find((b) => buttonText(b).startsWith('检查选中'));
    const deleteBatch = allButtons.find((b) => buttonText(b).startsWith('删除选中'));
    if (!checkBatch) out.errors.push('找不到「检查选中」批量按钮');
    if (!deleteBatch) out.errors.push('找不到「删除选中」批量按钮');
    if (checkBatch && deleteBatch) {
      out.steps.push('batch=' + buttonText(checkBatch) + ' then ' + buttonText(deleteBatch));
      if (checkBatch.nextElementSibling !== deleteBatch) {
        out.errors.push('「检查选中」没有紧挨在「删除选中」左侧');
      }
      if (!checkBatch.disabled) out.errors.push('未勾选时「检查选中」应禁用');
    }
    const r2 = rowNamed('owner2/repo2');
    if (!r2) out.errors.push('异常分区缺少 owner2/repo2 行');
    else {
      const rowButtons = buttonsIn(r2).map(buttonText);
      out.steps.push('row2 buttons=' + JSON.stringify(rowButtons));
      if (!rowButtons.includes('检查')) out.errors.push('异常行缺少单行「检查」按钮');
      if (!rowButtons.includes('删除')) out.errors.push('异常行缺少单行「删除」按钮');
    }

    // 确认对话框取消 ⇒ 一条请求都不发、墓碑不动（与批量恢复的 confirm 语义一致）
    if (checkBatch && r2) {
      const beforeConfirmCancel = requests.length;
      window.confirm = () => false;
      const cb = r2.querySelector('input[type="checkbox"]');
      cb.checked = true;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
      checkBatch.click();
      await wait(80);
      if (requests.length !== beforeConfirmCancel) {
        out.errors.push('confirm 取消后仍发出了请求: ' + JSON.stringify(requests.slice(beforeConfirmCancel)));
      }
      if (!cache()['2'] || !cache()['2'].tombstone) out.errors.push('confirm 取消后 id=2 墓碑被改了');
      cb.checked = false;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
      window.confirm = () => true;
    }

    // ② 勾选 2 与 5 后批量检查：只有 2 恢复
    const r5 = rowNamed('owner5/repo5');
    if (!r5) return { errors: out.errors.concat(['异常分区缺少 owner5/repo5 行']), steps: out.steps };
    for (const r of [r2, r5]) {
      const cb = r.querySelector('input[type="checkbox"]');
      cb.checked = true;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (!checkBatch) return { errors: out.errors.concat(['无法继续：缺少检查按钮']), steps: out.steps };
    if (checkBatch.disabled) out.errors.push('勾选两条后「检查选中」仍禁用');
    const labelWithTwo = buttonText(checkBatch);
    out.steps.push('selectedLabel=' + labelWithTwo);
    if (!labelWithTwo.includes('（2）')) out.errors.push('勾选两条后检查按钮未显示条数: ' + labelWithTwo);

    checkBatch.click();
    const batchDone = await until(() => !rowNamed('owner2/repo2') && statusText().includes('检查完成'));
    out.steps.push('batchDone=' + batchDone + ' status=' + statusText());
    if (!batchDone) out.errors.push('批量检查没有按预期完成');

    const c = cache();
    if (c['2'] && c['2'].tombstone) out.errors.push('id=2 可达但墓碑没有清除');
    if (!c['5'] || !c['5'].tombstone) out.errors.push('id=5 仍 410 但墓碑被改了');
    if (!c['7'] || !c['7'].tombstone) out.errors.push('未勾选的 id=7 墓碑被改了');
    if (JSON.stringify(tags()['2']) !== JSON.stringify(['tag-2-a', 'tag-2-b'])) {
      out.errors.push('id=2 的标签被检查删改: ' + JSON.stringify(tags()['2']));
    }
    if (rowNamed('owner2/repo2')) out.errors.push('恢复的 id=2 仍留在异常列表');
    if (!rowNamed('owner5/repo5')) out.errors.push('仍异常的 id=5 被移出了列表');
    if (!rowNamed('owner7/repo7')) out.errors.push('未检查的 id=7 被移出了列表');

    const card2 = document.querySelector('.stars-grid-card[data-repo-id="2"]');
    if (!card2) out.errors.push('网格里找不到 id=2 的卡片');
    else if (card2.classList.contains('stars-grid-card-tombstone')) {
      out.errors.push('id=2 的网格卡片仍是墓碑灰卡');
    }
    const badMethods = requests.filter((r) => r.method !== 'GET' && r.method !== 'PUT');
    if (badMethods.length > 0) {
      out.errors.push('检查发出了 GET/PUT 之外的请求: ' + JSON.stringify(badMethods));
    }
    const puts = requests.filter((r) => r.method === 'PUT');
    if (puts.length !== 1 || !puts[0].url.endsWith('/user/starred/owner2/repo2')) {
      out.errors.push('恢复可达的 id=2 没有且仅有一次重新加星 PUT: ' + JSON.stringify(puts));
    }
    if (requests.some((r) => r.method === 'PUT' && !r.url.endsWith('/user/starred/owner2/repo2'))) {
      out.errors.push('仍异常/未勾选的仓库也被 PUT: ' + JSON.stringify(puts));
    }
    out.steps.push('batchRequests=' + JSON.stringify(requests.map((r) => r.url)));
    out.steps.push('batchMethods=' + JSON.stringify(requests.map((r) => r.method)));
    if (!requests.some((r) => /\/repositories\/7$/.test(r.url))) {
      out.steps.push('unselected7=not-requested');
    } else {
      out.errors.push('未勾选的 id=7 也被请求了');
    }

    // ④ 单行检查：5 改为 200 ⇒ 清墓碑；7 仍 451 ⇒ 保持异常且按钮恢复可用
    requests.length = 0;
    window.__gsmCheckOverride['5'] = 200;
    const r5b = rowNamed('owner5/repo5');
    const check5 = r5b && buttonsIn(r5b).find((b) => buttonText(b) === '检查');
    if (!check5) out.errors.push('id=5 行缺少单行检查按钮');
    else {
      check5.click();
      const ok5 = await until(() => !rowNamed('owner5/repo5') && !cache()['5'].tombstone);
      out.steps.push('single5=' + ok5 + ' status=' + statusText());
      if (!ok5) out.errors.push('单行检查 id=5(200) 没有清除墓碑/移除行');
      if (!requests.some((r) => r.method === 'PUT' && r.url.endsWith('/user/starred/owner5/repo5'))) {
        out.errors.push('单行检查 id=5(200) 没有重新加星: ' + JSON.stringify(requests));
      }
    }
    const r7 = rowNamed('owner7/repo7');
    const check7 = r7 && buttonsIn(r7).find((b) => buttonText(b) === '检查');
    if (!check7) out.errors.push('id=7 行缺少单行检查按钮');
    else {
      const before7 = requests.length;
      check7.click();
      const remained = await until(() => statusText().includes('仍无法访问'));
      out.steps.push('single7Remains=' + remained + ' status=' + statusText());
      if (!remained) out.errors.push('单行检查 id=7(451) 没有报告仍无法访问');
      if (!cache()['7'] || !cache()['7'].tombstone) out.errors.push('id=7(451) 墓碑被误清');
      if (!rowNamed('owner7/repo7')) out.errors.push('id=7(451) 被误移出异常列表');
      if (check7.disabled) out.errors.push('id=7 检查失败后按钮没有恢复可点');
      if (requests.slice(before7).some((r) => r.method !== 'GET')) {
        out.errors.push('仍异常的 id=7 被发了写请求: ' + JSON.stringify(requests.slice(before7)));
      }
    }

    // 原有「删除」路径未被改坏：仍异常条目可单条删除，连带标签/备注一起删
    const r7del = rowNamed('owner7/repo7');
    const del7 = r7del && buttonsIn(r7del).find((b) => buttonText(b) === '删除');
    if (!del7) out.errors.push('id=7 行缺少单行删除按钮');
    else {
      del7.click();
      const deleted = await until(() => !rowNamed('owner7/repo7') && !cache()['7']);
      out.steps.push('delete7=' + deleted);
      if (!deleted) out.errors.push('单条删除 id=7 没有生效');
      if (tags()['7'] !== undefined) out.errors.push('删除 id=7 后标签仍在: ' + JSON.stringify(tags()['7']));
    }

    // 已取消分区的单条恢复未被 makeSection 的 alt 扩展改坏
    window.__gsmCheckOverride['9'] = 200;
    const r9 = rowNamed('owner9/pending');
    const restore9 = r9 && buttonsIn(r9).find((b) => buttonText(b) === '☆ 恢复');
    if (!restore9) out.errors.push('已取消分区缺少单条恢复按钮');
    else {
      restore9.click();
      const restored = await until(() => !rowNamed('owner9/pending') && !!cache()['9']);
      out.steps.push('restore9=' + restored);
      if (!restored) out.errors.push('原有单条恢复路径没有生效');
    }

    // 取消检查：挂起当前请求，点取消后必须立即返回已获取的结果；挂起请求被释放后也不得再发 PUT
    cache()['20'] = { name: 'owner20/repo20', tombstone: { at: Date.now(), status: 404 } };
    cache()['21'] = { name: 'owner21/repo21', tombstone: { at: Date.now(), status: 404 } };
    window.__gsmCheckOverride['20'] = 200;
    window.__gsmCheckOverride['21'] = 200;
    menu.fn();
    await wait(80);
    if (!dialog()) return { errors: out.errors.concat(['重开窗口失败（取消场景）']), steps: out.steps };
    {
      const r20 = rowNamed('owner20/repo20');
      if (!r20) out.errors.push('重开后缺少 owner20/repo20');
      else {
        window.__gsmHoldId = '20';
        window.__gsmReleaseHold = null;
        const cb = r20.querySelector('input[type="checkbox"]');
        cb.checked = true;
        cb.dispatchEvent(new Event('change', { bubbles: true }));
        const batch2 = buttonsIn(dialog()).find((b) => buttonText(b).startsWith('检查选中'));
        if (!batch2) out.errors.push('重开后找不到检查选中');
        else {
          batch2.click();
          const held20 = await until(() => typeof window.__gsmReleaseHold === 'function');
          const cancelBtn = buttonsIn(dialog()).find((b) => buttonText(b) === '取消检查');
          if (!held20) out.errors.push('取消场景：请求没有被挂起');
          else if (!cancelBtn) out.errors.push('取消场景：找不到取消检查按钮');
          else {
            const beforeCancel = requests.length;
            cancelBtn.click();
            const canceledUi = await until(() => {
              const s = statusText();
              return s.includes('检查完成') && s.includes('已取消');
            }, 1500);
            out.steps.push('cancelImmediate=' + canceledUi + ' status=' + statusText());
            if (!canceledUi) out.errors.push('取消检查没有立即返回已获取的结果');
            if (!cache()['20'] || !cache()['20'].tombstone) out.errors.push('取消后 id=20 墓碑被改');
            if (requests.slice(beforeCancel).some((r) => r.method === 'PUT')) {
              out.errors.push('取消后仍发出 PUT: ' + JSON.stringify(requests.slice(beforeCancel)));
            }
          }
          if (typeof window.__gsmReleaseHold === 'function') window.__gsmReleaseHold();
          await wait(120);
          if (requests.some((r) => r.method === 'PUT' && r.url.includes('/user/starred/owner20/repo20'))) {
            out.errors.push('取消后挂起请求最终仍发 PUT');
          }
        }
      }
      window.__gsmHoldId = null;
      window.__gsmReleaseHold = null;
    }

    // 关闭按钮等同取消：检查中可立即关窗，且不显示结果（不 alert、不写回墓碑）
    menu.fn();
    await wait(80);
    if (dialog()) {
      const r21 = rowNamed('owner21/repo21');
      if (!r21) out.errors.push('重开后缺少 owner21/repo21');
      else {
        window.__gsmHoldId = '21';
        window.__gsmReleaseHold = null;
        const cb = r21.querySelector('input[type="checkbox"]');
        cb.checked = true;
        cb.dispatchEvent(new Event('change', { bubbles: true }));
        const batch3 = buttonsIn(dialog()).find((b) => buttonText(b).startsWith('检查选中'));
        if (!batch3) out.errors.push('关闭场景：找不到检查选中');
        else {
          const alertsBefore = window.__alerts.length;
          batch3.click();
          const held21 = await until(() => typeof window.__gsmReleaseHold === 'function');
          if (!held21) out.errors.push('关闭场景：请求没有被挂起');
          const closeBtn = buttonsIn(dialog()).find((b) => buttonText(b) === '关闭');
          if (!closeBtn) out.errors.push('关闭场景：找不到关闭按钮');
          else {
            if (closeBtn.disabled) out.errors.push('检查中关闭按钮仍被禁用');
            closeBtn.click();
            if (dialog()) out.errors.push('检查中点击关闭没有立即关窗');
            out.steps.push('closeDuringCheck=' + !dialog());
          }
          if (typeof window.__gsmReleaseHold === 'function') window.__gsmReleaseHold();
          await wait(120);
          if (!cache()['21'] || !cache()['21'].tombstone) out.errors.push('关闭后 id=21 墓碑被清');
          if (requests.some((r) => r.method === 'PUT' && r.url.includes('/user/starred/owner21/repo21'))) {
            out.errors.push('关闭后挂起请求仍发 PUT');
          }
          if (window.__alerts.length !== alertsBefore) {
            out.errors.push('关闭后仍显示结果 alert: ' + JSON.stringify(window.__alerts.slice(alertsBefore)));
          }
        }
      }
      window.__gsmHoldId = null;
      window.__gsmReleaseHold = null;
    } else {
      out.errors.push('关闭场景：重开窗口失败');
    }

    if (out.errors.length === 0) {
      out.errors.push(...(window.__errors || []));
    }
    return out;
  } catch (e) {
    return { errors: out.errors.concat(['异常: ' + (e && e.message)]), steps: out.steps };
  }
})();
