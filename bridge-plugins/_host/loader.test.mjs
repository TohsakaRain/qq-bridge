/**
 * 宿主的单元测试：node bridge-plugins/_host/loader.test.mjs
 * 用临时目录造一批"坏插件"，验证隔离、超时、停用、config 合并。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadBridgePlugins, listPluginDirs, PLUGIN_EVENTS } from './loader.mjs';

let pass = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✔ ${label}${extra ? '  ' + extra : ''}`); }
  else { console.error(`  ✘ ${label}${extra ? '  ' + extra : ''}`); process.exitCode = 1; }
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-plugins-'));
const mk = (id, source) => {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  fs.writeFileSync(path.join(dir, id, 'plugin.mjs'), source, 'utf8');
};

mk('good', `
export default {
  id: 'good',
  hooks: ['inject', 'tick', 'message:incoming'],
  config: { enabled: true, prefix: '【好】' },
  apply(api) {
    api.on('inject', () => api.config.enabled === false ? null : api.config.prefix + '在');
    api.on('tick', () => ({ wake: 'good' }));
    api.on('message:incoming', ({ text }) => ({ seen: text }));
  },
};
`);
mk('throws-inject', `
export default { id: 'throws-inject', hooks: ['inject'], apply(api) { api.on('inject', () => { throw new Error('boom'); }); } };
`);
mk('async-inject', `
export default { id: 'async-inject', hooks: ['inject'], apply(api) { api.on('inject', async () => '异步的注入'); } };
`);
mk('slow-tick', `
export default { id: 'slow-tick', hooks: ['tick'], apply(api) { api.on('tick', async () => { await new Promise(r => setTimeout(r, 1000)); return { wake: 'slow' }; }); } };
`);
mk('flaky', `
export default { id: 'flaky', hooks: ['inject'], apply(api) { api.on('inject', () => { throw new Error('每次都炸'); }); } };
`);
mk('bad-id', `export default { id: 'not-the-dir-name', hooks: ['inject'], apply() {} };`);
mk('no-apply', `export default { id: 'no-apply', hooks: ['inject'] };`);
mk('unknown-hook', `export default { id: 'unknown-hook', hooks: ['inject', 'nope'], apply() {} };`);
mk('apply-throws', `export default { id: 'apply-throws', hooks: ['inject'], apply() { throw new Error('apply 炸了'); } };`);
fs.mkdirSync(path.join(dir, '_internal'), { recursive: true });
fs.writeFileSync(path.join(dir, '_internal', 'plugin.mjs'), 'export default { id: "_internal" };', 'utf8');

console.log('[1] 扫描');
{
  const found = listPluginDirs(dir).map((p) => p.id).sort();
  ok(found.length === 9 && !found.includes('_internal'), '只认含 plugin.mjs 的非下划线目录', found.join(','));
}

console.log('\n[2] 加载校验：坏的被跳过，好的留下来');
{
  const logs = [];
  const h = await loadBridgePlugins({ dir, log: (...a) => logs.push(a.join(' ')) });
  const ids = h.plugins.map((p) => p.id);
  ok(ids.includes('good'), 'good 进来了');
  ok(!ids.includes('bad-id'), 'id 与目录名不一致 → 跳过');
  ok(!ids.includes('no-apply'), '没有 apply → 跳过');
  ok(!ids.includes('unknown-hook'), '声明未知事件 → 跳过');
  ok(ids.includes('apply-throws') && h.status().find((p) => p.id === 'apply-throws').disabled, 'apply 抛错 → 停用但不影响别人');
  ok(logs.some((l) => l.includes('bad-id')), '跳过有日志');
  ok(PLUGIN_EVENTS.length === 5, '五个事件常量', PLUGIN_EVENTS.join(','));
}

console.log('\n[3] inject：同步、隔离、异步违规被拦');
{
  const h = await loadBridgePlugins({ dir, log: () => {} });
  const lines = h.injectLines({});
  ok(lines.includes('【好】在'), '好的插件贡献了一行', JSON.stringify(lines));
  ok(!lines.some((l) => l.includes('异步的注入')), 'inject 返回 Promise → 不收');
  ok(lines.length === 1, '炸掉的/异步的都没混进来', String(lines.length));
}

console.log('\n[4] 连续失败 → 自动停用');
{
  const logged = [];
  const h = await loadBridgePlugins({ dir, log: (...a) => logged.push(a.join(' ')), disableAfter: 3 });
  for (let i = 0; i < 6; i += 1) h.injectLines({});
  const flaky = h.status().find((p) => p.id === 'flaky');
  ok(flaky.disabled === true, 'flaky 被停用', `failures=${flaky.failures}`);
  ok(flaky.failures === 3, '到 3 次就停，不再继续计数', String(flaky.failures));
  ok(logged.filter((l) => l.includes('flaky')).length <= 3, '日志不刷屏', String(logged.filter((l) => l.includes('flaky')).length));
}

console.log('\n[5] 异步事件：超时 + 结果收集');
{
  const h = await loadBridgePlugins({ dir, log: () => {}, timeoutMs: 150 });
  const t0 = Date.now();
  const results = await h.dispatch('tick', {});
  const elapsed = Date.now() - t0;
  ok(results.some((r) => r.id === 'good' && r.value.wake === 'good'), '好的插件有结果', JSON.stringify(results));
  ok(!results.some((r) => r.id === 'slow-tick'), '慢插件超时被放弃');
  ok(elapsed < 900, '没有被慢插件拖住', `${elapsed}ms`);
  const msg = await h.dispatch('message:incoming', { text: 'hi' });
  ok(msg.find((r) => r.id === 'good')?.value.seen === 'hi', 'message:incoming 拿到 payload');
}

console.log('\n[6] 其它边界');
{
  const h = await loadBridgePlugins({ dir, log: () => {} });
  let threw = false;
  try { await h.dispatch('nope', {}); } catch { threw = true; }
  ok(threw, '未知事件 dispatch 抛错');
  ok(typeof h.describe() === 'string' && h.describe().includes('good'), 'describe 有摘要', h.describe().slice(0, 60));
  let threwSync = false;
  try { await h.dispatch('inject', {}); } catch { threwSync = true; }
  ok(threwSync, 'inject 不能走 dispatch（提示用 injectLines）');
}

console.log('\n[7] config 合并：bridge 的 config 覆盖插件默认值');
{
  const h = await loadBridgePlugins({ dir, log: () => {}, config: { good: { enabled: false } } });
  ok(h.config.good.enabled === false, '覆盖生效');
  ok(h.config.good.prefix === '【好】', '没覆盖的保留默认');
  ok(h.injectLines({}).length === 0, '关掉后不贡献');
  ok(h.injectLines({}).length === 0 && h.config.throws === undefined, '没配置的插件不产生空片');
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n宿主: ${pass} 项通过${process.exitCode ? '，有失败' : ''}`);
