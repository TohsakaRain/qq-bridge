/**
 * time-sense 的单元测试：node bridge-plugins/time-sense/test.mjs
 * 用固定日期 + 自造的表，不依赖真实 holiday 数据（那份可能是空的）。
 */
import assert from 'node:assert/strict';
import { loadHolidays, ymd, dayInfo, statusText, formatNow } from './plugin.mjs';
import plugin from './plugin.mjs';

let pass = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✔ ${label}${extra ? '  ' + extra : ''}`); }
  else { console.error(`  ✘ ${label}${extra ? '  ' + extra : ''}`); process.exitCode = 1; }
};

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const at = (y, m, d, hh = 12, mm = 0) => new Date(y, m - 1, d, hh, mm, 0, 0).getTime();

console.log('[1] 没有年份数据 → 只报星期');
{
  const ts = at(2026, 11, 26, 19, 47);   // 周四
  const info = dayInfo(ts, { years: {} });
  ok(info.knownYear === false, 'knownYear=false', JSON.stringify(info));
  ok(info.weekday === WEEK[new Date(ts).getDay()], '星期几算对', info.weekday);
  ok(info.kind === 'workday' || info.kind === 'weekend', '只按周末/工作日分', info.kind);
  ok(!info.label, '不编节日名');
}

console.log('\n[2] 有数据 → 放假 / 调休 / 周末 / 工作日');
{
  const table = {
    years: {
      2026: {
        holidays: { '2026-10-01': '国庆节' },
        workdays: { '2026-10-10': '国庆调休' },
      },
    },
  };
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
  const ts = at(2026, 11, 26, 19, 47);
  const line = formatNow(ts, { years: {} });
  ok(/^\d{4}-\d{2}-\d{2} 星期. \d{2}:\d{2}（.+）$/.test(line), '整行格式对', line);
  ok(line.includes('19:47'), '时间补零', line);
  ok(ymd(ts) === '2026-11-26', 'ymd', ymd(ts));
}

console.log('\n[4] 自带的 holidays.json 能读（空也算 ok）');
{
  const table = loadHolidays();
  ok(table.ok === true, '文件存在且能解析', JSON.stringify({ source: table.source, years: Object.keys(table.years).length }));
  ok(typeof table.years === 'object' && !Array.isArray(table.years), 'years 是对象');
}

console.log('\n[5] 插件形态：apply 之后能贡献一行注入');
{
  const registered = [];
  const api = {
    id: plugin.id,
    config: { ...plugin.config },
    log: () => {},
    on: (event, fn) => registered.push({ event, fn }),
  };
  ok(plugin.id === 'time-sense', 'id 正确');
  ok(Array.isArray(plugin.hooks) && plugin.hooks.includes('inject'), '声明了 inject');
  plugin.apply(api);
  ok(registered.length === 1 && registered[0].event === 'inject', '注册了一个 inject 钩子');
  const line = registered[0].fn({});
  ok(typeof line === 'string' && line.startsWith('【时间感】现在 '), '输出一行时间感', line);
  ok(/\d{2}:\d{2}（.+）$/.test(line), '带时间和状态');
  const offApi = { ...api, config: { ...plugin.config, enabled: false } };
  const reg2 = [];
  plugin.apply({ ...offApi, on: (e, f) => reg2.push({ e, f }) });
  ok(reg2[0].f({}) === null, '关了以后不贡献（返回 null）');
}

console.log(`\ntime-sense: ${pass} 项通过${process.exitCode ? '，有失败' : ''}`);
