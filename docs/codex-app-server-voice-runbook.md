# Codex app-server Voice 本地代理复现与排障

这份手册记录 2026-08-14 在本机验证成功的 Codex Voice WebRTC 方案。以后如果升级 ChatGPT/Codex 后无法通话，先对照版本和 app-server schema，再改代码。不要从浏览器、日志或其他进程复制登录令牌，也不要伪造或重放设备证明。

## 先恢复到可用状态

在仓库根目录执行：

```bash
export REALTIME_PROVIDER=codex-app-server
export CODEX_APP_SERVER_BIN="/Applications/ChatGPT.app/Contents/Resources/codex"
uv run uvicorn --app-dir demo server:app --host 127.0.0.1 --port 7860
```

另开一个终端检查配置：

```bash
curl -fsS http://127.0.0.1:7860/api/config | python -m json.tool
```

成功配置至少包含：

```json
{
  "realtimeProvider": "codex-app-server",
  "realtimeReady": true,
  "realtimeStatus": "ready",
  "rtc": true,
  "realtimeProtocol": "frameless-v3",
  "defaultVoice": "juniper"
}
```

然后打开 <http://127.0.0.1:7860/>，刷新页面，点中间按钮并允许麦克风。不要使用 `?preview=1`，预览模式不会建立语音会话。

## 当次验证环境

| 项目 | 已验证值 |
|---|---|
| 日期 | 2026-08-14 |
| 系统 | macOS 26.5.1，arm64 |
| ChatGPT app | 26.810.41047，build 6570 |
| Codex CLI | `codex-cli 0.148.0-alpha.9` |
| Codex 二进制 | `/Applications/ChatGPT.app/Contents/Resources/codex` |
| 二进制 SHA-256 | `7a26b07855ef91194c8d1bf58d15970878ee11458253df328d38fec0c87ec192` |
| uv | 0.7.18 |
| Python | 3.11.13 |
| Node.js | 24.10.0 |
| Realtime 版本 | v3，也就是前端配置中的 `frameless-v3` |
| 默认音色 | `juniper` |
| 配置展示的模型标签 | `gpt-live-1-boulder-alpha` |

代理没有在 `thread/realtime/start` 里传 `model`。实际模型由当前 app-server 的默认配置决定；`gpt-live-1-boulder-alpha` 只是当次代码和配置接口展示的已知标签。升级后排查模型变化时，以新版本 schema、运行事件和日志为准。

重新采集版本：

```bash
/Applications/ChatGPT.app/Contents/Resources/codex --version
/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' /Applications/ChatGPT.app/Contents/Info.plist
/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' /Applications/ChatGPT.app/Contents/Info.plist
shasum -a 256 /Applications/ChatGPT.app/Contents/Resources/codex
```

确认当前账号状态：

```bash
/Applications/ChatGPT.app/Contents/Resources/codex login status
```

当次输出是 `Logged in using ChatGPT`。代理复用 Codex 自己管理的登录状态，不读取登录文件，也不把账号材料发给浏览器。

## 为什么这条路径成功

浏览器直连 OpenAI Realtime 需要 OpenAI API 的临时 secret，或者由应用后端代理 SDP。Codex/ChatGPT 登录不等于 OpenAI Platform API Key，不能直接当作浏览器 Realtime 凭据。

CLIProxyAPI 的原生 `/v1/realtime/calls` 路径在当次测试中返回 403：

```text
Voice session access denied.
```

替换本地代理 key、补会话 ID 或修改 `Originator` 都不会改变上游 Voice 授权。那条路径仍可用于文本 Responses，但没有作为本项目的 Voice 信令入口。

成功方案调用官方 Codex 二进制提供的 app-server：

```text
浏览器
  -> POST /api/calls（本机 FastAPI）
  -> Codex app-server stdio JSON-RPC
  -> thread/realtime/start（WebRTC offer）
  <- thread/realtime/sdp（WebRTC answer）
  <- POST /api/calls 返回 application/sdp
  <-> WebRTC 音频与 DataChannel
```

