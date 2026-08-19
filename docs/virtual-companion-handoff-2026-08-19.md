# 虚拟女友视频通话项目状态记录

> 记录时间：2026-08-19（Asia/Shanghai）
>
> 仓库：`/Users/test/Documents/speech2speech`
>
> 用途：把整个目录复制到另一台 Mac 后，继续当前工作。本文是经过清理的会话与工程摘要，不包含登录令牌、API Key、SDP、原始 app-server 消息或隐藏的 Codex 运行记录。

## 会话入口

- 当前 Codex 会话：`codex://threads/019fff1f-0c36-7933-bc69-9335e04c3af2`
- 当前会话标题：`构建虚拟女友视频通话 (2)`
- 相关的 Voice 验证会话：`codex://threads/019fff21-45ac-7c40-90d3-3c5b003d633e`
- Voice 复现手册：[codex-app-server-voice-runbook.md](./codex-app-server-voice-runbook.md)
- MVP 与架构说明：[virtual-companion-mvp.md](./virtual-companion-mvp.md)

`codex://` 会话是否能在另一台机器直接打开，取决于 Codex 应用和账号是否同步。即使打不开，本文末尾的“继续会话提示词”也足以恢复上下文。不要把 Codex 本地会话数据库或原始日志复制进仓库。

## 用户目标与已经确定的约束

目标是在 `huggingface/speech-to-speech` 基础上实现一个实时虚拟女友视频通话产品：

- 形象可以定制，并始终保持为同一个角色；
- 说话时需要自然口型、表情、视线、头部和身体姿态变化；
- 语音要使用女性听感，并能随情绪改变表达方式；
- 图片切换或简单 CSS 张嘴不算最终数字人效果；
- 第一版可以接受“自然身体视频模板 + 实时口型”的实现；
- 只使用现有 MacBook 和 Mac mini，不购买 NVIDIA 机器或云 GPU；
- 当前优先复用已登录的 Codex/ChatGPT Voice，但不能把登录材料暴露给浏览器；
- 数字人模型正式接入前，先给出方案和实测结果，由用户确认后再替换现有形象。

已知硬件：

| 设备 | 已知配置 | 计划用途 |
| --- | --- | --- |
| MacBook Pro 14 英寸（2023-11） | Apple M3 Pro、36 GB、macOS 26.5.1 | 开发、素材预处理、MPS 训练和质量检查 |
| Mac mini | 16 GB，芯片型号尚未记录 | 常驻语音服务和数字人推理；所选路线要求 Apple Silicon |

如果 Mac mini 是 Intel 机型，需要重新评估；不能直接套用后面的 Metal/MNN 结论。

## 本次会话的决策轨迹

1. 先在原 Hugging Face demo 上完成虚拟女友通话界面、阿梨状态图、自定义照片和轻量微动。
2. 明确浏览器不能直接使用 Codex 登录充当 OpenAI Platform API Key；托管 OpenAI Realtime 必须由后端代理 SDP 或签发临时 secret。
3. 按用户选择接入 CLIProxyAPI，并实现固定版本安装器、Realtime SDP 代理和本地串联式 s2s 回退。
4. 实测 CLIProxyAPI 原生 `/v1/realtime/calls` 被上游拒绝，错误为 `Voice session access denied`；该失败不是本地五个接口缺失造成的。
5. 改走官方 Codex app-server 的 `thread/realtime/start`，成功建立真实 WebRTC Voice 会话，并把复现步骤写入 runbook。
6. 用户指出默认声音偏男，随后建立本地试听库，默认改为女性听感的 `juniper`。
7. 用户不接受图片切换和生硬的单图张嘴，要求自然嘴型、面部表情与身体姿态；当前实现被明确降级为 2D 回退层。
8. 调研 OpenTalking、LiveTalking、Wav2Lip、MuseTalk、ER-NeRF 和 Ultralight-Digital-Human 后，确认这些方案多数只负责嘴部，身体通常来自已有视频。
9. 在仅使用 Mac 的限制下，把 FeatherTalk + 自然全身视频模板定为写实路线的首选候选，但先 benchmark、后实施，尚未修改当前数字人渲染层。

## Git 与文件状态

