/**
 * emotion —— 心情与好感度（桥接侧插件）
 * ============================================================================
 * 分工（2026-11-26 定）：
 *   · `emotion.json` 归 DSH 插件（`dfy_mood` 写）——**桥接只读**，`lib/emotion-view.js` 里
 *     连 save 函数都没有，物理上写不了
 *   · 桥接自己的两笔账，放本目录 data/：
 *       mood-nudge.json  注入里那句「记一笔」的 4 小时节流
 *       mood-wake.json   晚上 21 点那声主动提醒的"今天提醒过"标记
 *
 * 事件：
 *   inject  心情 + 好感度 + 记一笔（对应现用桥接的 formatEmotionLines）
 *   tick    21 点后今天还没记心情 → 叫她一次（对应现用桥接的 checkMoodNudge）
 *
 * 与现用桥接的差别只有一处：那边的"今天提醒过"存在 social-v2 状态里，
 * 这里存在自己的 data/mood-wake.json —— 桥接不写别人的数据，也不靠别人给自己记状态。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatEmotionLines, loadEmotion, todayMoodCount, dayKey } from './lib/emotion-view.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ROOT = path.resolve(HERE, '..', '..');
/** 心情数据归插件：<桥接>/../dsh-dfy-memory/state/emotion.json */
const DEFAULT_DATA = path.resolve(BRIDGE_ROOT, '..', 'dsh-dfy-memory', 'state', 'emotion.json');
const DEFAULT_NUDGE = path.join(HERE, 'data', 'mood-nudge.json');
const DEFAULT_WAKE = path.join(HERE, 'data', 'mood-wake.json');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

export { DEFAULT_DATA, DEFAULT_NUDGE, DEFAULT_WAKE };

export default {
  id: 'emotion',
  hooks: ['inject', 'tick'],
  config: {
    enabled: true,
    dataFile: '',
    nudgeFile: '',
    wakeFile: '',
    /** 注入里的「你对他」，一般是当前私聊对象的 QQ 号；由桥接按会话传进来 */
    who: '',
    /** 几点以后才提醒她记心情 */
    moodHour: 21,
    minIntervalMs: 5 * 60 * 1000,
  },
  apply(api) {
    const dataFile = api.config.dataFile || DEFAULT_DATA;
    const nudgeFile = api.config.nudgeFile || DEFAULT_NUDGE;
    const wakeFile = api.config.wakeFile || DEFAULT_WAKE;
    let lastCheck = 0;

    api.on('inject', ({ who, now = Date.now() } = {}) => {
      if (api.config.enabled === false) return null;
      const text = formatEmotionLines(dataFile, {
        who: who ?? api.config.who ?? '',
        now,
        nudgeFile,
      });
      return text || null;
    });

    api.on('tick', ({ now = Date.now() } = {}) => {
      if (api.config.enabled === false) return undefined;
      if (now - lastCheck < Number(api.config.minIntervalMs || 0)) return undefined;
      lastCheck = now;

      const today = dayKey(now);
      const state = readJson(wakeFile, {}) || {};
      if (state.nudgedDay === today) return undefined;          // 今天提醒过了

      if (new Date(now).getHours() < (Number(api.config.moodHour) || 21)) return undefined;

      const doc = loadEmotion(dataFile);
      if (todayMoodCount(doc, now) > 0) {
        try { writeJson(wakeFile, { ...state, nudgedDay: today, at: now, skipped: 'already-recorded' }); } catch { /* 无所谓 */ }
        return undefined;
      }

      try { writeJson(wakeFile, { ...state, nudgedDay: today, at: now }); } catch (error) {
        api.log('提醒标记写不进去，照样提醒：', error?.message ?? error);
      }
      api.log('今天还没记心情，主动提醒一次');
      return { wake: { reason: 'mood-nudge', line: '今天还没记过心情——要不要记一笔？有变化就记，没变化不用记。' } };
    });
  },
};
