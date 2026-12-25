"""SilentSuite Bridge desktop window (#171).

The desktop app owns its Bridge server: Radicale runs on a worker thread with
the existing socketpair shutdown, and the Qt event loop runs on the calling
(main) thread. The window shows the existing dashboard, and only once this
process's listener registry has confirmed a bound loopback dashboard URL. No
URL ever comes from a file, IPC or another process.

Browser boundary (implementation-plan-v2 section 4, proven feasible by T0):
- one off-the-record profile per process; startup refuses if it is not;
- navigation (main frame and frames) and every request are allowed only for
  the exact bound origin and the dashboard paths ``/``, ``/.web`` and
  ``/.web/...``; everything else is refused before any request is sent;
- popups never open a window; only an https link to a fixed documentation
  host is handed to the system browser;
- downloads are cancelled; no web channel or other application bridge is
  exposed to page script; remote debugging and sandbox-disabling Chromium
  flags refuse startup.

The server-side loopback, Host and CSRF gates are unchanged; the window is
just another loopback client.

Lifecycle: see ``run_desktop`` (``--background``, close hides only while this
app's start-at-login entry is registered, "Quit SilentSuite Bridge" stops).
"""

import base64
import logging
import os
import socket
import sys
import threading
import time
import urllib.parse

from . import config
from .privacy_logging import log_bounded_failure

logger = logging.getLogger("silentsuite-bridge.desktop")

WINDOW_TITLE = "SilentSuite Bridge"
EXTERNAL_HTTPS_HOSTS = frozenset({"docs.silentsuite.io", "caldavsynchronizer.org"})
_UNSAFE_CHROMIUM_FLAGS = ("--no-sandbox", "--disable-web-security", "--remote-debugging")
_URL_POLL_MS = 100
_DASHBOARD_DEADLINE_SECONDS = 30.0
_SERVER_STOP_TIMEOUT = 10.0

UNSAFE_ENVIRONMENT_MESSAGE = (
    "Error: the desktop window does not start with remote debugging or a disabled browser sandbox."
)
QT_MISSING_MESSAGE = (
    "Error: the desktop window needs the 'desktop' extra (PySide6); the command-line bridge is unaffected."
)
PRIVATE_PROFILE_MESSAGE = "Error: the desktop window could not create a private browser profile."
NO_DASHBOARD_MESSAGE = "Error: the bridge could not bind its loopback dashboard listener; the window was closed."


def _default_port(scheme: str, port):
    if port is not None:
        return port
    return 443 if scheme == "https" else 80


class DashboardOrigin:
    """Navigation and request policy bound to this process's confirmed dashboard URL.

    Denies everything until ``bind`` is called with the registry's bound URL.
    """

    def __init__(self):
        self._origin = None  # (scheme, host, port); replaced atomically

    def bind(self, dashboard_url: str) -> None:
        parts = urllib.parse.urlsplit(dashboard_url)
        self._origin = (parts.scheme, parts.hostname, _default_port(parts.scheme, parts.port))

    def allows(self, url: str) -> bool:
        origin = self._origin
        if origin is None:
            return False
        try:
            parts = urllib.parse.urlsplit(url)
            port = _default_port(parts.scheme, parts.port)
        except ValueError:
            return False
        if (parts.scheme, parts.hostname, port) != origin:
            return False
        path = parts.path or "/"
        return path in ("/", "/.web") or path.startswith("/.web/")


def is_allowed_external(url: str) -> bool:
    """True only for an https link to a fixed documentation host."""
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    return parts.scheme == "https" and parts.hostname in EXTERNAL_HTTPS_HOSTS


def _unsafe_environment() -> bool:
    if "QTWEBENGINE_REMOTE_DEBUGGING" in os.environ:
        return True
    flags = os.environ.get("QTWEBENGINE_CHROMIUM_FLAGS", "")
    return any(flag in flags for flag in _UNSAFE_CHROMIUM_FLAGS)


def _stop_sync_workers() -> None:
    from .radicale import storage

    with storage._sync_threads_lock:
        users = list(storage._sync_threads)
    for user in users:
        storage.stop_sync_thread(user)


def _qt_application():
    """Return the running QApplication, or create one (on the calling thread)."""
    from PySide6.QtCore import QCoreApplication, Qt
    from PySide6.QtWidgets import QApplication

    app = QApplication.instance()
    if app is None:
        QCoreApplication.setAttribute(Qt.ApplicationAttribute.AA_ShareOpenGLContexts)
        app = QApplication(sys.argv[:1] or ["silentsuite-bridge"])
    return app


