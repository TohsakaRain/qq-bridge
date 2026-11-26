/**
 * awakening —— 主动找她的节奏（桥接侧插件）
 * ============================================================================
 * 现用桥接里这套东西分在三处、各开一个 setInterval：
 *   checkMoodNudge / checkSummaryNudge / checkDueCommitment，再有 pickProactiveMotive
 *   在「想她 / 想到了什么 / 承诺到点」之间挑动因。
 *
 * 这里只做**策略**：什么时候值得主动找她一次。**投递仍归桥接**
 * （要不要发、发哪个会话、模式对不对、白名单，桥接自己判断）——插件只发一句
 * 「这个时刻可以叫她，动因是这个」，不碰发送。
 *
 * 为什么插件不自己记她的在线状态：那是桥接进程内的状态（会话映射、social-v2）。
 * 所以 tick 的 payload 由桥接喂进来：{ now, lastUserAt, lastAiReplyAt, pendingThoughts }。
 * 插件自己额外记一个"我刚说过话"（reply:after），两个取大的。
 *
 * 事件：tick（策略）、reply:after（她说完了 → 别马上又戳她）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LEDGER = path.join(HERE, 'data', 'proactive.json');
const DAY = 86400_000;

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** 现在能不能主动找她（纯函数，方便测）。 */
export function planProactive({
  now = Date.now(),
  lastUserAt = 0,
  lastAiReplyAt = 0,
  pendingThoughts = 0,
  ledger = {},
  config = {},
} = {}) {
  if (config.enabled === false) return { ok: false, why: 'disabled' };

  const hour = new Date(now).getHours();
  const start = Number(config.hoursStart ?? 9);
  const end = Number(config.hoursEnd ?? 23);
  if (hour < start || hour >= end) return { ok: false, why: 'quiet-hours', hour };

  const today = dayKey(now);
  const sameDay = ledger.day === today;
  const sent = sameDay ? Number(ledger.sent) || 0 : 0;
  const max = Number(config.dailyMax ?? 2);
  if (sent >= max) return { ok: false, why: 'daily-max', sent, max };

  const lastAt = Number(ledger.lastAt) || 0;
  const gap = Number(config.minGapMs ?? 2 * 3600_000);
  if (lastAt && now - lastAt < gap) return { ok: false, why: 'too-soon', waitedMs: now - lastAt };

  // 她刚说过话 / 刚收到他的消息 → 现在戳一下很怪
  const lastContact = Math.max(Number(lastUserAt) || 0, Number(lastAiReplyAt) || 0);
  const settle = Number(config.settleMs ?? 10 * 60_000);
  if (lastContact && now - lastContact < settle) return { ok: false, why: 'just-talked', agoMs: now - lastContact };

  const thoughts = Number(pendingThoughts) || 0;
  if (thoughts > 0) return { ok: true, motive: 'thought', thoughts };

  const silentHours = lastContact ? (now - lastContact) / 3600_000 : 99;
  const needHours = Number(config.minSilentHours ?? 4);
  if (silentHours >= needHours) return { ok: true, motive: 'love', silentHours: Math.round(silentHours * 10) / 10 };

  return { ok: false, why: 'not-idle-enough', silentHours: Math.round(silentHours * 10) / 10, needHours };
}

export { DEFAULT_LEDGER, dayKey };

export default {
  id: 'awakening',
  hooks: ['tick', 'reply:after'],
  config: {
    enabled: true,
    ledgerFile: '',
    /** 只在白天的这几个小时里主动 */
    hoursStart: 9,
    hoursEnd: 23,
    /** 沉默多久算"有点想他" */
    minSilentHours: 4,
    /** 两次主动之间至少隔这么久 */
    minGapMs: 2 * 3600_000,
    /** 每天最多主动几次 */
    dailyMax: 2,
    /** 他刚说话 / 她刚说话之后的静默期 */
    settleMs: 10 * 60_000,
    /** tick 节流 */
    minIntervalMs: 60_000,
  },
  apply(api) {
    const ledgerFile = api.config.ledgerFile || DEFAULT_LEDGER;
    let lastSpokeAt = 0;
    let lastCheck = 0;

    api.on('reply:after', ({ now = Date.now() } = {}) => {
      lastSpokeAt = now;
      return undefined;
    });

    api.on('tick', ({ now = Date.now(), lastUserAt = 0, lastAiReplyAt = 0, pendingThoughts = 0 } = {}) => {
      if (api.config.enabled === false) return undefined;
      if (now - lastCheck < Number(api.config.minIntervalMs || 0)) return undefined;
      lastCheck = now;

      const ledger = readJson(ledgerFile, {}) || {};
      const plan = planProactive({
        now,
        lastUserAt,
        lastAiReplyAt: Math.max(Number(lastAiReplyAt) || 0, lastSpokeAt),
        pendingThoughts,
        ledger,
        config: api.config,
      });
      if (!plan.ok) return undefined;

      const today = dayKey(now);
      const sent = (ledger.day === today ? Number(ledger.sent) || 0 : 0) + 1;
      try { writeJson(ledgerFile, { day: today, sent, lastAt: now, lastMotive: plan.motive }); } catch (error) {
        api.log('记录主动次数失败，照样叫她：', error?.message ?? error);
      }
      api.log(`主动找她一次（${plan.motive}）`);
      return {
        wake: {
          reason: 'proactive',
          motive: plan.motive,
          silentHours: plan.silentHours ?? null,
          thoughts: plan.thoughts ?? 0,
        },
      };
    });
  },
};
