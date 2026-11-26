/**
 * voices —— 语音（转写 + 合成）
 * ============================================================================
 * 两个方向，两种接法：
 *   · **收**：别人发语音 → `message:incoming` 拿到音频路径 → 本地 Whisper 转写 →
 *           返回 `{ replaceText }`，桥接拿它当这条消息的正文（对应现用桥接里的 asr 调用）
 *   · **发**：桥接要给她的文字配一条语音 → 通过 `api.provide('tts', …)` 暴露出去，
 *           桥接侧用 `plugins.services('tts')` 取（这不是"事件"，是"能力"）
 *
 * 两个依赖都是**可选**的，没装就降级（不是崩）：
 *   · 转写：`@huggingface/transformers` + `ffmpeg`
 *   · 合成：`@andresaya/edge-tts`（要联网）
 *
 * 口径（沿用原模块）：
 *   · 转写结果**可能错字**，返回时带上「（本地识别，可能有错）」，由调用方决定怎么用
 *   · 合成**失败要如实报错**，不悄悄退回机械音（音色突变比没有语音更吓人）
 *   · 一次最多 500 字
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transcribeFile } from './lib/asr.js';
import { synthesizeToFile, VOICE_CHOICES } from './lib/voice-tts.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ROOT = path.resolve(HERE, '..', '..');

export { transcribeFile, synthesizeToFile, VOICE_CHOICES, BRIDGE_ROOT };

export default {
  id: 'voices',
  hooks: ['message:incoming'],
  config: {
    enabled: true,
    /** 转写模型（首次会从 hf-mirror 下载 ~100MB） */
    model: 'Xenova/whisper-base',
    ffmpegPath: 'ffmpeg',
    /** 语音库目录（合成结果落在 <dir>/tts/）；空 = <桥接>/audio */
    voiceDir: '',
    /** 转写结果后面那句提醒 */
    caveat: '（本地识别，可能有错）',
    transcribeTimeoutMs: 120_000,
  },
  apply(api) {
    const voiceDir = () => path.resolve(api.config.voiceDir || path.join(BRIDGE_ROOT, 'audio'));

    // 能力：桥接发语音时调这个
    api.provide('tts', async (opts = {}) => synthesizeToFile({
      ...opts,
      dir: opts.dir || voiceDir(),
    }));
    api.provide('asr', async (file, opts = {}) => transcribeFile(file, {
      model: api.config.model,
      ffmpegPath: api.config.ffmpegPath,
      log: api.log,
      timeoutMs: api.config.transcribeTimeoutMs,
      ...opts,
    }));

    // 收：语音消息 → 转写
    api.on('message:incoming', async (payload = {}) => {
      if (api.config.enabled === false) return undefined;
      const file = payload.voicePath || payload.audioPath || payload.recordPath || '';
      if (!file) return undefined;
      if (!fs.existsSync(file)) { api.log(`语音文件不存在：${file}`); return undefined; }

      const r = await transcribeFile(file, {
        model: api.config.model,
        ffmpegPath: api.config.ffmpegPath,
        log: api.log,
        timeoutMs: api.config.transcribeTimeoutMs,
      });
      if (!r.ok) { api.log(`转写失败：${r.error}`); return undefined; }
      api.log(`转写完成：${r.text.slice(0, 20)}…（${r.seconds}s / ${r.elapsedMs}ms）`);
      return { replaceText: `${r.text}${api.config.caveat}`, text: r.text, seconds: r.seconds };
    });
  },
};