# --- Legacy command-line bridge gate (T1b) ----------------------------------

MIGRATION_PROMPT_TEXT = "Move to the desktop app?"
MIGRATION_CANCELLED_MESSAGE = (
    "Error: the desktop app was not started; the command-line SilentSuite Bridge is still set up here."
)
MIGRATION_REMAINS_MESSAGE = (
    "Error: the desktop app was not started; the command-line SilentSuite Bridge is still set up or running."
)
_REGISTRATION_DETAIL = (
    "The command-line SilentSuite Bridge is set to start when you sign in. Moving turns that off so "
    "the desktop app runs the Bridge instead. Your accounts and settings are kept."
)
_LISTENER_DETAIL = (
    "Another program is already using the Bridge's local port. If it is the command-line Bridge, "
    "quit it (on Windows, close its window) before you continue."
)
_REFUSAL_TEXT = "The desktop app can't start yet."
_REFUSAL_REGISTRATION = (
    "The command-line Bridge's start-at-login entry is still there. Remove it with "
    "'silentsuite-bridge --remove-autostart', then open the desktop app again."
)
_REFUSAL_LISTENER = (
    "Another program is still using the Bridge's local port. Quit it, then open the desktop app again."
)


def _loopback_listener_in_use() -> bool:
    """True if a requested loopback listener's address is already taken.

    A bind probe on the effective SERVER_HOSTS loopback entries; no data is
    sent and nothing connects to the other listener. POSIX uses SO_REUSEADDR
    like the Bridge's own server, so a port in TIME_WAIT is not mistaken for
    a live listener; Windows uses no option, which still refuses a bind over
    an active listener.
    """
    import ipaddress

    for record in config.requested_loopback_listeners():
        host, port = record["host"], record["port"]
        if not port:
            continue
        try:
            family = socket.AF_INET6 if ipaddress.ip_address(host).version == 6 else socket.AF_INET
        except ValueError:
            family = socket.AF_INET  # "localhost"
        probe = socket.socket(family, socket.SOCK_STREAM)
        try:
            if os.name != "nt":
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            probe.bind((host, port))
        except OSError:
            return True
        finally:
            probe.close()
    return False


def legacy_conflicts() -> dict:
    """Read-only check for a command-line bridge this desktop app would clash with."""
    from . import autostart

    return {
        "registration": autostart.legacy_cli_registration_present(),
        "listener": _loopback_listener_in_use(),
    }


def _ask_to_move(QMessageBox, conflicts) -> bool:
    details = [_REGISTRATION_DETAIL] if conflicts["registration"] else []
    if conflicts["listener"]:
        details.append(_LISTENER_DETAIL)
    box = QMessageBox()
    box.setIcon(QMessageBox.Icon.Question)
    box.setWindowTitle(WINDOW_TITLE)
    box.setText(MIGRATION_PROMPT_TEXT)
    box.setInformativeText("\n\n".join(details))
    box.addButton("Move to the desktop app", QMessageBox.ButtonRole.AcceptRole)
    cancel = box.addButton("Cancel", QMessageBox.ButtonRole.RejectRole)
    box.setDefaultButton(cancel)
    box.setEscapeButton(cancel)
    box.exec()
    clicked = box.clickedButton()
    return clicked is not None and box.buttonRole(clicked) == QMessageBox.ButtonRole.AcceptRole


def _show_refusal(QMessageBox, remaining) -> None:
    details = [_REFUSAL_REGISTRATION] if remaining["registration"] else []
    if remaining["listener"]:
        details.append(_REFUSAL_LISTENER)
    box = QMessageBox()
    box.setIcon(QMessageBox.Icon.Critical)
    box.setWindowTitle(WINDOW_TITLE)
    box.setText(_REFUSAL_TEXT)
    box.setInformativeText("\n\n".join(details))
    box.setStandardButtons(QMessageBox.StandardButton.Ok)
    box.exec()


