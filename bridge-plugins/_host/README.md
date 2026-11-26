# bridge-plugins —— 桥接侧插件

> ⚠️ 和仓库根下的 `plugins/` **不是一回事**。
> `plugins/` 是 **DSH bundle**（`qq-agent-presets` / `qq-mode-console`，靠 `package.json` 的 `dsh.bundle` 被 DSH 加载），
> 桥接从来不读它。这里放的是**跑在桥接进程里**的插件。

## 加一个新功能 = 新建一个目录

```
bridge-plugins/<id>/
  plugin.mjs     ← 默认导出 { id, hooks, config, apply(api) }
  test.mjs       ← 自己跑：node bridge-plugins/<id>/test.mjs
  <数据文件>      ← 插件自己的数据放自己目录，不要塞桥接的 state/
```

`id` 必须与目录名一致，且形如 `kebab-case`（`[a-z][a-z0-9-]`）。

```js
export default {
  id: 'my-thing',
  hooks: ['inject'],                     // 只声明你要用的事件
  config: { enabled: true },             // 默认值；config.json 的 plugins.<id> 会覆盖它
  apply(api) {
    api.on('inject', () => api.config.enabled ? '这一行会进注入' : null);
  },
};
```

## 五个事件（只有这五个）

| 事件 | 何时 | 能做什么 | 谁在用 |
|---|---|---|---|
| `inject` | 每轮拼注入时 | 返回字符串或字符串数组，追加到注入。**必须同步** | time-sense / emotion / memory-injection |
| `message:incoming` | 收到消息、决定回不回之前 | 旁听（返回 `{wake}` 可请求唤醒） | voices（语音转写） |
| `tick` | 每 60 秒 | 判断时机，返回 `{wake:{reason}}` 叫她 | commitments / emotion |
| `reply:after` | 消息发出去之后 | 记账、核对 | （以后） |
| `session:lifecycle` | 会话建立/切换/压缩 | 让自己的缓存失效 | memory-injection |

## 宿主给的能力（故意做窄）

```js
api.id       // 插件 id
api.config   // 你自己那一片 config（默认值 + config.json 覆盖）
api.log(...) // 带 [plugin:<id>] 前缀的日志
api.on(event, fn)
```

**不给**：会话映射写权限、DSH 客户端、任意文件读写。要发消息/改会话的，提需求再加口子。

## 隔离（比 API 更重要）

- `apply` 抛错 → 该插件停用，其它照跑
- 钩子抛错 → 跳过**这一坨**，不影响这一轮回消息
- `inject` 返回 Promise → 视为违规，不收（热路径不许 async）
- 异步钩子超过 `timeoutMs`（默认 200ms）→ 当次放弃
- 连续失败 `disableAfter` 次（默认 5）→ 自动停用，日志只报一次

## 跑测试

```bash
node bridge-plugins/_host/run-tests.mjs     # 宿主 + 所有插件
node bridge-plugins/_host/loader.test.mjs   # 只跑宿主
node bridge-plugins/time-sense/test.mjs     # 只跑一个插件
```

## 额外：能力（不是事件）

有些功能不是"在某一步插一句"，而是"桥接要调用你"，比如把文字合成语音：

```js
apply(api) {
  api.provide('tts', async ({ text }) => ({ file: 'tts/x.mp3' }));
}
// 桥接侧：const tts = plugins.services('tts'); await tts({ text: '晚安' });
```

`services(name)` 找不到就是 `null`；`serviceList()` 能看谁提供了什么。

## 额外：让我改这条消息的正文

`message:incoming` 的返回值里带 `replaceText` 就会**替换**这条消息的文本（语音转写用的就是这个）：

```js
api.on('message:incoming', async ({ voicePath }) => {
  if (!voicePath) return undefined;
  return { replaceText: '（本地识别）我在呢' };
});
// 桥接侧：const text = await plugins.incomingText({ voicePath });  // 没有插件改写就是 null
```

第一个返回 `replaceText` 的生效；这个钩子的超时预算放宽到 8 秒（转写要几秒），
普通钩子仍是 200ms。

## 接到桥接的 config.json

桥接启动时读 `config.json` 的 `plugins` 段（按插件 id 分片），每个插件拿到的就是自己那一片。
仓库里有一份示例：`config.plugins.example.json`（只含 plugins 段，没有任何密钥），
把它整段抄进 `config.json` 即可。

各插件的配置含义：

| 插件 | 关键项 | 说明 |
|---|---|---|
| `memory-injection` | `dshBase` / `parts` | `dshBase` 是 DSH 的地址；`parts: "all"` 表示让记忆插件一次拼整块（日记→记忆→心情→承诺→时间感）。留空则只取记忆。 |
| `commitments` | `enabled` / `minIntervalMs` | 承诺到点提醒；默认 5 分钟查一次。 |
| `awakening` | `hoursStart` / `hoursEnd` / `minSilentHours` / `dailyMax` | 主动找她的节奏。 |
| `emotion` / `time-sense` | `enabled` | 这两块的内容已经含在 `memory-injection` 的整块里了，**默认关掉避免重复注入**；如果你不用整块、想让它们各自注入，就打开并关掉 `parts: "all"`。 |
| `voices` | `enabled` | 语音转写/合成；需要先有"语音落盘"能力（当前上游还没有）。 |

⚠️ `config.json` 本身不进版本库（有 token 和本机路径），示例文件里也没有任何密钥。
