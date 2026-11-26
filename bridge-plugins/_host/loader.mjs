/**
 * 桥接侧插件宿主（2026-11-26）
 * ============================================================================
 * 为什么有这个：桥接的 13k 行单文件里，我们加的功能（时间感/承诺/情绪/语音/记忆注入）
 * 都是一段段贴进去的函数 + setInterval。这层把它们变成目录：加新功能 = 新建一个目录，
 * bridge.js 只在启动时调一次 loadBridgePlugins()。
 *
 * ⚠️ 和 plugins/ 不是一回事：plugins/ 是 **DSH bundle**（qq-agent-presets 那些），
 *    桥接从来不读它。这里放的是**跑在桥接进程里**的插件。
 *
 * 约定：bridge-plugins/<id>/plugin.mjs 默认导出
 *   { id, hooks: [...], config: {...默认值}, apply(api) }
 *
 * 五个事件（只有这五个，每个都指得出谁在用）：
 *   inject            往注入里加行（**必须同步**，在热路径上）— 时间感/情绪/记忆注入
 *   message:incoming  消息进来、决定回不回之前 — 语音转写
 *   tick              60 秒心跳，可返回 { wake: {...} } 叫她 — 承诺/心情提醒
 *   reply:after       发出去了（成败/延迟已知）— 记账/核对
 *   session:lifecycle 会话建立/切换/压缩后 — 记忆注入的缓存作废
 *
 * 隔离（比 API 更重要）：
 *   · apply 抛错 → 该插件停用，其它照跑
 *   · 钩子抛错 → 跳过**这一个插件的这次贡献**，不影响这一轮回消息
 *   · 异步钩子超过 timeoutMs → 当次放弃
 *   · 连续 disableAfter 次失败 → 自动停用，日志只报一次
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PLUGIN_EVENTS = Object.freeze([
  'inject',
  'message:incoming',
  'tick',
  'reply:after',
  'session:lifecycle',
]);

const SYNC_EVENTS = new Set(['inject']);
const ID_RE = /^[a-z][a-z0-9-]{1,40}$/;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** 扫目录里有哪些插件（只看含 plugin.mjs 的子目录，跳过 _ 开头的）。 */
export function listPluginDirs(dir) {
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return names
    .filter((e) => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('.'))
    .map((e) => ({ id: e.name, file: path.join(dir, e.name, 'plugin.mjs') }))
    .filter((p) => fs.existsSync(p.file));
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`钩子超过 ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 加载并校验所有插件。
 * @param {object} opts
 * @param {string} opts.dir         plugins 根目录（bridge-plugins）
 * @param {object} [opts.config]    bridge config 里 `plugins` 那一节（按 id 分片）
 * @param {number} [opts.timeoutMs] 异步钩子上限，默认 200
 * @param {number} [opts.disableAfter] 连续失败几次停用，默认 5
 */
export async function loadBridgePlugins({ dir, config = {}, log = () => {}, timeoutMs = 200, disableAfter = 5 } = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('loadBridgePlugins 需要绝对的 dir');

  const loaded = [];
  const registry = new Map(PLUGIN_EVENTS.map((e) => [e, []]));
  const mergedConfig = {};
  /** 插件提供的能力：name → { plugin, fn } */
  const services = new Map();

  for (const { id, file } of listPluginDirs(dir)) {
    let mod;
    try {
      mod = await import(pathToFileURL(file).href);
    } catch (error) {
      log(`[plugin] ${id} 加载失败，已跳过：${error?.message ?? error}`);
      continue;
    }
    const plugin = mod?.default;
    if (!isPlainObject(plugin)) { log(`[plugin] ${id} 没有默认导出对象，已跳过`); continue; }
    if (!ID_RE.test(String(plugin.id ?? ''))) { log(`[plugin] ${id} 的 id 不合法，已跳过`); continue; }
    if (plugin.id !== id) { log(`[plugin] ${id} 的 id「${plugin.id}」与目录名不一致，已跳过`); continue; }
    const hooks = Array.isArray(plugin.hooks) ? plugin.hooks : [];
    const unknown = hooks.filter((h) => !PLUGIN_EVENTS.includes(h));
    if (unknown.length) { log(`[plugin] ${id} 声明了未知事件 ${unknown.join(',')}，已跳过`); continue; }
    if (typeof plugin.apply !== 'function') { log(`[plugin] ${id} 没有 apply()，已跳过`); continue; }

    const defaults = isPlainObject(plugin.config) ? plugin.config : {};
    const slice = { ...defaults, ...(isPlainObject(config?.[id]) ? config[id] : {}) };
    mergedConfig[id] = slice;

    const state = { id, failures: 0, disabled: false, applied: false };
    const record = { id, hooks: [...hooks], state, plugin };
    loaded.push(record);

    const api = {
      id,
      config: slice,
      events: PLUGIN_EVENTS,
      /** 提供一个能力给别人用（比如 tts）。桥接侧通过 services(name) 取。 */
      provide(name, fn) {
        if (typeof fn !== 'function') throw new Error(`服务 ${name} 必须是函数`);
        services.set(String(name), { plugin: id, fn });
      },
      // 宿主那边通常只收一个 string，所以这里自己拼好再交出去
      log: (...args) => log(`[plugin:${id}] ` + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')),
      /** 注册一个钩子；声明过的事件才允许注册。 */
      on(event, fn) {
        if (!PLUGIN_EVENTS.includes(event)) throw new Error(`未知事件 ${event}`);
        if (typeof fn !== 'function') throw new Error(`事件 ${event} 的处理函数必须是函数`);
        registry.get(event).push({ record, fn });
      },
    };

    try {
      const maybe = plugin.apply(api);
      if (maybe && typeof maybe.then === 'function') await withTimeout(Promise.resolve(maybe), Math.max(timeoutMs, 2000));
      state.applied = true;
    } catch (error) {
      state.disabled = true;
      log(`[plugin] ${id} apply 失败，已停用：${error?.message ?? error}`);
    }
  }

  const active = (record) => record.state.applied && !record.state.disabled;

  const fail = (record, error, event) => {
    record.state.failures += 1;
    const last = record.state.failures >= disableAfter;
    if (last) record.state.disabled = true;
    log(`[plugin] ${record.id} 的 ${event} 出错（第 ${record.state.failures} 次）${last ? '，已停用' : ''}：${error?.message ?? error}`);
  };

  /** 同步收集 inject 行（热路径：不许 await，不许慢）。 */
  function injectLines(payload = {}) {
    const out = [];
    for (const { record, fn } of registry.get('inject')) {
      if (!active(record)) continue;
      try {
        const value = fn(payload);
        if (value && typeof value.then === 'function') { fail(record, new Error('inject 必须同步'), 'inject'); continue; }
        // ⚠️ 这里必须加花括号：不加的话 `else` 会绑到内层 `if (line)` 上，字符串返回值全被吞掉。
        if (Array.isArray(value)) {
          for (const line of value) if (line) out.push(String(line));
        } else if (value) {
          out.push(String(value));
        }
      } catch (error) { fail(record, error, 'inject'); }
    }
    return out;
  }

  /** 异步事件；返回各插件的结果（失败的已被吞掉并计数）。 */
  async function dispatch(event, payload = {}, { timeoutMs: override = null } = {}) {
    if (!registry.has(event)) throw new Error(`未知事件 ${event}`);
    if (SYNC_EVENTS.has(event)) throw new Error(`${event} 是同步事件，用 injectLines()`);
    const budget = Number(override) > 0 ? Number(override) : timeoutMs;
    const results = [];
    for (const { record, fn } of registry.get(event)) {
      if (!active(record)) continue;
      try {
        const value = await withTimeout(Promise.resolve(fn(payload)), budget);
        if (value !== undefined) results.push({ id: record.id, value });
      } catch (error) { fail(record, error, event); }
    }
    return results;
  }

  return {
    dir,
    config: mergedConfig,
    plugins: loaded.map(({ id, hooks }) => ({ id, hooks: [...hooks] })),
    /** 实时状态（plugins 只是清单，计数是活的，必须用这个看）。 */
    status: () => loaded.map(({ id, hooks, state }) => ({
      id,
      hooks: [...hooks],
      applied: state.applied,
      disabled: state.disabled,
      failures: state.failures,
    })),
    injectLines,
    dispatch,
    /** 取插件提供的能力（找不到就 null）。 */
    services: (name) => services.get(String(name))?.fn ?? null,
    /** 谁提供了什么（控制台用）。 */
    serviceList: () => [...services].map(([name, v]) => ({ name, plugin: v.plugin })),
    /**
     * 让 message:incoming 的插件有机会改写这条消息的文本（语音转写用的就是这个）。
     * 第一个返回 { replaceText } 的生效；超时预算比普通钩子大一档（转写要几秒）。
     */
    async incomingText(payload = {}, { timeoutMs: budget = 8000 } = {}) {
      const results = await dispatch('message:incoming', payload, { timeoutMs: budget });
      const hit = results.find((r) => r && typeof r.value?.replaceText === 'string');
      return hit ? hit.value.replaceText : null;
    },
    /** 控制台/自检用的一行摘要 */
    describe() {
      if (!loaded.length) return '（没有桥接插件）';
      return loaded
        .map(({ id, hooks, state }) => `${state.disabled ? '✗' : state.applied ? '✓' : '·'} ${id}[${hooks.join(',')}]${state.failures ? ` 失败${state.failures}` : ''}`)
        .join('  ');
    },
  };
}
