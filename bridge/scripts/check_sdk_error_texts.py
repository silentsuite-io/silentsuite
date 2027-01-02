"""Check that the installed etebase SDK's error texts still map to the right sign-in message.

Usage: python scripts/check_sdk_error_texts.py

The SDK reports every failure as text only, and Bridge tells them apart by that
text. The unit tests mock the SDK, so they cannot notice an SDK update that words
an error differently. This signs in with the real SDK against a local server that
fails in fixed ways, and compares what Bridge would show. The server runs in its
own process because the SDK holds the GIL while it waits for a reply.
"""

from __future__ import annotations

import multiprocessing
import socket
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import etebase
import msgpack
from etebase import etebase_python

from silentsuite_bridge import auth_browser
from silentsuite_bridge.local_cache import is_conflict, is_session_refused

HTML = b"<html><body>gateway page</body></html>"


def detail(text: str) -> bytes:
    return msgpack.packb({"code": "code", "detail": text})


# name: (status, body, bytes announced but never sent, expected message)
CASES = {
    "gateway-502": (502, HTML, 0, auth_browser.UNREACHABLE_MESSAGE),
    "gateway-500": (500, HTML, 0, auth_browser.UNREACHABLE_MESSAGE),
    "empty-503": (503, b"", 0, auth_browser.UNREACHABLE_MESSAGE),
    "cut-off-reply": (200, b"\x81", 100, auth_browser.UNREACHABLE_MESSAGE),
    "html-401": (401, HTML, 0, auth_browser.WRONG_CREDENTIALS_MESSAGE),
    "wrong-password": (401, detail("Wrong password for user."), 0, auth_browser.WRONG_CREDENTIALS_MESSAGE),
    "html-404": (404, HTML, 0, auth_browser.NOT_SILENTSUITE_MESSAGE),
    "html-405": (405, HTML, 0, auth_browser.NOT_SILENTSUITE_MESSAGE),
    "empty-405": (405, b"", 0, auth_browser.NOT_SILENTSUITE_MESSAGE),
    "html-200": (200, HTML, 0, auth_browser.NOT_SILENTSUITE_MESSAGE),
    "redirect": (302, b"", 0, auth_browser.NOT_SILENTSUITE_MESSAGE),
    "conflict": (409, detail("Items failed to validate"), 0, auth_browser.SIGN_IN_FAILED_MESSAGE),
    "other-detail": (400, detail("Login challenge has expired"), 0, auth_browser.SIGN_IN_FAILED_MESSAGE),
}


class Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802 (http.server naming)
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        status, body, missing, _ = CASES[self.path.split("/")[1]]
        self.send_response(status)
        self.send_header("Content-Length", str(len(body) + missing))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args) -> None:
        pass


def serve(ports) -> None:
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        ports.send(server.server_port)
        server.serve_forever()


def sign_in_error(url: str) -> etebase_python.Error:
    try:
        etebase.Account.login(etebase.Client("error-text-check", url), "user", "password")
    except etebase_python.Error as error:
        return error
    sys.exit(f"ERROR: sign-in against {url} did not fail")


def main() -> None:
    failed = False

    def check(name: str, error: etebase_python.Error, expected: str) -> None:
        nonlocal failed
        ok = auth_browser._auth_error_message(error) == expected
        failed |= not ok
        print(f"{'ok  ' if ok else 'FAIL'} {name}: {error}")

    context = multiprocessing.get_context("spawn")
    receive, send = context.Pipe(duplex=False)
    server = context.Process(target=serve, args=(send,), daemon=True)
    server.start()
    try:
        if not receive.poll(30):
            sys.exit("ERROR: the local server did not start")
        port = receive.recv()
        for name, (*_, expected) in CASES.items():
            error = sign_in_error(f"http://127.0.0.1:{port}/{name}/")
            check(name, error, expected)
            if str(error).startswith("error sending request"):
                # A timeout must not pass as the reply this case is about.
                failed = True
                print(f"FAIL {name}: the server's reply did not reach the SDK")
            if name == "html-401" and not is_session_refused(error):
                failed = True
                print("FAIL html-401: not recognized as a refused session")
            if name == "conflict" and not is_conflict(error):
                failed = True
                print("FAIL conflict: not recognized as a conflict")
    finally:
        server.terminate()
        server.join()

    with socket.socket() as closed:
        # Bound but not listening, so the connection is refused.
        closed.bind(("127.0.0.1", 0))
        check(
            "connection-refused",
            sign_in_error(f"http://127.0.0.1:{closed.getsockname()[1]}/"),
            auth_browser.UNREACHABLE_MESSAGE,
        )

    if failed:
        sys.exit("ERROR: an SDK error text no longer maps to the expected sign-in message")
    print("SDK error text check passed")


if __name__ == "__main__":
    main()
