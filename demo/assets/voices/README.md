# 女友音色试听库

这个目录保存设置页使用的短试听音频。Codex app-server 没有提供音色性别字段；“女声听感”是本项目基于实际试听和基频检查做的产品分类，不是 OpenAI 官方标签。

当前 Codex 女友音色：

| 音色 | 用途 | 试听文件 |
|---|---|---|
| Juniper | 默认，明亮亲切 | `codex-app-server/juniper.wav` |
| Maple | 甜暖活泼 | `codex-app-server/maple.wav` |
| Breeze | 轻快自然 | `codex-app-server/breeze.wav` |
| Vale | 清亮温柔 | `codex-app-server/vale.wav` |

每个 WAV 都由当前机器上已登录的 Codex app-server 生成，文本固定为“你好呀，很高兴见到你。”。文件统一裁剪为 24 kHz、单声道、16-bit PCM。`codex-app-server/manifest.json` 保存 Codex 版本、生成时间、时长和 SHA-256。

在 macOS 上刷新全部试听：

```bash
uv run python scripts/refresh_codex_voice_library.py
```

只刷新一个音色：

```bash
uv run python scripts/refresh_codex_voice_library.py --voice juniper
```

刷新后运行：

```bash
uv run pytest -q tests/test_demo_voice_library.py
```

`demo/voice_library.py` 是音色 ID、默认项、界面文案和试听 URL 的数据源。升级 ChatGPT/Codex 后，先调用 `thread/realtime/listVoices` 核对 ID，再重新生成并人工试听。声音表现发生变化时，更新这里的分类和默认项。

这些短音频只用于选择项目内置音色，不是声音克隆素材，也不能替代自定义声音所需的本人同意记录。
