import hashlib
import importlib
import json
import sys
import wave
from pathlib import Path

DEMO_DIR = Path(__file__).resolve().parents[1] / "demo"
if str(DEMO_DIR) not in sys.path:
    sys.path.insert(0, str(DEMO_DIR))

voice_library = importlib.import_module("voice_library")


def test_companion_default_and_options_are_feminine_and_supported():
    profiles = voice_library.CODEX_COMPANION_VOICES
    values = [profile.value for profile in profiles]

    assert voice_library.CODEX_COMPANION_DEFAULT_VOICE == "juniper"
    assert values == ["juniper", "maple", "breeze", "vale"]
    assert all(profile.presentation == "feminine" for profile in profiles)
    assert set(values).issubset(voice_library.CODEX_V3_SUPPORTED_VOICES)


def test_checked_in_previews_match_the_reproducibility_manifest():
    asset_dir = DEMO_DIR / "assets" / "voices" / "codex-app-server"
    manifest = json.loads((asset_dir / "manifest.json").read_text(encoding="utf-8"))
    entries = {entry["voice"]: entry for entry in manifest["files"]}

    for profile in voice_library.CODEX_COMPANION_VOICES:
        path = DEMO_DIR / profile.preview_url.removeprefix("/")
        assert path.is_file()
        assert hashlib.sha256(path.read_bytes()).hexdigest() == entries[profile.value]["sha256"]
        with wave.open(str(path), "rb") as preview:
            assert preview.getnchannels() == 1
            assert preview.getframerate() == 24_000
            assert preview.getsampwidth() == 2
            assert 1.0 <= preview.getnframes() / preview.getframerate() <= 12.0


def test_explicit_supported_override_is_visible_but_not_mislabeled():
    options = voice_library.codex_companion_voice_options("cove")

    assert options[0] == {
        "value": "cove",
        "label": "Cove（手动配置）",
        "description": "服务端显式配置的音色；不在女友音色试听库中。",
        "previewUrl": "",
        "presentation": "unspecified",
    }
