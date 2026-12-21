"""Run the bridge on Windows without a console window.

The Windows release binary is a console program, so a bridge started from a
terminal (or from the sign-in Run entry) stops when that window is closed.
``--background`` starts a second copy of the bridge with no window, its own
process group and, where the surrounding job allows it, outside the
terminal's job object, then returns. The background copy logs to
``bridge.log`` in the data directory unless SILENTSUITE_LOG_FILE is set.

Usage:
    silentsuite-bridge --background
"""

import os
import socket
import subprocess
import sys
import time

from . import config

BACKGROUND_FLAG = "--background"
# Internal: marks the windowless copy so it runs the server instead of
# spawning again. Not listed in --help.
CHILD_FLAG = "--background-child"

# Win32 process creation flags (values from the Windows SDK; subprocess only
# exposes some of them, and not on other platforms).
CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
CREATE_NO_WINDOW = 0x08000000

_START_TIMEOUT = 30.0
_POLL_SECONDS = 0.25
LOG_FILE_NAME = "bridge.log"


def child_argv(binary_args, argv=None) -> list[str]:
    argv = sys.argv if argv is None else argv
    args = list(binary_args) + [CHILD_FLAG]
    if "--no-tray" in argv:
        args.append("--no-tray")
    if "--server" in argv:
        idx = argv.index("--server")
        if idx + 1 < len(argv):
            args += ["--server", argv[idx + 1]]
    return args


def default_log_file() -> str:
    return os.path.join(config.DATA_DIR, LOG_FILE_NAME)


def _probe_address() -> tuple[str, int]:
    address = config.LISTEN_ADDRESS
    if address in ("0.0.0.0", ""):
        address = "127.0.0.1"
    elif address == "::":
        address = "::1"
    return address, int(config.LISTEN_PORT)


def _listener_answers(address: str, port: int) -> bool:
    try:
        with socket.create_connection((address, port), timeout=1.0):
            return True
    except OSError:
        return False


def _spawn(args, env, popen):
    base = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
    kwargs = dict(
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
    )
    try:
        return popen(args, creationflags=base | CREATE_BREAKAWAY_FROM_JOB, **kwargs)
    except PermissionError:
        # The terminal's job does not allow breakaway. The windowless copy
        # still has its own console, so closing the terminal window does not
        # signal it.
        return popen(args, creationflags=base, **kwargs)


def _status(message, *, file=None):
    stream = sys.stdout if file is None else file
    try:
        print(message, file=stream)
    except UnicodeEncodeError:
        print(message.encode(stream.encoding, "backslashreplace").decode(stream.encoding), file=stream)


def start_background(
    binary_args,
    popen=subprocess.Popen,
    listener_answers=_listener_answers,
    sleep=time.sleep,
    clock=time.monotonic,
    timeout=_START_TIMEOUT,
) -> int:
    """Start a windowless bridge and wait (bounded) until it answers.

    Returns 0 when a bridge answers on the configured listener (including one
    that was already running) or the new process is still running at the
    deadline; 1 when the new process exited or could not be started.
    """
    address, port = _probe_address()
    if listener_answers(address, port):
        _status("The configured port is in use. No second copy was started.")
        return 0

    env = dict(os.environ)
    log_file = env.get("SILENTSUITE_LOG_FILE") or default_log_file()
    env["SILENTSUITE_LOG_FILE"] = log_file
    log_locations = log_file
    fallback = default_log_file()
    if os.path.normcase(os.path.abspath(log_file)) != os.path.normcase(os.path.abspath(fallback)):
        log_locations += f" (fallback: {fallback})"

    try:
        process = _spawn(child_argv(binary_args), env, popen)
    except OSError:
        _status("Error: could not start the bridge in the background.", file=sys.stderr)
        return 1

    deadline = clock() + timeout
    while True:
        code = process.poll()
        if code is not None:
            _status(
                f"Error: the background bridge stopped right after starting (exit code {code}).",
                file=sys.stderr,
            )
            _status(f"Check the log: {log_locations}", file=sys.stderr)
            return 1
        if listener_answers(address, port):
            _status("The bridge is running in the background. Closing this window does not stop it.")
            break
        if clock() >= deadline:
            _status("The bridge started in the background but is not answering yet.")
            break
        sleep(_POLL_SECONDS)

    _status(f"Process ID: {process.pid}")
    _status(f"Log: {log_locations}")
    _status(f"To stop it, run: Stop-Process -Id {process.pid}")
    return 0