def resolve_legacy_conflicts() -> int:
    """Gate a desktop start on the absence of a command-line bridge.

    Called only by the instance-lock owner, before any start-up preparation,
    worker or listener. No conflict: returns 0 without showing anything.
    Otherwise asks once; cancel returns 1. On confirmation, and only when the
    CLI's own start-at-login entry was found, the existing
    ``autostart.remove_autostart()`` runs once (it acts only on that CLI
    label; no PID is ever signalled). Then one re-check: clear returns 0,
    anything left shows a fixed error and returns 1.
    """
    conflicts = legacy_conflicts()
    if not any(conflicts.values()):
        return 0
    try:
        from PySide6.QtWidgets import QMessageBox
    except ImportError:
        print(QT_MISSING_MESSAGE, file=sys.stderr)
        return 1

    app = _qt_application()
    # Closing a dialog before the main window exists must not end the app.
    quit_on_last_window = app.quitOnLastWindowClosed()
    app.setQuitOnLastWindowClosed(False)
    try:
        if not _ask_to_move(QMessageBox, conflicts):
            print(MIGRATION_CANCELLED_MESSAGE, file=sys.stderr)
            return 1
        if conflicts["registration"]:
            from . import autostart

            if autostart.remove_autostart() != 0:
                logger.warning("Command-line bridge start-at-login removal was not confirmed")
        remaining = legacy_conflicts()
        if any(remaining.values()):
            _show_refusal(QMessageBox, remaining)
            print(MIGRATION_REMAINS_MESSAGE, file=sys.stderr)
            return 1
        return 0
    finally:
        app.setQuitOnLastWindowClosed(quit_on_last_window)


QUIT_ACTION_TEXT = "Quit SilentSuite Bridge"
# Shown in the window's status bar before any close (implementation-plan-v2
# section 5): what closing will do, for the current start-at-login state.
CLOSE_STOPS_NOTICE = "Closing this window stops SilentSuite Bridge."
CLOSE_HIDES_NOTICE = (
    "Closing this window keeps SilentSuite Bridge running in the background. "
    "Use Quit SilentSuite Bridge to stop it."
)
_NOTICE_REFRESH_MS = 2000


def _window_colours(dark: bool) -> tuple[str, str]:
    """(page background, stylesheet) for the native parts around the dashboard.

    The same colours as BRAND_CSS in web/__init__.py, so the menu, status bar
    and dialogs do not look like a separate program.
    """
    if dark:
        background, surface, border, text, muted = "#0a1018", "#111b27", "#253549", "#d9dfe8", "#a3b3c9"
    else:
        background, surface, border, text, muted = "#fcfdff", "#f3f5f9", "#c8d2de", "#111b27", "#475569"
    return background, f"""
        QMenuBar, QStatusBar {{ background: {surface}; color: {muted}; }}
        QStatusBar {{ border-top: 1px solid {border}; }}
        QStatusBar::item {{ border: 0; }}
        QStatusBar QLabel {{ color: {muted}; padding: 3px 8px; }}
        QMenuBar::item {{ background: transparent; padding: 5px 10px; }}
        QMenuBar::item:selected {{ background: {border}; color: {text}; }}
        QMenu {{ background: {surface}; color: {text}; border: 1px solid {border}; padding: 4px; }}
        QMenu::item {{ padding: 6px 20px; border-radius: 4px; }}
        QMenu::item:selected {{ background: #047857; color: #ffffff; }}
        QDialog {{ background: {surface}; border: 1px solid {border}; }}
        QDialogButtonBox {{ dialogbuttonbox-buttons-have-icons: 0; }}
        QDialog QLabel {{ color: {text}; }}
        QDialog QLineEdit, QDialog QComboBox {{
            background: {background}; color: {text}; border: 1px solid {border}; border-radius: 6px; padding: 6px 8px;
        }}
        QDialog QPushButton {{
            background: {background}; color: {text}; border: 1px solid {border};
            border-radius: 6px; padding: 6px 16px; min-width: 60px;
        }}
        QDialog QPushButton:default {{ background: #047857; color: #ffffff; border-color: #047857; }}
    """