FastAPI 只转发信令并管理 app-server 子进程。SDP 协商完成后，麦克风、远端音频和 Realtime DataChannel 走 WebRTC；Python 服务不转发每一帧音频。

## app-server 启动和 JSON-RPC 顺序

每次通话单独启动一个子进程：

```bash
/Applications/ChatGPT.app/Contents/Resources/codex \
  app-server \
  --enable realtime_conversation \
  --stdio
```

后端按下面的顺序发送 JSON-RPC。

### 1. 初始化

```json
{
  "id": 1,
  "method": "initialize",
  "params": {
    "clientInfo": {
      "name": "speech_to_speech_local_voice",
      "title": "Speech to Speech local voice",
      "version": "0.0.0"
    },
    "capabilities": {
      "experimentalApi": true
    }
  }
}
```

收到响应后发送通知：

```json
{"method":"initialized","params":{}}
```

### 2. 创建临时线程

```json
{
  "id": 2,
  "method": "thread/start",
  "params": {
    "cwd": "/tmp",
    "ephemeral": true,
    "approvalPolicy": "never",
    "sandbox": "read-only"
  }
}
```

这里使用临时线程、只读沙箱和 `never` 审批策略。Voice 会话不需要让模型执行本地命令。

### 3. 建立 v3 WebRTC 会话

从 `thread/start` 响应取出 `thread.id`，再发送：

```json
{
  "id": 3,
  "method": "thread/realtime/start",
  "params": {
    "threadId": "<thread-id>",
    "outputModality": "audio",
    "version": "v3",
    "voice": "cove",
    "includeStartupContext": false,
    "clientManagedHandoffs": true,
    "prompt": "<当前虚拟伴侣设定>",
    "transport": {
      "type": "webrtc",
      "sdp": "<浏览器生成的 SDP offer>"
    }
  }
}
```

app-server 随后发送 `thread/realtime/sdp` 通知：

```json
{
  "method": "thread/realtime/sdp",
  "params": {
    "threadId": "<thread-id>",
    "sdp": "v=0..."
  }
}
```

FastAPI 把 `params.sdp` 返回给浏览器，并附上不透明的本地会话 ID。浏览器看不到 Codex 线程 ID、登录材料或原始 app-server 消息。

### 4. 结束会话

浏览器停止通话或离开页面时，向 `/api/session/end` 发送不透明会话 ID。后端调用：

```json
{
  "method": "thread/realtime/stop",
  "params": {
    "threadId": "<thread-id>"
  }
}
```

随后终止对应的 app-server 子进程。正常结束之外还有一小时 TTL，Uvicorn 关闭时也会清理仍在运行的子进程。

## 浏览器和 FastAPI 之间的协议

Codex app-server 模式与 OpenAI Realtime GA 模式的 `/api/calls` 请求不同。

浏览器发送：

```http
POST /api/calls
Content-Type: application/json
```

```json
{
  "sdp": "v=0...",
  "voice": "cove",
  "instructions": "你是阿梨……"
}
```

后端返回：

```http
HTTP/1.1 200 OK
Content-Type: application/sdp
Cache-Control: no-store
X-Realtime-Session: cvr_<opaque-id>
X-Realtime-Heartbeat-Required: false
```

请求只允许本机来源，默认最多一个活动会话。后端限制请求体、SDP 和角色说明的长度，并校验 v3 音色。

## Frameless v3 事件怎么映射到现有界面

Codex Voice v3 不使用前端原有的 OpenAI Realtime GA `session.created -> session.update` 流程。向 v3 DataChannel 发送 GA `session.update` 会得到 `unknown_parameter`。

当前映射如下：

| v3 事件 | 前端动作 |
|---|---|
| `session.started` | 开启麦克风，状态切到已连接 |
| `input_transcript.added` | 累积用户转写，显示说话状态 |
| `output_transcript.added` | 累积助手转写，创建回答状态 |
| `turn.done`，role 为 `user` | 固化用户文本，切到处理中 |
| `turn.done`，role 为 `assistant` | 固化助手文本，结束回答状态 |
| `delegation.created` | 保持处理中 |
| `error` | 作为非致命服务错误上报给界面 |

