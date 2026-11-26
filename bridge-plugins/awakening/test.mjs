/**
 * awakening 的单元测试：node bridge-plugins/awakening/test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import plugin, { planProactive, dayKey } from './plugin.mjs';

let pass = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✔ ${label}${extra ? '  ' + extra : ''}`); }
  else { console.log(`  ✘ ${label}${extra ? '  ' + extra : ''}`); process.exitCode = 1; }
};

const H = 3600_000;
const at = (hh, mm = 0) => Date.parse(`2026-11-26T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+08:00`);
const cfg = { enabled: true, hoursStart: 9, hoursEnd: 23, minSilentHours: 4, minGapMs: 2 * H, dailyMax: 2, settleMs: 10 * 60_000 };

console.log('[1] 白天窗口');
{
  ok(planProactive({ now: at(8), config: cfg }).why === 'quiet-hours', '8 点不打扰');
  ok(planProactive({ now: at(23), config: cfg }).why === 'quiet-hours', '23 点不打扰');
  const r = planProactive({ now: at(12), lastUserAt: at(6), lastAiReplyAt: at(6), config: cfg });
  ok(r.ok === true && r.motive === 'love', '中午、6 小时没联系 → 想他', JSON.stringify(r));
}

console.log('\n[2] 刚说过话 → 先别戳');
{
  ok(planProactive({ now: at(12), lastUserAt: at(12), lastAiReplyAt: at(12), config: cfg }).why === 'just-talked', '他刚发消息');
  ok(planProactive({ now: at(12), lastAiReplyAt: at(12, 9), config: cfg }).why === 'just-talked', '她刚回完 1 分钟');
  ok(planProactive({ now: at(12), lastAiReplyAt: at(11, 40), config: cfg }).why === 'not-idle-enough', '过了静默期、但只沉默 20 分钟 → 还不够想他');
}

console.log('\n[3] 有话想说 → 用 thought 动因，不需要等沉默');
{
  const r = planProactive({ now: at(12), lastAiReplyAt: at(11, 50), pendingThoughts: 2, config: cfg });
  ok(r.ok === true && r.motive === 'thought' && r.thoughts === 2, 'pendingThoughts 优先', JSON.stringify(r));
}

console.log('\n[4] 每天上限 + 两次之间最小间隔');
{
  const ledger = { day: dayKey(at(12)), sent: 2, lastAt: at(10) };
  ok(planProactive({ now: at(20), lastAiReplyAt: at(6), ledger, config: cfg }).why === 'daily-max', '今天已经两次了');
  const ledger2 = { day: dayKey(at(12)), sent: 1, lastAt: at(11, 30) };
  ok(planProactive({ now: at(12), lastAiReplyAt: at(6), ledger: ledger2, config: cfg }).why === 'too-soon', '一小时内不连着戳');
  const ledger3 = { day: '2026-11-25', sent: 2, lastAt: 0 };
  ok(planProactive({ now: at(12), lastAiReplyAt: at(6), ledger: ledger3, config: cfg }).ok === true, '跨天计数清零');
}

console.log('\n[5] 插件形态：tick 记自己的账，reply:after 让它别再戳');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awakening-'));
  const ledgerFile = path.join(dir, 'proactive.json');
  const reg = [];
  plugin.apply({
    id: plugin.id,
    config: { ...cfg, ledgerFile, minIntervalMs: 0 },
    log: () => {},
    on: (e, fn) => reg.push({ e, fn }),
  });
  const tick = reg.find((r) => r.e === 'tick').fn;
  const after = reg.find((r) => r.e === 'reply:after').fn;

  const r1 = tick({ now: at(12), lastAiReplyAt: at(6) });
  ok(r1?.wake?.motive === 'love', '第一次叫她', JSON.stringify(r1?.wake));
  const led = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  ok(led.sent === 1 && led.day === '2026-11-26', '账本记了次数', JSON.stringify(led));

  const r2 = tick({ now: at(12, 30), lastAiReplyAt: at(6) });
  ok(r2 === undefined, '两小时内的第二次被挡住');

  after({ now: at(15) });
  const r3 = tick({ now: at(15, 5), lastAiReplyAt: at(6) });
  ok(r3 === undefined, '她刚说完话 5 分钟 → 不戳（reply:after 生效）');
  ok(tick({ now: at(15, 30), lastAiReplyAt: at(6) }) === undefined, '她半小时前才说过话 → 还不够想他');
  const r4 = tick({ now: at(20), lastAiReplyAt: at(6) });
  ok(r4?.wake?.motive === 'love', '从 15 点静默到 20 点 → 又想他了', JSON.stringify(r4?.wake));

  const r5 = tick({ now: at(16), lastAiReplyAt: at(6) });
  ok(r5 === undefined, '今天已经两次 → 不再戳');

  const off = [];
  plugin.apply({ id: plugin.id, config: { ...cfg, ledgerFile: path.join(dir, 'x.json'), enabled: false }, log: () => {}, on: (e, fn) => off.push({ e, fn }) });
  ok(off.find((r) => r.e === 'tick').fn({ now: at(12) }) === undefined, 'enabled=false 不工作');

  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('\n[6] 从没说过话（lastContact=0）→ 算沉默 99 小时');
{
  const r = planProactive({ now: at(12), lastUserAt: 0, lastAiReplyAt: 0, config: cfg });
  ok(r.ok === true && r.motive === 'love' && r.silentHours === 99, '冷启动也会想他', JSON.stringify(r));
}

console.log(`\nawakening: ${pass} 项通过${process.exitCode ? '，有失败' : ''}`);