def _new_dav_password(window) -> None:
    """Give one signed-in account a new DAV password and show it once.

    Only from the app's own menu, which only the person at this window can use;
    the dashboard cannot tell which OS user is calling (see web/__init__.py).
    """
    from PySide6.QtCore import Qt
    from PySide6.QtGui import QFontDatabase, QGuiApplication
    from PySide6.QtWidgets import QDialog, QDialogButtonBox, QInputDialog, QLabel, QLineEdit, QMessageBox, QVBoxLayout

    from .accounts import list_accounts, rotate_dav_password

    users = list_accounts()
    if not users:
        QMessageBox.information(window, WINDOW_TITLE, "Sign in to an account first.")
        return
    user = users[0]
    if len(users) > 1:
        user, chosen = QInputDialog.getItem(window, WINDOW_TITLE, "New DAV password for:", users, 0, False)
        if not chosen:
            return
    question = QMessageBox(QMessageBox.Icon.NoIcon, WINDOW_TITLE, "", parent=window)
    question.setTextFormat(Qt.TextFormat.PlainText)
    question.setText(f"Create a new DAV password for {user}?")
    question.setInformativeText("Your calendar and contacts apps stop syncing until you enter it there.")
    question.setStandardButtons(QMessageBox.StandardButton.Ok | QMessageBox.StandardButton.Cancel)
    question.setDefaultButton(QMessageBox.StandardButton.Cancel)
    confirmed = question.exec() == QMessageBox.StandardButton.Ok
    question.deleteLater()
    if not confirmed:
        return
    try:
        password = rotate_dav_password(user)
    except (OSError, ValueError) as exc:
        log_bounded_failure(logger, logging.ERROR, "Could not save a new DAV password", exc)
        password = None
    if password is None:
        QMessageBox.warning(window, WINDOW_TITLE, "The new DAV password could not be saved. The old one still works.")
        return

    dialog = QDialog(window)
    dialog.setWindowTitle(WINDOW_TITLE)
    layout = QVBoxLayout(dialog)
    label = QLabel("Save this DAV password now and enter it in your calendar and contacts apps.")
    field = QLineEdit(password)
    field.setReadOnly(True)
    field.setFont(QFontDatabase.systemFont(QFontDatabase.SystemFont.FixedFont))  # tells l, I and 1 apart
    buttons = QDialogButtonBox()
    copy = buttons.addButton("Copy", QDialogButtonBox.ButtonRole.ActionRole)
    buttons.addButton("Done", QDialogButtonBox.ButtonRole.AcceptRole)
    copy.clicked.connect(lambda: QGuiApplication.clipboard().setText(password))
    buttons.accepted.connect(dialog.accept)
    copy.setDefault(True)  # a second Enter must not close the only view of the password
    for widget in (label, field, buttons):
        layout.addWidget(widget)
    copy.setFocus()
    dialog.exec()
    dialog.deleteLater()