- 当前分支：`main`
- 当前 HEAD：`656099afffda445a3a3cef8ffee55871c9b6123c`
- 上游：`origin/main`
- 远端：`git@github.com:huggingface/speech-to-speech.git`
- 当前 HEAD 与 `origin/main` 相同，没有本地提交领先上游。
- 所有虚拟女友、Realtime、Voice 和 CLIProxyAPI 工作仍是未提交修改；复制目录时必须保留已修改文件和未跟踪文件。
- 当前有 27 个已跟踪文件被修改，并新增了头像、音色、Realtime、代理、测试和设计文档等未跟踪文件。
- `.DS_Store` 也被修改，与功能无关。
- 记录状态时 `127.0.0.1:7860` 没有监听进程；代码和测试已保存，但 demo 当前没有运行。

不要在接手机器上执行 `git reset --hard`、`git clean` 或覆盖式 checkout。它们会删除这批尚未提交的工作。

主要新增内容：

- `demo/avatar/`：头像状态、表演 cue、单图 Canvas 微动及测试；
- `demo/realtime/`：provider 策略、工具回合协调及测试；
- `demo/codex_voice_proxy.py`：Codex app-server Voice WebRTC 信令桥；
- `demo/voice_library.py` 与 `demo/assets/voices/`：女性听感音色候选和本地试听库；
- `demo/assets/avatar/`：阿梨的四张状态图；
- `scripts/setup_cliproxyapi_local.py`：固定版本、安全校验的 CLIProxyAPI 安装器；
- `scripts/run_cliproxyapi_s2s_local.py`：CLIProxyAPI + 本地 s2s + demo 启动器；
- `docs/design/`：界面设计稿；
- `docs/codex-app-server-voice-runbook.md`：Voice 成功路径与排障；
- `docs/virtual-companion-mvp.md`：完整 MVP 范围、架构和上线检查项；
- `tests/test_demo_*`、前端 `*.test.js` 和 Realtime 测试：新增回归覆盖。

## 当前已经完成并工作的能力

### 1. 实时语音通话

首选、并且已经真实验证成功的是 Codex 官方 app-server 路径：

```text
浏览器
  -> POST /api/calls
  -> 本机 FastAPI
  -> 官方 Codex app-server 的 thread/realtime/start
  <- SDP answer
  <-> 浏览器与 Voice 服务通过 WebRTC 交换音频和 Frameless v3 事件
```

该路径复用 Codex 自己管理的 ChatGPT 登录状态。浏览器不会拿到 OAuth 文件、登录令牌、Codex 线程 ID 或 app-server 原始消息。每次通话使用临时只读线程，默认只允许一个本机会话。

当前女性听感默认音色是 `juniper`。设置页只展示已经试听的 `juniper`、`maple`、`breeze` 和 `vale`；旧的男声感 `cove` 缓存会回退为 `juniper`。

启动命令：

```bash
export REALTIME_PROVIDER=codex-app-server
export CODEX_APP_SERVER_BIN="/Applications/ChatGPT.app/Contents/Resources/codex"
uv run uvicorn --app-dir demo server:app --host 127.0.0.1 --port 7860
```

验证：

```bash
curl -fsS http://127.0.0.1:7860/api/config | python -m json.tool
```

应至少看到：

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

然后打开 `http://127.0.0.1:7860/`。不要使用 `?preview=1`，预览模式不会建立麦克风或 Voice 会话。

### 2. CLIProxyAPI 结论

- 已固定并支持自动安装 CLIProxyAPI `v7.2.104` 的 Darwin arm64 二进制；安装器校验归档和最终二进制 SHA-256，并拒绝不安全 tar 成员。
- CLIProxyAPI 原生 `/v1/realtime/calls` 在实际账号测试中返回 `403 Voice session access denied`。
- 修改本地 key、Originator、session ID 或普通 header 不能补齐上游 Voice 权限；不要继续在这条路径上叠加猜测参数。
- CLIProxyAPI 仍可作为文本 Responses/LLM 代理，配合本仓库的本地 STT 和 TTS 形成稳定回退：

```bash
uv run python scripts/run_cliproxyapi_s2s_local.py
```

当前 Voice 首选仍是 `REALTIME_PROVIDER=codex-app-server`，不是 CLIProxyAPI 的原生 Live SDP 路径。

### 3. 当前头像与表演系统

当前界面已经有：

