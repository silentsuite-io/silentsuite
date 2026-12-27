"""Exercise the actual macOS Keychain with a disposable Bridge profile in CI."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def check(phase):
    from silentsuite_bridge import accounts, config, session_key
    from silentsuite_bridge.radicale.creds import Credentials

    user = "internal-qa-keychain@example.test"
    session = "synthetic-session"
    path = Path(config.CREDS_FILE)
    kid = session_key.key_id(str(path), user)
    store = session_key._Keychain()

    def saved():
        return json.loads(path.read_text())["users"][user]["storedSession"]

    def switch(enabled):
        Path(config.SETTINGS_FILE).write_text(json.dumps({session_key.SETTING: enabled}))
        session_key.migrate(Credentials(str(path)))

    if phase == "on":
        assert store._read(kid) is None
        creds = Credentials(str(path))
        creds.set_etebase(user, session, "https://server.test")
        creds.save()
        switch(True)
        assert session_key.is_sealed(saved()) and store._read(kid) is not None
    elif phase == "restart":
        assert session_key.is_sealed(saved()) and session_key.unseal(saved()) == session
        switch(False)
        assert saved() == session and store._read(kid) is None
        assert accounts.logout_account(user).existed
        assert user not in json.loads(path.read_text())["users"]
        assert store._read(kid) is None
        # Sign out again with protection still on to exercise deletion by logout.
        creds = Credentials(str(path))
        creds.set_etebase(user, session, "https://server.test")
        creds.save()
        switch(True)
        assert session_key.is_sealed(saved()) and store._read(kid) is not None
        assert accounts.logout_account(user).existed
        assert store._read(kid) is None
    elif phase == "cleanup":
        store.delete(kid)
        assert store._read(kid) is None


if __name__ == "__main__":
    if sys.platform != "darwin" or os.getenv("GITHUB_ACTIONS") != "true" or not __debug__:
        sys.exit("Requires macOS Actions with assertions enabled")
    if len(sys.argv) > 1:
        if not os.environ.get("SILENTSUITE_DATA_DIR") or sys.argv[1] not in {"on", "restart", "cleanup"}:
            sys.exit("Missing isolated test profile or invalid phase")
        check(sys.argv[1])
    else:
        with tempfile.TemporaryDirectory() as profile:
            def run(phase):
                subprocess.run([sys.executable, "-I", __file__, phase], check=True,
                               env=dict(os.environ, SILENTSUITE_DATA_DIR=profile), timeout=60)

            try:
                run("on")
                run("restart")
            finally:
                run("cleanup")
