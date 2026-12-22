'use strict';
const assert = require('node:assert/strict');
let clock = 1800000000000;
Date.now = () => clock;
const store = new Map();
const mirror = new Map();
let storageWrites = [];
let session = false;
let nativeTarget = null;
let formReads = [];
const NativeFormData = global.FormData;
// Node 没有 HTMLFormElement：只模拟浏览器 FormData(form) 的字段复制契约。
// 这会实际走产品的表单分支，但不是浏览器 Cookie/TM 端到端证明。
global.FormData = class extends NativeFormData {
  constructor(form) {
    super();
    if (form !== undefined) {
      assert.ok(Array.isArray(form.fields), 'expected native form fixture');
      formReads.push(form);
      for (const [key, value] of form.fields) this.append(key, value);
    }
  }
};
function nativeForm(selector) {
  if (!nativeTarget) return null;
  for (const direction of ['star', 'unstar']) {
    if (selector === `form[action="/${nativeTarget.fullName}/${direction}"]`) {
      return { fields: [['authenticity_token', `native-${direction}-token`], ['context', 'user_stars'], ['fixture', 'preserved']] };
    }
  }
  return null;
}
global.window = { setTimeout: (fn, ms) => { clock += ms; queueMicrotask(fn); return 1; }, clearTimeout() {},
  matchMedia: () => ({ matches: false }), alert() {}, addEventListener() {}, removeEventListener() {} };
global.location = new URL('https://github.com/tester?tab=stars');
global.document = {
  body: { classList: { contains: () => session } },
  querySelector(selector) {
    if (selector === 'meta[name="user-login"]') return { content: session ? 'tester' : '' };
    if (selector === 'meta[name="octolytics-actor-id"]') return { content: '999' };
    return nativeForm(selector);
  },
  querySelectorAll(selector) {
    if (!nativeTarget || selector !== `user-list-menu[data-repository-id="${nativeTarget.repoId}"]`) return [];
    return [{ closest() { return { querySelector(s) {
      if (s === 'h3 a[href]') return { getAttribute: () => '/' + nativeTarget.fullName };
      return nativeForm(s);
    } }; } }];
  },
  getElementById() { return null; }, addEventListener() {}, removeEventListener() {},
};
const clone = value => value === undefined ? value : structuredClone(value);
global.GM_getValue = (key, fallback) => store.has(key) ? clone(store.get(key)) : fallback;
global.GM_setValue = (key, value) => { storageWrites.push(key); store.set(key, clone(value)); };
global.localStorage = { getItem: key => mirror.get(key) ?? null, setItem: (key, value) => mirror.set(key, value), removeItem: key => mirror.delete(key) };
const { targets: t, repositories: api, writes, queue, restore, sync, tombstone, tombstoneCheck, identity } = require('./.build/api.cjs');
const API = 'https://api.github.com';
let calls = [];
let requestExpectations = [];
function response(status, body, headers = {}) {
  return new Response([204, 304].includes(status) ? null : JSON.stringify(body ?? {}), { status, headers });
}
function mock(steps) {
  calls = [];
  const expectation = { steps: [...steps], violations: [] };
  requestExpectations.push(expectation);
  global.fetch = async (url, init = {}) => {
    calls.push({ url, init, at: clock });
    const step = expectation.steps.shift();
    try {
      assert.ok(step, `unexpected request ${url}`);
      assert.equal(url, step.url);
      assert.equal(init.method || 'GET', step.method || 'GET');
      if (step.check) await step.check(init);
    } catch (error) {
      // 产品会捕获 fetch 异常并返回 network；独立记账，禁止断言被吞成“预期失败”。
      expectation.violations.push(error);
      throw error;
    }
    if (step.throw) throw new Error('offline');
    if (step.delay) clock += step.delay;
    return step.response || response(step.status ?? 200, step.body, step.headers);
  };
  return () => verifyExpectation(expectation);
}
function verifyExpectation(expectation) {
  assert.equal(expectation.violations.length, 0, expectation.violations.map(error => error.message).join('\n'));
  assert.equal(expectation.steps.length, 0, 'all expected requests were exercised');
}
const metadata = (id = '12', fullName = 'new/repo', extras = {}) => ({ url: `${API}/repositories/${id}`, body: { id: Number(id), full_name: fullName }, ...extras });
const state = (status, name = 'new/repo', extras = {}) => ({ url: `${API}/user/starred/${name}`, status, ...extras });
function reset() {
  store.clear(); mirror.clear(); storageWrites = []; session = false; nativeTarget = null; formReads = [];
  requestExpectations = [];
  mock([]); // 每个用例默认零请求；禁止继承上一用例的 fetch。
}
let passed = 0;
async function test(name, fn) {
  reset();
  await fn();
  requestExpectations.forEach(verifyExpectation); // 即使忘记调用 done() 也必须验证所有 mock。
  passed++;
  console.log(`✓ ${name}`);
}