def run_desktop(*, build_configuration, start_workers, serve, ipc=None, background=False) -> int:
    """Run the desktop window around this process's own Bridge server.

    ``build_configuration``, ``start_workers`` and ``serve`` are the server
    stages of ``__main__`` (passed in so the running ``__main__`` module is
    reused, never imported a second time). The caller already owns the
    instance lock, has passed ``resolve_legacy_conflicts`` and has run the
    start-up preparation. Returns an exit code; 0 after a normal stop.

    Lifecycle (implementation-plan-v2 section 5):
    - ``background`` (the desktop's ``--background``, as its start-at-login
      entry runs it) starts the same server and reopen endpoint but never
      shows the window; a second launch's "show" brings it up;
    - closing the window checks this app's own start-at-login entry at that
      moment: registered, the window is only hidden and the Bridge keeps
      running; not registered, the Bridge stops;
    - the menu action "Quit SilentSuite Bridge" always stops it;
    - the status bar says beforehand what a close will do, from the same
      current-state check, refreshed on show and every 2 s while visible.
    Stopping ends the event loop; the server, workers and window are then
    shut down here, and the caller closes IPC and releases the lock last.
    """
    if _unsafe_environment():
        print(UNSAFE_ENVIRONMENT_MESSAGE, file=sys.stderr)
        return 1
    try:
        from PySide6.QtCore import QCoreApplication, QEvent, QSize, Qt, QTimer, QUrl
        from PySide6.QtGui import QAction, QColor, QDesktopServices, QIcon, QKeySequence, QPixmap
        from PySide6.QtWebEngineCore import (
            QWebEnginePage,
            QWebEngineProfile,
            QWebEngineSettings,
            QWebEngineUrlRequestInterceptor,
        )
        from PySide6.QtWebEngineWidgets import QWebEngineView
        from PySide6.QtWidgets import QLabel, QMainWindow, QMessageBox
    except ImportError:
        print(QT_MISSING_MESSAGE, file=sys.stderr)
        return 1

    from .radicale.server import get_registry

    try:
        configuration = build_configuration()
    except RuntimeError as exc:
        log_bounded_failure(logger, logging.ERROR, "Bridge configuration is invalid", exc)
        return 1

    app = _qt_application()
    frozen = getattr(sys, "frozen", False)
    if frozen and sys.platform == "win32":
        from PySide6.QtNetwork import QSslSocket

        # Select before creating the browser profile or using Qt TLS. The
        # OpenSSL DLLs bundled for CPython also make Qt's OpenSSL backend loadable.
        if not QSslSocket.setActiveBackend("schannel"):
            logger.error("The desktop window could not select the Windows Schannel TLS backend")
            return 1

    # Close and Quit decide when the event loop ends (stop_bridge below); a
    # hidden window must not end it.
    app.setQuitOnLastWindowClosed(False)

    lifecycle = {"stopping": False, "start_at_login": None, "notice": None}

    def stop_bridge():
        """End the event loop once. exit(), not quit(): a quit could be refused by a window."""
        if lifecycle["stopping"]:
            return
        lifecycle["stopping"] = True
        QCoreApplication.exit(0)

    def close_hides_window() -> bool:
        # The entry's current state, read at each close, so a later change
        # of start at login is honoured without restarting.
        start_at_login = lifecycle["start_at_login"]
        return start_at_login is not None and start_at_login.state()["value"] is True

    def refresh_close_notice():
        """Say what a close will do, from the same check closeEvent uses. Main thread only."""
        notice = lifecycle["notice"]
        if notice is None or lifecycle["stopping"]:
            return
        text = CLOSE_HIDES_NOTICE if close_hides_window() else CLOSE_STOPS_NOTICE
        if notice.text() != text:
            notice.setText(text)

    class _DashboardWindow(QMainWindow):
        def showEvent(self, event):  # noqa: N802 - Qt override
            refresh_close_notice()  # current before the window appears
            super().showEvent(event)

        def closeEvent(self, event):  # noqa: N802 - Qt override
            if not lifecycle["stopping"] and close_hides_window():
                event.ignore()
                self.hide()  # keeps serving; "show" from a second launch brings it back
                return
            event.accept()
            stop_bridge()

    policy = DashboardOrigin()

    # No storage name: an off-the-record profile that keeps no data on disk.
    profile = QWebEngineProfile(app)
    if not profile.isOffTheRecord():
        profile.deleteLater()
        print(PRIVATE_PROFILE_MESSAGE, file=sys.stderr)
        return 1

    class _Interceptor(QWebEngineUrlRequestInterceptor):
        def interceptRequest(self, info):  # noqa: N802 - Qt override
            if not policy.allows(info.requestUrl().toString()):
                info.block(True)

    class _DashboardPage(QWebEnginePage):
        def acceptNavigationRequest(self, url, nav_type, is_main_frame):  # noqa: N802 - Qt override
            return policy.allows(url.toString())

        def createWindow(self, window_type):  # noqa: N802 - Qt override
            return None

        def javaScriptConfirm(self, _origin, message):  # noqa: N802 - Qt override
            # Qt's own dialog is titled "Javascript Confirm - http://127.0.0.1:...".
            box = QMessageBox(QMessageBox.Icon.NoIcon, WINDOW_TITLE, "", parent=window)
            box.setTextFormat(Qt.TextFormat.PlainText)
            box.setText(message)
            box.setStandardButtons(QMessageBox.StandardButton.Ok | QMessageBox.StandardButton.Cancel)
            accepted = box.exec() == QMessageBox.StandardButton.Ok
            box.deleteLater()  # parented to the window, so it would otherwise live as long
            return accepted

    interceptor = _Interceptor(profile)
    profile.setUrlRequestInterceptor(interceptor)
    profile.downloadRequested.connect(lambda request: request.cancel())

    window = _DashboardWindow()
    window.setWindowTitle(WINDOW_TITLE)
    # Smaller on a small screen, so the status bar stays above the taskbar.
    window.resize(QSize(1000, 760).boundedTo(window.screen().availableSize() - QSize(0, 40)))
    view = QWebEngineView(window)
    page = _DashboardPage(profile, view)
    view.setPage(page)
    window.setCentralWidget(view)  # the window owns the view (and the view its page)

    icon = QPixmap()
    icon.loadFromData(base64.b64decode(_ICON_PNG_BASE64))
    window.setWindowIcon(QIcon(icon))

    def apply_colours(*_):
        background, stylesheet = _window_colours(app.styleHints().colorScheme() == Qt.ColorScheme.Dark)
        window.setStyleSheet(stylesheet)
        page.setBackgroundColor(QColor(background))  # no white flash before the dashboard loads

    # The dashboard follows the system's light or dark setting; so does its window.
    apply_colours()
    app.styleHints().colorSchemeChanged.connect(apply_colours)

    # Always reachable from the window's menu (on macOS: the application menu, Cmd+Q).
    quit_action = QAction(QUIT_ACTION_TEXT, window)
    quit_action.setMenuRole(QAction.MenuRole.QuitRole)  # before it is added to the menu bar
    quit_action.setShortcuts(QKeySequence.StandardKey.Quit)
    quit_action.triggered.connect(lambda _checked=False: stop_bridge())
    password_action = QAction("New DAV password\u2026", window)
    password_action.setMenuRole(QAction.MenuRole.NoRole)  # stays under File on macOS, where the dashboard points
    password_action.triggered.connect(lambda _checked=False: _new_dav_password(window))
    file_menu = window.menuBar().addMenu("&File")
    file_menu.addAction(password_action)
    file_menu.addAction(quit_action)

    # Plain native notice of what closing does, always visible in the status bar
    # (a permanent widget, so menu status tips never hide it). No prompt.
    notice = QLabel()
    notice.setTextFormat(Qt.TextFormat.PlainText)
    window.statusBar().addPermanentWidget(notice, 1)
    lifecycle["notice"] = notice
    # Start at login can change while the app runs (settings API); a cheap
    # read of the entry every 2 s keeps the visible notice current.
    notice_timer = QTimer()
    notice_timer.setInterval(_NOTICE_REFRESH_MS)
    notice_timer.timeout.connect(lambda: window.isVisible() and refresh_close_notice())

    settings = page.settings()
    for name in ("JavascriptCanOpenWindows", "LocalContentCanAccessRemoteUrls", "LocalContentCanAccessFileUrls"):
        attribute = getattr(QWebEngineSettings.WebAttribute, name, None)
        if attribute is not None:
            settings.setAttribute(attribute, False)

    def open_external(url):
        if not is_allowed_external(url.toString()):
            return
        if frozen and sys.platform == "linux":
            from PySide6.QtCore import QProcess, QProcessEnvironment

            # Pass a host environment to the launcher alone. Changing the
            # Bridge environment here could race another WebEngine child.
            env = QProcessEnvironment.systemEnvironment()
            if env.contains("LD_LIBRARY_PATH_ORIG"):
                env.insert("LD_LIBRARY_PATH", env.value("LD_LIBRARY_PATH_ORIG"))
            else:
                env.remove("LD_LIBRARY_PATH")
            launcher = QProcess()
            launcher.setProgram("xdg-open")
            launcher.setArguments([url.toString(QUrl.ComponentFormattingOption.FullyEncoded)])
            launcher.setProcessEnvironment(env)
            if not launcher.startDetached():
                logger.warning("Could not open the documentation link in the system browser")
        else:
            QDesktopServices.openUrl(url)

    page.newWindowRequested.connect(lambda request: open_external(request.requestedUrl()))

    # The package's CI launch observes the real view and external link opener.
    packaged_smoke = frozen and os.environ.get("SILENTSUITE_PACKAGED_SMOKE") == "1"
    if packaged_smoke and sys.platform == "linux":
        def inspect_dashboard(ok):
            if not ok or not window.isVisible() or page.url().path() != "/.web":
                return

            def rendered(has_dashboard):
                if has_dashboard is True:
                    logger.info("Packaged smoke rendered the dashboard")
                    open_external(QUrl("https://docs.silentsuite.io/user-guide/apps/dav-bridge"))

            page.runJavaScript("document.title === 'SilentSuite Bridge' && !!document.getElementById('syncNowBtn')",
                               rendered)

        view.loadFinished.connect(inspect_dashboard)

    registry = get_registry()
    server_errors = []
    serve_end, shutdown_end = socket.socketpair()
    # This app's own start-at-login control, handed only to its own server.
    # It can write an entry only if this is a stable installed frozen build.
    from .desktop_autostart import DesktopStartAtLogin

    start_at_login = DesktopStartAtLogin.for_running_app()
    lifecycle["start_at_login"] = start_at_login  # read (never enabled) at each window close
    refresh_close_notice()  # filled before any show; background mode shows nothing yet

    def serve_bridge():
        try:
            # Desktop opt-in: binding the known loopback literal must not wait
            # on reverse DNS before the registry can confirm the dashboard URL.
            serve(
                configuration,
                shutdown_socket=serve_end,
                literal_loopback_server_name=True,
                desktop_start_at_login=start_at_login,
            )
        except Exception as exc:  # reported by the window, then by the exit code
            server_errors.append(exc)
            log_bounded_failure(logger, logging.ERROR, "Bridge server stopped with an error", exc)

    server_thread = threading.Thread(target=serve_bridge, name="silentsuite-bridge-server", daemon=True)
    outcome = {"code": 0, "deadline": time.monotonic() + _DASHBOARD_DEADLINE_SECONDS}

    def inspect_windows_tls(url):
        from PySide6.QtNetwork import QSslCertificate, QSslSocket

        ca_path = os.environ.get("SILENTSUITE_PACKAGED_SMOKE_CA")
        if url.scheme() != "https" or not ca_path:
            return
        certificates = QSslCertificate.fromPath(ca_path)
        if len(certificates) != 1:
            logger.error("Packaged smoke TLS expected one certificate authority")
            return
        connection = QSslSocket(view)
        ssl_config = connection.sslConfiguration()
        ssl_config.setCaCertificates(certificates)
        connection.setSslConfiguration(ssl_config)
        connection.setPeerVerifyMode(QSslSocket.PeerVerifyMode.VerifyPeer)

        def encrypted():
            logger.info("Packaged smoke TLS established with %s", QSslSocket.activeBackend())
            connection.disconnectFromHost()

        connection.encrypted.connect(encrypted)
        connection.sslErrors.connect(lambda _errors: logger.error("Packaged smoke TLS verification failed"))
        connection.connectToHostEncrypted(url.host(), url.port())

    def show_dashboard_when_bound():
        url = registry.dashboard_url(config.SSL_ENABLED)
        if url is not None:
            poll.stop()
            policy.bind(url)
            dashboard = QUrl(url)
            view.load(dashboard)
            if packaged_smoke and sys.platform == "win32":
                inspect_windows_tls(dashboard)
            return
        if server_errors or registry.is_stopped or time.monotonic() > outcome["deadline"]:
            poll.stop()
            print(NO_DASHBOARD_MESSAGE, file=sys.stderr)
            outcome["code"] = 1
            stop_bridge()  # also when the window is hidden or was never shown

    poll = QTimer()
    poll.setInterval(_URL_POLL_MS)
    poll.timeout.connect(show_dashboard_when_bound)

    try:
        start_workers()
        server_thread.start()
        if ipc is not None:
            # What a second launch's "show" brings back, shown yet or not.
            ipc.window = window
        if not background:
            window.show()
        poll.start()
        notice_timer.start()
        app.exec()
    finally:
        lifecycle["stopping"] = True  # from here on a close really closes
        notice_timer.stop()
        lifecycle["notice"] = None  # the label goes with the window below
        poll.stop()
        if ipc is not None:
            ipc.window = None
        # Release web content first so its loopback connections close, then
        # stop the server through its shutdown socket, then the workers.
        # Deleting the window deletes its view and page before the profile.
        window.close()
        window.deleteLater()
        QCoreApplication.sendPostedEvents(None, QEvent.Type.DeferredDelete)
        profile.deleteLater()
        QCoreApplication.sendPostedEvents(None, QEvent.Type.DeferredDelete)
        shutdown_end.close()
        if server_thread.is_alive():
            server_thread.join(_SERVER_STOP_TIMEOUT)
        serve_end.close()
        _stop_sync_workers()

    if server_thread.is_alive():
        logger.error("Bridge server did not stop after the window closed")
        return 1
    if outcome["code"]:
        return outcome["code"]
    return 1 if server_errors else 0


# The official arrows mark (apps/web/app/icon.svg) as a 128 px PNG for the window icon.
# It lives here because the package licence gate wants a reviewed rule for every new module.
_ICON_PNG_BASE64 = (
    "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"
    "SURBVAMA4QxuBC2oNmcAAAAASUVORK5CYII="
)
