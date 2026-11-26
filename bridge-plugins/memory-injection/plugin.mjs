/**
 * memory-injection —— 长期记忆注入（桥接侧插件）
 * ============================================================================
 * 这是唯一一个**不搬代码、而是"接出去"**的插件。
 *
 * 为什么：记忆的淡忘/分级/压缩/注入格式在 DSH 插件 `dsh-dfy-memory` 里是唯一权威，
 * 桥接曾经自己 import 了一份 `memory-store.js`（两边各一份、互相追着改）。
 * 现在桥接只要一段文本：
 *
 *     GET <dsh>/api/dfy-memory/prompt-block  →  { ok, text }
 *
 * 实现约束（重要）：
 *   · `inject` 必须**同步**（在每轮注入的热路径上）→ 它只读缓存
 *   · 真正的取数放在 `tick`（异步、有超时），每 `refreshMs` 刷新一次
 *   · `session:lifecycle` 让缓存立即作废（换会话/压缩后不该沿用旧文本）
 *   · 任何失败（连不上/超时/500/没有 dshBase）→ 退回空串，**不阻断回消息**
 */
import { DEFAULT_DATA as EMOTION_DATA } from '../emotion/plugin.mjs';

/** 从 emotion 插件的默认路径推出 <桥接>/../dsh-dfy-memory，再推 state 目录不必要——
 *  这里只需要桥接根目录，用来找 config.json 拿 dsh.baseUrl。 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ROOT = path.resolve(HERE, '..', '..');
const CONFIG_FILE = path.join(BRIDGE_ROOT, 'config.json');
const ROUTE = '/api/dfy-memory/prompt-block';

function readBridgeDshBase() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
    const base = String(cfg?.dsh?.baseUrl ?? '').trim();
    return base.replace(/\/+$/, '');
  } catch { return ''; }
}

/** 取一次注入块。失败就返回 { ok:false, reason }，不抛。 */
export async function fetchPromptBlock(base, { timeoutMs = 400, fetchImpl = globalThis.fetch, parts = '' } = {}) {
  if (!base) return { ok: false, reason: 'no-base' };
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'no-fetch' };
  const url = `${base}${ROUTE}${parts ? `?parts=${encodeURIComponent(parts)}` : ''}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(50, Number(timeoutMs) || 400));
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, headers: { accept: 'application/json' } });
    if (!res.ok) return { ok: false, reason: `http-${res.status}` };
    const body = await res.json();
    if (!body || body.ok === false) return { ok: false, reason: 'bad-body' };
    return { ok: true, text: String(body.text ?? ''), chars: Number(body.chars) || String(body.text ?? '').length };
  } catch (error) {
    return { ok: false, reason: ctrl.signal.aborted ? 'timeout' : `fetch-${error?.name ?? 'error'}` };
  } finally {
    clearTimeout(timer);
  }
}

export { ROUTE, BRIDGE_ROOT };
// 让 DEFAULT_DATA 这个引用不被摇树掉（同时给测试一个稳定的相对位置锚）
export const MEMORY_STATE_DIR = path.dirname(EMOTION_DATA);

export default {
  id: 'memory-injection',
  hooks: ['inject', 'tick', 'session:lifecycle'],
  config: {
    enabled: true,
    /** DSH 基址；空 = 每轮去 config.json 里读 dsh.baseUrl */
    dshBase: '',
    /** 缓存多久刷一次（记忆块不会一秒一变） */
    refreshMs: 60 * 1000,
    timeoutMs: 400,
    /** '' = 只取记忆；'all' = 让插件拼整块（日记/记忆/心情/承诺/时间感）；也可 'memory,mood' */
    parts: '',
  },
  apply(api) {
    let cache = { text: '', at: 0, ok: false, reason: 'cold' };
    let inflight = null;

    const baseOf = () => String(api.config.dshBase || '').trim().replace(/\/+$/, '') || readBridgeDshBase();

    const refresh = async (now = Date.now()) => {
      const r = await fetchPromptBlock(baseOf(), { timeoutMs: api.config.timeoutMs, parts: api.config.parts });
      // ⚠️ 失败时**不能把 ok 改成 false** ——那等于把已经拿到的文本作废，
      // 一次抖动就会让她的记忆消失一整个刷新周期。失败只标 stale，文本留着。
      cache = r.ok
        ? { text: r.text, at: now, ok: true, stale: false, reason: 'ok' }
        : { ...cache, at: now, stale: Boolean(cache.text), reason: r.reason };
      if (!r.ok) api.log(`取注入块失败（${r.reason}），这轮先用${cache.text ? '上一次的内容' : '空串'}`);
      return cache;
    };

    api.on('tick', async ({ now = Date.now() } = {}) => {
      if (api.config.enabled === false) return undefined;
      if (now - cache.at < Number(api.config.refreshMs || 0)) return undefined;
      if (inflight) return undefined;
      inflight = refresh(now).finally(() => { inflight = null; });
      await inflight;
      return undefined;   // 记忆注入不负责叫她
    });

    api.on('session:lifecycle', () => {
      cache = { text: '', at: 0, ok: false, reason: 'invalidated' };
    });

    api.on('inject', () => {
      if (api.config.enabled === false) return null;
      return cache.ok && cache.text ? cache.text : null;
    });

    // 给桥接/控制台看的一行状态
    api.status = () => ({ ...cache, base: baseOf() });
  },
};
