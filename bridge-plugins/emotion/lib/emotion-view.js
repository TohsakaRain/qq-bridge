/**
 * emotion-view —— 心情/好感度的**只读**视图（桥接侧）
 * ============================================================================
 * 从她现用桥接的 `src/emotion.js`（v2，三层模型）搬来的**读那半**：
 *   loadEmotion / currentMood / recentGround / todayMoodCount / getAffinity / formatEmotionLines
 *
 * ⚠️ 这个文件里**没有 saveEmotion / setMood / setAffinity** —— 不是漏了，是故意的：
 *    写 `emotion.json` 的权力归 DSH 插件（`dfy_mood`）。桥接只读，物理上写不了。
 *
 * 与原文件的两处差异（都是"谁的数据谁管"）：
 *   1. 提醒节流 sidecar 从 `<emotion.json 同目录>/mood-nudge.json`
 *      改成调用方传入的 `nudgeFile`（桥接插件自己的 data/ 目录）。
 *   2. 不导出渲染 markdown / 写盘相关的函数（桥接用不到）。
 *
 * 其余常量、衰减公式、"散没散"的判据、文案一字未改——有等价性测试盯着。
 */
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_DECAY_HOURS = 6;
const MIN_EFFECTIVE = 0.15;   // 剩余强度低于这个就当散了
const MAX_INTENSITY = 5;
const SCORE_MIN = 1;
const SCORE_MAX = 10;

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const round1 = (n) => Math.round(n * 10) / 10;
const dayKey = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}

/** v1 → v2 迁移：老数据只有一个 mood（= 冲量），补上基线和渣，不丢内容。 */
function migrateV1(doc) {
  const old = doc?.mood;
  const now = Date.now();
  if (!old) return { version: 2, baseline: 6.5, mood: null, history: [], affinity: doc?.affinity ?? {} };
  const intensity = clamp(Number(old.intensity) || 3, 0.5, MAX_INTENSITY);
  const baseline = 6.5;
  const score = round1(clamp(baseline + (intensity - 3) * 0.8, SCORE_MIN, SCORE_MAX));
  const mood = {
    score,
    baseline,
    residue: 0,
    cause: old.cause ?? '',
    intensity,
    decayHours: clamp(Number(old.decayHours) || DEFAULT_DECAY_HOURS, 0.5, 168),
    tone: old.state ?? '',
    since: Number(old.startedAt) || now,
    kind: score >= baseline + 0.5 ? 'good' : (score <= baseline - 0.5 ? 'bad' : 'neutral'),
  };
  return { version: 2, baseline, mood, history: [{ t: mood.since, ...mood }], affinity: doc?.affinity ?? {} };
}

function normalizeAffinity(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (!v || typeof v !== 'object') continue;
    const score = clamp(Number(v.score) || 5, SCORE_MIN, SCORE_MAX);
    out[k] = {
      score: round1(score),
      baseline: round1(clamp(Number(v.baseline) || score, SCORE_MIN, SCORE_MAX)),
      note: String(v.note ?? '').slice(0, 120),
      noteAt: Number(v.noteAt) || Number(v.updatedAt) || 0,
      updatedAt: Number(v.updatedAt) || 0,
      linkedAt: Number(v.linkedAt) || 0,
      linkedDelta: Number(v.linkedDelta) || 0,
    };
  }
  return out;
}

export function loadEmotion(file) {
  const doc = readJson(file, null);
  const affinity = normalizeAffinity(doc?.affinity);
  if (!doc || doc.version !== 2) {
    const m = migrateV1(doc);
    return { ...m, affinity };
  }
  return {
    version: 2,
    baseline: clamp(Number(doc.baseline) || 6.5, SCORE_MIN, SCORE_MAX),
    mood: doc.mood && typeof doc.mood === 'object' ? doc.mood : null,
    history: Array.isArray(doc.history) ? doc.history.slice(-400) : [],
    affinity,
  };
}

/** 今天记过几次心情（只看 history）。 */
export function todayMoodCount(doc, now = Date.now()) {
  const k = dayKey(now);
  return (doc?.history ?? []).filter((h) => dayKey(Number(h.t) || 0) === k).length;
}

const NUDGE_GAP_MS = 4 * 3600 * 1000;
/** 提醒节流：4 小时内只提醒一次（写 sidecar，失败也不影响注入）。 */
function nudgeAllowed(nudgeFile, now) {
  try {
    const j = JSON.parse(fs.readFileSync(nudgeFile, 'utf8'));
    if (j && Number(j.last) && now - Number(j.last) < NUDGE_GAP_MS) return false;
  } catch { /* 没有就算没提醒过 */ }
  try { fs.writeFileSync(nudgeFile, JSON.stringify({ last: now }), 'utf8'); } catch { /* 写不了也照样提醒 */ }
  return true;
}

/** 当下还剩多少心情。冲量按自己的 tau 衰减；渣不衰减。 */
export function currentMood(doc, now = Date.now()) {
  const m = doc?.mood;
  if (!m || (!m.tone && !m.score)) return null;
  const since = Number(m.since) || Number(m.startedAt) || 0;
  const hours = Math.max(0, (now - since) / 3600000);
  const decayHours = Number(m.decayHours) || DEFAULT_DECAY_HOURS;
  const baseline = clamp(Number(m.baseline) ?? Number(doc?.baseline) ?? 6.5, SCORE_MIN, SCORE_MAX);
  const score = clamp(Number(m.score) || baseline, SCORE_MIN, SCORE_MAX);
  const residue = clamp(Number(m.residue) || 0, -2, 0);
  const decay = Math.pow(0.5, hours / (decayHours / 2));
  const impulse = (score - baseline) * decay;
  const effective = clamp(baseline + impulse + residue, SCORE_MIN, SCORE_MAX);
  const faded = Math.abs(impulse) < MIN_EFFECTIVE && hours >= decayHours * 0.5;
  return {
    tone: m.tone || '',
    score: round1(score),
    baseline: round1(baseline),
    residue: Math.round(residue * 100) / 100,
    cause: m.cause || '',
    kind: m.kind || 'neutral',
    since,
    hours: Math.round(hours * 10) / 10,
    effective: Math.round(effective * 100) / 100,
    impulse: Math.round(impulse * 100) / 100,
    faded,
  };
}