`item.text` 在当次测试中是增量片段，不是完整转写。前端会先累积，再在 `turn.done` 时使用完整 transcript 校正。

当前 v3 会话不发送 GA 工具定义，也不发送 `response.create`、`conversation.item.create` 或 `session.update`。因此搜索、摄像头截图和模型主动选择表演动作的工具在这个 provider 下关闭。头像仍会根据助手转写、通话状态和实际扬声器音量改变表情、嘴部、呼吸和头部动作。

## 当次真实验证结果

端到端测试使用一个静音 `AudioStreamTrack` 创建真实 SDP offer，通过正在运行的 FastAPI `/api/calls` 建立会话。结果是：

```text
provider          codex-app-server
ready             true
protocol          frameless-v3
SDP answer        以 v=0 开头
DataChannel       open
首个事件          session.started
session id 前缀   cvr
providerEnded     true
```

另一次测试通过 `thread/realtime/appendSpeech` 输入中文句子，收到了音频帧、增量转写和最终 turn 事件。这说明成功点不止是 SDP 返回，模型音频输出和中文转写也实际工作。

当次相关回归结果：

```text
Python: 236 passed
JavaScript: 90 passed
Ruff: All checks passed
```

最小回归命令：

```bash
uv run pytest -q \
  tests/test_demo_codex_app_server_voice_proxy.py \
  tests/test_demo_openai_realtime_proxy.py \
  tests/test_demo_cliproxyapi_realtime_proxy.py

node --test \
  demo/realtime/provider-policy.test.js \
  demo/rtc/s2s-rtc-client.test.js

uv run ruff check \
  demo/codex_voice_proxy.py \
  demo/server.py \
  tests/test_demo_codex_app_server_voice_proxy.py
```

## 升级后先生成当前 schema

Realtime 方法在当前版本中标记为 `EXPERIMENTAL`。ChatGPT 或 Codex 升级后，不要先猜字段名。让新二进制生成它实际支持的 schema：

```bash
SCHEMA_DIR="$(mktemp -d /tmp/s2s-codex-schema.XXXXXX)"

/Applications/ChatGPT.app/Contents/Resources/codex \
  app-server generate-json-schema \
  --experimental \
  --enable realtime_conversation \
  --out "$SCHEMA_DIR"

rg -n \
  'ThreadRealtimeStartParams|thread/realtime|webrtc|voice|version' \
  "$SCHEMA_DIR"

sed -n '1,320p' "$SCHEMA_DIR/v2/ThreadRealtimeStartParams.json"
find "$SCHEMA_DIR" -depth -delete
```

重点核对：

- `thread/realtime/start` 是否仍存在；
- `ThreadRealtimeStartParams` 的必填字段；
- WebRTC transport 是否仍使用 `{ "type": "webrtc", "sdp": "..." }`；
- Realtime version 是否仍包含 `v3`；
- `thread/realtime/sdp` 通知是否仍返回 `threadId` 和 `sdp`；
- 音色枚举和 `thread/realtime/listVoices` 返回结构；
- `session.started`、transcript 和 turn 事件是否改变。

当次生成的 schema 显示：

- `ThreadRealtimeStartParams` 必填 `threadId` 和 `outputModality`；
- WebRTC transport 必填 `type` 和 `sdp`；
- version 枚举包含 `v1`、`v2`、`v3`；
- `thread/realtime/sdp` 必填 `threadId` 和 `sdp`；
- Realtime 接口被明确标记为实验接口。

## 故障排查顺序

### 页面打不开或 `/api/config` 还是旧配置

确认 7860 端口由哪个进程监听：

```bash
lsof -nP -iTCP:7860 -sTCP:LISTEN
```

停止旧服务后，用本页开头的命令重新启动。Uvicorn 在启动时读取环境变量，启动后再 `export REALTIME_PROVIDER=...` 不会改变现有进程。

浏览器做一次强制刷新，再检查 `/api/config`。如果没有 `realtimeProtocol: frameless-v3`，前端连接的仍是旧服务。

### `missing_codex_app_server`

检查二进制是否存在且可执行：

