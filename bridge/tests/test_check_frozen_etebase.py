"""The frozen-binary check insists on the CPython library as well as on _ssl."""

import hashlib
import importlib.util
import platform
import ssl
import sys
from pathlib import Path

import pytest
from etebase import etebase_python

_SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "check_frozen_etebase.py"

# File names the release builds bundle for Python 3.15.
_PLATFORMS = [
    ("linux", "_ssl.cpython-315-x86_64-linux-gnu.so", "libpython3.15.so.1.0"),
    ("darwin", "_ssl.cpython-315-darwin.so", "Python"),
    ("win32", "_ssl.pyd", "python315.dll"),
]


class _Archive:
    def __init__(self, names):
        self.toc = {name: (0, 0, 0, 0, "b") for name in names}

    def extract(self, name):
        return name.encode()


@pytest.fixture
def check(monkeypatch, tmp_path):
    # The test stand-in for etebase is a plain module, so its submodule needs its own entry.
    monkeypatch.setitem(sys.modules, "etebase.etebase_python", etebase_python)
    spec = importlib.util.spec_from_file_location("check_frozen_etebase", _SCRIPT)
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)

    def run(target, names):
        installed = {}
        for name in names:
            path = tmp_path / name
            path.write_bytes(name.encode())
            installed[name] = [path]
        with monkeypatch.context() as patch:
            patch.setattr(script, "build_runtime_files", lambda: installed)
            patch.setattr(script, "runtime_fingerprints", lambda data: {hashlib.sha256(data).hexdigest()})
            patch.setattr(platform, "python_version", lambda: "3.15.3")
            patch.setattr(ssl, "OPENSSL_VERSION_INFO", (3, 5, 0, 10, 0))
            patch.setattr(sys, "platform", target)
            script.check_python_runtime(_Archive(names), "3.15.3")

    return run


@pytest.mark.parametrize(("target", "extension", "library"), _PLATFORMS)
def test_accepts_the_ssl_extension_and_cpython_library(check, target, extension, library):
    check(target, [extension, library])


@pytest.mark.parametrize(("target", "extension", "library"), _PLATFORMS)
def test_refuses_a_binary_without_a_recognized_cpython_library(check, target, extension, library):
    with pytest.raises(SystemExit, match="no bundled CPython library"):
        check(target, [extension])


def test_the_stable_abi_dll_does_not_stand_in_for_the_cpython_library(check):
    with pytest.raises(SystemExit, match="no bundled CPython library"):
        check("win32", ["_ssl.pyd", "python3.dll", "python3t.dll"])