/** 这几天的底色：最近 7 天 history 的中位数。 */
export function recentGround(doc, { now = Date.now(), days = 7 } = {}) {
  const from = now - days * 86400000;
  const pts = (doc?.history ?? []).filter((h) => Number(h.t) >= from).map((h) => Number(h.score) || 0).filter(Boolean);
  if (!pts.length) return null;
  const sorted = [...pts].sort((a, b) => a - b);
  const mid = sorted[Math.floor(sorted.length / 2)];
  return { median: round1(mid), samples: pts.length };
}

export function getAffinity(doc, who) {
  const key = String(who ?? '').trim();
  const v = doc?.affinity?.[key];
  return v ? { who: key, ...v } : null;
}

/**
 * 唤醒提示里的几行。只摆事实，不给指令。
 * @param {string} file       emotion.json（只读）
 * @param {string} nudgeFile  4 小时节流的 sidecar（桥接自己的）
 */
export function formatEmotionLines(file, { who = '', now = Date.now(), nudgeFile = '' } = {}) {
  const doc = loadEmotion(file);
  const lines = [];
  const mood = currentMood(doc, now);

  if (mood && !mood.faded) {
    const ageText = mood.hours < 1
      ? `约 ${Math.max(1, Math.round(mood.hours * 60))} 分钟前`
      : `约 ${Math.round(mood.hours)} 小时前`;
    const cause = mood.cause ? `，因为${mood.cause}` : '';
    lines.push(`【你现在的心情】${mood.tone || '说不上来'}${cause}（${ageText}开始的，大概 ${mood.effective}/10，底色 ${mood.baseline}）`);
    if (mood.hours >= 24) {
      lines.push(`【问你一句】这股劲已经 ${Math.round(mood.hours)} 小时了，还在不在？你自己确认一下——还在就留着，散了就用 dfy_mood 改掉或清掉。`);
    }
  } else if (mood && mood.faded) {
    const ground = recentGround(doc, { now });
    const base = ground ? `这几天一直是 ${ground.median}/10 的样子` : `底色是 ${mood.baseline}/10`;
    lines.push(`【你现在的心情】之前那股「${mood.tone || '说不上来'}」已经散了；${base}，没留白。`);
  } else {
    const ground = recentGround(doc, { now });
    if (ground) lines.push(`【你现在的心情】这阵子没有特别的心情，底色 ${ground.median}/10。`);
  }

  // 今天还没记心情 → 提醒一句（4 小时节流）
  const todayN = todayMoodCount(doc, now);
  if (!todayN && nudgeFile && nudgeAllowed(nudgeFile, now)) {
    const h = new Date(now).getHours();
    const last = (doc?.history ?? []).length
      ? Math.round((now - Number(doc.history[doc.history.length - 1].t)) / 86400000)
      : null;
    const since = last === null ? '这还是第一次' : (last <= 0 ? '上次是今天早些时候' : `上次是 ${last} 天前`);
    const tone = h >= 20 ? '今天快过完了' : '今天还没记过心情';
    lines.push(`【记一笔】${tone}（${since}）。有变化就记一条：dfy_mood(score=…, tone=…, cause=…)，一句话就够；没变化不用记。`);
  }

  const aff = getAffinity(doc, who);
  if (aff) {
    const anchor = Number(aff.baseline) || Number(aff.score);
    const shifted = round1(anchor) !== round1(Number(aff.score));
    const bits = [];
    if (shifted) bits.push(`基线 ${round1(anchor)}`);
    const linkedAgo = Number(aff.linkedAt) ? now - Number(aff.linkedAt) : null;
    if (linkedAgo !== null && linkedAgo < 3 * 86400000 && Number(aff.linkedDelta)) {
      const days = Math.round(linkedAgo / 86400000);
      const when = days <= 0 ? '今天' : `${days} 天前`;
      const dir = Number(aff.linkedDelta) > 0 ? '往上松了一点' : '往下沉了一点';
      bits.push(`${when}心情，秤${dir}`);
    } else {
      const last = Math.max(Number(aff.updatedAt) || 0, Number(aff.linkedAt) || 0);
      const idleDays = last ? Math.floor((now - last) / 86400000) : null;
      if (idleDays !== null && idleDays >= 3) bits.push(`${idleDays} 天没动过`);
    }
    const suffix = bits.length ? `（${bits.join('；')}）` : '';
    const noteAt = Number(aff.noteAt) || Number(aff.updatedAt) || 0;
    const noteDays = noteAt ? Math.floor((now - noteAt) / 86400000) : null;
    const notePrefix = aff.note && noteDays !== null && noteDays >= 7 ? `${noteDays} 天前记的：` : '';
    lines.push(`【你对他】大概 ${aff.score}/10${suffix}${aff.note ? ` —— ${notePrefix}${aff.note}` : ''}（这是你自己心里的秤，不是评分表；不用拿它决定说什么）`);
  }
  return lines.join('\n');
}

export { dayKey, NUDGE_GAP_MS };
