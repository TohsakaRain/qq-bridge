/**
 * time-sense 的单元测试：node bridge-plugins/time-sense/test.mjs
 * 用固定日期 + 自造的表；数据文件用临时文件，不依赖机器上真实那份。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import plugin, { loadHolidays, ymd, dayInfo, statusText, formatNow, DEFAULT_DATA } from './plugin.mjs';

let pass = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✔ ${label}${extra ? '  ' + extra : ''}`); }
  else { console.log(`  ✘ ${label}${extra ? '  ' + extra : ''}`); process.exitCode = 1; }
};

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const at = (y, m, d, hh = 12, mm = 0) => new Date(y, m - 1, d, hh, mm, 0, 0).getTime();

console.log('[1] 没有年份数据 → 只报星期');
{
  const ts = at(2026, 11, 26, 19, 47);
  const info = dayInfo(ts, { years: {} });
  ok(info.knownYear === false, 'knownYear=false', JSON.stringify(info));
  ok(info.weekday === WEEK[new Date(ts).getDay()], '星期几算对', info.weekday);
  ok(info.kind === 'workday' || info.kind === 'weekend', '只按周末/工作日分', info.kind);
  ok(!info.label, '不编节日名');
}

console.log('\n[2] 有数据 → 放假 / 调休 / 周末 / 工作日');
{
  const table = { years: { 2026: { holidays: { '2026-10-01': '国庆节' }, workdays: { '2026-10-10': '国庆调休' } } } };
  const holiday = dayInfo(at(2026, 10, 1, 9), table);
  ok(holiday.kind === 'holiday' && holiday.off === true && holiday.label === '国庆节', '节假日 → 放假', JSON.stringify(holiday));
  const makeup = dayInfo(at(2026, 10, 10, 9), table);
  ok(makeup.kind === 'makeup' && makeup.off === false && makeup.label === '国庆调休', '调休 → 要上班', JSON.stringify(makeup));
  const plain = dayInfo(at(2026, 11, 26, 9), table);
  ok(plain.kind === 'workday' && plain.off === false, '普通工作日', plain.kind);
  const sunday = dayInfo(at(2026, 11, 29, 9), table);
  ok(sunday.kind === 'weekend' && sunday.off === true, '周末', sunday.kind);
  ok(statusText(holiday) === '国庆节·放假' && statusText(holiday, { short: true }) === '国庆节·假', 'statusText 长/短两种');
  ok(statusText(makeup) === '国庆调休·调休上班', '调休的文案', statusText(makeup));
}

console.log('\n[3] formatNow 的格式');
{
  const line = formatNow(at(2026, 11, 26, 19, 47), { years: {} });
  ok(/^\d{4}-\d{2}-\d{2} 星期. \d{2}:\d{2}（.+）$/.test(line), '整行格式对', line);
  ok(line.includes('19:47'), '时间补零', line);
  ok(ymd(at(2026, 11, 26)) === '2026-11-26', 'ymd');
}

console.log('\n[4] 数据路径：读共享 state 目录，不自带副本');
{
  ok(DEFAULT_DATA.endsWith(path.join('dsh-dfy-memory', 'state', 'holidays.json')), '默认指向 <桥接>/../dsh-dfy-memory/state/holidays.json', DEFAULT_DATA);
  ok(!fs.existsSync(path.join(path.dirname(new URL(import.meta.url).pathname.slice(1)), 'holidays.json')), '插件目录里没有自带副本');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-'));
  const good = path.join(dir, 'h.json');
  fs.writeFileSync(good, JSON.stringify({ years: { 2026: { holidays: { '2026-01-01': '元旦' }, workdays: {} } } }), 'utf8');
  const t1 = loadHolidays(good);
  ok(t1.ok === true && t1.years['2026'].holidays['2026-01-01'] === '元旦', '临时文件能读', JSON.stringify(t1.years).slice(0, 40));
  const t2 = loadHolidays(path.join(dir, 'nope.json'));
  ok(t2.ok === false && Object.keys(t2.years).length === 0, '文件不在 → 空表，不抛错');
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{ 坏掉的 json', 'utf8');
  ok(loadHolidays(bad).ok === false, '坏 json → 空表');
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('\n[5] 插件形态：apply 之后能贡献一行');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts2-'));
  const file = path.join(dir, 'holidays.json');
  fs.writeFileSync(file, JSON.stringify({ years: { 2026: { holidays: { '2026-10-01': '国庆节' }, workdays: {} } } }), 'utf8');
  const reg = [];
  const api = { id: plugin.id, config: { ...plugin.config, dataFile: file }, log: () => {}, on: (e, f) => reg.push({ e, f }) };
  ok(plugin.id === 'time-sense' && plugin.hooks.includes('inject'), 'id/hooks 正确');
  plugin.apply(api);
  ok(reg.length === 1 && reg[0].e === 'inject', '注册了一个 inject 钩子');
  const line = reg[0].f({});
  ok(typeof line === 'string' && line.startsWith('【时间感】现在 '), '输出一行时间感', line);
  ok(/\d{2}:\d{2}（.+）$/.test(line), '带时间和状态');

  const off = [];
  plugin.apply({ ...api, config: { ...plugin.config, dataFile: file, enabled: false }, on: (e, f) => off.push({ e, f }) });
  ok(off[0].f({}) === null, '关了以后不贡献（返回 null）');
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\ntime-sense: ${pass} 项通过${process.exitCode ? '，有失败' : ''}`);
