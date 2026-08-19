"""Curated voice metadata for the virtual-companion demo.

Provider voice identifiers are protocol values, not product personas.  Keep the
girlfriend-oriented shortlist and its local previews here so the backend, UI,
tests, and preview-refresh script share one source of truth.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass


@dataclass(frozen=True)
class VoiceProfile:
    value: str
    label: str
    description: str
    preview_url: str
    presentation: str = "feminine"

    def public_dict(self) -> dict[str, str]:
        """Return the browser-safe shape exposed by ``/api/config``."""
        data = asdict(self)
        data["previewUrl"] = data.pop("preview_url")
        return data


# Returned by the installed Codex app-server's experimental
# ``thread/realtime/listVoices`` v1 group. Frameless v3 currently consumes this
# group, but every value remains accepted server-side for an explicit operator
# override even though the UI only advertises the companion shortlist below.
CODEX_V3_SUPPORTED_VOICES = (
    "juniper",
    "maple",
    "spruce",
    "ember",
    "vale",
    "breeze",
    "arbor",
    "sol",
    "cove",
)


# These are locally reviewed for a feminine presentation; OpenAI's protocol
# does not publish gender metadata for the voices. Keep descriptions about
# audible character rather than claiming identity or biological attributes.
CODEX_COMPANION_VOICES = (
    VoiceProfile(
        value="juniper",
        label="Juniper（明亮亲切）",
        description="女声听感，清晰、自然，适合作为阿梨的默认声音。",
        preview_url="/assets/voices/codex-app-server/juniper.wav",
    ),
    VoiceProfile(
        value="maple",
        label="Maple（甜暖活泼）",
        description="女声听感，更活泼，适合轻松和带笑意的对话。",
        preview_url="/assets/voices/codex-app-server/maple.wav",
    ),
    VoiceProfile(
        value="breeze",
        label="Breeze（轻快自然）",
        description="女声听感，节奏轻快，适合日常陪伴。",
        preview_url="/assets/voices/codex-app-server/breeze.wav",
    ),
    VoiceProfile(
        value="vale",
        label="Vale（清亮温柔）",
        description="女声听感，音色清亮，适合安静、温柔的交流。",
        preview_url="/assets/voices/codex-app-server/vale.wav",
    ),
)

CODEX_COMPANION_DEFAULT_VOICE = "juniper"
CODEX_COMPANION_VOICE_VALUES = tuple(profile.value for profile in CODEX_COMPANION_VOICES)

if CODEX_COMPANION_DEFAULT_VOICE not in CODEX_COMPANION_VOICE_VALUES:
    raise RuntimeError("The Codex companion default must be in the curated voice library.")
if not set(CODEX_COMPANION_VOICE_VALUES).issubset(CODEX_V3_SUPPORTED_VOICES):
    raise RuntimeError("The Codex companion library contains an unsupported voice.")


def codex_companion_voice_options(configured_voice: str) -> list[dict[str, str]]:
    """Return the curated UI catalog, preserving an explicit env override."""
    options = [profile.public_dict() for profile in CODEX_COMPANION_VOICES]
    if configured_voice not in CODEX_COMPANION_VOICE_VALUES:
        options.insert(
            0,
            {
                "value": configured_voice,
                "label": f"{configured_voice.capitalize()}（手动配置）",
                "description": "服务端显式配置的音色；不在女友音色试听库中。",
                "previewUrl": "",
                "presentation": "unspecified",
            },
        )
    return options
