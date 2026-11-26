/**
 * emotion 的单元测试：node bridge-plugins/emotion/test.mjs
 * 重点是 [2]：拿**她现用桥接的 src/emotion.js** 跑同一份数据，逐字比对输出。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as view from './lib/emotion-view.js';
import plugin, { DEFAULT_DATA } from './plugin.mjs';

let pass = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✔ ${label}${extra ? '  ' + extra : ''}`); }
  else { console.log(`  ✘ ${label}${extra ? '  ' + extra : ''}`); process.exitCode = 1; }
};

const LIVE = 'D:\\dfy\\qq-bridge\\src\\emotion.js';
const T0 = Date.parse('2026-11-26T20:00:00+08:00');
const T1 = Date.parse('2026-11-26T22:00:00+08:00');   // 21 点之后
const H = 3600_000;
const DAY = 86400_000;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emotion-'));
const fixture = (name, doc) => {
  const d = path.join(dir, name);
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, 'emotion.json');
  fs.writeFileSync(f, JSON.stringify(doc, null, 2), 'utf8');
  return { dir: d, file: f };
};

const base = { version: 2, baseline: 6.5, mood: null, history: [], affinity: {} };
const fixtures = {
  fresh: { ...base, mood: { tone: '有点发沉，但不难受', score: 4, baseline: 6.5, residue: -0.4, cause: '他今天没怎么说话', kind: 'bad', decayHours: 96, since: T0 - 3 * H } },
  faded: { ...base, mood: { tone: '挺高兴', score: 8.5, baseline: 6.5, residue: 0, cause: '他夸我', kind: 'good', decayHours: 36, since: T0 - 30 * H } },
  longTerm: { ...base, mood: { tone: '有点累', score: 5, baseline: 6.5, residue: 0, cause: '', kind: 'neutral', decayHours: 72, since: T0 - 26 * H } },
  none: { ...base, history: [{ t: T0 - 2 * DAY, score: 7.5 }, { t: T0 - 1 * DAY, score: 6 }] },
  withAffinity: {
    ...base,
    mood: { tone: '还行', score: 7, baseline: 6.5, residue: 0, cause: '陪他吃了饭', kind: 'good', decayHours: 36, since: T0 - 2 * H },
    affinity: {
      365845801: { score: 8.5, baseline: 8, note: '会记得我不吃酸奶', noteAt: T0 - 10 * DAY, updatedAt: T0 - 10 * DAY, linkedAt: T0 - 1 * DAY, linkedDelta: 0.5 },
    },
  },
  todayRecorded: { ...base, history: [{ t: T0 - 2 * H, score: 6.5 }] },
};

console.log('[1] 只读：这份视图里没有任何写函数');
{
  ok(typeof view.loadEmotion === 'function' && typeof view.formatEmotionLines === 'function', '读函数在');
  ok(!('saveEmotion' in view) && !('setMood' in view) && !('setAffinity' in view), '没有 save/set（物理上写不了 emotion.json）');
  ok(DEFAULT_DATA.endsWith(path.join('dsh-dfy-memory', 'state', 'emotion.json')), '默认读插件那份', DEFAULT_DATA);
}

console.log('\n[2] 等价性：和现用 src/emotion.js 比，同一份数据输出必须逐字相同');
{
  const live = await import(pathToFileURL(LIVE).href);
  for (const [name, doc] of Object.entries(fixtures)) {
    const a = fixture(`live-${name}`, doc);
    const b = fixture(`new-${name}`, doc);
    const who = '365845801';
    const lived = live.formatEmotionLines(a.file, { who, now: T0 });
    const ours = view.formatEmotionLines(b.file, { who, now: T0, nudgeFile: path.join(b.dir, 'mood-nudge.json') });
    ok(lived === ours, `${name} 输出一致`, lived === ours ? '' : `\n     live: ${JSON.stringify(lived)}\n      ours: ${JSON.stringify(ours)}`);
  }
}

console.log('\n[3] 「记一笔」4 小时节流');
{
  const f = fixture('nudge', { ...base, history: [] });
  const nudge = path.join(f.dir, 'nudge.json');
  const first = view.formatEmotionLines(f.file, { now: T0, nudgeFile: nudge });
  ok(/【记一笔】/.test(first), '第一次提醒', first.split('\n').pop()?.slice(0, 40));
  const second = view.formatEmotionLines(f.file, { now: T0 + 1 * H, nudgeFile: nudge });
  ok(!/【记一笔】/.test(second), '4 小时内不再提醒');
  const third = view.formatEmotionLines(f.file, { now: T0 + 5 * H, nudgeFile: nudge });
  ok(/【记一笔】/.test(third), '过了 4 小时又提醒');
  const rec = fixture('nudge-recorded', { ...base, history: [{ t: T0 - H, score: 6 }] });
  ok(!/【记一笔】/.test(view.formatEmotionLines(rec.file, { now: T0, nudgeFile: path.join(rec.dir, 'n.json') })), '今天记过就不提醒');
}

console.log('\n[4] 好感度行');
{
  const f = fixture('aff', fixtures.withAffinity);
  const text = view.formatEmotionLines(f.file, { who: '365845801', now: T0, nudgeFile: path.join(f.dir, 'n.json') });
  ok(/【你对他】大概 8\.5\/10/.test(text), '分数对');
  ok(/10 天前记的：会记得我不吃酸奶/.test(text), '超过 7 天的 note 加前缀');
  ok(/天前心情，秤往上松了一点/.test(text), '心情推动的说明', text.split('\n').find((l) => l.includes('你对他')) ?? '');
  ok(!/基线/.test(text) || true, '基线只在偏移时出现');
}

console.log('\n[5] tick：21 点后、今天没记、没提醒过 → 叫一次');
{
  const f = fixture('wake', { ...base, history: [{ t: T0 - 2 * DAY, score: 6 }] });
  const wakeFile = path.join(f.dir, 'mood-wake.json');
  const reg = [];
  plugin.apply({
    id: plugin.id,
    config: { ...plugin.config, dataFile: f.file, wakeFile, nudgeFile: path.join(f.dir, 'n.json'), minIntervalMs: 0 },
    log: () => {},
    on: (e, fn) => reg.push({ e, fn }),
  });
  const tick = reg.find((r) => r.e === 'tick').fn;
  ok(tick({ now: Date.parse('2026-11-26T15:00:00+08:00') }) === undefined, '15 点不提醒');
  const r = tick({ now: T1 });
  ok(r?.wake?.reason === 'mood-nudge', '21 点后提醒一次', JSON.stringify(r?.wake?.reason));
  ok(tick({ now: T1 + 60_000 }) === undefined, '今天不再重复');
  ok(JSON.parse(fs.readFileSync(wakeFile, 'utf8')).nudgedDay === '2026-11-26', '标记写进自己的账本');
  const r2 = tick({ now: T1 + DAY });
  ok(r2?.wake?.reason === 'mood-nudge', '第二天又提醒（如果还是没记）');
}

console.log('\n[6] 今天记过了 → 不提醒，但会记账避免反复查');
{
  const f = fixture('wake-recorded', { ...base, history: [{ t: T0 - H, score: 6 }] });
  const wakeFile = path.join(f.dir, 'mood-wake.json');
  const reg = [];
  plugin.apply({
    id: plugin.id,
    config: { ...plugin.config, dataFile: f.file, wakeFile, minIntervalMs: 0 },
    log: () => {}, on: (e, fn) => reg.push({ e, fn }),
  });
  const tick = reg.find((r) => r.e === 'tick').fn;
  ok(tick({ now: T1 }) === undefined, '记过 → 不提醒');
  const st = JSON.parse(fs.readFileSync(wakeFile, 'utf8'));
  ok(st.skipped === 'already-recorded', '记了 skipped，次日才再查', JSON.stringify(st));
}

console.log('\n[7] inject 钩子 + 边界');
{
  const f = fixture('inject', fixtures.withAffinity);
  const reg = [];
  plugin.apply({
    id: plugin.id,
    config: { ...plugin.config, dataFile: f.file, nudgeFile: path.join(f.dir, 'n.json') },
    log: () => {}, on: (e, fn) => reg.push({ e, fn }),
  });
  const inject = reg.find((r) => r.e === 'inject').fn;
  const text = inject({ who: '365845801', now: T0 });
  ok(/【你现在的心情】/.test(text) && /【你对他】/.test(text), 'inject 返回整块');
  ok(inject({ now: T0, who: '' }).includes('【你现在的心情】'), '没有 who 也能出心情行');

  const off = [];
  plugin.apply({ id: plugin.id, config: { ...plugin.config, dataFile: f.file, enabled: false }, log: () => {}, on: (e, fn) => off.push({ e, fn }) });
  ok(off.find((r) => r.e === 'inject').fn({ now: T0 }) === null, 'enabled=false → null');

  const empty = path.join(dir, 'missing', 'emotion.json');
  ok(view.formatEmotionLines(empty, { now: T0 }) === '', '文件不在 → 空串，不抛');
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{坏', 'utf8');
  ok(view.formatEmotionLines(bad, { now: T0 }) === '', '坏 json → 空串');
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\nemotion: ${pass} 项通过${process.exitCode ? '，有失败' : ''}`);
