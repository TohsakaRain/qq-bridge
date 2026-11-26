/**
 * voices 的单元测试：node bridge-plugins/voices/test.mjs
 * 不触发真正的转写/合成（那要下模型、要联网）——只验接线、降级与宿主契约。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import plugin, { VOICE_CHOICES, BRIDGE_ROOT } from './plugin.mjs';
import { loadBridgePlugins } from '../_host/loader.mjs';

let pass = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✔ ${label}${extra ? '  ' + extra : ''}`); }
  else { console.log(`  ✘ ${label}${extra ? '  ' + extra : ''}`); process.exitCode = 1; }
};

console.log('[1] 模块被搬过来了，导出的东西还在');
{
  const asr = await import('./lib/asr.js');
  const tts = await import('./lib/voice-tts.js');
  ok(typeof asr.transcribeFile === 'function', 'asr.transcribeFile 在');
  ok(typeof tts.synthesizeToFile === 'function', 'voice-tts.synthesizeToFile 在');
  ok(Array.isArray(VOICE_CHOICES) && VOICE_CHOICES.length === 6, '音色清单 6 个', String(VOICE_CHOICES.length));
  ok(fs.existsSync(path.join(BRIDGE_ROOT, 'bridge-plugins', 'voices')), '桥接根目录推得出来（bridge-plugins 的父目录）', BRIDGE_ROOT);
}

console.log('\n[2] apply：注册了能力，也注册了 message:incoming');
{
  const provided = new Map();
  const reg = [];
  plugin.apply({
    id: plugin.id,
    config: { ...plugin.config },
    log: () => {},
    provide: (n, f) => provided.set(n, f),
    on: (e, f) => reg.push({ e, f }),
  });
  ok(provided.has('tts') && typeof provided.get('tts') === 'function', '提供了 tts 能力');
  ok(provided.has('asr') && typeof provided.get('asr') === 'function', '提供了 asr 能力');
  ok(reg.length === 1 && reg[0].e === 'message:incoming', '注册了 message:incoming');
}

console.log('\n[3] 不是语音消息 → 不插手');
{
  const reg = [];
  plugin.apply({ id: plugin.id, config: { ...plugin.config }, log: () => {}, provide: () => {}, on: (e, f) => reg.push({ e, f }) });
  const h = reg[0].f;
  ok(await h({ text: '普通文字' }) === undefined, '纯文字 → undefined');
  ok(await h({}) === undefined, '空 payload → undefined');
  ok(await h({ voicePath: 'D:/nope/not-here.amr' }) === undefined, '文件不存在 → 不抛错，返回 undefined');
}

console.log('\n[4] 宿主契约：services 与 incomingText 真的能用');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voices-'));
  const mk = (id, src) => {
    fs.mkdirSync(path.join(dir, id), { recursive: true });
    fs.writeFileSync(path.join(dir, id, 'plugin.mjs'), src, 'utf8');
  };
  mk('fake-tts', `
export default { id: 'fake-tts', hooks: [], apply(api) { api.provide('tts', async () => ({ file: 'tts/x.mp3' })); } };
`);
  mk('fake-asr', `
export default { id: 'fake-asr', hooks: ['message:incoming'], apply(api) {
  api.on('message:incoming', ({ voicePath }) => voicePath ? { replaceText: '（假）我在呢' } : undefined);
} };
`);
  mk('slow-asr', `
export default { id: 'slow-asr', hooks: ['message:incoming'], apply(api) {
  api.on('message:incoming', async ({ voicePath }) => { if (!voicePath) return undefined; await new Promise(r => setTimeout(r, 300)); return { replaceText: '太慢了' }; });
} };
`);
  const h = await loadBridgePlugins({ dir, log: () => {} });
  const tts = h.services('tts');
  ok(typeof tts === 'function', 'services("tts") 取到能力');
  ok((await tts()).file === 'tts/x.mp3', '能力能调用');
  ok(h.services('nope') === null, '没有的能力 → null');
  ok(h.serviceList().some((s) => s.name === 'tts' && s.plugin === 'fake-tts'), 'serviceList 有来源信息', JSON.stringify(h.serviceList()));

  const replaced = await h.incomingText({ voicePath: 'x.amr' });
  ok(replaced === '（假）我在呢', 'incomingText 取到 replaceText', JSON.stringify(replaced));
  ok(await h.incomingText({ text: '没有语音' }) === null, '没有语音 → null');

  const fast = await h.incomingText({ voicePath: 'x.amr' }, { timeoutMs: 100 });
  ok(fast === '（假）我在呢', '超时预算内先到的那个生效（慢的被掐）', JSON.stringify(fast));
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('\n[5] 可选依赖缺失时要"降级"而不是崩');
{
  const asr = await import('./lib/asr.js');
  const r = await asr.transcribeFile('D:/nope/missing.amr', {});
  ok(r.ok === false && /不存在/.test(r.error), '文件不存在 → 结构化失败', JSON.stringify(r));
  const tts = await import('./lib/voice-tts.js');
  let threw = '';
  try { await tts.synthesizeToFile({ text: '', dir: os.tmpdir() }); } catch (e) { threw = String(e.message); }
  ok(/空的/.test(threw), '空文本 → 明确报错', threw);
  let long = '';
  try { await tts.synthesizeToFile({ text: 'a'.repeat(501), dir: os.tmpdir() }); } catch (e) { long = String(e.message); }
  ok(/最多 500 字/.test(long), '超长 → 明确报错', long);
}

console.log(`\nvoices: ${pass} 项通过${process.exitCode ? '，有失败' : ''}`);
