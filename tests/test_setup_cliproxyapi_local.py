import hashlib
import importlib.util
import io
import stat
import sys
import tarfile
from pathlib import Path

import pytest

SCRIPT_PATH = Path(__file__).resolve().parents[1] / "scripts" / "setup_cliproxyapi_local.py"
SPEC = importlib.util.spec_from_file_location("setup_cliproxyapi_local", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
setup = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(setup)


def _darwin_arm64(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(setup.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(setup.platform, "machine", lambda: "arm64")


def _tar_gz_bytes(files: dict[str, bytes]) -> bytes:
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w:gz") as archive:
        for name, content in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            info.mode = 0o755
            archive.addfile(info, io.BytesIO(content))
    return output.getvalue()


def _tar_gz_with_extra_member(binary: bytes, member: tarfile.TarInfo, content: bytes = b"") -> bytes:
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w:gz") as archive:
        binary_info = tarfile.TarInfo("cli-proxy-api")
        binary_info.size = len(binary)
        archive.addfile(binary_info, io.BytesIO(binary))
        member.size = len(content)
        archive.addfile(member, io.BytesIO(content) if content else None)
    return output.getvalue()


def test_release_metadata_is_pinned_to_the_reviewed_darwin_arm64_artifact():
    assert setup.PINNED_RELEASE_URL == (
        "https://github.com/router-for-me/CLIProxyAPI/releases/download/"
        "v7.2.104/CLIProxyAPI_7.2.104_darwin_aarch64.tar.gz"
    )
    assert setup.PINNED_ARCHIVE_SHA256 == "3d52c292af57ea7114bacf35fb1b76c9552448940d3e9f10d39c1ec57229c0e0"
    assert setup.PINNED_BINARY_SHA256 == "78ffbe83dd61ff7a9ed2fe1669b1ec46310abc20d238a9729f113dccf93fafc8"


def test_existing_verified_binary_is_reused_without_downloading(tmp_path, monkeypatch):
    _darwin_arm64(monkeypatch)
    binary = tmp_path / "v7.2.104" / "cli-proxy-api"
    binary.parent.mkdir()
    binary_bytes = b"already verified cli proxy"
    binary.write_bytes(binary_bytes)
    binary.chmod(0o600)
    monkeypatch.setattr(setup, "PINNED_BINARY", binary)
    monkeypatch.setattr(setup, "PINNED_BINARY_SHA256", hashlib.sha256(binary_bytes).hexdigest())

    def fail_download(*_args, **_kwargs):
        pytest.fail("a verified existing binary must not be downloaded again")

    monkeypatch.setattr(setup.urllib.request, "urlopen", fail_download)

    assert setup._ensure_pinned_binary() == binary
    assert stat.S_IMODE(binary.stat().st_mode) == 0o700


def test_fresh_install_downloads_verifies_and_atomically_publishes_binary(tmp_path, monkeypatch):
    _darwin_arm64(monkeypatch)
    binary = tmp_path / "v7.2.104" / "cli-proxy-api"
    binary_bytes = b"fresh pinned cli proxy"
    archive_bytes = _tar_gz_bytes(
        {
            "README.md": b"release notes",
            "cli-proxy-api": binary_bytes,
        }
    )
    monkeypatch.setattr(setup, "PINNED_BINARY", binary)
    monkeypatch.setattr(setup, "PINNED_BINARY_SHA256", hashlib.sha256(binary_bytes).hexdigest())
    monkeypatch.setattr(setup, "PINNED_ARCHIVE_SHA256", hashlib.sha256(archive_bytes).hexdigest())
    monkeypatch.setattr(setup.urllib.request, "urlopen", lambda *_args, **_kwargs: io.BytesIO(archive_bytes))

    assert setup._ensure_pinned_binary() == binary
    assert binary.read_bytes() == binary_bytes
    assert stat.S_IMODE(binary.stat().st_mode) == 0o700
    assert list(binary.parent.glob(".*.tmp")) == []


def test_bad_archive_digest_does_not_replace_existing_binary(tmp_path, monkeypatch):
    _darwin_arm64(monkeypatch)
    binary = tmp_path / "v7.2.104" / "cli-proxy-api"
    binary.parent.mkdir()
    binary.write_bytes(b"keep this existing file until replacement is verified")
    archive_bytes = _tar_gz_bytes({"cli-proxy-api": b"untrusted download"})
    monkeypatch.setattr(setup, "PINNED_BINARY", binary)
    monkeypatch.setattr(setup, "PINNED_BINARY_SHA256", hashlib.sha256(b"expected binary").hexdigest())
    monkeypatch.setattr(setup, "PINNED_ARCHIVE_SHA256", "0" * 64)
    monkeypatch.setattr(setup.urllib.request, "urlopen", lambda *_args, **_kwargs: io.BytesIO(archive_bytes))

    with pytest.raises(RuntimeError, match="archive SHA256"):
        setup._ensure_pinned_binary()

    assert binary.read_bytes() == b"keep this existing file until replacement is verified"
    assert list(binary.parent.glob(".*.tmp")) == []


def test_bad_binary_digest_is_rejected_before_publish(tmp_path, monkeypatch):
    _darwin_arm64(monkeypatch)
    binary = tmp_path / "v7.2.104" / "cli-proxy-api"
    archive_bytes = _tar_gz_bytes({"cli-proxy-api": b"wrong binary"})
    monkeypatch.setattr(setup, "PINNED_BINARY", binary)
    monkeypatch.setattr(setup, "PINNED_ARCHIVE_SHA256", hashlib.sha256(archive_bytes).hexdigest())
    monkeypatch.setattr(setup, "PINNED_BINARY_SHA256", hashlib.sha256(b"expected binary").hexdigest())
    monkeypatch.setattr(setup.urllib.request, "urlopen", lambda *_args, **_kwargs: io.BytesIO(archive_bytes))

    with pytest.raises(RuntimeError, match="binary SHA256"):
        setup._ensure_pinned_binary()

    assert not binary.exists()
    assert list(binary.parent.glob(".*.tmp")) == []


def test_archive_with_path_traversal_is_rejected(tmp_path, monkeypatch):
    _darwin_arm64(monkeypatch)
    binary = tmp_path / "v7.2.104" / "cli-proxy-api"
    binary_bytes = b"otherwise valid binary"
    traversal = tarfile.TarInfo("../outside")
    archive_bytes = _tar_gz_with_extra_member(binary_bytes, traversal, b"must never be written")
    monkeypatch.setattr(setup, "PINNED_BINARY", binary)
    monkeypatch.setattr(setup, "PINNED_ARCHIVE_SHA256", hashlib.sha256(archive_bytes).hexdigest())
    monkeypatch.setattr(setup, "PINNED_BINARY_SHA256", hashlib.sha256(binary_bytes).hexdigest())
    monkeypatch.setattr(setup.urllib.request, "urlopen", lambda *_args, **_kwargs: io.BytesIO(archive_bytes))

    with pytest.raises(RuntimeError, match="unsafe"):
        setup._ensure_pinned_binary()

    assert not binary.exists()
    assert not (tmp_path / "outside").exists()


def test_archive_with_symlink_is_rejected(tmp_path, monkeypatch):
    _darwin_arm64(monkeypatch)
    binary = tmp_path / "v7.2.104" / "cli-proxy-api"
    binary_bytes = b"otherwise valid binary"
    symlink = tarfile.TarInfo("release-link")
    symlink.type = tarfile.SYMTYPE
    symlink.linkname = "/tmp/untrusted-target"
    archive_bytes = _tar_gz_with_extra_member(binary_bytes, symlink)
    monkeypatch.setattr(setup, "PINNED_BINARY", binary)
    monkeypatch.setattr(setup, "PINNED_ARCHIVE_SHA256", hashlib.sha256(archive_bytes).hexdigest())
    monkeypatch.setattr(setup, "PINNED_BINARY_SHA256", hashlib.sha256(binary_bytes).hexdigest())
    monkeypatch.setattr(setup.urllib.request, "urlopen", lambda *_args, **_kwargs: io.BytesIO(archive_bytes))

    with pytest.raises(RuntimeError, match="unsafe member type"):
        setup._ensure_pinned_binary()

    assert not binary.exists()


def test_main_installs_fresh_clone_without_printing_generated_key(tmp_path, monkeypatch, capsys):
    _darwin_arm64(monkeypatch)
    state_dir = tmp_path / ".local" / "cliproxyapi"
    config_path = state_dir / "config.yaml"
    demo_env_path = state_dir / "demo.env"
    binary = state_dir / "v7.2.104" / "cli-proxy-api"
    auth_dir = tmp_path / ".cli-proxy-api"
    binary_bytes = b"fresh main binary"
    archive_bytes = _tar_gz_bytes({"cli-proxy-api": binary_bytes})
    generated_key = "sentinel-key-that-must-not-appear-on-stdout"
    monkeypatch.setattr(setup, "STATE_DIR", state_dir)
    monkeypatch.setattr(setup, "CONFIG_PATH", config_path)
    monkeypatch.setattr(setup, "DEMO_ENV_PATH", demo_env_path)
    monkeypatch.setattr(setup, "PINNED_BINARY", binary)
    monkeypatch.setattr(setup, "AUTH_DIR", auth_dir)
    monkeypatch.setattr(setup, "PINNED_ARCHIVE_SHA256", hashlib.sha256(archive_bytes).hexdigest())
    monkeypatch.setattr(setup, "PINNED_BINARY_SHA256", hashlib.sha256(binary_bytes).hexdigest())
    monkeypatch.setattr(setup.urllib.request, "urlopen", lambda *_args, **_kwargs: io.BytesIO(archive_bytes))
    monkeypatch.setattr(setup.secrets, "token_urlsafe", lambda _size: generated_key)
    monkeypatch.setattr(sys, "argv", [str(SCRIPT_PATH)])

    assert setup.main() == 0

    captured = capsys.readouterr()
    assert generated_key not in captured.out
    assert generated_key not in captured.err
    assert binary.read_bytes() == binary_bytes
    assert generated_key in config_path.read_text(encoding="utf-8")
    assert generated_key in demo_env_path.read_text(encoding="utf-8")
    assert stat.S_IMODE(config_path.stat().st_mode) == 0o600
    assert stat.S_IMODE(demo_env_path.stat().st_mode) == 0o600


def test_main_removes_first_secret_if_second_secret_write_fails(tmp_path, monkeypatch):
    _darwin_arm64(monkeypatch)
    state_dir = tmp_path / ".local" / "cliproxyapi"
    config_path = state_dir / "config.yaml"
    demo_env_path = state_dir / "demo.env"
    binary = state_dir / "v7.2.104" / "cli-proxy-api"
    auth_dir = tmp_path / ".cli-proxy-api"
    binary_bytes = b"fresh main binary"
    archive_bytes = _tar_gz_bytes({"cli-proxy-api": binary_bytes})
    monkeypatch.setattr(setup, "STATE_DIR", state_dir)
    monkeypatch.setattr(setup, "CONFIG_PATH", config_path)
    monkeypatch.setattr(setup, "DEMO_ENV_PATH", demo_env_path)
    monkeypatch.setattr(setup, "PINNED_BINARY", binary)
    monkeypatch.setattr(setup, "AUTH_DIR", auth_dir)
    monkeypatch.setattr(setup, "PINNED_ARCHIVE_SHA256", hashlib.sha256(archive_bytes).hexdigest())
    monkeypatch.setattr(setup, "PINNED_BINARY_SHA256", hashlib.sha256(binary_bytes).hexdigest())
    monkeypatch.setattr(setup.urllib.request, "urlopen", lambda *_args, **_kwargs: io.BytesIO(archive_bytes))
    monkeypatch.setattr(sys, "argv", [str(SCRIPT_PATH)])
    original_write_secret = setup._write_secret

    def fail_second_write(path: Path, content: str) -> None:
        if path == demo_env_path:
            raise OSError("simulated second secret write failure")
        original_write_secret(path, content)

    monkeypatch.setattr(setup, "_write_secret", fail_second_write)

    with pytest.raises(OSError, match="second secret write failure"):
        setup.main()

    assert not config_path.exists()
    assert not demo_env_path.exists()


def test_unsupported_platform_fails_clearly_without_downloading(tmp_path, monkeypatch):
    monkeypatch.setattr(setup.platform, "system", lambda: "Linux")
    monkeypatch.setattr(setup.platform, "machine", lambda: "x86_64")
    monkeypatch.setattr(setup, "PINNED_BINARY", tmp_path / "cli-proxy-api")

    def fail_download(*_args, **_kwargs):
        pytest.fail("unsupported platforms must fail before downloading")

    monkeypatch.setattr(setup.urllib.request, "urlopen", fail_download)

    with pytest.raises(RuntimeError, match=r"only Darwin arm64.*Linux x86_64"):
        setup._ensure_pinned_binary()


def test_install_destination_directory_must_not_be_a_symlink(tmp_path, monkeypatch):
    _darwin_arm64(monkeypatch)
    outside = tmp_path / "outside"
    outside.mkdir()
    version_link = tmp_path / "v7.2.104"
    version_link.symlink_to(outside, target_is_directory=True)
    binary = version_link / "cli-proxy-api"
    binary_bytes = b"valid binary"
    archive_bytes = _tar_gz_bytes({"cli-proxy-api": binary_bytes})
    monkeypatch.setattr(setup, "PINNED_BINARY", binary)
    monkeypatch.setattr(setup, "PINNED_ARCHIVE_SHA256", hashlib.sha256(archive_bytes).hexdigest())
    monkeypatch.setattr(setup, "PINNED_BINARY_SHA256", hashlib.sha256(binary_bytes).hexdigest())
    monkeypatch.setattr(setup.urllib.request, "urlopen", lambda *_args, **_kwargs: io.BytesIO(archive_bytes))

    with pytest.raises(RuntimeError, match="symlink"):
        setup._ensure_pinned_binary()

    assert not (outside / "cli-proxy-api").exists()


def test_interrupted_download_leaves_no_partial_install(tmp_path, monkeypatch):
    _darwin_arm64(monkeypatch)
    binary = tmp_path / "v7.2.104" / "cli-proxy-api"
    monkeypatch.setattr(setup, "PINNED_BINARY", binary)

    class InterruptedDownload(io.BytesIO):
        def __init__(self):
            super().__init__(b"partial archive")
            self.read_count = 0

        def read(self, size=-1):
            self.read_count += 1
            if self.read_count > 1:
                raise OSError("connection dropped")
            return super().read(7 if size < 0 else min(size, 7))

    monkeypatch.setattr(setup.urllib.request, "urlopen", lambda *_args, **_kwargs: InterruptedDownload())

    with pytest.raises(RuntimeError, match="download failed"):
        setup._ensure_pinned_binary()

    assert not binary.exists()
    assert list(binary.parent.glob(".*.tmp")) == []
