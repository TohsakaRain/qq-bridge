// asr.js —— 本地语音识别（Whisper，跑在 onnxruntime 上，模型走 hf-mirror）
//
// 为什么需要它：网关的 `get_record_text` 走的是 QQ 自己的语音转文字，实测这个账号
// 一律返回 `ptt translate failed: error=9`（请求本身合法，是服务端不给转）。而本地没有
// 可用的识别引擎（Windows 的 zh-CN SAPI 引擎是空壳，OneCore 引擎 SAPI 调不动），
// GitHub / HuggingFace 直连也不通 —— 最后剩下这条路：transformers.js + hf-mirror 镜像。
//
// 模型选择：whisper-base（q8 量化）。实测对同一段中文，
//   tiny → "嗯,我在,你那邊已經停了沒有"（繁体、漏字）
//   base → "嗯,我在。你那边与停了没有。"（简体、标点对、单字错）
// base 首次要下 100MB 左右，之后本地缓存，3.7 秒音频识别约 1 秒。
//
// 口径：识别结果**可能错字**，返回时带上"（本地识别，可能有错）"由调用方决定怎么用。
// 不做任何"猜意思"的补全——那是她自己的事。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DEFAULT_MODEL = 'Xenova/whisper-base';
const DEFAULT_FFMPEG = 'ffmpeg';
const HF_MIRROR = 'https://hf-mirror.com';
const MAX_SECONDS = 120;      // 语音条本身很短；超长的转写又慢又不准
const SAMPLE_RATE = 16000;

let _pipelinePromise = null;
let _loadedModel = null;

async function loadPipeline(model, log) {
  if (_pipelinePromise && _loadedModel === model) return _pipelinePromise;
  _loadedModel = model;
  _pipelinePromise = (async () => {
    const mod = await import('@huggingface/transformers');
    const { pipeline, env } = mod;
    // 直连 huggingface.co 在这里是不通的，模型必须走镜像
    env.remoteHost = HF_MIRROR;
    env.allowLocalModels = false;
    log?.(`[asr] 加载模型 ${model}（首次会从镜像下载）…`);
    const t0 = Date.now();
    const pipe = await pipeline('automatic-speech-recognition', model, { dtype: 'q8' });
    log?.(`[asr] 模型就绪，耗时 ${Math.round((Date.now() - t0) / 1000)}s`);
    return pipe;
  })();
  _pipelinePromise.catch(() => { _pipelinePromise = null; _loadedModel = null; });
  return _pipelinePromise;
}

/** 音频文件 → 16kHz 单声道 Float32（ffmpeg 解码，省得自己解析各种容器）。 */
function decodeToFloat32(absPath, { ffmpegPath = DEFAULT_FFMPEG } = {}) {
  const out = path.join(os.tmpdir(), `asr-${process.pid}-${Date.now()}.pcm`);
  try {
    execFileSync(ffmpegPath, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', absPath,
      '-ar', String(SAMPLE_RATE), '-ac', '1', '-f', 'f32le', out
    ], { timeout: 30000, windowsHide: true });
    const buf = fs.readFileSync(out);
    const f32 = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
    return f32;
  } finally {
    try { fs.rmSync(out, { force: true }); } catch {}
  }
}

/**
 * 把一段音频文件转成文字。
 * @returns {Promise<{ok:boolean, text?:string, error?:string, seconds?:number, elapsedMs?:number}>}
 */
export async function transcribeFile(absPath, { model = DEFAULT_MODEL, ffmpegPath = DEFAULT_FFMPEG, log = null, timeoutMs = 120000 } = {}) {
  if (!absPath || !fs.existsSync(absPath)) return { ok: false, error: '音频文件不存在' };
  const t0 = Date.now();
  let audio;
  try {
    audio = decodeToFloat32(absPath, { ffmpegPath });
  } catch (e) {
    return { ok: false, error: `音频解码失败：${e?.message ?? e}` };
  }
  const seconds = audio.length / SAMPLE_RATE;
  if (!seconds || seconds < 0.2) return { ok: false, error: '音频太短（不到 0.2 秒）' };
  if (seconds > MAX_SECONDS) return { ok: false, error: `音频太长（${Math.round(seconds)} 秒，上限 ${MAX_SECONDS} 秒）` };

  try {
    const pipe = await loadPipeline(model, log);
    const run = pipe(audio, {
      language: 'chinese',
      task: 'transcribe',
      // 这句提示词的作用是把它拽回简体普通话；不写的话小模型经常吐繁体
      initial_prompt: '以下是普通话的句子，用简体中文。'
    });
    let timer = null;
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`识别超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
      if (timer.unref) timer.unref();
    });
    let out;
    try {
      out = await Promise.race([run, guard]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    const text = String(out?.text ?? out ?? '').trim();
    return { ok: !!text, text, seconds: Math.round(seconds * 10) / 10, elapsedMs: Date.now() - t0, error: text ? undefined : '没识别出内容' };
  } catch (e) {
    return { ok: false, error: `识别失败：${e?.message ?? e}` };
  }
}

/** 模型缓存目录（排查"为什么每次都要下载"时用）。 */
export async function modelCacheDir() {
  try {
    const { env } = await import('@huggingface/transformers');
    return env.cacheDir || '(默认缓存)';
  } catch { return '(未知)'; }
}