```bash
test -x /Applications/ChatGPT.app/Contents/Resources/codex
/Applications/ChatGPT.app/Contents/Resources/codex --version
```

ChatGPT 安装位置变化时，更新 `CODEX_APP_SERVER_BIN`。不要把一个不存在的路径留在启动脚本里。

### `/api/calls` 返回 409

默认只允许一个活动会话。先在旧页面停止通话或关闭旧页面。如果浏览器已消失，重启 Uvicorn；关闭事件会清理它创建的 app-server 子进程。

查看可能仍在运行的进程：

```bash
pgrep -fal 'codex app-server'
```

不要用宽泛的进程名批量结束所有 Codex 进程，以免影响正在使用的 Codex/ChatGPT 会话。

### `/api/calls` 返回 502

按下面的顺序检查：

1. 运行 `codex login status`，确认仍显示 ChatGPT 登录。
2. 记录新的 ChatGPT、Codex 版本和二进制 SHA-256。
3. 用上一节命令生成新 schema，比较 `ThreadRealtimeStartParams`。
4. 运行 `codex features list`，确认 `realtime_conversation` 仍存在。
5. 检查 `demo/codex_voice_proxy.py` 的 JSON-RPC 字段是否与新 schema 一致。
6. 只记录错误类型和状态，不把登录文件、令牌或完整上游消息写进日志。

### DataChannel 打开，但一直停在“连接中”

v3 的就绪事件是 `session.started`。如果浏览器仍等待 `session.created` 或发送 `session.update`，说明加载了旧版 `s2s-rtc-client.js`。强制刷新页面，并确认 `/api/config` 返回 `frameless-v3`。

浏览器控制台出现下面错误时，也按前端版本问题处理：

```text
unknown_parameter
```

### 有转写但没有声音

检查：

- 页面是否通过 `localhost` 或 `127.0.0.1` 打开；
- 浏览器是否允许麦克风和自动播放；
- 系统输出设备和网页音量是否正确；
- WebRTC remote audio track 是否建立；
- `output_transcript.added` 和 `turn.done` 是否到达。

如果转写正常而 remote audio track 不存在，优先记录 Codex 版本和新 schema，再检查上游事件变化。

### 音色报错

先看服务端当前公开的音色：

```bash
curl -fsS http://127.0.0.1:7860/api/config | python -m json.tool
```

当次 v3 使用的音色集合是：

```text
juniper maple spruce ember vale breeze arbor sol cove
```

app-server 自身的 v1 默认是 `cove`，听感偏男声。本项目不再跟随这个默认值：虚拟女友默认使用 `juniper`，设置页只列出经过本地试听的 `juniper`、`maple`、`breeze` 和 `vale`。后端仍接受完整 v3 集合，方便运维人员通过 `CODEX_APP_SERVER_VOICE` 显式覆盖。

### 女友音色试听库

音色目录在 [`demo/voice_library.py`](../demo/voice_library.py)。每个界面候选包含协议 ID、中文描述、听感分类和本地试听 URL。Codex app-server 没有返回性别元数据，因此“女声听感”是项目分类，不是官方标签。

试听文件位于 `demo/assets/voices/codex-app-server/`。当次文件使用固定文本“你好呀，很高兴见到你。”，统一为 24 kHz、单声道、16-bit PCM。`manifest.json` 保存 Codex 版本、生成时间、时长和 SHA-256。

升级 ChatGPT/Codex 后重新生成：

```bash
uv run python scripts/refresh_codex_voice_library.py
uv run pytest -q tests/test_demo_voice_library.py
```

刷新顺序：

1. 调用 `thread/realtime/listVoices`，确认候选 ID 仍存在。
2. 运行刷新脚本，让所有候选说同一句中文。
3. 逐个试听，确认声音表现没有变化。
4. 检查 `manifest.json` 的 Codex 版本、文件数和 SHA-256。
5. 如果音色被删除或听感发生变化，修改 `demo/voice_library.py`，再跑前后端测试。

