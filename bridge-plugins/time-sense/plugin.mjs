/**
 * time-sense —— 时间感（星期 / 节假日 / 调休）
 * ============================================================================
 * 从她现用桥接的 `src/holidays.js` 搬过来，逻辑一字没改，只换了宿主形态：
 * 数据跟着插件走（`holidays.json` 就在本目录），不再依赖桥接的 state/ 布局。
 *
 * 她要的是「判断他是在上班还是在周末」。所以这里不只是报星期，
 * 还要把「日历上看着放假其实上班」的调休日标出来。
 *
 * 数据：./holidays.json（手写，来源写在文件里的 sourceUrl）
 *   years[年].holidays[日期] = 节日名  → 放假
 *   years[年].workdays[日期] = 原因    → 调休上班（周末但要去上班）
 * 年份缺失时降级为「只报星期」——不猜，不编。
 *
 * 贡献：注入里一行「【时间感】现在 2026-11-26 19:47 星期四（工作日）」。
 * ⚠️ 「最新一条消息是多久以前发的」不属于时间感，留在桥接里拼（那要看消息状态）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ROOT = path.resolve(HERE, '..', '..');
/**
 * 节假日数据跟「人格/情绪/承诺」放在同一个共享状态目录里（桥接的 persona.dir，
 * 默认 <桥接>/../dsh-dfy-memory/state）。**插件不自带副本** —— 两份数据必然分叉。
 */
const DEFAULT_DATA = path.resolve(BRIDGE_ROOT, '..', 'dsh-dfy-memory', 'state', 'holidays.json');
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const pad = (n) => String(n).padStart(2, '0');

/** 读节假日表；文件不存在/坏了就返回空表（只报星期）。 */
export function loadHolidays(file = DEFAULT_DATA) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const years = raw && typeof raw.years === 'object' ? raw.years : {};
    return { years, source: raw?.source ?? '', ok: true };
  } catch {
    return { years: {}, source: '', ok: false };
  }
}

export function ymd(ms) {
  const d = new Date(Number(ms));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 某一天的属性。
 *   kind: holiday 放假 | makeup 调休上班 | weekend 周末 | workday 工作日
 *   off:  当天是不是「不用上班」
 */
export function dayInfo(ms, table) {
  const d = new Date(Number(ms));
  const date = ymd(ms);
  const weekday = WEEK[d.getDay()];
  const year = table?.years?.[String(d.getFullYear())];
  if (!year) {
    const off = d.getDay() === 0 || d.getDay() === 6;
    return { date, weekday, kind: off ? 'weekend' : 'workday', label: '', off, knownYear: false };
  }
  const holiday = year.holidays?.[date];
  if (holiday) return { date, weekday, kind: 'holiday', label: holiday, off: true, knownYear: true };
  const makeup = year.workdays?.[date];
  if (makeup) return { date, weekday, kind: 'makeup', label: makeup, off: false, knownYear: true };
  const weekend = d.getDay() === 0 || d.getDay() === 6;
  return { date, weekday, kind: weekend ? 'weekend' : 'workday', label: '', off: weekend, knownYear: true };
}

/** 一句话状态。 */
export function statusText(info, { short = false } = {}) {
  switch (info.kind) {
    case 'holiday': return short ? `${info.label}·假` : `${info.label}·放假`;
    case 'makeup': return short ? `${info.label}·班` : `${info.label}·调休上班`;
    case 'weekend': return '周末';
    default: return '工作日';
  }
}

/** 完整一行：2026-11-26 星期四 19:47（工作日） */
export function formatNow(ms = Date.now(), table = null) {
  const d = new Date(Number(ms));
  const info = dayInfo(ms, table);
  return `${info.date} 星期${info.weekday} ${pad(d.getHours())}:${pad(d.getMinutes())}（${statusText(info)}）`;
}

export { DEFAULT_DATA };

export default {
  id: 'time-sense',
  hooks: ['inject'],
  config: { enabled: true, prefix: '【时间感】', dataFile: '' },
  apply(api) {
    const file = api.config.dataFile || DEFAULT_DATA;
    const table = loadHolidays(file);
    if (!table.ok) api.log('读不到 holidays.json，降级为「只报星期」');
    else if (!Object.keys(table.years).length) api.log('holidays.json 里没有年份数据，降级为「只报星期」');
    api.on('inject', () => {
      if (api.config.enabled === false) return null;
      return `${api.config.prefix}现在 ${formatNow(Date.now(), table)}`;
    });
  },
};
