/**
 * memory-injection 的单元测试：node bridge-plugins/memory-injection/test.mjs
 * 用本地 http 服务假装 DSH 的路由，验证"同步 inject 只读缓存 + 异步 tick 刷新"。
 */
import http from 'node:http';
import plugin, { fetchPromptBlock, ROUTE } from './plugin.mjs';

let pass = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✔ ${label}${extra ? '  ' + extra : ''}`); }
  else { console.log(`  ✘ ${label}${extra ? '  ' + extra : ''}`); process.exitCode = 1; }
};

let hits = 0;
let mode = 'ok';
let payload = '【你记得的事】\n- 他吃不了酸奶\n- 前传写到 24 回';

const server = http.createServer((req, res) => {
  if (req.url !== ROUTE) { res.statusCode = 404; res.end('{}'); return; }
  hits += 1;
  if (mode === 'slow') { setTimeout(() => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, text: payload })); }, 500); return; }
  if (mode === 'err') { res.statusCode = 500; res.end('{"ok":false}'); return; }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ok: true, text: payload, chars: payload.length }));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const mk = (over = {}) => {
  const reg = [];
  const logs = [];
  plugin.apply({
    id: plugin.id,
    config: { ...plugin.config, dshBase: base, refreshMs: 60_000, timeoutMs: 200, ...over },
    log: (...a) => logs.push(a.join(' ')),
    on: (e, fn) => reg.push({ e, fn }),
  });
  const pick = (ev) => reg.find((r) => r.e === ev)?.fn;
  return { inject: pick('inject'), tick: pick('tick'), lifecycle: pick('session:lifecycle'), logs };
};

console.log('[1] 冷启动：inject 空，不发请求');
{
  const h = mk();
  hits = 0;
  ok(h.inject({ now: 1 }) === null, '冷缓存 → null');
  ok(hits === 0, 'inject 不发网络请求（它必须同步）', `hits=${hits}`);
}

console.log('\n[2] tick 预热后，inject 返回文本');
{
  const h = mk();
  hits = 0;
  await h.tick({ now: 1_000_000 });
  ok(hits === 1, 'tick 发了一次请求', `hits=${hits}`);
  const text = h.inject({ now: 1_000_000 });
  ok(text === payload, 'inject 返回记忆块', JSON.stringify(text).slice(0, 40));
}

console.log('\n[3] refreshMs 内不重复请求');
{
  const h = mk();
  hits = 0;
  await h.tick({ now: 1_000_000 });
  await h.tick({ now: 1_030_000 });
  ok(hits === 1, '一分钟内只取一次', `hits=${hits}`);
  await h.tick({ now: 1_060_001 });
  ok(hits === 2, '过了一分钟重新取', `hits=${hits}`);
}

console.log('\n[4] session:lifecycle 让缓存作废');
{
  const h = mk();
  await h.tick({ now: 1_000_000 });
  ok(h.inject({ now: 1_000_000 }) === payload, '有缓存');
  h.lifecycle({});
  ok(h.inject({ now: 1_000_100 }) === null, '换会话/压缩后清空');
  await h.tick({ now: 1_000_200 });
  ok(h.inject({ now: 1_000_200 }) === payload, '再取一次又有了');
}

console.log('\n[5] 服务端 500 / 超时：保留旧缓存，不清空');
{
  const h = mk();
  await h.tick({ now: 1_000_000 });
  payload = '【你记得的事】\n- 新的一条';
  mode = 'err';
  await h.tick({ now: 1_100_000 });
  ok(h.inject({ now: 1_100_000 }) === '【你记得的事】\n- 他吃不了酸奶\n- 前传写到 24 回', '500 时沿用旧缓存');
  ok(h.logs.some((l) => l.includes('http-500')), '日志记了原因', h.logs.at(-1));

  mode = 'slow';
  const t0 = Date.now();
  await h.tick({ now: 1_200_000 });
  const elapsed = Date.now() - t0;
  ok(elapsed < 450, '超时被掐断', `${elapsed}ms`);
  ok(h.logs.some((l) => l.includes('timeout')), '识别为超时', h.logs.at(-1));
  mode = 'ok';
  payload = '【你记得的事】\n- 他吃不了酸奶\n- 前传写到 24 回';
}

console.log('\n[6] 没有 dshBase → 不请求、不报错');
{
  const h = mk({ dshBase: '' });
  const r = await fetchPromptBlock('', {});
  ok(r.ok === false && r.reason === 'no-base', 'fetchPromptBlock 直接说 no-base', JSON.stringify(r));
  await h.tick({ now: 1_000_000 });
  ok(h.inject({ now: 1_000_000 }) === null, '还是空（降级）');
}

console.log('\n[7] 空文本也算成功（今天没记忆要注入）');
{
  payload = '';
  const h = mk();
  await h.tick({ now: 1_000_000 });
  ok(h.inject({ now: 1_000_000 }) === null, '空串 → null，不占位');
  payload = '【你记得的事】\n- 他吃不了酸奶\n- 前传写到 24 回';
}

console.log('\n[8] 关掉开关');
{
  const h = mk({ enabled: false });
  hits = 0;
  await h.tick({ now: 1_000_000 });
  ok(hits === 0, 'enabled=false 不请求');
  ok(h.inject({}) === null, '也不注入');
}

server.close();
console.log(`\nmemory-injection: ${pass} 项通过${process.exitCode ? '，有失败' : ''}`);