浏览器分别使用 `s2s.codex-app-server.voice`、`s2s.openai.voice` 和 `s2s.cliproxyapi.voice` 保存三个 provider 的选择。旧的 `cove` 缓存不在女友候选列表里，会回退到 `juniper`。Realtime 在首次输出音频后不能在原会话里换音色；在设置页选择后，点击“使用这些设置重新连接”。

### 又回到 CLIProxyAPI 的 403

检查 `REALTIME_PROVIDER`。成功方案必须是：

```text
codex-app-server
```

不要把 CLIProxyAPI 的 `/v1/realtime/calls` 与本手册的 app-server JSON-RPC 路径混在一起。CLIProxyAPI 可以继续作为文字模型代理，但当次 403 路径没有用于 Voice。

## 设备证明的处理边界

官方桌面 Voice 会话的日志里出现过 DeviceCheck 设备证明。独立 app-server 测试没有声明 `requestAttestation` capability，也没有收到相关请求，但仍然成功建立 v3 WebRTC 会话。

当前实现因此不生成、不复制、不缓存、不伪造设备证明。如果未来 app-server 明确要求宿主提供 attestation，这个桥接会失败并返回经过清理的 502。届时应按新版本 schema 和官方宿主接口增加支持，不能从其他会话截取或重放证明。

## 安全限制

- Uvicorn 绑定 `127.0.0.1`；不要把本地 Codex 账号变成局域网或公网代理。
- `/api/calls` 默认拒绝非回环地址。
- 每个通话使用独立 app-server 子进程，默认最多一个会话。
- 线程使用 `ephemeral=true`、`sandbox=read-only`、`approvalPolicy=never`。
- `includeStartupContext=false`，Voice 会话不会读取当前工作区启动上下文。
- 子进程只继承 Codex 登录和网络运行所需的少量环境变量，不继承本项目的 Serper/OpenAI 等 API Key。
- 浏览器只拿到 SDP answer 和 `cvr_...` 不透明 ID。
- 服务器日志不输出 SDP、线程 ID、提示词、登录令牌或原始 app-server 错误正文。

`CODEX_APP_SERVER_ALLOW_REMOTE=1` 是显式放开开关。正常本地使用不要设置它。若以后要做多用户或远程服务，应改用面向应用的正式认证、配额和账单方案，而不是共享个人 Codex 登录。

## 对应代码

| 文件 | 作用 |
|---|---|
| [`demo/codex_voice_proxy.py`](../demo/codex_voice_proxy.py) | 启动 app-server、执行 JSON-RPC、管理会话和清理子进程 |
| [`demo/voice_library.py`](../demo/voice_library.py) | 维护女友音色候选、默认项、文案和试听 URL |
| [`demo/assets/voices/`](../demo/assets/voices/) | 保存试听 WAV、生成记录和 SHA-256 |
| [`demo/server.py`](../demo/server.py) | provider 配置、回环地址限制、`/api/calls` 和 `/api/session/end` |
| [`demo/realtime/provider-policy.js`](../demo/realtime/provider-policy.js) | 选择 `codex-app-server`、v3 音色和 `frameless-v3` |
| [`demo/rtc/s2s-rtc-client.js`](../demo/rtc/s2s-rtc-client.js) | JSON SDP 请求、v3 事件映射、音频和界面状态 |
| [`demo/main.js`](../demo/main.js) | 把 provider 配置传给 WebRTC client，v3 下关闭 GA 工具消息 |
| [`tests/test_demo_codex_app_server_voice_proxy.py`](../tests/test_demo_codex_app_server_voice_proxy.py) | FastAPI 配置、校验、错误清理和停止会话测试 |
| [`tests/test_demo_voice_library.py`](../tests/test_demo_voice_library.py) | 默认音色、试听格式和 manifest 哈希测试 |
| [`demo/rtc/s2s-rtc-client.test.js`](../demo/rtc/s2s-rtc-client.test.js) | Frameless 请求、心跳关闭和 turn/transcript 映射测试 |

修改前先跑最小回归，修改后再跑一次。若回归通过但真实通话失败，优先比较 Codex 版本、生成 schema 和真实 DataChannel 事件，不要继续给 CLIProxyAPI 请求叠加未经证实的 header。
