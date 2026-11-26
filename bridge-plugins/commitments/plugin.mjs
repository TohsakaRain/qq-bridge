/**
 * commitments —— 承诺到点提醒（桥接侧插件）
 * ============================================================================
 * 分工（2026-11-26 定）：
 *   · 插件 `dsh-dfy-memory` 拥有 `commitments.json`（她答应过什么）——**桥接只读**
 *   · 桥接拥有自己的账本 `data/notified.json`（提醒过谁）——**不往插件文件里写**
 * 这样两边各自读-改-写自己的文件，结构上不会互相覆盖。
 *
 * 为什么不能靠插件那份里的 `notifiedAt`：那是双向写同一个文件的写法，
 * 桥接标记和插件新增同时发生时，后写的会覆盖先写的（她正好在许愿、桥接正好在提醒就会撞）。
 *
 * 语义沿用她现用桥接的 `src/commitments.js`：
 *   · 只取一条（一次叫醒只提一件事），取最早的
 *   · 到期 = dueAt 存在且 <= now
 *   · 记账失败也照样提醒（宁可重复一次，不要漏）
 *
 * 事件：`tick`（宿主每 60 秒叫一次，本插件自己按 minIntervalMs 节流）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ROOT = path.resolve(HERE, '..', '..');
/** 承诺内容归插件：<桥接>/../dsh-dfy-memory/state/commitments.json */
const DEFAULT_DATA = path.resolve(BRIDGE_ROOT, '..', 'dsh-dfy-memory', 'state', 'commitments.json');
/** 提醒账本归自己：跟插件放一起 */
const LEDGER = path.join(HERE, 'data', 'notified.json');

const MAX_ITEMS = 50;

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** 读插件那份承诺（只读，绝不写）。 */
export function loadCommitments(file = DEFAULT_DATA) {
  const doc = readJson(file, null);
  const items = Array.isArray(doc?.items) ? doc.items : [];
  return {
    ok: Boolean(doc),
    items: items
      .filter((x) => x && typeof x.text === 'string' && x.text.trim())
      .slice(-MAX_ITEMS),
  };
}

/** 自己的提醒账本：{ version, lastCheckAt, notified: { <id>: <ts> } } */
export function loadLedger(file = LEDGER) {
  const doc = readJson(file, null);
  const notified = doc && typeof doc.notified === 'object' && !Array.isArray(doc.notified) ? doc.notified : {};
  return {
    version: 1,
    lastCheckAt: Number(doc?.lastCheckAt) || 0,
    notified: Object.fromEntries(
      Object.entries(notified).filter(([, v]) => Number.isFinite(Number(v))).map(([k, v]) => [k, Number(v)]),
    ),
  };
}

export function saveLedger(ledger, file = LEDGER) {
  writeJson(file, {
    version: 1,
    lastCheckAt: Number(ledger.lastCheckAt) || 0,
    notified: ledger.notified,
  });
}

/** 到点且我还没提醒过的（按 dueAt 早的在前）。 */
export function dueItems(items, notified, now = Date.now()) {
  return (items ?? [])
    .filter((x) => x?.id && Number(x.dueAt) > 0 && Number(x.dueAt) <= now && !notified?.[x.id])
    .sort((a, b) => Number(a.dueAt) - Number(b.dueAt));
}

/** 账本清理：只留还在承诺列表里的 id（防止无限长）。 */
export function pruneLedger(notified, items) {
  const alive = new Set((items ?? []).map((x) => x?.id).filter(Boolean));
  const out = {};
  for (const [id, ts] of Object.entries(notified ?? {})) if (alive.has(id)) out[id] = ts;
  return out;
}

/** 构造一条唤醒请求（一次只提一件事）。 */
export function wakeFor(item, now = Date.now()) {
  const overdueMin = Math.max(0, Math.round((now - Number(item.dueAt)) / 60000));
  const text = String(item.text).slice(0, 200);
  return {
    reason: `promise:${item.id}`,
    promiseId: item.id,
    text,
    dueAt: Number(item.dueAt),
    overdueMinutes: overdueMin,
    line: overdueMin < 60
      ? `你答应过：${text}（到点了，约 ${overdueMin} 分钟前）`
      : overdueMin < 60 * 24
        ? `你答应过：${text}（到点了，约 ${Math.round(overdueMin / 60)} 小时前）`
        : `你答应过：${text}（到点了，约 ${Math.round(overdueMin / 1440)} 天前）`,
  };
}

export { DEFAULT_DATA, LEDGER };

export default {
  id: 'commitments',
  hooks: ['tick'],
  config: {
    enabled: true,
    dataFile: '',
    ledgerFile: '',
    /** 多久查一次（宿主 tick 是 60 秒一次，这里再节流） */
    minIntervalMs: 5 * 60 * 1000,
  },
  apply(api) {
    const dataFile = api.config.dataFile || DEFAULT_DATA;
    const ledgerFile = api.config.ledgerFile || LEDGER;
    let lastCheck = 0;

    api.on('tick', ({ now = Date.now() } = {}) => {
      if (api.config.enabled === false) return undefined;
      if (now - lastCheck < Number(api.config.minIntervalMs || 0)) return undefined;
      lastCheck = now;

      const store = loadCommitments(dataFile);
      if (!store.ok) return undefined;              // 插件那份读不到 → 什么都不做
      const ledger = loadLedger(ledgerFile);

      // 先记账再返回：宁可重复提醒一次，也不要因为记不上账而漏提醒
      const pruned = pruneLedger(ledger.notified, store.items);
      const due = dueItems(store.items, pruned, now);
      if (!due.length) {
        if (Object.keys(pruned).length !== Object.keys(ledger.notified).length) {
          try { saveLedger({ ...ledger, lastCheckAt: now, notified: pruned }, ledgerFile); } catch { /* 无所谓 */ }
        }
        return undefined;
      }

      const peek = due[0];
      pruned[peek.id] = now;
      try {
        saveLedger({ ...ledger, lastCheckAt: now, notified: pruned }, ledgerFile);
      } catch (error) {
        api.log('账本写不进去，照样提醒：', error?.message ?? error);
      }
      api.log(`承诺到点：${peek.text.slice(0, 30)}`);
      return { wake: wakeFor(peek, now) };
    });
  },
};
