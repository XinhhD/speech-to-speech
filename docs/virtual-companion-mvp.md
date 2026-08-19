# 虚拟陪伴视频通话 MVP 实施说明

> 基线日期：2026-07-29  
> 上游源码：[`huggingface/speech-to-speech@656099a`](https://github.com/huggingface/speech-to-speech/tree/656099a)  
> 目标读者：要在中国大陆或自有服务器部署中文语音陪伴产品的开发者

## 先说清楚范围

这个仓库适合做实时对话主干：浏览器采集麦克风，后端依次执行 VAD、STT、LLM、TTS，再把语音和事件流送回浏览器。当前工作树在原演示页上增加了“阿梨”2D 形象、陪伴者设置和通话状态驱动。

当前版本没有实现以下功能：

- 没有从摄像头或生成式视频模型实时生成女友视频；
- 没有音素级口型、面部骨骼、身体骨骼或动作捕捉；
- 没有从声音韵律反推真实情绪；模型现在可用受限的表演事件明确选择情绪、
  视线、动作和下一段语音风格，文本关键词仅作为不支持工具调用时的降级；
- 没有可直接上线的多供应商注册中心、自动故障切换或统一计费；
- “记忆”开关是前端配置项，不等于已经实现服务端长期记忆；
- 演示环境的直连模式没有产品级用户鉴权和硬额度控制。

因此，当前交付物应称为“带模型编排表演、2D 多状态形象和单图微动的实时
语音通话 MVP”，不能称为写实数字人、实时动捕或完整视频生成系统。

## 已实现的代码

### 语音和对话

上游基线已经包含：

- 队列式 `VAD → STT → LLM → TTS` 处理；
- OpenAI Realtime 兼容的 `/v1/realtime` WebSocket 接口；
- 可选的 `POST /v1/realtime/calls` WebRTC 握手；
- 用户说话开始/结束、实时或最终转写、助手文本、音频分片、工具调用和 `response.done` 等事件；
- 用户插话时取消旧一轮 LLM/TTS 输出；
- `--num_pipelines` 多实例池；一个 pipeline 同时只服务一个会话；
- 本地模型、OpenAI-compatible LLM 和多种 STT/TTS 后端。

协议和事件范围以仓库的 [Realtime Engine README](../src/speech_to_speech/api/openai_realtime/README.md) 为准。这个服务实现的是兼容协议和串联式语音流水线，不是 OpenAI 托管的原生 speech-to-speech 模型。

### 浏览器演示

`demo/` 包含 FastAPI 静态站点和浏览器客户端：

- WebSocket 为本地默认传输；
- 设置 `SPEECH_TO_SPEECH_URL` 后可选择 WebRTC；
- `/api/calls` 只向环境变量指定的地址转发 SDP，不接受浏览器传入任意上游地址；
- 浏览器显示对话记录，支持插话、摄像头快照工具和可选网页搜索；
- 麦克风需要 HTTPS 或 `localhost` 安全上下文。

完整的网络模式、Docker 地址差异和 ICE 配置见 [`demo/README.md`](../demo/README.md)。

### 当前 2D 形象

当前工作树使用四张 JPEG 状态图（设计原稿另存于 `docs/design/`）：

| 资产 | 用途 |
| --- | --- |
| `demo/assets/avatar/ali-natural.jpg` | 未命中其他规则时的默认表情 |
| `demo/assets/avatar/ali-speaking.jpg` | 助手正在说话 |
| `demo/assets/avatar/ali-happy.jpg` | 用户或助手文本命中积极语义时的覆盖表情 |
| `demo/assets/avatar/ali-caring.jpg` | 文本命中难过、焦虑、安慰等语义，或连接错误时的表情 |

`AvatarController` 将页面状态映射到这些图层，并读取中英文用户/助手
转写中的少量关键词。`ai-speaking` 默认使用 `speaking`；关键词表情可暂时
覆盖它，用户选定的当前情绪则作为其他状态的回退。控制器还管理字幕、通话
计时、设置抽屉和本地持久化。用户可修改名称、预设风格、动作幅度、当前
情绪、角色设定、回复长度和记忆开关，也可上传本地图像。

内置形象使用四表情交叉淡化，并用轻量 CSS 消费点头、摇头、侧倾和靠近等
粗粒度动作。自定义照片则由本地 Canvas 2D
`PortraitRig` 重复绘制同一张图，根据实际扬声器输出的统一
`output-level` 事件做轻微张嘴、眨眼、视线、呼吸和头部微动。WebSocket
与 WebRTC 使用同一事件契约；模型发出 `response.done` 后，只要播放队列
仍有尾音，形象仍保持说话。用户可手动标定脸部左右位置、眼睛高度和大小，
解决横图在手机端 `cover` 裁切时的偏移。

上传文件限定为 JPG、PNG、WebP 或 AVIF，小于 2 MiB，且真实解码后不得
超过 2400 万像素；图片只以 Data URL 保存在当前浏览器的
`localStorage`，不会发送给语音供应商。这里仍是“同图语音响应”，不会凭空
生成新的牙齿、嘴型、肌肉表情或身体动作，不能称为音素级口型。后续渲染器
应继续消费同一组状态、表达和音频事件，避免把表情逻辑写死在供应商协议里。

### 模型编排的表演事件

浏览器始终向支持工具调用的会话注册内部工具
`set_avatar_performance`。它不是用户可开关的搜索/摄像头工具，也不会显示
在聊天记录中。参数只有六项：

```json
{
  "emotion": "warm",
  "gesture": "nod",
  "gaze": "user",
  "delivery": "soft",
  "intensity": 0.6,
  "duration_ms": 1800
}
```

所有枚举、数值范围、必填字段和额外字段都在浏览器运行时再次严格校验；
Realtime 的函数调用 schema 不是 Structured Outputs，不能只相信模型生成
符合 JSON Schema。非法参数只返回固定错误，不会被拼进提示词、CSS 或日志。

表演工具是一个静默的前置步骤：模型当前响应只调用工具，浏览器写回
`function_call_output`，然后创建下一段真正说话的响应。cue 先暂存，等该
continuation 的 `response.created` 才绑定并激活；`response.done` 后还会
等待实际扬声器尾音归零再清除。`duration_ms` 控制手势包络和无音频时的
兜底窗口；一旦确实开始播放，情绪基调会保持到尾音结束，丢失生命周期事件
时由更长的 watchdog 回收。用户插话、取消、断线或新会话会立即清空暂存
cue、排队的 `response.create` 和未提交的工具结果。同一源响应有多个工具时，
会等所有工具完成或超时后同步写回结果，并且只创建一次 tool-free
continuation。已经写入 conversation 的 `function_call_output` 无法随插话
原子回滚，后续仍可能作为历史上下文存在。

`delivery` 通过白名单化的 response-local instructions 控制下一段回复的
语气，例如 soft、bright、reassuring。它属于模型可遵循的语音提示，不是
可验证的声学控制：OpenAI Realtime 没有为这里提供音素时间轴、基频曲线或
每句确定性的情绪参数，因此不能承诺严格音高、语速或 viseme 对齐。托管
OpenAI Realtime 可以把它作为原生语音的软提示；当前自托管
`VAD → STT → LLM → TTS` 链路只有 LLM 会读取这段 instruction，现有 TTS
handler 不会按回合动态消费 cue，因此主要影响措辞。要让声学语态真正联动，
还需要 TTS performance adapter；例如现有 Qwen3-TTS 的 `instruct` 是在
handler 启动时固定的。

## 推荐架构

```mermaid
flowchart LR
    Browser["浏览器<br/>麦克风、字幕、AvatarRenderer"] -->|HTTPS 登录、会话签发、SDP| Gateway["应用网关<br/>鉴权、限流、审计"]
    Gateway --> Broker["SessionBroker<br/>选择引擎、下发受限配置"]
    Broker --> Endpoint["会话端点"]
    Browser -->|WebRTC 或 WSS 音频与事件| Endpoint
    Endpoint --> Chained["ChainedEngine<br/>当前仓库"]
    Endpoint --> Native["NativeRealtimeEngine<br/>后续可选"]
    Chained --> VAD["VAD"]
    VAD --> STT["STTProvider"]
    STT --> LLM["LLMProvider"]
    LLM --> TTS["TTSProvider"]
    Native --> Realtime["原生实时语音供应商"]
    Chained --> Events["规范化会话事件"]
    Native --> Events
    Events --> Avatar["AvatarController<br/>状态、字幕、表情、音量"]
```

这是逻辑关系，不要求应用网关转发每个音频包。WebRTC 完成信令后，媒体通常在浏览器和会话端点之间传输；应用网关负责登录、短期凭据或 SDP、配额和可用配置。WSS 是否经过反向代理取决于部署拓扑。

建议保留两个并列的引擎：

```text
ConversationEngine
├── ChainedEngine
│   ├── STTProvider
│   ├── LLMProvider
│   └── TTSProvider
└── NativeRealtimeEngine
```

当前仓库属于 `ChainedEngine`。OpenAI Realtime、Qwen-Omni-Realtime 等端到端服务属于 `NativeRealtimeEngine`。不要把端到端模型伪装成三段独立供应商，否则插话、上下文、音频计费和工具调用的状态会变得难以维护。

两个引擎统一输出下列应用事件，头像层只消费这些事件：

```text
speech.started / speech.stopped
transcript.partial / transcript.final
assistant.text.delta
assistant.audio.started / assistant.audio.level / assistant.audio.done
assistant.performance / assistant.expression
turn.cancelled / turn.done
usage / error
```

供应商清单还应记录 `streaming`、`barge_in`、`tool_calling`、语言、采样率、音色定制、首包延迟等级、价格等级、并发限制和健康状态。本 MVP 只允许在新会话或完整 turn 边界切换供应商，不支持在同一段 PCM 中途换后端。

## 快速启动

### 1. 固定上游版本

新建分支前先固定上游提交：

```bash
git clone https://github.com/huggingface/speech-to-speech.git
cd speech-to-speech
git switch --detach 656099a
```

`656099a` 只是上游语音基线，不包含本工作树新增的虚拟陪伴界面。若从零开始，应先固定该提交，再应用本项目的 companion 改动。若已经在本项目工作树中，不要重新执行 `git switch`，否则未提交的本地改动可能被阻止或覆盖。

安装默认依赖和 WebRTC 可选依赖：

```bash
uv sync --extra webrtc
```

如果要用 Paraformer 中文识别，再加：

```bash
uv sync --extra paraformer --extra webrtc
```

Python 版本要求为 3.10 及以上。Linux 上的 Qwen3-TTS wheel 与 CUDA 版本要匹配，具体限制见上游 [Installation](https://github.com/huggingface/speech-to-speech/blob/656099a/README.md#installation)。

### 2. 启动后端

先用默认的“本地 STT + OpenAI LLM + 本地 TTS”验证通话。这里的 `OPENAI_API_KEY` 必须是 OpenAI Platform API key。这个组合用于检查端到端连接，不作为中文识别质量基线：

```bash
export OPENAI_API_KEY="..."

uv run speech-to-speech \
  --mode realtime \
  --stt parakeet-tdt \
  --llm_backend responses-api \
  --tts qwen3 \
  --responses_api_api_key "$OPENAI_API_KEY" \
  --responses_api_stream \
  --enable_live_transcription
```

默认地址为 `ws://127.0.0.1:8765/v1/realtime`。第一次启动会下载模型，所需时间和磁盘空间取决于所选模型。

#### CLIProxyAPI 方案 A：原生 Codex Live WebRTC（实验性）

本节使用
[CLIProxyAPI v7.2.104](https://github.com/router-for-me/CLIProxyAPI/releases/tag/v7.2.104)
提供的 Codex Live `/v1/realtime/calls` 兼容入口。这里必须固定该版本；
它是第三方项目和实验性兼容路径，不是 OpenAI Realtime API，也不因为社交
媒体上的推荐而获得 OpenAI 的兼容性或支持承诺。上线前要自行审查源码、
版本变更、账号条款和数据流。

先在 CLIProxyAPI 自己的 `config.yaml` 中只监听回环地址，并设置强随机
客户端密钥：

```yaml
host: "127.0.0.1"
port: 8317

api-keys:
  - "替换为至少-32-随机字节"

codex:
  live-media-relay:
    enabled: false
```

可以用 `openssl rand -hex 32` 生成密钥。配置文件和 OAuth 文件都不得放进
本仓库。按 CLIProxyAPI 的 OAuth 流程登录并启动固定版本的可执行文件：

```bash
/path/to/CLIProxyAPI --config /absolute/path/to/config.yaml --codex-login
/path/to/CLIProxyAPI --config /absolute/path/to/config.yaml
```

本机 standalone 模式建议保持 `live-media-relay.enabled: false`，并且不要
传 `-home-jwt`：媒体直连延迟更低，CLIProxyAPI 只保留一个最多一小时过期的
小型 session 映射。如果以后启用 CLIProxyAPI Home，则必须打开 media relay，
或自行实现并验证 sideband 生命周期；否则一次账号 selection 可能持续占用
到一小时过期。

另开终端启动演示页：

```bash
export REALTIME_PROVIDER=cliproxyapi
export CLIPROXYAPI_BASE_URL=http://127.0.0.1:8317
export CLIPROXYAPI_API_KEY="与-config.yaml-api-keys-相同的随机密钥"

# 可选覆盖；这些是本 demo 接入的默认值。
export CLIPROXYAPI_REALTIME_MODEL=gpt-live-1-codex
export CLIPROXYAPI_REALTIME_VOICE=marin
export CLIPROXYAPI_OPENAI_ALPHA=quicksilver=v2
export CLIPROXYAPI_ENABLE_EXPERIMENTAL_LIVE=1

uv run uvicorn --app-dir demo server:app --host 127.0.0.1 --port 7860
```

浏览器只把 SDP 发给同源 `/api/calls`；FastAPI 后端添加
`CLIPROXYAPI_API_KEY`，再转发到固定的回环
`/v1/realtime/calls`。密钥、OAuth token 和认证文件都不会下发给
JavaScript。回环 HTTP 默认可用，不要设置
`CLIPROXYAPI_ALLOW_INSECURE_HTTP=1`；这个开关只是可信私网的显式逃生口，
远程 CLIProxyAPI 应使用 HTTPS。

`CLIPROXYAPI_ENABLE_EXPERIMENTAL_LIVE=1` 是明确的实验开关，防止这个不受
支持的路径意外显示为 ready。它不会生成 `X-Oai-Attestation`：CLIProxyAPI
只负责透传该头，新鲜且已签名的 attestation 只能由官方 Codex 桌面宿主生成。
不得伪造、复制或重放这种 token。因此普通浏览器会话通常应该使用方案 B。

重启 Uvicorn 后执行：

```bash
curl -fsS http://127.0.0.1:7860/api/config | python -m json.tool
```

应看到 `realtimeProvider=cliproxyapi`、`realtimeReady=true` 和 `rtc=true`。
这个模式不能同时设置 `SPEECH_TO_SPEECH_URL` 或 `LOAD_BALANCER_URL`。

这个配置检查只能证明实验路径和本地代理密钥已启用，不能在没有真实 WebRTC
offer 的情况下预检 Codex Live access。如果第一次通话返回
`Voice session access denied`，修改 `Originator`、session ID 或本地 API key
不会补上缺失的上游权限；请直接改用下面的方案 B。演示页会显示这个明确原因，
不再只显示笼统的 502。

#### CLIProxyAPI 方案 B：只接自托管 s2s 的 LLM 层（稳定回退）

这条路径仍由本仓库执行 `VAD → STT → LLM → TTS`，CLIProxyAPI 只处理
Responses 文本和工具调用，不经过实验性的 Codex Live SDP/媒体桥。账号没有
Voice session access 时，推荐使用这条路径。

Apple Silicon 首次安装先运行：

```bash
uv run python scripts/setup_cliproxyapi_local.py
```

安装器会下载并双重校验固定版本的 CLIProxyAPI、生成仅绑定回环地址的本地配置。
随后执行安装器打印的 `-codex-login` 命令，完成一次 Codex OAuth，再启动整个
稳定栈：

```bash
uv run python scripts/run_cliproxyapi_s2s_local.py
```

这个 runner 会按需启动固定版本代理，验证 `gpt-5.4-mini` 确实在模型列表，
再启动实时语音后端和 <http://127.0.0.1:7860/> 演示页。代理 key 只通过
子进程环境传递，不出现在命令行参数里。Apple Silicon 第一次运行会下载
Whisper Tiny 和 6-bit Qwen3-TTS，合计约 2.8 GB；后续启动复用 Hugging
Face 缓存。看到 `Ready` 后打开根地址；`?preview=1` 只做静态形象预览，
不会申请麦克风或建立实时会话。终端中按 Ctrl-C 会关闭 runner 自己创建的进程。

手动启动时，先确认
固定版本的 CLIProxyAPI 已完成 OAuth 并运行，然后选择 `/v1/models` 返回的
文本模型：

```bash
export CLIPROXY_API_KEY="与-config.yaml-api-keys-相同的随机密钥"
curl -fsS \
  -H "Authorization: Bearer $CLIPROXY_API_KEY" \
  http://127.0.0.1:8317/v1/models
export CLIPROXY_MODEL="替换为返回的文本模型"
```

启动语音后端：

```bash
uv run speech-to-speech \
  --mode realtime \
  --stt parakeet-tdt \
  --llm_backend responses-api \
  --model_name "$CLIPROXY_MODEL" \
  --responses_api_base_url "http://127.0.0.1:8317/v1" \
  --responses_api_api_key "$CLIPROXY_API_KEY" \
  --responses_api_stream \
  --no_responses_api_disable_thinking \
  --stream_batch_sentences 1 \
  --tts qwen3 \
  --qwen3_tts_speaker Serena \
  --qwen3_tts_language auto \
  --enable_live_transcription
```

`--no_responses_api_disable_thinking` 很重要：它阻止本仓库向 CLIProxyAPI
注入供应商特定的 `chat_template_kwargs.enable_thinking=false` 字段。若所选
模型或版本的 Responses 流式工具调用不兼容，只把
`--llm_backend responses-api` 改为 `--llm_backend chat-completions`；两种
后端共用同一组 `--responses_api_*` 连接参数。

然后按下一节启动 `demo/`，设置：

```bash
export REALTIME_PROVIDER=speech-to-speech
export SPEECH_TO_SPEECH_URL=ws://127.0.0.1:8765/v1/realtime
```

浏览器只连接本仓库的实时语音后端，拿不到 CLIProxyAPI 客户端密钥。

NVIDIA GPU 上的中文全本地试验可使用：

```bash
uv run speech-to-speech \
  --mode realtime \
  --stt paraformer \
  --llm_backend transformers \
  --model_name "Qwen/Qwen3-4B-Instruct-2507" \
  --tts qwen3 \
  --qwen3_tts_speaker Serena \
  --qwen3_tts_language auto \
  --device cuda
```

该命令只给出仓库已有后端的组合方式。显存占用、实时率和中文效果必须在目标 GPU、驱动和 CUDA 版本上实测；不要据此承诺并发数或首包延迟。Apple Silicon 可按上游 [Local Mac](https://github.com/huggingface/speech-to-speech/blob/656099a/README.md#local-mac) 的 MLX 组合调整，但演示页需要保留 `--mode realtime`。

### 3. 启动 `demo/`

另开终端：

```bash
uv pip install -r demo/requirements.txt
export SPEECH_TO_SPEECH_URL="ws://127.0.0.1:8765/v1/realtime"
uv run uvicorn --app-dir demo server:app --reload --port 7860
```

打开 <http://localhost:7860/>，允许麦克风后开始通话。先验证 WebSocket。需要测试 WebRTC 时，保留固定的 `SPEECH_TO_SPEECH_URL`，在设置里切换传输；跨公网部署还要同时配置浏览器侧 `RTC_ICE_SERVERS` 和后端 `SPEECH_TO_SPEECH_ICE_SERVERS`，通常还需要 TURN。

快速排错：

```bash
websocat ws://127.0.0.1:8765/v1/realtime
```

连接后应立即收到 `session.created`。如果浏览器通过局域网 IP 访问 HTTP 页面，麦克风会被浏览器拒绝；改用 `localhost` 或 HTTPS。

## 中文本地与云供应商

先选择一条主路径并做录音集评测，再决定是否增加备用供应商。当前代码直接支持的范围与“供应商提供某个 API”不是一回事。

| 选择 | 推荐组合 | 当前接入状态 | 适用条件 |
| --- | --- | --- | --- |
| 中文全本地 | [FunASR/Paraformer](https://github.com/modelscope/FunASR) + Qwen Instruct + [Qwen3-TTS](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice) | 仓库已有 `paraformer`、`transformers`/`mlx-lm`、`qwen3` | 有可控 GPU，希望音频不离开自有环境 |
| 多语言本地 | [faster-whisper](https://github.com/SYSTRAN/faster-whisper) + Qwen/其他本地 LLM + Qwen3-TTS、[Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) 或 [Pocket TTS](https://github.com/kyutai-labs/pocket-tts) | 仓库已有对应适配器 | 需要多语言；中文专有名词仍要单独评测 |
| 阿里云百炼 | Qwen OpenAI-compatible LLM；或 Qwen Realtime ASR/TTS/Omni | 代码层已有通用 Responses/Chat Completions 适配器，但本仓库尚无百炼端到端验收记录；语音和 Omni 需要新增适配器或 `NativeRealtimeEngine` | 中国大陆网络和中文模型优先 |
| 腾讯云 | WebSocket 实时 ASR + 流式 TTS + 自选 LLM | 需要新增 STT/TTS 适配器 | 需要方言、行业模型或已有腾讯云账户 |
| 火山引擎 | 豆包语音识别/合成或端到端语音服务 | 需要新增适配器或 `NativeRealtimeEngine` | 需要情感音色、声音复刻或已有火山账户 |
| OpenAI API | Responses API 作为串联 LLM；或 Realtime 作为原生引擎 | Responses 可直接配置；原生 Realtime 应单独实现 | 服务地区、数据处理条款和网络条件满足要求 |
| CLIProxyAPI v7.2.104 | Codex OAuth 的 Responses 兼容 LLM；或实验性 Codex Live | Responses 可接现有 `responses-api`；Codex Live 已接 demo 的固定 SDP 代理 | 仅本机试验，能够接受第三方兼容层和账号条款风险 |

供应商与项目入口：

- 阿里云百炼提供 [OpenAI-compatible 接口](https://www.alibabacloud.com/help/en/model-studio/what-is-model-studio)、[Responses 接口](https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-responses)、[Qwen-Omni-Realtime](https://help.aliyun.com/zh/model-studio/realtime) 和 [实时 TTS](https://help.aliyun.com/zh/model-studio/realtime-tts-user-guide)。不同地域的 API key、地址、模型和价格可能不同；兼容接口只处理其文档列出的参数，接入前要验证本仓库所用字段和事件。
- 腾讯云提供 [实时 ASR WebSocket](https://cloud.tencent.com/document/api/1093/48982) 和 [流式 TTS WebSocket](https://cloud.tencent.com/document/api/1073/108595)。
- 火山引擎提供 [豆包语音 TTS](https://www.volcengine.com/docs/6561/79817?lang=zh)；具体音色、情感、复刻资格和接口形态以控制台和当期文档为准。
- 自托管 OpenAI-compatible LLM 可选 [vLLM](https://github.com/vllm-project/vllm) 或 [llama.cpp](https://github.com/ggml-org/llama.cpp)。先验证供应商是否真的实现本仓库使用的 Responses 参数；“兼容 OpenAI”不代表所有字段和事件都相同。
- CLIProxyAPI 的功能范围和 OAuth 说明见其 [中文 README](https://github.com/router-for-me/CLIProxyAPI/blob/v7.2.104/README_CN.md)，本项目使用的 `host`、`api-keys` 和 `codex.live-media-relay` 以固定版本的 [配置样例](https://github.com/router-for-me/CLIProxyAPI/blob/v7.2.104/config.example.yaml) 为准。

每个云服务都需要它自己的 API 凭据。不要把阿里云 Coding Plan、某个 IDE 套餐或其他开发工具订阅当作自定义应用的通用 API 额度；供应商可能明确限制此类密钥只能用于编程工具。

## 官方 API：Codex / ChatGPT 账号不能替代 Platform API key

ChatGPT 登录、Codex 登录和 OpenAI Platform API 是不同的产品入口：

- Codex 客户端可选择“用 ChatGPT 登录”或“用 API key 登录”，但这只说明 Codex 客户端如何鉴权，见 [Codex authentication](https://learn.chatgpt.com/docs/auth)；
- [ChatGPT 与 API 分开计费](https://help.openai.com/en/articles/8156019)，ChatGPT Plus、Pro、Business 或 Codex 席位不会自动给这个应用提供 API 额度；
- 官方 OpenAI 模式不得读取、分发或把浏览器 Cookie、ChatGPT 登录态、`~/.codex/auth.json`、Codex access token 用作模型 API 鉴权。Codex access token 可用于官方允许的可信自动化，但不能替代一般 OpenAI API 所需的 Platform API key；
- 不要让最终用户共用开发者个人 key。OpenAI 明确要求 [API key 不得放入浏览器或移动端](https://help.openai.com/en/articles/5112595-best-practices-for-api-key-safety)。

生产环境应为 dev、staging、prod 分别建立 API project 和服务账号，给每个环境单独的 key、权限、预算告警和轮换流程。OpenAI 的 [API projects 文档](https://help.openai.com/en/articles/9186755-managing-your-work-in-the-api-platform-with-projects) 说明了 project-scoped service account、key 权限、模型限制和费用限制。第三方云也使用各自的服务端凭据。本地模型不需要云账号。

上面的官方边界不等于 CLIProxyAPI 获得了官方 API 资格。CLIProxyAPI 是
第三方 OAuth 兼容层：若选择它，只允许 CLIProxyAPI 自己在独立的
`auth-dir`（默认 `~/.cli-proxy-api`）保存 OAuth 文件；本仓库、浏览器、
日志、Docker 镜像和 Git 都不得读取、复制或提交这些文件。CLIProxyAPI 的
`api-keys` 只是本应用到本机代理的客户端密钥，也必须只留在服务端。把该
第三方进程视为能够访问账号内容的高信任组件，并自行承担接口变化、服务
条款、账号和可用性风险。

## OpenAI Realtime 的浏览器鉴权

这一节针对“浏览器直连 OpenAI 托管 Realtime”，不针对本地 `speech-to-speech` 兼容服务。

OpenAI 当前建议浏览器和移动端使用 WebRTC，服务端到服务端使用 WebSocket。浏览器有两种官方握手方式，见 [Realtime API with WebRTC](https://developers.openai.com/api/docs/guides/realtime-webrtc)：

1. 应用后端用标准 API key 调用 `POST /v1/realtime/client_secrets`，只把短期 client secret 返回浏览器；
2. 浏览器把 SDP offer 发给应用后端，后端用标准 API key 调用 `POST /v1/realtime/calls`，再把 SDP answer 返回浏览器。

两种方式二选一即可。临时 secret 路线让浏览器携带短期凭据直接向 OpenAI
提交 SDP；统一 SDP 路线让应用后端参与一次建连握手，但音频和 data channel
协商完成后仍是浏览器与 OpenAI 的 WebRTC 连接。当前仓库选择第二种，因此
前端不需要、也不会收到任何 OpenAI secret。

标准 API key 始终只存在于可信后端。会话签发接口至少要做：

- 校验本应用的登录态；
- 校验 `Origin`，并按所用认证方式处理 CSRF；
- 限制每用户并发、每分钟签发数、单次通话时长和每日费用；
- 限制 SDP/body 大小和 `Content-Type`；
- 在服务端固定或白名单控制 model、voice、tools、instructions；
- 不记录标准 key、临时 secret、完整 SDP 或原始音频；
- 给 OpenAI 请求附加由后端生成的、稳定且不可反查的 `OpenAI-Safety-Identifier`，例如带服务端盐的用户 ID 哈希；
- key 放在 Secret Manager 或运行时环境变量中，定期轮换并设置 usage 告警。

当前仓库已经实现 `REALTIME_PROVIDER=openai` 的统一 SDP 代理，同时保留
`speech-to-speech` 自托管分支：

- OpenAI 标准 key、固定上游地址、模型配置和 `Location` call ID 都只留在服务端；
- SDP 在真正读取流时限制为 256 KiB，只接受 `application/sdp`，并校验同源或显式允许的 `Origin`；
- SQLite 在请求 OpenAI 前原子预留额度，同时限制每身份签发频率和并发数；失败握手全额退款；
- HF PRO/组织身份不会自动变成 OpenAI 无限额度；OpenAI 模式默认给所有 tier 设置有限日额度，
  只有运营方显式配置 `OPENAI_UNLIMITED_TIERS` 才能放开；
- 公网模式默认要求 OAuth 登录、持久化 usage DB 和稳定 `USAGE_HASH_SECRET`；匿名调用必须通过
  `OPENAI_ALLOW_ANONYMOUS=true` 显式开启，定位为本机开发能力；
- 浏览器只得到随机应用 session ID，并持续发送有所有权校验的 heartbeat。结束、额度耗尽或 heartbeat
  超时后，服务端使用固定地址调用
  `POST /v1/realtime/calls/{call_id}/hangup`；
- 前端在托管模式强制 WebRTC、隐藏自定义上游地址，并把本地 Qwen 音色切换为 OpenAI 合法音色。
  自定义 OpenAI voice ID 以 `voice_...` 保存到选择器，发送协议时转换为 `{id: "voice_..."}`。

本机验证命令：

```bash
mkdir -p .local
export REALTIME_PROVIDER=openai
export OPENAI_API_KEY="..." # OpenAI Platform project key，不是 Codex 登录态
export OPENAI_ALLOW_ANONYMOUS=true
export USAGE_HASH_SECRET="$(openssl rand -hex 32)"
export USAGE_DB_PATH="$PWD/.local/s2s-usage.sqlite3"
uv run uvicorn --app-dir demo server:app --host 127.0.0.1 --port 7860
```

另一个终端执行：

```bash
curl -fsS http://127.0.0.1:7860/api/config | python -m json.tool
```

必须看到 `realtimeProvider=openai`、`realtimeReady=true`、`rtc=true`。若
`realtimeProvider` 字段不存在，说明仍连着修改前启动的旧进程；环境变量在
进程启动时读取，必须停止旧 Uvicorn 后重启。`missing_api_key`、
`auth_unavailable` 和 `usage_guard_unavailable` 分别指出缺失的配置。

目前工具调用和个性 instructions 仍通过浏览器 data channel 更新，适合这个无高权限工具的 MVP。若后续把付费、
写操作或私有数据工具接入角色，应按 OpenAI 的
[server-side controls](https://developers.openai.com/api/docs/guides/realtime-server-controls)
增加 sideband WebSocket，把工具执行和不可被客户端覆盖的业务规则迁到服务端。

## Avatar 路线

### 当前：2D 状态资产 + 单图微动

MVP 保留四张状态图，并让自定义照片使用 `PortraitRig`。表演驱动层只依赖
`AppState`、表达和实际输出音量，不依赖 WebSocket 或 WebRTC 的内部事件。
验收重点是状态不残留：

- `ai-speaking` 开始时切到 `speaking`；
- `response.done` 不截断仍在播放的尾音；实际输出静音后才结束张嘴；
- 取消、断线和错误后清空输出强度并回到 `natural`；
- `happy` / `caring` 只做短时覆盖，不阻止说话状态结束；
- 上传前验证类型、字节数、解码和像素上限，失败时在定制抽屉显示错误；
- `prefers-reduced-motion` 下关闭头部、视线、呼吸和眨眼等非必要位移；
- 360 px 宽度下字幕、设置抽屉和结束通话按钮仍可操作。

当前音量包络驱动的是近似张嘴，只表示实际播放强度，不是音素级口型。若
TTS 返回字词、音素或时间戳，应优先使用供应商时间轴，并在插话时清空未
播放的 viseme 队列。

### 下一阶段：VRM + `three-vrm`

[VRM 1.0](https://github.com/vrm-c/vrm-specification/blob/master/specification/VRMC_vrm-1.0/README.md) 基于 glTF 2.0，定义了 humanoid、表情、视线、弹簧骨骼和模型元数据。[`@pixiv/three-vrm`](https://github.com/pixiv/three-vrm) 可在 Three.js 中加载和控制 VRM，代码使用 MIT 许可证。

推荐按以下顺序替换渲染层：

1. 新建 `AvatarRenderer` 接口，保留 `setState`、`setExpression`、`setAudioLevel`、`reset` 和 `destroy`；
2. 用 `GLTFLoader + VRMLoaderPlugin` 加载一个已获授权的 `.vrm`；
3. 用 `VRMExpressionManager` 映射 `natural`、`happy`、`caring`、眨眼和口型；
4. 用 `VRMLookAt` 做低幅度视线跟随，用 `AnimationMixer` 播放 idle 和少量手势；
5. 将输出音频时间轴映射到 viseme；没有音素时才使用 RMS 近似；
6. 页面失焦、通话结束或 `prefers-reduced-motion` 时降低或停止渲染；
7. 记录 WebGL 帧率、显存、移动端温升和耗电，再决定模型面数、纹理大小和帧率。

### 开源方案取舍

| 方案 | 许可证与运行位置 | 适合本项目的定位 |
| --- | --- | --- |
| [MediaPipe Face Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker/web_js) | MediaPipe 代码 Apache-2.0；浏览器可检测 landmarks、blendshapes 和变换矩阵 | 下一步替代手工面部定位，也可把用户摄像头表情映射到 VRM；它本身不生成说话人视频 |
| [`three-vrm`](https://github.com/pixiv/three-vrm) + [VRM 1.0](https://github.com/vrm-c/vrm-specification/blob/master/specification/VRMC_vrm-1.0/README.md) | `three-vrm` MIT；浏览器 WebGL/WebGPU | 本项目优先的可控实时路线：表情、视线、骨骼、弹簧骨骼和 viseme 都有稳定控制面 |
| [Live2D Cubism SDK for Web](https://docs.live2d.com/en/cubism-sdk-manual/cubism-sdk-for-web/) | Framework/Samples 可见，但 Cubism Core 不开源；商业发布可能需要 [Release License](https://www.live2d.com/en/sdk/license/) | 适合有专业 2D 拆图和绑定资产的产品，不应列为“完全开源零许可成本” |
| [LivePortrait](https://github.com/KlingAIResearch/LivePortrait) | 代码 MIT；官方许可证提示随附 InsightFace 模型为非商业研究用途，商业使用需替换 | 单张写实照片的服务器 GPU 动画候选；官方主链路是视频驱动，仍需实时动作源或音频到动作层 |
| [MuseTalk](https://github.com/TMElyralab/MuseTalk) | README 声明代码和模型可商用，但官方权重页另标 CreativeML OpenRAIL-M，依赖还包含其他 OpenRAIL 资产 | 主要解决嘴部同步；官方给出的 30fps+ 基线是预加载后在 NVIDIA Tesla V100 上的吞吐，商用前需书面澄清权重条款 |
| [SadTalker](https://github.com/OpenTalker/SadTalker) | Apache-2.0；离线 Python/FFmpeg 生成视频 | 适合生成片段和质量对照，不适合作为当前低延迟通话主链路 |

不要把每一轮回复交给视频生成模型再等待整段 MP4。该路径会增加首帧延迟，
也容易出现形象漂移。产品主路线应先用 VRM 或经过专业绑定的 Live2D 保证
实时性和可控性；若用户明确选择写实单照模式，再把 LivePortrait/MuseTalk
作为独立 GPU 媒体服务，用分块音频、帧缓冲、超时和 2D 回退做灰度验证。

## 许可证、肖像和声音授权

这一节是工程检查项，不是法律意见。面向中国大陆公众上线前应由律师按业务地域、年龄和内容类型复核。

- 仓库代码采用 Apache-2.0，但模型权重、音色、数据集、头像、动画和字体分别受各自许可证约束。每次升级都要保存许可证版本和模型卡快照。
- VRM 是文件格式，不能替模型作者授权。VRM 元数据可记录商业使用、修改、再分发和角色扮演限制；导入时应读取并执行这些限制，见 [VRM license settings](https://vrm.dev/en/vrm/meta/license/)。
- `three-vrm` 的 MIT 许可证只覆盖库代码，不覆盖加载的角色模型。
- 中国《民法典》第一千零一十八条规定自然人享有肖像权，第一千零二十三条规定自然人声音参照肖像权保护，见 [民法典全文](https://tjca.miit.gov.cn/zwgk/zcwj/flfg/art/2020/art_20cf1a2e1b854924b5caa744c8045d1f.html)。
- 人脸和声纹可能属于敏感个人信息。处理敏感个人信息需要特定目的、充分必要性、严格保护措施和相应告知/同意，见 [《个人信息保护法》](https://www.samr.gov.cn/wljys/gzzd/art/2023/art_3ef1e889c1e644d4b65b5f5c7f432386.html)。
- [《互联网信息服务深度合成管理规定》](https://www.cac.gov.cn/2022-12/11/c_1672221949354811.htm) 对人脸、人声编辑、单独同意、日志和生成内容标识提出了要求；[《人工智能生成合成内容标识办法》](https://www.cac.gov.cn/2025-03/14/c_1743654684782215.htm) 还规定了显式和隐式标识。

头像或声音使用真人素材时，授权书至少写明：

- 权利人身份和素材清单；
- 是否允许训练、声音复刻、形象生成、修改、公开传播和商业使用；
- 产品、媒介、地区、期限和可否转授权；
- 禁止用途，包括冒充本人、广告代言、政治内容、色情内容和身份认证；
- 报酬、撤回方式、停止使用时限和备份删除安排；
- 训练样本、生成资产、模型权重和发布版本的来源记录。

不要克隆名人、前伴侣、同事或任何未明确同意者的脸和声音。用户上传自定义素材时，也要让用户确认其拥有所需权利，并提供举报、下架和删除入口。界面应持续说明对方是 AI 角色，导出的图片、音频和视频按适用规则添加生成合成标识。

## 上线检查表

### 凭据和网络

- [ ] 浏览器构建产物、源码映射、日志和网络响应中没有供应商标准 key。
- [ ] 会话签发需要应用登录态，并校验 Origin、速率、并发、时长和每日费用。
- [ ] dev、staging、prod 使用不同项目和 key；支持吊销、轮换和费用告警。
- [ ] 全站 HTTPS/WSS；公网 WebRTC 配置 STUN/TURN，并验证对称 NAT、企业网和移动网络。
- [ ] 上游地址由服务端配置，不能让客户端构造任意代理目标。

### 数据和授权

- [ ] 默认不保存原始麦克风、摄像头帧和完整对话；确需保存时写明用途和保留期。
- [ ] 用户可查阅、导出和删除账户数据、长期记忆、上传头像与声音样本。
- [ ] 人脸、声纹和复刻音色有单独同意、来源记录、撤回和删除流程。
- [ ] 逐项核对代码、模型、权重、音色、字体、头像和动画许可证。
- [ ] 页面和导出内容提供 AI 身份说明及适用的生成合成标识。

### 会话安全

- [ ] 服务端对白名单之外的 model、voice、tool 和 system prompt 拒绝处理。
- [ ] 工具调用有参数校验、超时、权限和审计；摄像头仅在用户明确开启时采集。
- [ ] 防提示注入和工具越权；搜索结果、记忆和用户文本按不可信输入处理。
- [ ] 有未成年人策略、内容举报、封禁、危机话术边界和人工升级流程。
- [ ] 角色不能自称真人、治疗师或拥有现实世界经历，不能诱导付费或情感依赖。

### 稳定性和质量

- [ ] 统计连接成功率、首个转写、首个文本 token、首段音频、完整 turn 和插话停止延迟的 p50/p95。
- [ ] 用普通话、目标方言、耳机/外放、弱网、背景噪声和回声录音集回归测试。
- [ ] 验证取消、重连、供应商 429/5xx、TTS 空音频、STT 空转写和工具超时。
- [ ] 按 `--num_pipelines` 做容量测试；排队、拒绝和额度耗尽时给出明确状态。
- [ ] 连续通话检查内存、AudioContext、媒体轨道、WebSocket/WebRTC 和 WebGL 资源是否释放。
- [ ] 记录每轮供应商用量和费用，但不把原始音频或密钥写进可观测数据。

## 分阶段交付

### P0：当前演示

交付范围：

- 固定 `656099a` 上游语音基线；
- 跑通 `demo/` 与本地 realtime 后端；
- 展示四张 2D 状态资产；
- 状态、字幕、助手文本和真实播放音量驱动形象；
- 本地保存陪伴者配置和用户上传图，并支持同图口型、眨眼、视线和面部标定。

退出条件：WebSocket/WebRTC 状态契约、插话、尾音、断线复位、字幕、四种
表情、自定义照片、设置持久化和桌面/移动端布局都有自动或人工回归记录。

### P1：可邀请测试的 MVP

只选一个中文主供应商组合。增加应用登录、服务端 persona、最小化日志、
授权记录和删除接口；把照片 Blob 从同步 `localStorage` 迁到 IndexedDB，
本地缩放后保存；使用结构化 `assistant.expression` 事件替代不断扩张的
关键词表。OpenAI 托管模式已有 SDP 会话代理和硬额度基础，自托管直连模式
若要公网邀请测试，也必须补齐等价的网关控制。

退出条件：

- 前端和网络响应中扫描不到标准 API key；
- 目标网络下连续 30 次建连和首轮对话成功；
- 插话后旧音频和旧表情都停止；
- 目标设备上连续通话 30 分钟，无持续增长的媒体轨道、AudioContext 或渲染资源；
- 普通话录音集、噪声集和角色安全用例有固定版本与回归结果；
- 用户能删除头像、声音样本、对话和记忆。

延迟目标应在目标硬件和地区压测后确定。可以先将“用户停止说话到首段可播放音频”的 p95 预算设为 1.5 秒，再按 VAD、STT、LLM 首 token、TTS 首包和网络分段定位超时；若实测无法达到，公开实际数据并调整产品交互。

### P2：3D 形象

接入 VRM 1.0 和 `three-vrm`，实现眨眼、视线、idle、少量手势、表情混合和基于 TTS 时间轴的 viseme。保留 2D 渲染作为低性能设备和 WebGL 失败时的回退。

退出条件：桌面和目标移动设备达到约定帧率；插话会清空 viseme/动作队列；模型许可证在导入时可见且被执行；降低动态效果设置生效。

### P3：供应商与长期关系功能

在真实指标证明需要后，再增加 `ProviderRegistry`、能力协商、会话边界故障切换、加密长期记忆、用户可编辑事实和多角色资产包。原生实时语音与串联式流水线分别实现，不共享未经定义的供应商内部状态。

退出条件：同一套会话事件契约通过至少两个引擎的契约测试；故障演练不会重复扣费、重复说话或泄漏另一个用户的上下文；长期记忆可查看、修改、关闭和删除。