- 阿梨四种状态图：自然、说话、开心、关心；
- 可上传 JPG、PNG、WebP 或 AVIF 自定义照片；
- 头像名称、性格、动作幅度、角色说明、回复长度和记忆开关；
- 实际扬声器输出音量驱动的近似张嘴；
- 随机眨眼、视线、呼吸、头部微动和脸部位置标定；
- `set_avatar_performance` 内部工具，可为下一段回复选择受限的情绪、手势、视线、语态、强度和时长；
- 插话、取消、断线和尾音结束时的状态清理；
- WebSocket 与 WebRTC 共用头像事件契约。

当前仍然只是“2D 多状态图 + 单图微动”，不是音素级口型，也没有真实身体骨骼。Codex app-server 的 Frameless v3 当前不接受原有 GA 工具配置，因此此 provider 下模型主动调用表演工具关闭；头像仍根据转写、通话状态和实际输出音量变化。

### 4. 安全与配额

- OpenAI 托管模式已经实现服务端 SDP 代理，不把标准 API Key 放进浏览器；
- 公网托管模式要求登录、稳定的 `USAGE_HASH_SECRET` 和持久化 SQLite 用量库；
- `/api/calls` 有请求体、来源、并发和时长限制；
- Codex app-server 本地模式默认拒绝非回环来源，不应变成局域网或公网个人账号代理；
- CLIProxyAPI 凭据只保存在权限受限的本地文件中，不打印到命令行或日志。

## 当前测试证据

2026-08-19 在当前工作树重新执行：

```bash
uv run pytest -q
node --test demo/avatar/*.test.js demo/realtime/*.test.js demo/rtc/*.test.js demo/ws/*.test.js
uv run ruff check .
```

结果：

```text
Python:     668 passed, 5 warnings
JavaScript: 93 passed, 0 failed
Ruff:       All checks passed
```

5 个 Python warning 是 Starlette `TestClient` 的 httpx 弃用提示，以及 FastAPI `on_event` 的 lifespan 迁移提示；本次没有测试失败。

真实 Voice 端到端验证是在 2026-08-14 完成的：SDP answer、DataChannel `session.started`、中文输入/输出转写、实际音频帧和会话结束均成功。2026-08-19 只重跑了自动化回归，没有再次发起真实麦克风通话。

## 数字人模型调研结论

尚未把任何第三方数字人模型加入本仓库。当前结论只是下一阶段的候选方案。

