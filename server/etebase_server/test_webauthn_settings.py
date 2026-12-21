import base64

import pytest

from etebase_server import test_settings_sendfile_root as helpers
from etebase_server.settings import _webauthn_settings

KEY = base64.urlsafe_b64encode(bytes(32)).decode()
ORIGIN = "https://cloud.example.org:8443"


@pytest.mark.parametrize("origin", [
    None, "", "http://cloud.example.org", "https://localhost", "https://example.local", "https://127.0.0.1",
    "https://[::1]", "https://*.example.org", "https://user@example.org", "https://a.example.org/",
    "https://a.example.org?", "https://example.org#", "https://example.org.", "https://a..org",
    "https://example.org:443", "https://example.org:65536", "https://EXAMPLE.org", "https://example%2Eorg",
    "https://a.example.org\n", "https://a.example.org:080", "https://example.org:0",
])
def test_invalid_origins(origin, caplog):
    assert _webauthn_settings(origin, KEY) == (None, None)
    if origin:
        assert origin not in caplog.text
    assert _webauthn_settings(ORIGIN, "invalid") == (None, None)


@pytest.mark.parametrize("valid_override", [False, True])
def test_origin_uses_final_override(tmp_path, monkeypatch, valid_override):
    roots = {"base": tmp_path, "module_dir": tmp_path, "cwd": tmp_path}
    override, env = (ORIGIN, "invalid") if valid_override else ("invalid", ORIGIN)
    helpers._write_settings_module(roots, f"ETEBASE_WEBAUTHN_ORIGIN = {override!r}\n")
    monkeypatch.setattr(helpers, "_PROBE", """
import json
from django.conf import settings
print(json.dumps([settings.ETEBASE_WEBAUTHN_ORIGIN, settings.ETEBASE_WEBAUTHN_RP_ID]))
""")
    result = helpers._load(
        roots, helpers._write_ini(roots), {"ETEBASE_WEBAUTHN_ORIGIN": env, "ETEBASE_MFA_ENCRYPTION_KEY": KEY},
        with_module=True,
    )
    assert result == ([ORIGIN, "cloud.example.org"] if valid_override else [None, None])
