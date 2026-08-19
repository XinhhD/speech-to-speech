---
title: HF Realtime Voice
emoji: 🎙️
colorFrom: indigo
colorTo: purple
sdk: docker
app_port: 7860
pinned: false
short_description: Voice chat over WebSocket against a HF speech-to-speech
hf_oauth: true
---

# Realtime Voice Demo

Browser voice-chat UI for the
[huggingface/speech-to-speech](https://github.com/huggingface/speech-to-speech)
backend, speaking the OpenAI Realtime **GA** protocol over **WebSocket**
(default) or **WebRTC** (Settings → Transport, env-pinned deploys only — see
[WebRTC transport](#webrtc-transport)).

## Quick start (local)

1. **Start the speech-to-speech backend** in realtime mode (from the repo root;
   see the [backend README](https://github.com/huggingface/speech-to-speech/blob/main/src/speech_to_speech/api/openai_realtime/README.md)
   for more model combinations):

   ```bash
   uv run speech-to-speech \
     --mode realtime \
     --stt parakeet-tdt \
     --llm_backend transformers \
     --tts kokoro \
     --model_name "Qwen/Qwen3-4B-Instruct-2507" \
     --llm_device mps \
     --llm_torch_dtype float16 \
     --enable_live_transcription
   ```

   The realtime server listens on `ws://localhost:8765/v1/realtime` by default
   (`--ws_host` / `--ws_port` to change).

2. **Start this app**, pointing it at the backend with `SPEECH_TO_SPEECH_URL`:

   ```bash
   uv pip install -r demo/requirements.txt
   export SPEECH_TO_SPEECH_URL=ws://localhost:8765/v1/realtime
   export SERPER_API_KEY=...   # optional; web search is disabled without it
   uv run uvicorn --app-dir demo server:app --reload --port 7860
   ```

   Or with Docker:

   ```bash
   docker build -t s2s-demo demo/
   docker run -p 7860:7860 -e SPEECH_TO_SPEECH_URL=ws://host.docker.internal:8765/v1/realtime s2s-demo
   ```

   > **Docker + host backend: WebSocket and WebRTC need different hostnames.**
   > The two transports dial the backend from different network namespaces:
   >
   > - **WebRTC signaling** is sent **server-side** — the browser POSTs its SDP
   >   offer to the demo's `/api/calls` proxy, which forwards it from *inside
   >   the container*. The negotiated media still flows directly between the
   >   browser and speech backend. For the signaling request,
   >   `host.docker.internal` resolves to your host, so the command above works.
   > - **WebSocket** is dialed **client-side** — the demo hands the URL straight
   >   to the browser, which opens the socket itself. The browser runs on your
   >   *host*, where `host.docker.internal` is not a real DNS name, so the
   >   connection never reaches the backend and the server logs nothing.
   >
   > A single Docker `SPEECH_TO_SPEECH_URL` can therefore only make one transport
   > work at a time (`localhost:8765` for WebSocket, `host.docker.internal:8765`
   > for WebRTC). To exercise **both** without swapping the env, run the demo
   > **without Docker** (the `uvicorn` command above) so host and container
   > namespaces collapse — then `ws://localhost:8765/v1/realtime` works for both.

3. Open <http://localhost:7860/>, click the orb, allow the mic, talk.

> Browsers require **HTTPS or `localhost`** for `getUserMedia()` (mic + camera).
> `127.0.0.1` and `localhost` both work; plain `http://192.168.x.y` does NOT.

Smoke-test the backend from the shell:

```bash
websocat ws://localhost:8765/v1/realtime
# -> you should get a session.created event back immediately
```

## Local Codex app-server Voice mode

On macOS, the demo can use the Voice capability of the locally installed,
signed-in Codex/ChatGPT app without copying its OAuth material into this
project. The FastAPI server starts the official Codex `app-server` as an
isolated child process, sends the browser's SDP through
`thread/realtime/start`, and returns only the SDP answer plus an opaque local
session id. Audio still flows over WebRTC.

This is the working local Voice path; it does not send `/v1/realtime/calls`
through CLIProxyAPI. Start it from this checkout:

```bash
export REALTIME_PROVIDER=codex-app-server
export CODEX_APP_SERVER_BIN="/Applications/ChatGPT.app/Contents/Resources/codex"
uv run uvicorn --app-dir demo server:app --host 127.0.0.1 --port 7860
```

Open <http://127.0.0.1:7860/>, click the orb, allow the microphone, and talk.
Do not add `?preview=1`; preview mode intentionally does not start a call.
Before using the UI, this check should report `codex-app-server`, `ready`, and
`frameless-v3`:

```bash
curl -fsS http://127.0.0.1:7860/api/config | python -m json.tool
```

The default is the feminine-presenting `juniper` voice. Settings exposes the
locally reviewed companion shortlist: `juniper`, `maple`, `breeze`, and `vale`,
with a checked-in WAV preview for each. A previously saved `cove` choice is not
allowed to override this default. The remaining v3 protocol voices are still
accepted only when an operator explicitly sets `CODEX_APP_SERVER_VOICE`.
The UI's role instructions are applied before the Voice session starts.

Refresh the preview library after a Codex upgrade, then listen to every file
before changing the curated labels or default:

```bash
uv run python scripts/refresh_codex_voice_library.py
uv run pytest -q tests/test_demo_voice_library.py
```

The catalog lives in `demo/voice_library.py`; generated file hashes and the
Codex version live in `demo/assets/voices/codex-app-server/manifest.json`.

Keep Uvicorn bound to `127.0.0.1`. The endpoint rejects non-loopback clients by
default and allows one active call (`CODEX_APP_SERVER_MAX_CONCURRENT=1`). It
never returns the Codex binary path, account token, or app-server messages to
JavaScript, and the child process receives a reduced environment that excludes
the demo's unrelated API keys. Ending the browser call stops the matching child
process; a one-hour TTL is the fallback cleanup.

Codex Voice currently speaks its experimental Frameless v3 protocol rather
than OpenAI Realtime GA. This integration maps its session, transcript, turn,
and error events into the demo's existing UI. Function tools such as web search
and camera snapshots are disabled for this provider because v3 does not accept
the GA `session.update`/tool messages used by the other transports. The
app-server API is experimental and may need adjustment after a Codex app
upgrade.

完整的已验证版本、JSON-RPC 顺序、测试证据和升级排查步骤见
[Codex app-server Voice 本地代理复现与排障](../docs/codex-app-server-voice-runbook.md)。

## OpenAI Realtime managed mode

The same UI can use OpenAI's native Realtime WebRTC endpoint without putting a
standard API key in JavaScript. The browser posts its SDP offer to the
same-origin `/api/calls`; this FastAPI app adds the server-owned session config
and calls OpenAI with `OPENAI_API_KEY`. The browser receives the SDP answer plus
opaque application-owned session/allowance headers, never the standard key or
OpenAI call ID. Audio and data-channel traffic then flow browser ↔ OpenAI.

OpenAI documents two safe browser handshakes: mint a short-lived
`client_secret`, or send the browser's SDP offer through the application
backend. This demo deliberately uses the second, unified `/v1/realtime/calls`
flow. Do not add a client-secret endpoint as well unless a deployment has a
specific reason to let the browser perform the OpenAI handshake itself.

For local development only, bind Uvicorn to loopback and explicitly allow the
anonymous caller:

```bash
mkdir -p .local
export REALTIME_PROVIDER=openai
export OPENAI_API_KEY=...                 # OpenAI Platform project key
export OPENAI_ALLOW_ANONYMOUS=true        # local development only
export OPENAI_REALTIME_MODEL=gpt-realtime-2.1
export OPENAI_REALTIME_VOICE=marin
export USAGE_HASH_SECRET="$(openssl rand -hex 32)"
export USAGE_DB_PATH="$PWD/.local/s2s-usage.sqlite3"
uv run uvicorn --app-dir demo server:app --host 127.0.0.1 --port 7860
```

Uvicorn reads these variables when the process starts. Stop an already-running
demo and start it again after changing them. Verify the active process before
testing the microphone:

```bash
curl -fsS http://127.0.0.1:7860/api/config | python -m json.tool
```

A working local managed configuration reports
`"realtimeProvider": "openai"`, `"realtimeReady": true`, and `"rtc": true`.
`missing_api_key`, `auth_unavailable`, or `usage_guard_unavailable` identify the
corresponding missing server configuration. If `realtimeProvider` is absent,
the browser is talking to an old process; restart it from this checkout.

Do not combine this mode with `SPEECH_TO_SPEECH_URL` or
`LOAD_BALANCER_URL`; the server fails fast on that ambiguous configuration.
`OPENAI_TRANSCRIPTION_MODEL` defaults to `gpt-4o-mini-transcribe`; set it to an
empty string to disable user transcript events.

Public deployments are deny-by-default:

- Leave `OPENAI_ALLOW_ANONYMOUS` unset. A valid Hugging Face OAuth login is then
  required before `/api/calls` spends provider credit.
- Set a stable `USAGE_HASH_SECRET` and persistent `USAGE_DB_PATH` (or mount
  writable persistent storage at `/data`). Without both, managed Realtime stays
  unavailable.
- Set `REALTIME_ALLOWED_ORIGINS` to the comma-separated public origins allowed
  to create calls.
- Tune `OPENAI_CALLS_PER_MINUTE`, `OPENAI_MAX_CONCURRENT`,
  `LIMIT_OPENAI_ANON_SEC`, `LIMIT_OPENAI_FREE_SEC`,
  `LIMIT_OPENAI_PRO_SEC`, and `LIMIT_OPENAI_ORG_SEC`, and configure
  project-level OpenAI spend limits. Every tier is finite by default;
  `OPENAI_UNLIMITED_TIERS` is an explicit operator opt-in.

Each paid call is atomically reserved in SQLite before the upstream request.
The OpenAI call ID from `Location` stays server-side; the browser receives only
an opaque application session ID. `/api/session/end`, allowance expiry, and the
stale-heartbeat sweeper call OpenAI's fixed
`POST /v1/realtime/calls/{call_id}/hangup` endpoint. This prevents a client that
stops heartbeating from continuing to consume the server's API project.

Codex or ChatGPT sign-in is not an application API credential. OpenAI Platform
API billing and keys are configured separately.

## CLIProxyAPI integration (third-party)

[CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) can sit between this
demo and a Codex OAuth account. There are two materially different ways to use
it. Pin [CLIProxyAPI v7.2.104](https://github.com/router-for-me/CLIProxyAPI/releases/tag/v7.2.104)
for the commands below: that release exposes the experimental native Codex Live
compatibility path, while the chained Responses path has a smaller protocol
surface and is the safer fallback.

CLIProxyAPI is an independent project, not an OpenAI API product. A social-media
recommendation is not an OpenAI support or compatibility guarantee. Review the
upstream project, your account terms, and the release notes before relying on
OAuth-backed access. Never expose its port to an untrusted network.

### Recommended local quick start (Apple Silicon)

From a fresh clone, let the repository download and verify the pinned
CLIProxyAPI binary and create loopback-only credentials:

```bash
uv run python scripts/setup_cliproxyapi_local.py
```

Run the `-codex-login` command printed by that setup once, complete the browser
OAuth flow, and then start the whole stable stack:

```bash
uv run python scripts/run_cliproxyapi_s2s_local.py
```

Wait for `Ready: http://127.0.0.1:7860/`, then open that exact root URL and
click **Start call**. Do not add `?preview=1`; preview mode intentionally renders
the avatar without opening a microphone or realtime session. The first start
downloads about 2.8 GB of local speech models, while later starts reuse the
cache.

### A. Native Codex Live WebRTC (experimental)

In CLIProxyAPI's own `config.yaml`, bind the service to loopback and replace the
placeholder below with a freshly generated, high-entropy key:

```yaml
host: "127.0.0.1"
port: 8317

api-keys:
  - "replace-with-at-least-32-random-bytes"

codex:
  live-media-relay:
    enabled: false
```

For example, generate the value with `openssl rand -hex 32`. Do not put this
config or the resulting OAuth files in this repository. Complete the upstream
Codex OAuth flow and start the pinned proxy:

```bash
/path/to/CLIProxyAPI --config /absolute/path/to/config.yaml --codex-login
/path/to/CLIProxyAPI --config /absolute/path/to/config.yaml
```

For a standalone proxy on the same machine, leave
`codex.live-media-relay.enabled: false` and do not pass `-home-jwt`. That keeps
the media path direct and leaves only a small local session lookup that expires
within one hour. If an advanced deployment enables CLIProxyAPI Home, enable the
media relay or implement and verify the sideband lifecycle; otherwise an account
selection can remain occupied until that one-hour expiry.

Start this demo in its separate terminal:

```bash
export REALTIME_PROVIDER=cliproxyapi
export CLIPROXYAPI_BASE_URL=http://127.0.0.1:8317
export CLIPROXYAPI_API_KEY="the-same-random-key-from-config.yaml"

# Optional overrides; these are this demo integration's defaults.
export CLIPROXYAPI_REALTIME_MODEL=gpt-live-1-codex
export CLIPROXYAPI_REALTIME_VOICE=marin
export CLIPROXYAPI_OPENAI_ALPHA=quicksilver=v2
export CLIPROXYAPI_ENABLE_EXPERIMENTAL_LIVE=1

uv run uvicorn --app-dir demo server:app --host 127.0.0.1 --port 7860
```

The browser sends its SDP only to this app's same-origin `/api/calls`. The app
adds the server-owned CLIProxyAPI key and forwards to the fixed loopback
`/v1/realtime/calls` endpoint; JavaScript never receives the key or OAuth files.
`CLIPROXYAPI_ALLOW_INSECURE_HTTP=1` exists only as an explicit escape hatch for
a trusted private network. Do not set it for normal use: loopback HTTP is already
allowed, while a remote CLIProxyAPI endpoint should use HTTPS.

The explicit `CLIPROXYAPI_ENABLE_EXPERIMENTAL_LIVE=1` gate prevents this
unsupported path from looking ready by accident. It does not generate
`X-Oai-Attestation`: CLIProxyAPI only forwards that header, while a fresh,
signed attestation is generated by the official Codex desktop host. Do not
fabricate, copy, or replay such a token. A normal browser session therefore
usually needs path B instead.

Restart Uvicorn after changing environment variables, then check:

```bash
curl -fsS http://127.0.0.1:7860/api/config | python -m json.tool
```

The active process should report `"realtimeProvider": "cliproxyapi"`,
`"realtimeReady": true`, and `"rtc": true`. Do not combine this mode with
`SPEECH_TO_SPEECH_URL` or `LOAD_BALANCER_URL`.

That configuration check proves only that the experimental route and local
proxy key are enabled. It cannot preflight the account's separate Codex Live
access without creating a real WebRTC offer. If the first call reports
`Voice session access denied`, changing `Originator`, session IDs, or the local
API key will not grant the missing upstream permission. Use path B below; the
demo now surfaces that exact denial instead of a generic 502.

### B. Chained speech-to-speech with CLIProxyAPI as the LLM (fallback)

This path keeps STT and TTS in `speech-to-speech` and sends only text/tool calls
from its LLM layer to CLIProxyAPI. It does not depend on the experimental Codex
Live SDP/media bridge. This is the recommended local path when the Codex account
does not have Voice session access.

For the pinned local setup created by this repository, the whole stable stack is
one command after `-codex-login`:

```bash
uv run python scripts/run_cliproxyapi_s2s_local.py
```

The runner starts the pinned proxy when needed, verifies that
`gpt-5.4-mini` is actually listed, launches the realtime speech pipeline, waits
for it to become ready, and then serves the demo at
<http://127.0.0.1:7860/>. The proxy key stays in the process environment rather
than appearing in the process command line. On Apple Silicon, the first run
downloads Whisper Tiny plus the 6-bit Qwen3-TTS voice model (about 2.8 GB);
later starts reuse the Hugging Face cache. Press Ctrl-C in that terminal to stop
only the processes the runner created.

With the pinned proxy already authenticated and running, choose a text model
returned by its model endpoint:

```bash
export CLIPROXY_API_KEY="the-same-random-key-from-config.yaml"
curl -fsS \
  -H "Authorization: Bearer $CLIPROXY_API_KEY" \
  http://127.0.0.1:8317/v1/models
export CLIPROXY_MODEL="replace-with-a-returned-text-model"
```

Then start the chained backend:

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

`--no_responses_api_disable_thinking` prevents this repository from injecting
the provider-specific `chat_template_kwargs.enable_thinking=false` field into
CLIProxyAPI requests. If Responses streaming tool calls are not compatible with
the selected model/release, change only
`--llm_backend responses-api` to `--llm_backend chat-completions`; the connection
flags are shared.

Finally start the demo in normal self-hosted mode:

```bash
export REALTIME_PROVIDER=speech-to-speech
export SPEECH_TO_SPEECH_URL=ws://127.0.0.1:8765/v1/realtime
uv run uvicorn --app-dir demo server:app --host 127.0.0.1 --port 7860
```

Here too, the browser talks only to the speech backend and never receives the
CLIProxyAPI key.

## How it works

1. The browser opens a WebSocket on the configured `/v1/realtime` URL.
2. Server pushes `session.created` on connect. Client replies with
   `session.update` (OpenAI Realtime **GA** schema: `session.audio.input`,
   `session.audio.output`, `session.output_modalities`).
3. Client streams mic audio as PCM16 16 kHz mono base64 chunks
   (`input_audio_buffer.append`, one frame every ~40 ms).
4. Server pushes `response.output_audio.delta` (PCM16 24 kHz mono base64)
   and transcript deltas.

The backend exposes one concurrent session per pipeline unit
(`--num_pipelines` to serve more).

## WebRTC transport

With `SPEECH_TO_SPEECH_URL` set, **Settings → Transport** offers WebRTC as an
alternative to the WebSocket. Same conversation, different plumbing:

1. The browser adds its mic track and an `oai-events` data channel to an
   `RTCPeerConnection` and POSTs the SDP offer to the same-origin
   `/api/calls` proxy, which forwards it to the backend's
   `POST /v1/realtime/calls` (the OpenAI GA handshake). The proxy exists
   because the s2s server has no CORS middleware — and it forwards **only**
   to the env-pinned URL, never to a client-supplied one, so it can't be used
   as an open proxy. That's why the toggle is locked to WebSocket when the
   URL isn't pinned (user-typed URLs, LB mode).
2. Only the handshake goes through the proxy: the negotiated audio (Opus RTP
   both ways) and the data channel flow directly browser ↔ backend.
3. JSON events on the data channel are the same GA protocol as the WebSocket,
   minus the audio: mic audio rides the media track (never
   `input_audio_buffer.append`, which the backend rejects over WebRTC), and
   the assistant's voice arrives as a remote audio track (never
   `response.output_audio.delta`). Barge-in flushing is server-side.

Backend requirement: the `webrtc` extra
(`pip install "speech-to-speech[webrtc]"`), otherwise `/v1/realtime/calls`
answers 501 and the handshake fails with a clear message.

Caveats vs. WebSocket:

- **NAT**: host ICE candidates only by default — fine when browser and backend
  are on the same machine/LAN. Across the internet, set `RTC_ICE_SERVERS` on
  *this* app (a JSON list of `RTCIceServer` dicts, or comma-separated
  STUN/TURN URLs; served to the browser via `/api/config`) and
  `SPEECH_TO_SPEECH_ICE_SERVERS` on the backend. There is no TURN relay
  fallback, so symmetric-NAT setups may still not connect.
- **Noise gate**: implemented in the WebSocket capture worklet, so it's
  hidden on WebRTC — the raw mic track (with the browser's own
  `noiseSuppression`) is sent instead.
- **Camera snapshots** are re-encoded to fit one data-channel message
  (~60 KB), so the model may see a smaller frame than over WebSocket.
- **Load-balancer mode is WebSocket-only** for now.

## Connecting to a backend

Six modes, picked by env (`/api/config` tells the client which one is active):

- **`REALTIME_PROVIDER=codex-app-server`** — local Codex Voice v3 through the
  official app-server. The connection URL is hidden, transport is locked to
  WebRTC, and the URL/LB envs must be unset.
- **`REALTIME_PROVIDER=openai`** — managed OpenAI WebRTC through the same-origin
  SDP proxy. The connection URL is hidden, transport is locked to WebRTC, and
  `SPEECH_TO_SPEECH_URL` / `LOAD_BALANCER_URL` must be unset.
- **`REALTIME_PROVIDER=cliproxyapi`** — experimental native Codex Live WebRTC
  through the same-origin SDP proxy and a server-owned CLIProxyAPI key. The
  connection URL is hidden, transport is locked to WebRTC, and the URL/LB envs
  must be unset.
- **`SPEECH_TO_SPEECH_URL` env** — the mode you want for local use, and the
  highest priority. The browser connects **directly** to this realtime
  WebSocket URL; it's shown read-only in Settings. Setting it disables the
  load-balancer logic entirely (no `/api/session` proxy, no queue, no
  metering, no sign-in). Unlike the LB address it is not a secret. Accepts a
  full `ws(s)://host/v1/realtime` URL or a bare host like `localhost:8765`
  (the app adds `/v1/realtime`).
- **Neither env set** — **Settings → Speech-to-speech server URL**: paste a
  full connect URL or a bare host, and the browser connects to it directly.
- **`LOAD_BALANCER_URL` env** — multi-compute deployments only: the browser
  POSTs the same-origin `/api/session` proxy, the server forwards to the LB,
  and the browser dials the per-session compute URL the LB hands back. The LB
  address never reaches the browser; the Settings URL field is hidden.

| Mode | Connection | URL field | Transport | Metering |
|---|---|---|---|---|
| `REALTIME_PROVIDER=codex-app-server` | same-origin bridge → local Codex app-server | hidden | WebRTC | off (local only) |
| `REALTIME_PROVIDER=openai` | same-origin SDP proxy → OpenAI | hidden | WebRTC | **on** |
| `REALTIME_PROVIDER=cliproxyapi` | same-origin SDP proxy → CLIProxyAPI → Codex Live | hidden | WebRTC | off (local only) |
| `SPEECH_TO_SPEECH_URL` | direct → pinned URL | visible, locked | WS or WebRTC | off |
| neither URL env | direct → user URL | editable | WS only | off |
| `LOAD_BALANCER_URL` + `SPACE_ID` | LB proxy | hidden | WS only | **on** |
| `LOAD_BALANCER_URL` without `SPACE_ID` | LB proxy | hidden | WS only | off |

**Settings → Restart** reconnects with the current voice, instructions and URL.

## Tools and avatar performance

Except in Codex app-server Voice mode, the assistant can call two user-facing
tools mid-conversation (toggle them from the **Tools** button, top-right):

- **Web search** — Google results via Serper.dev, proxied server-side so the key
  never reaches the browser. Set `SERPER_API_KEY` as an env var / Space secret.
  Without it, the tool is disabled unless the user pastes their own key in the
  Tools panel.
- **Camera** — while enabled, a live self-view shows bottom-left; when the model
  calls the tool, the current frame is sent to the vision-language model so it can
  see what you're showing it.

The session also always exposes one hidden, low-privilege tool:
`set_avatar_performance`. It selects a bounded emotion, gesture, gaze, delivery,
intensity, and duration for the next spoken reply. The call is intentionally
silent and is not shown in conversation history. Its arguments are validated
again at runtime; unknown fields, free-form values, non-finite numbers, and
out-of-range durations are rejected with a fixed output.

Tool calls are grouped by their source `response_id`. All tool outputs are
committed synchronously only after every sibling has settled (or hit its bounded
timeout), then the client issues at most one tool-free `response.create`
continuation. An avatar cue is bound to that continuation's private create token,
so an unrelated VAD response cannot activate it. `duration_ms` controls the
gesture envelope and silent-response fallback; after audio is genuinely audible,
the emotional baseline remains through the speaker tail, with a watchdog for
missing lifecycle events. Barge-in aborts pending fetches and drops
not-yet-committed late results and stale creates. Function outputs already
committed to conversation history remain context; the Realtime protocol does not
atomically roll them back.

The cue's `delivery` becomes an allow-listed response-local instruction (soft,
bright, reassuring, and so on). This guides the model's delivery but does not
provide deterministic pitch, phoneme, or viseme timing. In managed OpenAI
Realtime mode it can softly influence native spoken delivery. In the current
self-hosted chained path, the instruction reaches the LLM but the TTS adapters
do not consume the cue dynamically, so it mainly changes wording; acoustic
prosody requires a dedicated TTS performance adapter (Qwen3-TTS `instruct`, for
example, is currently fixed when the handler starts).

## Usage limits

Conversation time is metered per UTC day by sign-in tier (see `limiter.py` /
`auth.py`). The load-balancer path enables metering only when both
`LOAD_BALANCER_URL` and `SPACE_ID` are present. Managed OpenAI mode always
enables it, including local anonymous development, because each call can spend
provider credit. Tunable via env:

| Env | Default | What |
|-----|---------|------|
| `LIMIT_ANON_SEC` | `300` | Daily seconds for anonymous visitors (5 min) |
| `LIMIT_FREE_SEC` | `600` | Daily seconds for signed-in non-PRO users (10 min) |
| `LIMIT_OPENAI_ANON_SEC` | `LIMIT_ANON_SEC` | Managed OpenAI daily guest seconds |
| `LIMIT_OPENAI_FREE_SEC` | `LIMIT_FREE_SEC` | Managed OpenAI daily signed-in free seconds |
| `LIMIT_OPENAI_PRO_SEC` | `1800` | Managed OpenAI daily HF PRO seconds |
| `LIMIT_OPENAI_ORG_SEC` | `1800` | Managed OpenAI daily allow-listed-org seconds |
| `OPENAI_UNLIMITED_TIERS` | _(empty)_ | Explicit comma-separated managed tiers allowed unlimited use |
| `UNLIMITED_ORGS` | _(adds to defaults)_ | Extra HF org names whose members get **unlimited** usage, like PRO |
| `USAGE_HASH_SECRET` | _(random)_ | HMAC secret for hashing identity keys + signing the anon cookie |

For the self-hosted LB path, PRO members and the built-in allow-listed
organisations remain unlimited. That entitlement does not pay the deployment's
OpenAI invoice, so managed OpenAI stays finite for those tiers unless the
operator deliberately sets, for example, `OPENAI_UNLIMITED_TIERS=org`.

## Settings (stored in `localStorage`)

| Key | What |
|-----|------|
| Speech-to-speech server URL | Direct realtime URL; hidden in managed provider and LB modes |
| Transport | Self-hosted: WebSocket or WebRTC when pinned; managed providers: forced WebRTC |
| Voice | Provider-specific: Qwen speakers, OpenAI voices, or Codex v3 voices |
| Instructions | Persona sent during the provider's supported session setup |

LocalStorage keys are namespaced `s2s.ws.*`. Provider voice choices use
`s2s.openai.voice`, `s2s.cliproxyapi.voice`, and
`s2s.codex-app-server.voice`; `s2s.transport` stores the transport pick.

## Custom companion portrait

Choose **Customize avatar → Upload photo** to use a front-facing JPG, PNG,
WebP, or AVIF image. The file must be smaller than 2 MiB and decode to no more
than 24 megapixels. It stays in this browser; the demo never uploads it to the
speech or OpenAI provider.

The preset image layers consume the cue as coarse expression and head motion.
The local Canvas portrait rig reuses an uploaded image and adds small
voice-responsive mouth motion, randomized blinking, gaze, breathing, and head
movement. Both WebSocket and WebRTC clients publish the same smoothed
`output-level` event from actual speaker playout, so `response.done` does not
cut off the avatar while the audio tail is still audible. Use the face
position, eye-height, and face-size controls to align the guides with the
photo. Reduced-motion mode removes ambient head, gaze, and blink movement while
retaining the speech response.

This is a low-latency single-photo illusion, not phoneme/viseme lip sync and
not generated video. A rigged VRM/Live2D asset or a server-side talking-head
model is required for production-grade mouth shapes and authored gestures.

For a deterministic UI-only preview that does not contact a speech provider:

```text
http://127.0.0.1:7860/?preview=1&previewAvatar=custom&previewCue=concerned
```

`previewCue` accepts `caring`, `concerned`, `joyful`, or `playful`; set it to
`0` to preview the transcript/state fallback without a model-authored cue.

## Files

| File | Role |
|------|------|
| `index.html` | Single-page call UI, settings, avatar customizer, and accessible dialogs |
| `main.js` | State machine, provider policy, tools, camera, audio-level and avatar wiring |
| `avatar/avatar-controller.js` | Companion settings, transcript expressions, upload validation, focus management |
| `avatar/performance-cue.js` | Strict provider-neutral emotion/gesture/gaze/delivery schema and Realtime tool |
| `avatar/performance-driver.js` | Transport-independent mouth, blink, gaze, head, breath, and emotion frame state |
| `avatar/performance-tool.js` | Low-privilege tool executor and response-local delivery instructions |
| `avatar/portrait-rig.js` | Local Canvas renderer for voice-responsive motion on one uploaded portrait |
| `voice_library.py` | Curated companion voice IDs, labels, default, and local preview URLs |
| `realtime/tool-turn-coordinator.js` | Per-response tool grouping, interruption, and one-continuation scheduling |
| `ui/chat.js` | `ChatView`: history panel, ephemeral bubbles, transcript/tool streaming |
| `ui/account.js` | `Account`: HF login chip + popover, daily-limit modal |
| `ui/dom.js` | Shared helpers: `$`, `escHtml`, `truncateError`, `DEBUG` |
| `auth.py` | HF OAuth + per-request identity (tier, hashed keys) |
| `limiter.py` | SQLite per-day talk-time budget (chunked server-clock reservation) |
| `ws/s2s-ws-client.js` | WebSocket handshake + OpenAI Realtime GA protocol |
| `rtc/s2s-rtc-client.js` | WebRTC sibling: SDP handshake via `/api/calls`, events over the data channel, track audio |
| `ws/codec.js` | base64 <-> PCM helpers + transcript extraction (pure) |
| `ws/orb-visualizer.js` | `OrbVisualiser`: FFT bands plus shared, throttled output level and audible hangover |
| `worklets/mic-capture.js` | AudioWorklet: 48 kHz Float32 -> 16 kHz Int16 PCM, posts ~40 ms chunks |
| `worklets/audio-playback.js` | AudioWorklet: 24 kHz Float32 ring buffer -> 48 kHz, linear interp, fade in/out |
| `style.css` | Responsive call layout, avatar states, dialogs, reduced motion, and dark theme |

## Audio pipeline notes

- **Input**: `getUserMedia({ echoCancellation, noiseSuppression, autoGainControl })`
  feeds the `mic-capture` worklet at the `AudioContext` rate. The worklet
  resamples to 16 kHz (boxcar lowpass + decimation on the 48 -> 16 fast
  path, linear interpolation fallback for odd rates) and packs Int16 LE.
- **Output**: `response.output_audio.delta` decodes to Int16 -> Float32
  and is posted to the `audio-playback` worklet. The worklet maintains a
  per-context ring buffer, linearly interpolates 24 -> 48, and applies
  short 32-frame fades on entry/exit to suppress clicks.
- **Barge-in**: when the server VAD detects user speech mid-response
  (`input_audio_buffer.speech_started` while `ai-speaking`), the client
  posts `{ kind: "clear" }` to the playback worklet to wipe the queue
  immediately. The server itself cancels the in-flight response.

## Credits

- Backend: [huggingface/speech-to-speech](https://github.com/huggingface/speech-to-speech)
- UI verbatim from `amir-tfrere/minimal-conversation-app-s2s-backend` (Pollen Robotics × Hugging Face)