在“写实形象、只用两台 Apple Silicon Mac、允许身体模板”这组约束下，首选候选是 [FeatherTalk](https://github.com/anliyuan/FeatherTalk)，也就是 Ultralight-Digital-Human 的后继项目：

- 音频侧使用 FeatherHuBERT；
- 图像侧优先 MobileOne UNet；
- 部署目标为 MNN FP16 + Metal；
- MacBook M3 Pro 用于 MPS 训练和素材处理；
- Mac mini 16 GB 用于常驻推理；
- 身体动作来自同一女友的自然全身视频模板，模型主要实时生成嘴部区域。

选择它而不是 MuseTalk 的主要原因，是 FeatherTalk 官方已经提供 macOS/Apple Silicon 的 C++ MNN/Metal 路径。MuseTalk、ER-NeRF、Wav2Lip 和 LiveTalking 的成熟实时路径仍主要围绕 NVIDIA CUDA；OpenTalking 的 QuickTalk 文档也把 Apple Silicon 定位为开发验证，而不是实时生产推理。

FeatherTalk 仍有两个必须先验证的问题：

1. 官方 Mac C++ runner 当前更偏离线 WAV 到 MP4，需要改为持续接收音频并向 WebRTC 输出帧；
2. 训练入口已经支持 MPS，但部分 landmark 预处理仍写死 `.cuda()`，需要改为 MPS/CPU 可选。

因此不能直接承诺已经达到 25 fps。正式接入前先做隔离 benchmark：完整的音频编码、UNet、人脸贴回、720p 视频编码和持续运行都要纳入，而不是只测模型前向。

如果用户以后把“实时生成任意身体动作”放在“写实真人感”之前，则改用 VRM 1.0 + `three-vrm` 更稳；它能控制骨骼、表情、视线和动作，但外观会变为绑定后的 3D 角色。目前没有选它作为写实主路线。

## 尚未完成

- 没有接入 FeatherTalk、LiveTalking、OpenTalking 或其他数字人运行时；
- 没有自然全身动作模板库；
- 没有音素/viseme 时间轴；
- 没有让 Codex Frameless v3 主动输出表演工具事件；
- 没有动态 TTS 情绪控制，当前 delivery 在部分路径只影响措辞；
- 没有服务端长期记忆；
- 没有做 Mac mini 的芯片确认和完整 25 fps benchmark；
- 没有生产级远程部署、多人鉴权、TURN、计费和内容合规闭环；
- 当前工作树尚未拆分、提交或向上游发起 PR。

## 复制到另一台 Mac 时的注意事项

当前目录约 1.5 GB，其中 `.venv` 约 1.4 GB，`.local` 约 55 MB。

1. `.venv` 包含旧机器的绝对路径，不应当作可移植环境。复制后在新机器重新执行：

   ```bash
   uv sync --extra webrtc
   ```

2. `.local/cliproxyapi/config.yaml` 和 `.local/cliproxyapi/demo.env` 是权限为 `0600` 的本地凭据文件。若复制整个隐藏目录，应使用可信、加密的传输方式，并在新机器轮换本地 key；更安全的做法是不复制 `.local`，在新机器重新执行安装和登录。

3. CLIProxyAPI 的 Codex OAuth 默认位于 `~/.cli-proxy-api`，它不在本仓库目录内，也不应从旧机器直接复制。需要使用者在新机器重新完成交互登录。

4. 官方 app-server Voice 依赖新机器安装并登录 ChatGPT/Codex：

   ```bash
   /Applications/ChatGPT.app/Contents/Resources/codex login status
   ```

   应显示 `Logged in using ChatGPT`。若 ChatGPT/Codex 版本不同，先按 Voice runbook 重新生成 schema，再排查代码。

5. 浏览器 `localStorage` 不属于仓库。用户上传的自定义头像、当前设置和浏览器授权不会随目录复制；需要在新机器浏览器重新上传和选择。内置的四张阿梨图片和四个试听 WAV 会随项目目录复制。

6. 不需要复制 `.pytest_cache`、`.ruff_cache`、`__pycache__` 和 `.DS_Store`。即使已经复制，也不能把它们当作运行状态或验证证据。

## 新机器恢复顺序

```bash
cd /新路径/speech2speech

# 先确认未提交工作仍存在
git status --short --branch
git rev-parse HEAD

# 重建依赖，不依赖复制来的 .venv
uv sync --extra webrtc

# 验证官方 Codex 登录
/Applications/ChatGPT.app/Contents/Resources/codex login status

# 跑回归
uv run pytest -q
node --test demo/avatar/*.test.js demo/realtime/*.test.js demo/rtc/*.test.js demo/ws/*.test.js
uv run ruff check .

# 启动当前首选 Voice 路径
export REALTIME_PROVIDER=codex-app-server
export CODEX_APP_SERVER_BIN="/Applications/ChatGPT.app/Contents/Resources/codex"
uv run uvicorn --app-dir demo server:app --host 127.0.0.1 --port 7860
```

另一个终端：

```bash
curl -fsS http://127.0.0.1:7860/api/config | python -m json.tool
```

最后打开 `http://127.0.0.1:7860/` 做一次真实语音通话。先不要开始 FeatherTalk 集成；确认当前语音和 2D 回退仍可用后，再做隔离 benchmark。

## 继续会话提示词

在另一台机器的新 Codex 会话中可以直接粘贴：

```text
请继续 speech2speech 的虚拟女友视频通话项目。先完整阅读：
1. docs/virtual-companion-handoff-2026-08-19.md
2. docs/codex-app-server-voice-runbook.md
3. docs/virtual-companion-mvp.md

保护当前所有未提交和未跟踪文件，不要 reset、clean 或覆盖。当前 Voice 首选是
REALTIME_PROVIDER=codex-app-server，默认女友音色是 juniper；CLIProxyAPI 原生
/v1/realtime/calls 已验证会返回 Voice session access denied，不要重复猜 header。

当前数字人还只是 2D 状态图和单图微动。Mac-only 写实路线的首选候选是
FeatherTalk（FeatherHuBERT + MobileOne UNet + MNN/Metal）配合自然全身动作模板，
但尚未接入。先在目标 MacBook 和 Mac mini 上做隔离 benchmark，记录完整流水线
FPS、首帧/音画延迟、内存和 30 分钟稳定性，把结果与实施方案给我确认；确认前不要
替换现有渲染器或破坏已经成功的 Voice 路径。
```