(async () => {
  if (process.env.GSM_API_MOCK_PROBE) {
    await test('intentional harness failure probe', async () => {
      if (process.env.GSM_API_MOCK_PROBE === 'missing') mock([metadata()]);
      else {
        mock(process.env.GSM_API_MOCK_PROBE === 'check'
          ? [metadata('12', 'new/repo', { check: () => assert.fail('intentional request assertion') })] : []);
        // 不调用 done、不检查结果：产品吞掉异常后，每用例总闸仍必须报红。
        await api.resolveRepoTarget('', { repoId: '12' });
      }
    });
    return;
  }
  await test('pure target validation: numeric IDs and name-only DOM keys stay distinct', () => {
    assert.deepEqual(t.repoTarget('old/repo'), { repoId: undefined, fullName: 'old/repo' });
    assert.equal(t.repoTargetKey(t.repoTarget('12', 'old/repo')), 'repo:12');
    assert.equal(t.repoTargetKey({ fullName: 'Owner/Repo' }), 'name:owner/repo');
    for (const name of ['a/b/c', 'a/b?x', 'a/b#x', 'https://a/b', 'a/..', 'a/%2f', ' a/b', 'a/b\\c']) assert.equal(t.repoFullName(name), '');
    for (const id of ['0', '-1', '01', '1.5', 'a/b', 'R_node']) assert.equal(t.numericRepoId(id), '');
  });
  await test('known ID ignores stale/mismatched name hint; ID-only works', async () => {
    const done = mock([metadata()]);
    assert.deepEqual(await api.resolveRepoTarget('credential', { repoId: '12', fullName: 'old/repo' }), { ok: true, target: { repoId: '12', fullName: 'new/repo' } });
    done(); assert.equal(storageWrites.length, 0);
    const done2 = mock([metadata()]);
    assert.equal((await api.resolveRepoTarget('', { repoId: '12' })).ok, true);
    assert.equal(calls[0].init.credentials, 'omit'); assert.equal(calls[0].init.headers.Authorization, undefined); done2();
  });
  await test('ID 404 falls back to name only if returned ID matches', async () => {
    const done = mock([metadata('12', '', { status: 404 }), { url: `${API}/repos/old/repo`, body: { id: 12, full_name: 'new/repo' } }]);
    assert.equal((await api.resolveRepoTarget('', { repoId: '12', fullName: 'old/repo' })).ok, true); done();
    const done2 = mock([metadata('12', '', { status: 404 }), { url: `${API}/repos/old/repo`, body: { id: 99, full_name: 'old/repo' } }]);
    assert.equal((await writes.setStarState('ghp_test', { repoId: '12', fullName: 'old/repo' }, true)).reason, 'target-mismatch');
    assert.ok(calls.every(c => !c.init.method)); done2();
  });
  await test('malformed or wrong-ID metadata never authorizes a write', async () => {
    for (const body of [{ id: 99, full_name: 'new/repo' }, { id: 12 }, null]) {
      const done = mock([metadata('12', '', { body })]);
      assert.equal((await writes.setStarState('ghp_test', { repoId: '12' }, true)).ok, false); done();
    }
  });
  await test('name-only resolves numeric identity; invalid explicit ID fails without network', async () => {
    const done = mock([{ url: `${API}/repos/old/repo`, body: { id: 12, full_name: 'new/repo' } }]);
    assert.equal((await api.resolveRepoTarget('', { fullName: 'old/repo' })).target.repoId, '12'); done();
    const noRequests = mock([]);
    assert.equal((await api.resolveRepoTarget('', { repoId: 'bad', fullName: 'old/repo' })).reason, 'invalid-target'); noRequests();
  });
  await test('401/403/429/500/network never trigger name fallback', async () => {
    for (const [status, reason] of [[401, 'unauthorized'], [403, 'permission-denied'], [429, 'rate-limited'], [500, 'unknown']]) {
      const done = mock([metadata('12', '', { status })]);
      assert.equal((await api.resolveRepoTarget('', { repoId: '12', fullName: 'old/repo' })).reason, reason); done();
    }
    const done = mock([metadata('12', '', { throw: true })]);
    assert.equal((await api.resolveRepoTarget('', { repoId: '12', fullName: 'old/repo' })).reason, 'network'); done();
  });
  await test('redirect result retains identity; cross-origin final response rejected', async () => {
    const r = response(200, { id: 12, full_name: 'new/repo' });
    Object.defineProperty(r, 'url', { value: `${API}/repositories/12` });
    const done = mock([{ url: `${API}/repos/old/repo`, response: r }]);
    assert.equal((await api.resolveRepoTarget('', { fullName: 'old/repo' })).ok, true); done();
    const other = response(200, { id: 12, full_name: 'new/repo' });
    Object.defineProperty(other, 'url', { value: 'https://example.invalid/repository' });
    mock([metadata('12', '', { response: other })]);
    assert.equal((await api.resolveRepoTarget('', { repoId: '12' })).reason, 'target-mismatch');
  });
  await test('star-state 404 is distinct from metadata 404', async () => {
    const done = mock([metadata('12', '', { status: 404 })]);
    assert.equal((await api.checkRepoStarred('', { repoId: '12' })).ok, false); done();
    const done2 = mock([metadata(), state(404)]);
    assert.equal((await api.checkRepoStarred('', { repoId: '12' })).gone, true); done2();
  });
  await test('staged checks discard results when later request exhausts budget', async () => {
    const done = mock([metadata(), state(404), metadata('13', 'new/other', { headers: { 'x-ratelimit-remaining': '9' } })]);
    let committed = false;
    await assert.rejects(async () => { await api.collectStarredChecks('', [{ repoId: '12' }, { repoId: '13' }], 100); committed = true; });
    assert.equal(committed, false); assert.equal(storageWrites.length, 0); done();
    const none = mock([]); await assert.rejects(api.collectStarredChecks('', [{ repoId: '12' }], 12)); none();
  });
  await test('ID-driven write uses current full name and returns resolved target', async () => {
    const done = mock([metadata(), state(204, 'new/repo', { method: 'PUT', check: init => {
      assert.equal(init.redirect, 'error'); assert.equal(init.headers.Authorization, 'Bearer ghp_test');
    } })]);
    const result = await writes.setStarState('ghp_test', { repoId: '12', fullName: 'old/repo' }, true);
    assert.equal(result.target.fullName, 'new/repo'); done();
  });
  await test('REST permission fallback keeps resolved target and actual mutation interval', async () => {
    session = true;
    const done = mock([metadata(), state(403, 'new/repo', { method: 'DELETE' }),
      { url: 'https://github.com/new/repo/unstar', method: 'POST', status: 200 }]);
    const result = await writes.setStarState('ghp_test', { repoId: '12', fullName: 'old/repo' }, false);
    assert.equal(result.via, 'web');
    assert.ok(calls[2].at - calls[1].at >= 1000); done();
  });
  await test('rate-limited REST does not fall back to Cookie', async () => {
    session = true;
    const done = mock([metadata(), state(429, 'new/repo', { method: 'PUT' })]);
    assert.equal((await writes.setStarState('ghp_test', { repoId: '12' }, true)).reason, 'rate-limited'); done();
  });
  await test('Cookie-only private target uses same-ID native row, including hidden rows', async () => {
    session = true; nativeTarget = { repoId: '12', fullName: 'private/current' };
    const done = mock([{ url: 'https://github.com/private/current/star', method: 'POST', check: init => {
      assert.equal(init.body.get('authenticity_token'), 'native-star-token');
      assert.equal(init.body.get('context'), 'user_stars');
      assert.equal(init.body.get('fixture'), 'preserved');
      assert.equal(init.credentials, 'same-origin');
    } }]);
    assert.equal((await writes.setStarState('', { repoId: '12', fullName: 'old/repo' }, true)).target.fullName, 'private/current'); done();
    assert.equal(formReads.length, 1);
  });
  await test('native unstar form uses its own token; HTTP rejection stays a failure with both forms present', async () => {
    session = true; nativeTarget = { repoId: '12', fullName: 'private/current' };
    mock([{ url: 'https://github.com/private/current/unstar', method: 'POST', status: 422, check: init => {
      assert.equal(init.body.get('authenticity_token'), 'native-unstar-token');
    } }]);
    assert.equal((await writes.setStarState('', { repoId: '12' }, false)).reason, 'csrf-failed');
    assert.equal(formReads.length, 1);
  });
  await test('Cookie without API visibility or same-ID DOM does not write stale name', async () => {
    session = true; nativeTarget = { repoId: '99', fullName: 'old/repo' };
    const done = mock([metadata('12', '', { status: 404 }), { url: `${API}/repos/old/repo`, status: 404 }]);
    assert.equal((await writes.setStarState('', { repoId: '12', fullName: 'old/repo' }, true)).ok, false); done();
  });
  await test('queue rejects same ID while executing; canceled items never run', async () => {
    let release; let canceledRan = false;
    const first = queue.enqueueMutation({ key: 'repo:12', label: 'old/repo', run: () => new Promise(r => { release = r; }) });
    // 队列可能处在写间隔等待期；直到第一个任务实际进入 run。
    while (!release) await Promise.resolve();
    assert.equal(queue.enqueueMutation({ key: 'repo:12', label: 'new/repo', run: async () => false }), null);
    const canceled = queue.enqueueMutation({ key: 'repo:13', label: 'other', run: async () => { canceledRan = true; } });
    assert.equal(canceled.cancelQueued(), true); release(true);
    assert.equal(await first.done, true); assert.equal(await canceled.done, null); assert.equal(canceledRan, false);
  });
  await test('name alias queued during same-ID operation cannot write it again after completion', async () => {
    let release;
    const first = queue.enqueueMutation({ key: 'repo:12', label: 'one', run: () => new Promise(r => { release = r; }) });
    while (!release) await Promise.resolve();
    const alias = queue.enqueueMutation({ key: 'name:old/repo', label: 'two', run: async () => queue.claimMutationTarget('repo:12') });
    release(true); await first.done;
    assert.equal(await alias.done, false);
  });
  await test('metadata delays do not collapse actual mutation spacing', async () => {
    const done = mock([metadata('12', 'new/one', { delay: 1400 }), state(204, 'new/one', { method: 'PUT' }),
      metadata('13', 'new/two'), state(204, 'new/two', { method: 'PUT' })]);
    const a = queue.enqueueMutation({ key: 'repo:12', label: 'a', run: () => writes.setStarState('ghp_test', { repoId: '12' }, true) });
    const b = queue.enqueueMutation({ key: 'repo:13', label: 'b', run: () => writes.setStarState('ghp_test', { repoId: '13' }, true) });
    assert.equal((await a.done).ok, true); assert.equal((await b.done).ok, true);
    const mutations = calls.filter(c => c.init.method); assert.ok(mutations[1].at - mutations[0].at >= 1000); done();
  });
  await test('ID-only restore preserves tags/notes and uses resolved name', async () => {
    store.set('github_pat', 'ghp_test');
    store.set('stars_pending_delete_999', { 12: { name: '', unstarredAt: clock, _tags: ['keep'], _note: 'note' } });
    const done = mock([metadata(), state(204, 'new/repo', { method: 'PUT' })]);
    const result = await restore.restoreOne({ repoId: '12', name: '12' });
    assert.equal(result.ok, true); assert.equal(store.get('stars_repo_cache')['12'].name, 'new/repo');
    assert.deepEqual(store.get('stars_tags_999')['12'], ['keep']); assert.equal(store.get('stars_notes_999')['12'], 'note');
    assert.deepEqual(store.get('stars_pending_delete_999'), {}); done();
  });
  await test('failed restore leaves pending data byte-for-byte intact', async () => {
    store.set('github_pat', 'ghp_test');
    store.set('stars_pending_delete_999', { 12: { name: '', unstarredAt: clock, _tags: ['keep'] } });
    const before = clone([...store]);
    const done = mock([metadata('12', '', { status: 404 })]);
    assert.equal((await restore.restoreOne({ repoId: '12', name: '' })).ok, false);
    assert.deepEqual([...store], before); done();
  });
  await test('batch stops after low-budget failure before attempting another target', async () => {
    store.set('github_pat', 'ghp_test');
    // 4.27.0：restoreOne 会先确认宽限期备份仍在（R17）；测试的低额度失败需要真实的 pending 条目。
    store.set('stars_pending_delete_999', {
      12: { name: '', unstarredAt: clock, _tags: ['a'] },
      13: { name: '', unstarredAt: clock, _tags: ['b'] },
    });
    const done = mock([metadata('12', '', { headers: { 'x-ratelimit-remaining': '9' } })]);
    const result = await restore.restoreMany([{ repoId: '12', name: '' }, { repoId: '13', name: '' }]);
    assert.equal(result.cancelled, true); assert.equal(result.failed.length, 1); done();
  });
  await test('aborting a queued restore cancels it before any request', async () => {
    store.set('github_pat', 'ghp_test');
    store.set('stars_pending_delete_999', { 12: { name: '', unstarredAt: clock, _tags: ['a'] } });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const blocker = queue.enqueueMutation({ key: 'block:restore-abort', label: 'block', run: async () => { await gate; return { ok: true }; } });
    const ac = new AbortController();
    const noRequest = mock([]);
    const running = restore.restoreMany([{ repoId: '12', name: '' }], { signal: ac.signal });
    ac.abort();
    release();
    const summary = await running;
    assert.equal(summary.cancelled, true);
    assert.equal(summary.succeeded, 0);
    assert.equal(summary.total, 1);
    await blocker.done;
    noRequest();
    assert.ok(store.get('stars_pending_delete_999')['12'], 'queued item was never sent; pending remains');
  });
  await test('full-body sync refreshes renamed repository without per-repo lookup', async () => {
    store.set('github_pat', 'ghp_test'); store.set('stars_repo_cache', { 12: { name: 'old/repo' } });
    const done = mock([{ url: `${API}/user/starred?per_page=100&page=1&sort=created&direction=desc`,
      body: [{ starred_at: new Date(clock).toISOString(), repository: { id: 12, full_name: 'new/repo' } }], headers: { etag: '"one"' } }]);
    const result = await sync.runFullSync('auto'); assert.equal(result.unstarred, 0);
    assert.equal(store.get('stars_repo_cache')['12'].name, 'new/repo'); done();
  });
  await test('all-304 path makes no identity or per-repository requests', async () => {
    store.set('github_pat', 'ghp_test'); store.set('stars_repo_cache', { 12: { name: 'old/repo' } });
    store.set('stars_full_sync_meta', { etags: ['"one"'], tailEtag: '"tail"', lastFullSyncAt: clock, count: 1 });
    const done = mock([1, 2].map(page => ({ url: `${API}/user/starred?per_page=100&page=${page}&sort=created&direction=desc`, status: 304 })));
    assert.equal((await sync.runFullSync('auto')).unstarred, 0); assert.equal(calls.length, 2); done();
  });
  function seedHybrid() {
    store.set('github_pat', 'ghp_test');
    const cache = {};
    for (let id = 1; id <= 101; id++) cache[id] = { name: `old/r${id}`, starredAt: new Date(clock - id * 1000).toISOString() };
    store.set('stars_repo_cache', cache);
    store.set('stars_tags_999', { 1: ['do-not-lose'], 2: ['keep'] });
    store.set('stars_notes_999', { 1: 'retained on failure' });
    store.set('stars_full_sync_meta', { etags: ['"one"', '"two"'], tailEtag: '"tail"', lastFullSyncAt: clock, count: 101 });
    return [1, 2, 3].map(page => ({ url: `${API}/user/starred?per_page=100&page=${page}&sort=created&direction=desc`,
      status: page === 1 ? 200 : 304, headers: { etag: '"changed"', 'x-ratelimit-remaining': '100' },
      body: page === 1 ? Array.from({ length: 98 }, (_, i) => ({ starred_at: cache[i + 3].starredAt, repository: { id: i + 3, full_name: cache[i + 3].name } })) : undefined }));
  }
  await test('real mixed sync: later quota failure commits no cache/tags/notes/pending/meta', async () => {
    const pages = seedHybrid(); const before = clone([...store]);
    const done = mock([...pages, metadata('1', 'new/one'), state(404, 'new/one'), metadata('2', '', { headers: { 'x-ratelimit-remaining': '9' } })]);
    assert.equal(await sync.runFullSync('auto'), null);
    assert.deepEqual([...store], before); assert.deepEqual(storageWrites, []); done();
  });
  await test('real mixed sync: metadata 404 becomes tombstone (not unstar); renamed-star 204 preserves membership', async () => {
    const pages = seedHybrid();
    const done = mock([...pages, metadata('1', '', { status: 404 }), { url: `${API}/repos/old/r1`, status: 404 },
      metadata('2', 'new/two'), state(204, 'new/two')]);
    const result = await sync.runFullSync('auto');
    assert.equal(result.unstarred, 0); assert.equal(result.tombstoned, 1);
    assert.deepEqual(store.get('stars_tags_999'), { 1: ['do-not-lose'], 2: ['keep'] });
    assert.ok(store.get('stars_repo_cache')['1'].tombstone); assert.equal(store.get('stars_repo_cache')['2'].name, 'new/two');
    assert.equal(store.get('stars_pending_delete_999'), undefined); done();
  });
  const tombstonePages = () => [{ url: `${API}/user/starred?per_page=100&page=1&sort=created&direction=desc`, status: 200,
    body: [], headers: { etag: '"one"' } }];
  await test('full-body sync: gone repository is tombstoned, cache/tags kept, no per-star check', async () => {
    store.set('github_pat', 'ghp_test'); store.set('stars_repo_cache', { 12: { name: 'dead/repo' } });
    store.set('stars_tags_999', { 12: ['belongs-to-dead'] });
    const done = mock([...tombstonePages(), metadata('12', '', { status: 404 }), { url: `${API}/repos/dead/repo`, status: 404 }]);
    const result = await sync.runFullSync('auto');
    assert.equal(result.unstarred, 0); assert.equal(result.tombstoned, 1);
    assert.equal(store.get('stars_repo_cache')['12'].tombstone.status, 404);
    assert.deepEqual(store.get('stars_tags_999')['12'], ['belongs-to-dead']);
    assert.equal(store.get('stars_pending_delete_999'), undefined);
    assert.equal(calls.length, 3); done();
  });
  await test('full-body sync: existing repository is still an ordinary unstar', async () => {
    store.set('github_pat', 'ghp_test'); store.set('stars_repo_cache', { 12: { name: 'live/repo' } });
    store.set('stars_tags_999', { 12: ['keep'] });
    const done = mock([...tombstonePages(), metadata('12', 'live/repo')]);
    const result = await sync.runFullSync('auto');
    assert.equal(result.unstarred, 1); assert.equal(result.tombstoned, 0);
    assert.equal(store.get('stars_repo_cache')['12'], undefined);
    assert.deepEqual(store.get('stars_pending_delete_999')['12']._tags, ['keep']); done();
  });
  await test('tombstone is not re-probed every sync, and clears when repo comes back', async () => {
    store.set('github_pat', 'ghp_test');
    store.set('stars_repo_cache', { 12: { name: 'back/repo', tombstone: { at: clock, status: 404 } } });
    const done = mock([...tombstonePages()]);
    const result = await sync.runFullSync('auto');
    assert.equal(result.unstarred, 0); assert.equal(result.tombstoned, 0);
    assert.ok(store.get('stars_repo_cache')['12'].tombstone); assert.equal(calls.length, 1); done();

    reset();
    store.set('github_pat', 'ghp_test');
    store.set('stars_repo_cache', { 12: { name: 'back/repo', tombstone: { at: clock, status: 404 } } });
    const done2 = mock([{ url: `${API}/user/starred?per_page=100&page=1&sort=created&direction=desc`, status: 200,
      body: [{ starred_at: new Date(clock).toISOString(), repository: { id: 12, full_name: 'back/repo' } }], headers: { etag: '"one"' } }]);
    const again = await sync.runFullSync('auto');
    assert.equal(again.unstarred, 0);
    assert.equal(store.get('stars_repo_cache')['12'].tombstone, undefined); done2();
  });
  await test('hybrid 304 slice excludes tombstone entries (tombstone stays, count correct)', async () => {
    store.set('github_pat', 'ghp_test');
    const cache = {};
    cache[1] = { name: 'dead/one', starredAt: new Date(clock).toISOString(), tombstone: { at: clock - 1000, status: 404 } };
    for (let id = 2; id <= 151; id++) {
      cache[id] = { name: `old/r${id}`, starredAt: new Date(clock - (id - 1) * 1000).toISOString() };
    }
    store.set('stars_repo_cache', cache);
    store.set('stars_full_sync_meta', { etags: ['"p1"', '"p2"'], tailEtag: '"tail"', lastFullSyncAt: clock, count: 150 });
    const page2Body = Array.from({ length: 50 }, (_, i) => {
      const id = 102 + i;
      return { starred_at: cache[id].starredAt, repository: { id, full_name: cache[id].name } };
    });
    const done = mock([
      { url: `${API}/user/starred?per_page=100&page=1&sort=created&direction=desc`, status: 304 },
      { url: `${API}/user/starred?per_page=100&page=2&sort=created&direction=desc`, status: 200, body: page2Body, headers: { etag: '"p2-new"', 'x-ratelimit-remaining': '100' } },
      { url: `${API}/user/starred?per_page=100&page=3&sort=created&direction=desc`, status: 200, body: [], headers: { etag: '"tail-new"' } },
    ]);
    const result = await sync.runFullSync('auto');
    done();
    assert.equal(result.total, 150);
    assert.ok(store.get('stars_repo_cache')['1'].tombstone, 'tombstone must survive a hybrid sync');
    assert.deepEqual(Object.keys(store.get('stars_repo_cache')).sort((a, b) => Number(a) - Number(b)).map(Number), Array.from({ length: 151 }, (_, i) => i + 1));
    assert.equal(store.get('stars_full_sync_meta').count, 150);
  });
  await test('tombstone helpers list and delete tombstones with their tags/notes', () => {
    store.set('stars_repo_cache', {
      12: { name: 'dead/one', tombstone: { at: clock - 1000, status: 404 } },
      13: { name: 'dead/two', tombstone: { at: clock, status: 451 } },
      14: { name: 'alive/repo' },
    });
    store.set('stars_tags_999', { 12: ['a'], 13: ['b'], 14: ['c'] });
    store.set('stars_notes_999', { 12: 'note' });
    assert.deepEqual(tombstone.listTombstones().map(e => [e.repoId, e.status]), [['13', 451], ['12', 404]]);
    assert.equal(tombstone.removeTombstones(['12']), 1);
    assert.equal(store.get('stars_repo_cache')['12'], undefined);
    assert.equal(store.get('stars_tags_999')['12'], undefined);
    assert.equal(store.get('stars_notes_999')['12'], undefined);
    assert.equal(tombstone.removeTombstones(), 1);
    assert.deepEqual(Object.keys(store.get('stars_repo_cache')), ['14']);
  });
  await test('tombstone check: reachable repo re-stars, clears tombstone, refreshes name, keeps tags/notes', async () => {
    store.set('github_pat', 'ghp_test');
    store.set('stars_repo_cache', { 12: { name: 'dead/repo', tombstone: { at: clock - 3600000, status: 404 } } });
    store.set('stars_tags_999', { 12: ['keep'] });
    store.set('stars_notes_999', { 12: 'note' });
    const done = mock([metadata('12', 'back/repo'), state(204, 'back/repo', { method: 'PUT' })]);
    const result = await tombstoneCheck.checkTombstone({ repoId: '12', name: 'dead/repo' });
    assert.equal(result.status, 'recovered');
    assert.equal(result.name, 'back/repo');
    const entry = store.get('stars_repo_cache')['12'];
    assert.equal(entry.tombstone, undefined);
    assert.equal(entry.name, 'back/repo');
    assert.deepEqual(store.get('stars_tags_999')['12'], ['keep']);
    assert.equal(store.get('stars_notes_999')['12'], 'note');
    assert.deepEqual(calls.map((c) => c.init.method || 'GET'), ['GET', 'PUT']);
    assert.equal(calls[1].url, `${API}/user/starred/back/repo`);
    assert.ok(calls.every((c) => c.init.method !== 'DELETE'));
    done();
  });
  await test('tombstone check: 404/410/451 stay abnormal and leave tombstone untouched', async () => {
    for (const [status, steps] of [
      [404, [metadata('12', '', { status: 404 }), { url: `${API}/repos/dead/repo`, status: 404 }]],
      [410, [metadata('12', '', { status: 410 })]],
      [451, [metadata('12', '', { status: 451 })]],
    ]) {
      reset();
      store.set('github_pat', 'ghp_test');
      const tomb = { at: clock - 1000, status };
      store.set('stars_repo_cache', { 12: { name: 'dead/repo', tombstone: tomb } });
      store.set('stars_tags_999', { 12: ['keep'] });
      const done = mock(steps);
      const result = await tombstoneCheck.checkTombstone({ repoId: '12', name: 'dead/repo' });
      assert.equal(result.status, 'still-abnormal');
      assert.equal(result.httpStatus, status);
      assert.equal(result.stopBatch, undefined);
      assert.deepEqual(store.get('stars_repo_cache')['12'].tombstone, tomb);
      assert.deepEqual(store.get('stars_tags_999')['12'], ['keep']);
      assert.ok(calls.every((c) => !c.init.method));
      done();
    }
  });
  await test('tombstone check: network / 401 / write failure / no credential / removed entry keep the tombstone', async () => {
    store.set('github_pat', 'ghp_test');
    store.set('stars_repo_cache', { 12: { name: 'dead/repo', tombstone: { at: clock - 1000, status: 404 } } });
    const done = mock([metadata('12', '', { throw: true })]);
    const net = await tombstoneCheck.checkTombstone({ repoId: '12', name: 'dead/repo' });
    assert.equal(net.status, 'unknown');
    assert.equal(net.httpStatus, 0);
    assert.equal(net.stopBatch, undefined);
    assert.ok(store.get('stars_repo_cache')['12'].tombstone);
    done();

    reset();
    store.set('github_pat', 'ghp_test');
    store.set('stars_repo_cache', { 12: { name: 'dead/repo', tombstone: { at: clock - 1000, status: 404 } } });
    const done2 = mock([metadata('12', '', { status: 401 })]);
    const auth = await tombstoneCheck.checkTombstone({ repoId: '12', name: 'dead/repo' });
    assert.equal(auth.status, 'unknown');
    assert.equal(auth.stopBatch, true);
    assert.ok(store.get('stars_repo_cache')['12'].tombstone);
    done2();

    // 仓库可达但加星请求失败（403）⇒ 不得清墓碑（只清本地=本地有星、远端无星）。
    reset();
    store.set('github_pat', 'ghp_test');
    store.set('stars_repo_cache', { 12: { name: 'dead/repo', tombstone: { at: clock - 1000, status: 404 } } });
    const done3 = mock([metadata('12', 'back/repo'), state(403, 'back/repo', { method: 'PUT' })]);
    const failed = await tombstoneCheck.checkTombstone({ repoId: '12', name: 'dead/repo' });
    assert.equal(failed.status, 'unknown');
    assert.equal(failed.httpStatus, 403);
    assert.equal(failed.stopBatch, undefined);
    assert.ok(store.get('stars_repo_cache')['12'].tombstone);
    assert.equal(store.get('stars_repo_cache')['12'].name, 'dead/repo');
    assert.deepEqual(calls.map((c) => c.init.method || 'GET'), ['GET', 'PUT']);
    done3();

    // 无 Token 且无登录会话 ⇒ 没有写能力，不在匿名状态下去探测/清墓碑。
    reset();
    store.set('stars_repo_cache', { 12: { name: 'dead/repo', tombstone: { at: clock - 1000, status: 404 } } });
    const done4 = mock([]);
    const noCred = await tombstoneCheck.checkTombstone({ repoId: '12', name: 'dead/repo' });
    assert.equal(noCred.status, 'unknown');
    assert.equal(noCred.stopBatch, true);
    assert.ok(store.get('stars_repo_cache')['12'].tombstone);
    assert.equal(calls.length, 0);
    done4();

    // 排队期间用户删除了异常条目 ⇒ beforeWrite 放弃加星（不发 PUT）。
    reset();
    store.set('github_pat', 'ghp_test');
    store.set('stars_repo_cache', { 12: { name: 'dead/repo' } });
    const done5 = mock([metadata('12', 'back/repo')]);
    const gone = await tombstoneCheck.checkTombstone({ repoId: '12', name: 'dead/repo' });
    assert.equal(gone.status, 'unknown');
    assert.match(gone.message, /异常条目已不存在/);
    assert.deepEqual(calls.map((c) => c.init.method || 'GET'), ['GET']);
    done5();
  });
  await test('tombstone check batch: per-item progress, only recovered rows clear, stops on rate limit', async () => {
    store.set('github_pat', 'ghp_test');
    store.set('stars_repo_cache', {
      12: { name: 'dead/one', tombstone: { at: clock - 1000, status: 404 } },
      13: { name: 'dead/two', tombstone: { at: clock - 1000, status: 404 } },
      14: { name: 'dead/three', tombstone: { at: clock - 1000, status: 404 } },
    });
    const progress = [];
    const done = mock([
      metadata('12', 'back/one'),
      state(204, 'back/one', { method: 'PUT' }),
      metadata('13', '', { status: 404 }), { url: `${API}/repos/dead/two`, status: 404 },
      metadata('14', '', { status: 404 }), { url: `${API}/repos/dead/three`, status: 404 },
    ]);
    const summary = await tombstoneCheck.checkTombstones(
      [
        { repoId: '12', name: 'dead/one' },
        { repoId: '13', name: 'dead/two' },
        { repoId: '14', name: 'dead/three' },
      ],
      { onProgress: (doneCount, total, result) => progress.push([doneCount, total, result.status]) },
    );
    assert.deepEqual(progress, [[1, 3, 'recovered'], [2, 3, 'still-abnormal'], [3, 3, 'still-abnormal']]);
    assert.equal(summary.recovered, 1);
    assert.equal(summary.stillAbnormal, 2);
    assert.equal(summary.unknown, 0);
    assert.equal(store.get('stars_repo_cache')['12'].tombstone, undefined);
    assert.ok(store.get('stars_repo_cache')['13'].tombstone);
    assert.ok(store.get('stars_repo_cache')['14'].tombstone);
    assert.equal(calls.filter((c) => c.init.method === 'PUT').length, 1);
    done();

    reset();
    store.set('github_pat', 'ghp_test');
    store.set('stars_repo_cache', {
      12: { name: 'dead/one', tombstone: { at: clock - 1000, status: 404 } },
      13: { name: 'dead/two', tombstone: { at: clock - 1000, status: 404 } },
    });
    const done2 = mock([metadata('12', '', { status: 403, headers: { 'x-ratelimit-remaining': '0' } })]);
    const stopped = await tombstoneCheck.checkTombstones([
      { repoId: '12', name: 'dead/one' },
      { repoId: '13', name: 'dead/two' },
    ]);
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.results.length, 1);
    assert.equal(stopped.results[0].stopBatch, true);
    assert.ok(store.get('stars_repo_cache')['12'].tombstone);
    assert.ok(store.get('stars_repo_cache')['13'].tombstone);
    assert.equal(calls.length, 1);
    done2();

    // 两条都恢复：两次 PUT 之间仍受全局变异队列约束（开始时刻 ≥1000ms）。
    reset();
    store.set('github_pat', 'ghp_test');
    store.set('stars_repo_cache', {
      12: { name: 'dead/one', tombstone: { at: clock - 1000, status: 404 } },
      13: { name: 'dead/two', tombstone: { at: clock - 1000, status: 404 } },
    });
    const done3 = mock([
      metadata('12', 'back/one'), state(204, 'back/one', { method: 'PUT' }),
      metadata('13', 'back/two'), state(204, 'back/two', { method: 'PUT' }),
    ]);
    const both = await tombstoneCheck.checkTombstones([
      { repoId: '12', name: 'dead/one' },
      { repoId: '13', name: 'dead/two' },
    ]);
    assert.equal(both.recovered, 2);
    const puts = calls.filter((c) => c.init.method === 'PUT');
    assert.equal(puts.length, 2);
    assert.ok(puts[1].at - puts[0].at >= 1000);
    done3();

    reset();
    const none = mock([]);
    const canceled = await tombstoneCheck.checkTombstones(
      [{ repoId: '12', name: 'dead/one' }],
      { token: { cancelled: true } },
    );
    assert.equal(canceled.cancelled, true);
    assert.equal(canceled.results.length, 0);
    none();

    // AbortSignal 预中止：整批不发请求
    reset();
    const pre = new AbortController();
    pre.abort();
    const none2 = mock([]);
    const preCanceled = await tombstoneCheck.checkTombstones(
      [{ repoId: '12', name: 'dead/one' }],
      { signal: pre.signal },
    );
    assert.equal(preCanceled.cancelled, true);
    assert.equal(preCanceled.results.length, 0);
    none2();

    // 请求在途时取消：立即返回、当前条目丢弃、不发 PUT、墓碑保留
    reset();
    store.set('github_pat', 'ghp_test');
    store.set('stars_repo_cache', { 12: { name: 'dead/one', tombstone: { at: clock - 1000, status: 404 } } });
    const live = new AbortController();
    const done4 = mock([metadata('12', 'back/one', { check: () => { live.abort(); } })]);
    const aborted = await tombstoneCheck.checkTombstones(
      [{ repoId: '12', name: 'dead/one' }],
      { signal: live.signal },
    );
    assert.equal(aborted.cancelled, true);
    assert.equal(aborted.results.length, 0);
    assert.ok(store.get('stars_repo_cache')['12'].tombstone);
    assert.equal(calls.filter((c) => c.init.method === 'PUT').length, 0);
    done4();
  });
  await test('mixed sync commits confirmed removals only for ordinary 403/network; 401 abandons all', async () => {
    for (const kind of ['403', 'network', '401']) {
      reset();
      const pages = seedHybrid();
      const before = clone([...store]);
      const done = mock([...pages, metadata('1', 'new/one'), state(404, 'new/one'),
        metadata('2', '', kind === 'network' ? { throw: true } : { status: Number(kind) })]);
      const result = await sync.runFullSync('auto');
      if (kind === '401') {
        assert.equal(result, null);
        assert.deepEqual([...store], before);
        assert.deepEqual(storageWrites, []);
      } else {
        assert.equal(result.unstarred, 1);
        assert.equal(store.get('stars_repo_cache')['1'], undefined);
        assert.ok(store.get('stars_repo_cache')['2']);
        assert.deepEqual(store.get('stars_pending_delete_999')['1']._tags, ['do-not-lose']);
        assert.deepEqual(store.get('stars_tags_999')['2'], ['keep']);
      }
      done();
    }
  });
  await test('sync B restores a name-key pending entry by full name into numeric keys', async () => {
    store.set('github_pat', 'ghp_test');
    store.set('stars_pending_delete_999', { 'new/repo': { name: 'new/repo', unstarredAt: clock, _tags: ['keep'], _note: 'note' } });
    const done = mock([{ url: `${API}/user/starred?per_page=100&page=1&sort=created&direction=desc`, status: 200,
      body: [{ starred_at: new Date(clock).toISOString(), repository: { id: 12, full_name: 'new/repo' } }], headers: { etag: '"one"' } }]);
    const result = await sync.runFullSync('auto');
    done();
    assert.equal(result.restored, 1);
    assert.equal(store.get('stars_repo_cache')['12'].name, 'new/repo');
    assert.deepEqual(store.get('stars_tags_999')['12'], ['keep']);
    assert.equal(store.get('stars_notes_999')['12'], 'note');
    assert.deepEqual(store.get('stars_pending_delete_999'), {});
  });

  await test('expired pending is deleted only after a content-changing sync confirms absence', async () => {
    // 1) 全 304：不确认，保留过期 pending（load/safe cleanup 也不删）
    store.set('github_pat', 'ghp_test');
    store.set('stars_pending_delete_999', { 12: { name: 'gone/repo', unstarredAt: clock - 25 * 3600_000, _tags: ['old'] } });
    store.set('stars_full_sync_meta', { etags: ['"p1"'], tailEtag: '"tail"', lastFullSyncAt: clock, count: 1 });
    const done1 = mock([1, 2].map((page) => ({ url: `${API}/user/starred?per_page=100&page=${page}&sort=created&direction=desc`, status: 304 })));
    const unchanged = await sync.runFullSync('auto');
    done1();
    assert.equal(unchanged.total, 1);
    assert.ok(store.get('stars_pending_delete_999')['12'], '304 must not delete expired-only pending');

    // 2) 有内容变化的同步（空表）：确认未 star → 删除过期 pending
    reset();
    store.set('github_pat', 'ghp_test');
    store.set('stars_pending_delete_999', { 12: { name: 'gone/repo', unstarredAt: clock - 25 * 3600_000, _tags: ['old'] } });
    const done2 = mock([{ url: `${API}/user/starred?per_page=100&page=1&sort=created&direction=desc`, status: 200, body: [], headers: { etag: '"empty"' } }]);
    const synced = await sync.runFullSync('auto');
    done2();
    assert.equal(synced.total, 0);
    assert.equal(store.get('stars_pending_delete_999')?.['12'], undefined);
  });

  await require('./review-timeout.cjs')({ test, api, writes, identity, queue, mock, metadata, state });
  await require('./review-targets.cjs')({ test, mock, metadata, state, store, t, restore });
  console.log(`API regression: ${passed} passed`);
})().catch(error => { console.error(error); process.exitCode = 1; });
