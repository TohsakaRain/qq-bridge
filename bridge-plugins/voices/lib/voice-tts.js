// voice-tts.js —— 把文字合成成一条语音（Edge TTS，免 API Key）
//
// 为什么不用系统自带的 SAPI：Windows 的中文 SAPI（Huihui/Yaoyao）是拼接音，
// 念「你那边下雨了吗」像导航播报，放给一个有人格的 AI 用，比没有语音更出戏。
// Edge 的神经网络音色（Xiaoxiao 等）才像人说话。
//
// 代价与边界：
//   · 必须联网（ws 到微软的语音服务），断网就合成失败；
//   · **失败要如实报错**，不悄悄退回 SAPI —— 音色突变比没有语音更吓人；
//   · 一次最多 500 字：长了就分几条，语音条本来也不该念论文；
//   · 合成结果落进语音库（<voice.dir>/tts/），之后走和普通音频完全相同的
//     校验/压缩/发送路径，不另开第二条发送链路。
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural';
const MAX_TEXT_CHARS = 500;
// 常见可选音色（全是 zh-CN 女声/男声，风格差别很大，换音色等于换人设）
export const VOICE_CHOICES = Object.freeze([
  'zh-CN-XiaoxiaoNeural',   // 温柔邻家（默认，最稳）
  'zh-CN-XiaoyiNeural',     // 更甜一点
  'zh-CN-YunxiNeural',      // 男声，少年感
  'zh-CN-YunyangNeural',    // 男声，新闻播报
  'zh-CN-liaoning-XiaobeiNeural', // 东北腔
  'zh-CN-shaanxi-XiaoniNeural'    // 陕西腔
]);

let _libPromise = null;
async function loadEdgeTTS() {
  if (!_libPromise) _libPromise = import('@andresaya/edge-tts').then((m) => m.EdgeTTS);
  return _libPromise;
}

function safeVoice(v) {
  const s = String(v ?? '').trim();
  return /^[a-zA-Z]{2,3}-[A-Za-z0-9-]+Neural$/.test(s) ? s : DEFAULT_VOICE;
}

/**
 * 合成一段语音到语音库的 tts/ 子目录。
 * @returns {Promise<{file:string, absPath:string, bytes:number}>} file 是**库内相对路径**
 *          （如 `tts/xxx.mp3`），调用方直接拿它去走原有的解析/发送逻辑。
 */
export async function synthesizeToFile({ text, dir, voice, rate, pitch, volume, timeoutMs = 30000 } = {}) {
  const body = String(text ?? '').trim();
  if (!body) throw new Error('要念的文字是空的');
  if (body.length > MAX_TEXT_CHARS) {
    throw new Error(`一次最多 ${MAX_TEXT_CHARS} 字（收到 ${body.length} 字）：长内容分几条发，别念论文`);
  }
  const libDir = path.resolve(String(dir || 'audio'));
  const ttsDir = path.join(libDir, 'tts');
  fs.mkdirSync(ttsDir, { recursive: true });
  const name = `tts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.mp3`;
  const absPath = path.join(ttsDir, name);

  const EdgeTTS = await loadEdgeTTS();
  const tts = new EdgeTTS();

  // options 只传用户真的配了的，避免给库塞 undefined 让它覆盖默认值
  const opts = {};
  if (rate) opts.rate = rate;
  if (pitch) opts.pitch = pitch;
  if (volume !== undefined && volume !== null) opts.volume = volume;

  const run = (async () => {
    await tts.synthesize(body, safeVoice(voice), Object.keys(opts).length ? opts : undefined);
    await tts.toFile(absPath);
  })();
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`合成超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
    if (timer.unref) timer.unref();
  });
  try {
    await Promise.race([run, guard]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  const st = fs.statSync(absPath);
  if (!st.size) throw new Error('合成出来的文件是空的');
  return { file: `tts/${name}`, absPath, bytes: st.size };
}
