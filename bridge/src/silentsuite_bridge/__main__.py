"""SilentSuite Bridge — Main entry point.

Starts the bridge daemon: Radicale CalDAV/CardDAV server with
Etebase storage backend, listening on localhost.

Usage:
    python -m silentsuite_bridge
    silentsuite-bridge
"""

import contextlib
import datetime as dt
import errno
import ipaddress
import logging
import logging.handlers
import os
import re
import subprocess
import sys
import tempfile
import threading

from . import __version__, config
from .operator_output import (
    ADDRESS_WITHHELD_NOTE,
    LISTENER_DETAIL_ENV,
    address_detail_enabled,
)
from .privacy_logging import bounded_exception_class, log_bounded_failure

logger = logging.getLogger("silentsuite-bridge")

_ACCOUNT_ACTION_FLAGS = (
    "--login",
    "--manual-login",
    "--external-calendar",
    "--list-accounts",
    "--reset-dav-password",
    "--logout",
    "--remove-account",
)
_RADICALE_SERVER_APPLICATION_LOCK = threading.Lock()

# Every option main() reads. Keep in step with the handlers below and --help.
_FLAG_OPTIONS = frozenset({
    "--help", "-h", "--version", "--dashboard-url", "--check-update", "--self-update",
    "--login", "--manual-login", "--list-accounts", "--external-calendar", "--install-autostart",
    "--remove-autostart", "--no-tray", "--background",
    "--background-child",  # internal: the windowless copy --background starts
    "--setup-macos-apple-accounts", "--replace-existing",
    "--save-client-certificate-password", "--forget-client-certificate-password",
})
_VALUE_OPTIONS = frozenset({
    "--server", "--logout", "--remove-account", "--reset-dav-password", "--dns-san", "--ip-san",
})


def _unknown_option(args):
    """Return the first argument main() does not understand, or None.

    Without this check a typo such as ``--lgout`` would fall through to a
    full bridge start. Missing values are left to each option's own handler.
    Arguments the OS or a frozen runtime adds are tolerated: macOS Launch
    Services may pass ``-psn_<id>``, and Python's multiprocessing re-runs a
    frozen Windows binary with ``--multiprocessing-fork`` and key=value
    arguments.
    """
    index = 0
    while index < len(args):
        arg = args[index]
        if arg == "--multiprocessing-fork":
            return None
        if arg.startswith("-psn_") or arg in _FLAG_OPTIONS:
            index += 1
        elif arg in _VALUE_OPTIONS:
            has_value = index + 1 < len(args) and not args[index + 1].startswith("--")
            index += 2 if has_value else 1
        else:
            return arg.split("=", 1)[0] if arg.startswith("--") else arg
    return None


class BridgeLogFileHandler(logging.handlers.RotatingFileHandler):
    """Append to a log file, creating it with owner-only permissions."""

    def _open(self):
        return open(
            self.baseFilename,
            self.mode,
            encoding=self.encoding,
            errors=self.errors,
            opener=lambda path, flags: os.open(path, flags, 0o600),
        )


DESKTOP_LOG_FILENAME = "silentsuite-bridge.log"


def _desktop_default_log_file():
    """The desktop app's default log file in DATA_DIR, or None.

    Only used when SILENTSUITE_LOG_FILE is not set (that explicit override
    wins unchanged). A windowed app has no terminal, so without this its logs
    would go nowhere. The data directory is created as usual (0700) and the
    file is created or tightened to owner-only before the handler opens it.
    Any failure means no file log rather than a failed start.
    """
    if config.LOG_FILE:
        return None
    try:
        config.ensure_data_dir()
        path = os.path.join(config.DATA_DIR, DESKTOP_LOG_FILENAME)
        os.close(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600))
    except OSError:
        return None
    try:
        os.chmod(path, 0o600)  # an older, wider file is tightened; no effect on Windows
    except OSError:
        pass
    return path


def configure_logging(default_log_file=None):
    """Set up logging for the bridge.

    ``default_log_file`` is the desktop app's sink when no explicit
    SILENTSUITE_LOG_FILE is set. With no stderr (a windowed app) no stream
    handler is created, so nothing writes to a missing stream.
    """
    log_format = "%(asctime)s [%(levelname)s] %(name)s: %(message)s"
    log_level = getattr(logging, config.LOG_LEVEL.upper(), logging.INFO)

    handlers = []
    if sys.stderr is not None:
        handlers.append(logging.StreamHandler(sys.stderr))

    log_warning = None
    if config.LOG_FILE:
        try:
            handlers.append(BridgeLogFileHandler(config.LOG_FILE, encoding="utf-8"))
        except OSError:
            from .windows_background import default_log_file as fallback_log_file

            fallback = fallback_log_file()
            try:
                os.makedirs(config.DATA_DIR, mode=0o700, exist_ok=True)
                handlers.append(BridgeLogFileHandler(fallback, encoding="utf-8"))
                log_warning = "Configured log file unavailable; writing to the data directory instead"
            except OSError:
                log_warning = "Log files unavailable; writing to standard error instead"
    elif default_log_file:
        try:
            handlers.append(BridgeLogFileHandler(
                default_log_file, encoding="utf-8", maxBytes=2 * 1024 * 1024, backupCount=2,
            ))
        except OSError:
            pass  # no file log rather than a failed desktop start

    if not handlers:
        handlers.append(logging.NullHandler())

    logging.basicConfig(
        level=log_level,
        format=log_format,
        handlers=handlers,
    )
    if log_warning:
        logger.warning(log_warning)

    # Dependency DEBUG records can include SQL parameters, URLs, headers,
    # account identifiers, sync tokens, and DAV metadata. They must not inherit
    # the Bridge's opt-in product DEBUG level.
    dependency_log_level = logging.CRITICAL + 1
    for logger_name in (
        "peewee",
        "etebase",
        "requests",
        "urllib3",
        "httpx",
        "httpcore",
    ):
        logging.getLogger(logger_name).setLevel(dependency_log_level)


def build_radicale_configuration():
    """Build Radicale configuration for the bridge.

    Uses SilentSuite's custom storage and auth backends,
    configured to listen on localhost only.
    """
    from radicale.config import DEFAULT_CONFIG_SCHEMA, Configuration

    config.validate_network_config()
    _verify_radicale_ssl_schema(DEFAULT_CONFIG_SCHEMA)

    configuration = Configuration(DEFAULT_CONFIG_SCHEMA)
    web_type = "silentsuite_bridge.web" if config.is_dashboard_enabled() else "none"
    server_cfg = {
        "hosts": config.SERVER_HOSTS,
        # The SQL-backed Bridge supports punctuation in account identifiers.
        # Radicale still checks control characters and safe principal components.
        "validate_user_value": "none",
        "validate_path_value": "none",
    }
    if config.SSL_ENABLED:
        server_cfg["ssl"] = True
        server_cfg["certificate"] = config.SSL_CERT_FILE
        server_cfg["key"] = config.SSL_KEY_FILE
    configuration.update(
        {
            "server": server_cfg,
            "auth": {
                "type": "silentsuite_bridge.radicale.auth",
            },
            "storage": {
                "type": "silentsuite_bridge.radicale.storage",
            },
            "rights": {
                "type": "silentsuite_bridge.radicale.rights",
            },
            "web": {
                "type": web_type,
            },
            "logging": {
                "level": config.LOG_LEVEL.lower(),
            },
        },
        source="silentsuite-bridge",
        privileged=True,
    )

    return configuration


def _verify_radicale_ssl_schema(schema) -> None:
    """Verify Radicale exposes the SSL keys this bridge config relies on."""
    server_schema = schema.get("server", {})
    missing = [key for key in ("ssl", "certificate", "key") if key not in server_schema]
    if missing:
        raise RuntimeError(
            "Installed Radicale does not expose required SSL server config key(s): " + ", ".join(missing)
        )


def validate_radicale_ssl_schema() -> None:
    """Validate the installed Radicale SSL schema inside main()'s clean guard."""
    from radicale.config import DEFAULT_CONFIG_SCHEMA

    _verify_radicale_ssl_schema(DEFAULT_CONFIG_SCHEMA)


def effective_dav_scheme() -> str:
    """Test-visible helper reporting the DAV scheme fed into Radicale."""
    return "https" if config.SSL_ENABLED else "http"


_REQUESTED_LISTENER_ROLES = {
    "loopback": "DAV and dashboard",
    "wildcard": "bind address, DAV only, dashboard denied",
    "remote": "remote DAV only",
    "invalid": "not parseable, will not bind",
}


def _print_requested_listeners() -> None:
    """Print the requested listener report before any listener is bound.

    The per-entry table with hosts and ports is printed only on an
    interactive operator channel or with the explicit detail opt-in. On a
    redirected stdout (launchd log file, systemd journal, shell redirection)
    only per-kind counts are printed, so the persistent sink never retains
    the operator's private addresses, hostnames or ports.
    """
    records = config.parse_server_hosts(config.SERVER_HOSTS)
    if not records:
        return
    if not address_detail_enabled():
        counts: dict[str, int] = {}
        for r in records:
            kind = r["kind"] if r["kind"] in _REQUESTED_LISTENER_ROLES else "remote"
            counts[kind] = counts.get(kind, 0) + 1
        summary = ", ".join(
            f"{counts[kind]} {kind}" for kind in _REQUESTED_LISTENER_ROLES if kind in counts
        )
        print(f"Requested listeners: {len(records)} configured ({summary})")
        print(f"  {ADDRESS_WITHHELD_NOTE}")
        return
    print("Requested listeners:")
    for r in records:
        host = r["host"]
        port = r["port"]
        kind = r["kind"]
        role = _REQUESTED_LISTENER_ROLES.get(kind, _REQUESTED_LISTENER_ROLES["remote"])
        label = f"{host}:{port}" if port else host
        print(f"  {label} ({kind} — {role})")


def _dashboard_url():
    """Return the loopback listener dashboard URL.

    Resolution order:
    1. Registry bound loopback URL (authoritative when the bridge is running).
    2. Requested loopback URL, but ONLY when the registry has never been
       started (genuine pre-start authentication/standalone mode). Once serving
       has been attempted, a missing bound URL means the loopback listener
       failed to bind or was stopped — never fall back to an unbound requested
       address.
    3. None when serving was attempted/stopped and no loopback bound.
    """
    from .radicale.server import get_registry

    registry = get_registry()
    registry_url = registry.dashboard_url(config.SSL_ENABLED)
    if registry_url is not None:
        return registry_url
    # Only fall back to requested URL before serving has ever been attempted.
    if registry.is_started or registry.is_stopped:
        return None
    requested = config.requested_dashboard_listener()
    if requested:
        return config.listener_base_url(requested["host"], requested["port"]) + "/"
    return f"{config.local_base_url()}/"


class _DashboardAutoOpener:
    """Open the dashboard once a loopback listener is actually bound.

    Registered as a ``ListenerRegistry`` callback before serving starts. The
    URL is resolved from the registry at callback time and never captured
    from the requested profile: when the requested loopback port is occupied
    while another listener binds, a fixed requested URL would open an
    unrelated local service or a dead page. Only a bound loopback dashboard
    URL is ever opened, at most once; when serving stops without one, nothing
    is opened. The browser launch runs on its own daemon thread so a blocking
    console browser cannot stall Radicale's bind loop.
    """

    def __init__(self, registry, opener=None):
        import threading
        import webbrowser

        self._registry = registry
        self._opener = webbrowser.open if opener is None else opener
        self._lock = threading.Lock()
        self._done = False
        self._registered = False
        # ListenerRegistry removes callbacks by identity. Evaluating
        # ``self._on_registry_change`` creates a new bound-method object each
        # time, so one stable reference is created here and used for both
        # registration and removal; otherwise remove_listener() would never
        # match and the completed opener would stay subscribed for the
        # registry's lifetime.
        self._callback = self._on_registry_change

    def start(self) -> None:
        with self._lock:
            if self._registered or self._done:
                return
            self._registered = True
        self._registry.add_listener(self._callback)
        # A listener may already be bound (registry change raced our
        # registration); resolve once immediately with the same rules.
        self._on_registry_change()

    def _detach(self) -> None:
        """Mark complete and drop the subscription; caller holds ``_lock``."""
        self._done = True
        if self._registered:
            self._registered = False
            self._registry.remove_listener(self._callback)

    def _on_registry_change(self) -> None:
        with self._lock:
            if self._done:
                return
            url = self._registry.dashboard_url(config.SSL_ENABLED)
            if url is None:
                if self._registry.is_stopped:
                    self._detach()
                    logger.info(
                        "Dashboard was not opened automatically: "
                        "no loopback listener bound before serving stopped"
                    )
                return
            self._detach()
        self._launch(url)

    def _launch(self, url: str) -> None:
        import threading

        def open_dashboard():
            try:
                self._opener(url)
            except Exception:
                logger.debug("Could not open dashboard automatically")

        thread = threading.Thread(
            target=open_dashboard, name="silentsuite-dashboard-open", daemon=True,
        )
        thread.start()


def _open_dashboard_when_bound(opener=None):
    """Arrange for the dashboard to open once its loopback listener binds."""
    from .radicale.server import get_registry

    auto_opener = _DashboardAutoOpener(get_registry(), opener=opener)
    auto_opener.start()
    return auto_opener


def check_credentials(open_browser=True):
    """Check whether startup can proceed with current account state."""
    from .radicale.creds import Credentials

    creds = Credentials()
    users = creds.list_users()

    # Print requested listeners before any early exit
    _print_requested_listeners()

    if not users:
        if config.is_dashboard_enabled():
            logger.info("No users configured; starting bridge dashboard setup")
            dashboard_url = _dashboard_url() if address_detail_enabled() else None
            if dashboard_url is not None:
                print("\nNo account configured yet. Open the bridge dashboard to sign in:")
                print(f"  {dashboard_url}")
                print("  (URL confirmed when the listener binds)\n")
            else:
                # Non-interactive stdout (launchd log, journal, redirection):
                # the requested URL is address material and is withheld. The
                # tray menu and the automatic browser launch use the bound
                # URL once the loopback listener is actually up.
                print("\nNo account configured yet. Open the bridge dashboard to sign in.")
                print("  The dashboard URL is confirmed when the loopback listener binds.")
                print(f"  {ADDRESS_WITHHELD_NOTE}\n")
            if open_browser:
                _open_dashboard_when_bound()
            return True

        # No loopback listener configured: print hint before early exit
        hint = config.loopback_listener_hint()
        if hint and address_detail_enabled():
            print(
                "\nNo account configured and no loopback listener is configured for"
                " the dashboard.\nSet SILENTSUITE_SERVER_HOSTS to include a loopback"
                " address, e.g.:"
            )
            print(f"  SILENTSUITE_SERVER_HOSTS={hint}\n")
        elif hint:
            # The hint repeats the operator's current host list; keep it off
            # non-interactive sinks and describe the fix without addresses.
            print(
                "\nNo account configured and no loopback listener is configured for"
                " the dashboard.\nAdd a loopback address on a free port to"
                " SILENTSUITE_SERVER_HOSTS next to the current entries."
            )
            print(f"  {ADDRESS_WITHHELD_NOTE}\n")
        else:
            print(
                "\nNo account configured and no loopback listener is configured for"
                " the dashboard.\n"
            )

        logger.error("No users configured and bridge dashboard is disabled")
        print("Run `silentsuite-bridge --login` or `silentsuite-bridge --manual-login` first.\n")
        return False

    logger.info("Found %d configured user(s)", len(users))
    return True


def start_tray():
    """Start the system tray icon if available."""
    try:
        from .tray import TRAY_AVAILABLE, BridgeTray

        if not TRAY_AVAILABLE:
            logger.info("No tray icon in this build; use the bridge dashboard in your browser")
            return None

        tray = BridgeTray(bridge_state="starting")
        tray.run_detached()
        from .web.report import mark_tray_active

        mark_tray_active()
        return tray
    except Exception as e:
        logger.warning("Failed to start system tray (%s)", bounded_exception_class(e))
        return None


def _start_sync_threads():
    """Start a SyncThread for each configured user at boot."""
    from .radicale.creds import Credentials
    from .radicale.storage import start_sync_thread
    from .web import update_status

    creds = Credentials()
    users = creds.list_users()
    for user in users:
        update_status("syncing", account=user)
    for user in users:
        start_sync_thread(user)


def _prepare_server_start(open_browser=True):
    """Resume durable maintenance before credential-based early exits."""
    from .accounts import resume_pending_cache_cleanups

    resume_pending_cache_cleanups()
    _reconcile_client_certificate_password()
    return check_credentials(open_browser=open_browser)


def _reconcile_client_certificate_password():
    from .etebase_transport import reconcile_saved_password
    from .external_host_store import StoreError

    try:
        reconcile_saved_password()
    except StoreError as exc:
        # Fixed text: never a path or secret. Sign-in retries before any reuse.
        logger.warning("Saved client certificate password: %s", exc)


def _client_certificate_password_command(action) -> int:
    """Save (after checking it opens the configured bundle) or forget the PKCS#12 password."""
    from .etebase_transport import ClientIdentityError, _server_key, load_client_identity
    from .external_host_store import (
        StoreError,
        forget_client_certificate_password,
        save_client_certificate_password,
    )

    try:
        if action == "forget":
            # Works without settings: the entry name depends on the data directory only.
            forget_client_certificate_password()
            print("The saved client certificate password was removed.")
            return 0
        try:
            profile = config.client_identity_profile()
        except config.ClientIdentityConfigError as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 1
        if profile is None or not profile.pkcs12_file:
            print("Error: No PKCS#12 client certificate is configured.", file=sys.stderr)
            return 1
        import getpass

        password = getpass.getpass("PKCS#12 password: ")
        if not password:
            print("Error: No password entered.", file=sys.stderr)
            return 1
        _, _, fingerprint = load_client_identity(profile, password)
        save_client_certificate_password(_server_key(profile.server_url), fingerprint, password)
    except ClientIdentityError as exc:
        print(f"Error: {exc.user_message}", file=sys.stderr)
        return 1
    except StoreError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print("Password saved in the operating system credential store. Restart Bridge to use it.")
    return 0


def _initial_status_check():
    """Run an initial Etebase sync and update dashboard status at startup."""
    from . import birthdays
    from .radicale.creds import Credentials
    from .radicale.etesync_cache import etesync_for_user
    from .web import log_sync_event, update_status

    creds = Credentials()
    users = creds.list_users()
    if not users:
        return

    totals = {"calendars": 0, "contacts": 0, "tasks": 0}
    synced = 0
    errors = []

    for user in users:
        try:
            with etesync_for_user(user) as (etesync, _):
                etesync.sync()
                collections = {"calendars": 0, "contacts": 0, "tasks": 0}
                for col in etesync.list():
                    # Count what DAV discovery lists: a turned-off Birthdays calendar is hidden.
                    if birthdays.is_retired_birthdays_collection(col.col):
                        continue
                    if col.col_type == "etebase.vevent":
                        collections["calendars"] += 1
                    elif col.col_type == "etebase.vcard":
                        collections["contacts"] += 1
                    elif col.col_type == "etebase.vtodo":
                        collections["tasks"] += 1
                for key, value in collections.items():
                    totals[key] += value
                synced += 1
                update_status("connected", collections=collections, account=user)
                log_sync_event("info", "Initial sync complete")
                logger.info(
                    "Initial sync complete: %d calendars, %d contacts, %d tasks",
                    collections["calendars"],
                    collections["contacts"],
                    collections["tasks"],
                )
        except Exception as e:
            error_code = bounded_exception_class(e)
            logger.warning(
                "Initial status check failed for a configured account (%s)",
                error_code,
            )
            errors.append(error_code)
            log_sync_event("error", "Initial sync failed for a configured account")

    if synced and not errors:
        update_status(
            "connected",
            collections=totals,
            scope="all configured accounts",
        )
    elif synced and errors:
        update_status(
            "error",
            error=f"Initial sync failed for {len(errors)} account(s)",
            collections=totals,
            scope="all configured accounts",
        )
        log_sync_event(
            "error",
            f"Initial sync skipped {len(errors)} account(s)",
        )
    elif errors:
        update_status("error", error=f"Initial status check failed for {len(errors)} account(s)")
    else:
        update_status("disconnected")


_OPENSSL_CONFIG_TEMPLATE = """\
[req]
default_bits = 2048
prompt = no
default_md = sha256
distinguished_name = dn
req_extensions = v3_req
x509_extensions = v3_req

[dn]
CN = localhost

[v3_req]
subjectAltName = @alt_names
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth

[alt_names]
DNS.1 = localhost
IP.1 = 127.0.0.1
IP.2 = ::1
"""

_OPENSSL_CONFIG_TEMPLATE_NO_IPV6 = """\
[req]
default_bits = 2048
prompt = no
default_md = sha256
distinguished_name = dn
req_extensions = v3_req
x509_extensions = v3_req

[dn]
CN = localhost

[v3_req]
subjectAltName = @alt_names
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth

[alt_names]
DNS.1 = localhost
IP.1 = 127.0.0.1
"""

_CERT_VALIDITY_DAYS = 398
_DNS_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")


def _normalize_certificate_sans(dns_names=(), ip_addresses=()):
    """Validate and normalize explicitly requested DNS and IP certificate SANs."""
    normalized_dns = []
    seen_dns = {"localhost"}
    for raw in dns_names:
        if not isinstance(raw, str):
            raise ValueError("DNS SAN values must be strings.")
        value = raw.strip()
        if value.endswith("."):
            value = value[:-1]
        value = value.lower()
        if (
            not value
            or len(value) > 253
            or any(ord(char) < 33 or ord(char) > 126 for char in value)
            or any(char in value for char in "/\\:@?#[]*%")
            or any(not _DNS_LABEL_RE.fullmatch(label) for label in value.split("."))
        ):
            raise ValueError(f"Invalid DNS SAN value: {raw!r}. Supply a hostname only, without a URL, port, wildcard, or path.")
        if value not in seen_dns:
            seen_dns.add(value)
            normalized_dns.append(value)

    normalized_ips = []
    seen_ips = {"127.0.0.1", "::1"}
    for raw in ip_addresses:
        if not isinstance(raw, str):
            raise ValueError("IP SAN values must be strings.")
        value = raw.strip()
        # IPv6 zone identifiers are not valid certificate IP SANs. Reject the
        # percent delimiter before ipaddress parsing so scope text can never
        # reach the OpenSSL configuration (including newline payloads).
        if "%" in value:
            raise ValueError(
                f"Invalid IP SAN value: {raw!r}. IPv6 scope IDs are not supported."
            )
        try:
            address = ipaddress.ip_address(value)
        except ValueError as exc:
            raise ValueError(f"Invalid IP SAN value: {raw!r}. Supply an IPv4 or IPv6 address only.") from exc
        canonical = str(address)
        if canonical not in seen_ips:
            seen_ips.add(canonical)
            normalized_ips.append(canonical)

    return normalized_dns, normalized_ips


def _certificate_openssl_config(dns_names=(), ip_addresses=(), include_loopback_ipv6=True):
    """Build a deterministic OpenSSL config while retaining the loopback SANs."""
    dns_entries = ["DNS.1 = localhost"]
    dns_entries.extend(f"DNS.{index} = {name}" for index, name in enumerate(dns_names, 2))
    ip_entries = ["IP.1 = 127.0.0.1"]
    next_ip = 2
    if include_loopback_ipv6:
        ip_entries.append(f"IP.{next_ip} = ::1")
        next_ip += 1
    ip_entries.extend(f"IP.{index} = {address}" for index, address in enumerate(ip_addresses, next_ip))
    template = _OPENSSL_CONFIG_TEMPLATE if include_loopback_ipv6 else _OPENSSL_CONFIG_TEMPLATE_NO_IPV6
    start = template.index("[alt_names]")
    return template[:start] + "[alt_names]\n" + "\n".join(dns_entries + ip_entries) + "\n"


def _generate_localhost_certificate(cert_path: str, key_path: str, dns_names=(), ip_addresses=()) -> None:
    """Generate a self-signed localhost certificate plus explicitly requested SANs."""
    dns_names, ip_addresses = _normalize_certificate_sans(dns_names, ip_addresses)
    parent = os.path.dirname(cert_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    key_parent = os.path.dirname(key_path)
    if key_parent:
        os.makedirs(key_parent, exist_ok=True)

    # Keep the optional loopback ::1 fallback, without dropping requested SANs.
    for include_ipv6 in (True, False):
        template = _certificate_openssl_config(dns_names, ip_addresses, include_ipv6)
        with tempfile.NamedTemporaryFile("w", suffix=".cnf", delete=False) as cfg:
            cfg.write(template)
            cfg_path = cfg.name
        try:
            result = subprocess.run(
                ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                 "-days", str(_CERT_VALIDITY_DAYS), "-keyout", key_path,
                 "-out", cert_path, "-config", cfg_path],
                capture_output=True, text=True, check=False,
                env=_host_tool_env(),
            )
        finally:
            try:
                os.unlink(cfg_path)
            except OSError:
                pass
        if result.returncode == 0:
            if not include_ipv6:
                logger.info("Generated certificate without the optional IPv6 loopback SAN.")
            _harden_key_permissions(key_path)
            return

    raise RuntimeError(
        "Failed to generate a localhost certificate with openssl. "
        "Ensure the 'openssl' command is available and the bridge data directory "
        "is writable. See `silentsuite-bridge --setup-macos-apple-accounts` docs."
    )


def _host_tool_env() -> dict:
    """Environment for running a host tool such as ``openssl``.

    A frozen Linux build points LD_LIBRARY_PATH at its bundled libraries,
    so a host binary would load the bundled libcrypto instead of its own and
    can fail on a symbol version mismatch. PyInstaller keeps the caller's
    value in LD_LIBRARY_PATH_ORIG; restore it, or drop the variable.
    """
    env = dict(os.environ)
    if getattr(sys, "frozen", False):
        original = env.get("LD_LIBRARY_PATH_ORIG")
        if original is None:
            env.pop("LD_LIBRARY_PATH", None)
        else:
            env["LD_LIBRARY_PATH"] = original
    return env


def _restore_host_library_path() -> None:
    """Let every host program the frozen Linux build starts load its own libraries.

    The PyInstaller bootloader points LD_LIBRARY_PATH at the bundled
    libraries, and child processes inherit it. Host shell scripts such as
    xdg-open and xdg-settings (started to open the dashboard) then load the
    bundled readline into /bin/sh and fail with a symbol lookup error. The
    dynamic loader reads LD_LIBRARY_PATH once at process start, so this
    process keeps using its bundled libraries; only children see the
    restored value.
    """
    if not (getattr(sys, "frozen", False) and sys.platform.startswith("linux")):
        return
    original = os.environ.get("LD_LIBRARY_PATH_ORIG")
    if original is None:
        os.environ.pop("LD_LIBRARY_PATH", None)
    else:
        os.environ["LD_LIBRARY_PATH"] = original


def _harden_key_permissions(key_path: str) -> None:
    """Best-effort chmod the private key to 0600."""
    try:
        os.chmod(key_path, 0o600)
    except OSError:
        logger.debug("Could not harden generated key-file permissions")


def _cert_and_key_readable(cert_path: str, key_path: str) -> bool:
    """True only when both files exist, are readable, and appear to match."""
    for path in (cert_path, key_path):
        try:
            with open(path, "rb"):
                pass
        except OSError:
            return False
    return os.path.isfile(cert_path) and os.path.isfile(key_path) and _cert_and_key_match(cert_path, key_path)


def _cert_and_key_match(cert_path: str, key_path: str) -> bool:
    """Best-effort public-key match check for an existing localhost cert/key pair.

    If openssl is unavailable, reuse readable existing files so a previously
    configured bridge is not bricked by the setup helper. If openssl is present
    and either file is invalid or mismatched, return False so both files are
    regenerated together.
    """
    try:
        cert = subprocess.run(
            ["openssl", "x509", "-in", cert_path, "-noout", "-pubkey"],
            capture_output=True,
            text=True,
            check=False,
            env=_host_tool_env(),
        )
        key = subprocess.run(
            ["openssl", "pkey", "-in", key_path, "-pubout"],
            capture_output=True,
            text=True,
            check=False,
            env=_host_tool_env(),
        )
    except FileNotFoundError:
        return True
    except OSError:
        return False
    if cert.returncode != 0 or key.returncode != 0:
        return False
    return bool(cert.stdout.strip()) and cert.stdout == key.stdout


_CERT_WARNING = dt.timedelta(days=30)


def _read_certificate(path):
    from cryptography import x509

    try:
        with open(path, "rb") as cert:
            return x509.load_pem_x509_certificate(cert.read())
    except (OSError, ValueError):
        return None


def _certificate_warning_timer():
    cert = _read_certificate(config.SSL_CERT_FILE)
    if cert is None:
        logger.warning("Could not check the Bridge TLS certificate expiry date.")
        return None
    remaining = cert.not_valid_after_utc - dt.datetime.now(dt.UTC)
    message = "The Bridge TLS certificate expires within 30 days or has expired. Renew it and restart Bridge."
    if remaining <= _CERT_WARNING:
        logger.warning(message)
        return None
    delay = (remaining - _CERT_WARNING).total_seconds()
    timer = threading.Timer(min(delay, threading.TIMEOUT_MAX), logger.warning, args=(message,))
    timer.daemon = True
    timer.start()
    return timer


def _check_localhost_certificate(path):
    from cryptography import x509

    cert = _read_certificate(path)
    if cert is None:
        raise RuntimeError("Could not check the existing certificate. Check the certificate file before reuse.")
    now = dt.datetime.now(dt.UTC)
    if cert.not_valid_after_utc <= now:
        problem = "The certificate has expired."
    elif cert.not_valid_after_utc <= now + _CERT_WARNING:
        problem = "The certificate expires within 30 days."
    else:
        try:
            names = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
            if "localhost" in (name.lower() for name in names.get_values_for_type(x509.DNSName)):
                return
        except x509.ExtensionNotFound:
            pass
        problem = "The certificate does not cover localhost."
    raise RuntimeError(
        f"{problem} To replace it, run silentsuite-bridge --setup-macos-apple-accounts "
        "--dns-san localhost --replace-existing. Include any other names and IP addresses you need. "
        "Trust the new certificate in your DAV clients and restart Bridge."
    )


def _ensure_macos_localhost_certificate(cert_path: str, key_path: str) -> str:
    """Reuse existing cert/key if both are readable, else regenerate both.

    Returns 'reused' or 'generated'. Regenerating both together avoids pairing
    a stale cert with a fresh key (or vice versa).
    """
    if _cert_and_key_readable(cert_path, key_path):
        _check_localhost_certificate(cert_path)
        return "reused"
    _generate_localhost_certificate(cert_path, key_path)
    return "generated"


def _open_certificate_for_trust(cert_path: str) -> bool:
    """On macOS, open the certificate so the user can add it to Keychain."""
    if sys.platform != "darwin":
        return False
    try:
        subprocess.run(["open", cert_path], check=False)
        return True
    except (OSError, subprocess.SubprocessError):
        return False


def _persist_ssl_settings(cert_path: str, key_path: str) -> None:
    """Persist SSL enablement + paths so launchd autostart survives.

    Goes through the shared safe settings writer: settings.json also holds
    the durable network profile, and a failed SSL update must not destroy it.
    Raises SettingsFileError / OSError (SettingsDurabilityError after a
    completed replace) for the caller to report.
    """
    settings = {
        "sslEnabled": True,
        "sslCertFile": os.path.abspath(cert_path),
        "sslKeyFile": os.path.abspath(key_path),
    }
    config.save_settings(settings)
    config.SSL_ENABLED = True
    config.SSL_CERT_FILE = settings["sslCertFile"]
    config.SSL_KEY_FILE = settings["sslKeyFile"]


def setup_macos_apple_accounts(dns_names=(), ip_addresses=(), replace_existing=False) -> int:
    """Generate/reuse a localhost cert and print Apple Internet Accounts setup steps.

    On macOS: persists sslEnabled=true and opens the cert for Keychain trust.
    On non-Darwin: generates/reuses cert material and prints instructions, but
    does NOT silently persist sslEnabled=true (avoids flipping a Linux bridge
    profile to HTTPS-only without explicit user action).
    """
    cert_path = config.SSL_CERT_FILE
    key_path = config.SSL_KEY_FILE
    config.ensure_data_dir()

    try:
        dns_names, ip_addresses = _normalize_certificate_sans(dns_names, ip_addresses)
    except ValueError as exc:
        print(f"Error: {exc}")
        return 1

    custom_sans_requested = bool(dns_names or ip_addresses)
    if custom_sans_requested or replace_existing:
        print("Requested certificate SANs:")
        print("  DNS: localhost")
        for name in dns_names:
            print(f"  DNS: {name}")
        for address in ip_addresses:
            print(f"  IP:  {address}")
        existing_material = os.path.exists(cert_path) or os.path.exists(key_path)
        if existing_material and not replace_existing:
            print(
                "Error: certificate material already exists. Replacing it invalidates trust "
                "in DAV clients. Re-run with --replace-existing to confirm replacement."
            )
            return 1
        if existing_material:
            print("WARNING: replacing existing certificate material. DAV clients must trust the new certificate again.")
        try:
            _generate_localhost_certificate(cert_path, key_path, dns_names, ip_addresses)
            status = "generated"
        except RuntimeError as exc:
            print(f"Error: {exc}")
            return 1
    else:
        try:
            status = _ensure_macos_localhost_certificate(cert_path, key_path)
        except RuntimeError as exc:
            print(f"Error: {exc}")
            return 1

    if sys.platform == "darwin":
        try:
            _persist_ssl_settings(cert_path, key_path)
        except config.SettingsDurabilityError as exc:
            print(f"Error: {exc}. Re-run this command to confirm the persisted SSL settings.")
            return 1
        except config.SettingsFileError as exc:
            print(f"Error: {exc}; SSL settings were not persisted.")
            return 1
        except config.SettingsLockError as exc:
            print(f"Error: {exc}. The existing settings.json was left unchanged and SSL settings were not persisted.")
            return 1
        except OSError:
            print(
                "Error: could not write the bridge settings file; the existing settings.json was left "
                "unchanged and SSL settings were not persisted."
            )
            return 1
        print(f"Certificate: {cert_path}")
        print(f"Key: {key_path} (permissions hardened to 0600 best-effort)")
        if status == "generated":
            print("Generated a new localhost certificate (398-day validity).")
        else:
            print("Reused existing localhost certificate and key.")
        _open_certificate_for_trust(cert_path)
        print()
        print("Next steps:")
        print("  1. In Keychain Access, add the certificate to your login keychain.")
        print("     Set Trust > Secure Sockets Layer (SSL) to Always Trust.")
        print("  2. If Bridge starts at login, run this in Terminal.")
        print("       launchctl kickstart -k gui/$(id -u)/io.silentsuite.bridge")
        print("     For a manual start, stop it with Ctrl+C and run silentsuite-bridge again.")
        print(f"  3. Open the dashboard: {config.local_base_url()}/")
        print("     Copy the CalDAV/CardDAV URL with the port, account path and final slash.")
        print("  4. System Settings > Internet Accounts > Add Account > Other >")
        print("     CardDAV Account > Manual")
        print("       - Server Address: paste the full HTTPS DAV URL you copied")
        print("       - User Name: your SilentSuite account email")
        print("       - Password: your Bridge DAV password")
        print("  5. Click Sign In. Once Contacts syncs, repeat for CalDAV Account > Manual.")
        return 0

    # Non-Darwin: do not silently persist sslEnabled=true.
    print(f"Certificate: {cert_path}")
    print(f"Key: {key_path} (permissions hardened to 0600 best-effort)")
    if status == "generated":
        print("Generated a new localhost certificate (398-day validity).")
    else:
        print("Reused existing localhost certificate and key.")
    print()
    print("Note: enabling SSL is all-or-nothing for the single bridge listener.")
    print("Existing HTTP clients on this bridge profile must switch to https://")
    print("and trust the local certificate. To enable SSL on this platform, set")
    print("sslEnabled=true in settings.json (or SILENTSUITE_BRIDGE_SSL=1) explicitly.")
    print()
    print("macOS setup steps (run on the Mac that hosts the bridge):")
    print("  1. Trust this certificate in Keychain with SSL set to Always Trust.")
    print("  2. Enable SSL as above, restart Bridge on the Mac that runs it, and open the dashboard URL printed at startup.")
    print("  3. In Internet Accounts, choose CardDAV Account > Manual, then repeat for CalDAV.")
    print("     Paste the full HTTPS DAV URL from the dashboard into Server Address.")
    print("     Use your SilentSuite account email and Bridge DAV password.")
    return 0


# errno values for a port that is taken or not allowed; 10048 and 10013 are
# the Windows socket codes (WSAEADDRINUSE, WSAEACCES).
_PORT_IN_USE_ERRNOS = frozenset({errno.EADDRINUSE, 10048})
_PORT_DENIED_ERRNOS = frozenset({errno.EACCES, errno.EPERM, 10013})


def _explain_bind_failure(registry) -> str | None:
    """Print plain guidance when no listener could open its port.

    Returns a short log reason, or None when the failure was not a port
    that was taken or not allowed (the caller then logs it as a crash).
    The port number is shown only where listener addresses may be printed.
    """
    if registry.bound_listeners():
        return None
    failures = registry.failed_binds()
    in_use = [port for code, port in failures if code in _PORT_IN_USE_ERRNOS]
    denied = [port for code, port in failures if code in _PORT_DENIED_ERRNOS]
    if not in_use and not denied:
        return None

    port = (in_use or denied)[0]
    port_text = f"port {port}" if address_detail_enabled() else "its port"
    example = (
        config.DEFAULT_LISTEN_PORT + 1
        if port == config.DEFAULT_LISTEN_PORT
        else config.DEFAULT_LISTEN_PORT
    )
    if config.SERVER_HOSTS != config.DEFAULT_SERVER_HOSTS:
        hint = "To use another port, change it in SILENTSUITE_SERVER_HOSTS."
    else:
        hint = (
            "To use another port, set SILENTSUITE_LISTEN_PORT, "
            f"for example SILENTSUITE_LISTEN_PORT={example}."
        )

    print()
    if in_use:
        print(f"The bridge could not start: {port_text} is already in use.")
        print("Another bridge may already be running. On Linux, check with:")
        print("  systemctl --user status silentsuite-bridge")
        reason = "listening port already in use"
    else:
        print(f"The bridge could not start: it is not allowed to use {port_text}.")
        print("Ports below 1024 need extra permission, and some ports are reserved by the system.")
        reason = "not allowed to use the listening port"
    print(hint)
    return reason


def run_server():
    """Start the Radicale server with SilentSuite backends."""
    configuration = build_radicale_configuration()

    logger.info(
        "SilentSuite Bridge v%s starting",
        __version__,
    )
    if config.is_remote_bind_configured():
        if config.SSL_ENABLED:
            logger.warning(
                "Remote bridge bind enabled by SILENTSUITE_ALLOW_REMOTE=1 with SSL on. "
                "The bridge exposes decrypted DAV data over the network; do not expose "
                "it remotely without an intentional network/security design."
            )
        else:
            logger.warning(
                "Remote bridge bind enabled by SILENTSUITE_ALLOW_REMOTE=1. "
                "DAV traffic is plaintext HTTP unless protected by your own proxy/VPN."
            )
        if config.is_dashboard_enabled():
            logger.warning(
                "Dashboard is served on the loopback listener only;"
                " remote listeners expose DAV endpoints only."
            )
        else:
            logger.warning(
                "Remote listener exposes DAV endpoints only; the bridge dashboard is "
                "disabled for this bind. Use a loopback bind on the Bridge host to "
                "access the dashboard."
            )
    logger.info("Etebase server configured")
    logger.info("Bridge data directory configured")
    logger.info("CalDAV/CardDAV scheme: %s", config.dav_scheme())
    logger.info("CalDAV/CardDAV listener configured")

    # Start account workers without blocking DAV/dashboard startup on provider I/O.
    _start_sync_threads()

    from .external_host import start_polling

    stop_external = start_polling()

    from .session_renewal import start_logout_retries

    # Unconfirmed server sign-outs, including ones a CLI sign-out left: now, then hourly.
    stop_logout_retries = start_logout_retries()

    # Start system tray (non-blocking)
    tray = None
    if "--no-tray" not in sys.argv:
        tray = start_tray()

    warning = _certificate_warning_timer() if config.SSL_ENABLED else None
    try:
        _serve_radicale_with_bridge_application(configuration)
    except KeyboardInterrupt:
        logger.info("Bridge stopped by user")
    except Exception as exc:
        from .radicale.server import get_registry

        reason = _explain_bind_failure(get_registry())
        if reason:
            logger.error("Bridge could not start: %s", reason)
            if tray:
                tray.update_state("error", "Bridge could not start")
        else:
            log_bounded_failure(logger, logging.ERROR, "Bridge crashed", exc)
            if tray:
                tray.update_state("error", "Bridge crashed")
        sys.exit(1)
    finally:
        if warning is not None:
            warning.cancel()
        stop_external.set()
        stop_logout_retries.set()


def _serve_radicale_with_bridge_application(
    configuration, shutdown_socket=None, *, literal_loopback_server_name=False,
    desktop_start_at_login=None,
) -> None:
    """Run Radicale once with the Bridge's adapted server stack.

    Radicale reads Application, RequestHandler, ParallelHTTPServer, and
    ParallelHTTPSServer as module globals at call time (see serve() lines
    266-310).  This wrapper replaces all four with bridge-owned subclasses,
    resets the ListenerRegistry, and passes ``shutdown_socket`` through to
    serve().  On return / exception / KeyboardInterrupt all four globals are
    restored and the registry is marked stopped.

    ``literal_loopback_server_name`` is the desktop's opt-in: its HTTP
    listener on a numeric loopback literal takes that literal as
    ``server_name``/``SERVER_NAME`` instead of a reverse DNS lookup. The CLI
    default (False), HTTPS and non-loopback binds are unchanged.

    ``desktop_start_at_login`` is the running desktop app's own
    ``DesktopStartAtLogin``. Only when it is given does this invocation install
    a per-call Application subclass that puts it in each request's WSGI environ
    (a non-``HTTP_`` key no client can set), which is what lets the settings
    API show and change start at login. The CLI passes nothing and gets the
    plain BridgeApplication, as before. Nothing process-wide is granted: the
    subclass is dropped when this call restores Radicale's globals.

    tray.quit() terminates the process with ``os._exit(0)`` and is outside
    these guarantees.
    """
    from radicale import server as radicale_server
    from radicale.app import Application as RadicaleApplication

    from .radicale.application import Application as BridgeApplication
    from .radicale.server import (
        BridgeRequestHandlerMixin,
        _build_bridge_http_server_class,
        _build_bridge_https_server_class,
        get_pinned_originals,
        get_registry,
        print_resolution_failed,
    )

    if desktop_start_at_login is not None:
        from .desktop_autostart import DesktopStartAtLogin
        from .web import DESKTOP_START_AT_LOGIN_ENVIRON

        if not isinstance(desktop_start_at_login, DesktopStartAtLogin):
            raise TypeError("desktop_start_at_login must be a DesktopStartAtLogin")

    registry = get_registry()
    # Only a registry this invocation actually started is marked stopped on
    # exit; a rejected entry state must not turn a never-started registry
    # into a stopped one.
    registry_started = False

    if not _RADICALE_SERVER_APPLICATION_LOCK.acquire(blocking=False):
        raise RuntimeError("Radicale server application injection is already active")
    try:
        # --- validate upstream identity against pinned originals (module-import-time) ---
        originals = get_pinned_originals()
        for name, pinned in originals.items():
            current = getattr(radicale_server, name, None)
            if current is not pinned:
                raise RuntimeError(
                    f"Unexpected Radicale server {name} entry state: pinned original replaced"
                )

        # --- reset the registry AFTER lock + identity validation ---
        registry.reset()
        registry_started = True

        # --- build and inject bridge-owned classes ---
        BridgeHTTP = _build_bridge_http_server_class(
            originals["ParallelHTTPServer"], registry,
            literal_loopback_name=literal_loopback_server_name,
        )
        BridgeHTTPS = _build_bridge_https_server_class(
            originals["ParallelHTTPSServer"], registry,
        )

        # BridgeRequestHandlerMixin FIRST so its get_environ() runs (MRO depth-first).
        class _BridgeRequestHandler(BridgeRequestHandlerMixin, originals["RequestHandler"]):
            pass

        application_class = BridgeApplication
        if desktop_start_at_login is not None:

            class _DesktopBridgeApplication(BridgeApplication):
                def __call__(self, environ, start_response):
                    environ[DESKTOP_START_AT_LOGIN_ENVIRON] = desktop_start_at_login
                    return super().__call__(environ, start_response)

            application_class = _DesktopBridgeApplication

        radicale_server.Application = application_class
        radicale_server.RequestHandler = _BridgeRequestHandler
        radicale_server.ParallelHTTPServer = BridgeHTTP
        radicale_server.ParallelHTTPSServer = BridgeHTTPS

        # Record what we installed so we only restore our own replacements.
        _installed = {
            "Application": application_class,
            "RequestHandler": _BridgeRequestHandler,
            "ParallelHTTPServer": BridgeHTTP,
            "ParallelHTTPSServer": BridgeHTTPS,
        }

        # Narrow resolution-failure observer: swap radicale_server.socket to a
        # module-local proxy that delegates every attribute to the real stdlib
        # socket module but overrides getaddrinfo for this one module reference
        # only. radicale_server.socket IS the stdlib socket module (same
        # object), so assigning radicale_server.socket.getaddrinfo would
        # globally replace socket.getaddrinfo for every thread/importer. The
        # proxy avoids that: only the radicale.server module global is swapped,
        # and the real socket module is never mutated, so sync/auth/HTTP
        # threads and every other importer of ``socket`` keep the real
        # getaddrinfo. Radicale's serve() reads ``socket`` as its own module
        # global, so the proxy is the only reference that observes resolution
        # failures. Restored in the same finally block as the four globals.
        import types as _types

        _captured_socket = radicale_server.socket
        _original_getaddrinfo = _captured_socket.getaddrinfo

        def _observing_getaddrinfo(host, port, *args, **kwargs):
            try:
                return _original_getaddrinfo(host, port, *args, **kwargs)
            except OSError:
                registry.record_failed()
                print_resolution_failed(f"{host}:{port}")
                raise

        class _ObservingSocketProxy(_types.ModuleType):
            def __getattr__(self, name):
                return getattr(_captured_socket, name)

        _socket_proxy = _ObservingSocketProxy(_captured_socket.__name__)
        _socket_proxy.getaddrinfo = _observing_getaddrinfo
        radicale_server.socket = _socket_proxy

        try:
            radicale_server.serve(configuration, shutdown_socket=shutdown_socket)
        finally:
            # --- restore the module-local socket proxy (ownership-aware) ---
            if radicale_server.socket is _socket_proxy:
                radicale_server.socket = _captured_socket
            # --- restore every slot we own, but ONLY if it still holds our replacement ---
            for name, original in originals.items():
                current = getattr(radicale_server, name)
                if current is _installed.get(name):
                    setattr(radicale_server, name, original)
    finally:
        # Mark the registry stopped BEFORE releasing the lifecycle lock so a
        # second invocation that acquires the lock cannot reset and start a
        # fresh registry that this invocation then marks stopped.
        if registry_started:
            registry.mark_stopped()
        _RADICALE_SERVER_APPLICATION_LOCK.release()


def _print_check_result(result) -> None:
    """Print a human-readable check-update result."""
    from .update.types import UpdateStatus

    print(f"SilentSuite Bridge v{result.current_version}")

    if result.status == UpdateStatus.AVAILABLE:
        print(f"Update available: {result.tag_name}")
    elif result.status == UpdateStatus.CURRENT:
        print("Up to date.")
    elif result.status == UpdateStatus.DOWNGRADE:
        print("Running version is newer than the latest compatible release.")
    elif result.status == UpdateStatus.DEVELOPMENT:
        print("Development build — no release checking.")
    elif result.status == UpdateStatus.UNSUPPORTED:
        print("Platform not supported for automatic updates.")
    elif result.status == UpdateStatus.MISSING_ASSET:
        print("No compatible release asset found.")
    elif result.status == UpdateStatus.FAILURE:
        print("Update check failed.")
        if result.error_message:
            print(result.error_message)


def _check_result_exit_code(result) -> int:
    """Return the exit code for a check-update result."""
    from .update.types import UpdateStatus

    if result.status in (
        UpdateStatus.AVAILABLE,
        UpdateStatus.CURRENT,
        UpdateStatus.DOWNGRADE,
        UpdateStatus.DEVELOPMENT,
    ):
        return 0
    # FAILURE, UNSUPPORTED, MISSING_ASSET → nonzero
    return 1


_FLAVORS = ("cli", "desktop")
DESKTOP_UPDATE_REFUSAL = (
    "Error: this SilentSuite Bridge desktop installation is updated by installing the new desktop "
    "package; --check-update and --self-update are not available here."
)


def main(flavor="cli"):
    """Main entry point for the bridge CLI and the desktop app.

    ``flavor="desktop"`` (the desktop app's entry) opens the native window
    instead of a headless server when no command flag is given, and refuses
    the binary updater, which can only replace a single CLI executable.
    """
    if flavor not in _FLAVORS:
        raise ValueError(f"unknown bridge flavor: {flavor!r}")
    bundle_library_path = None
    if flavor == "desktop" and sys.platform == "linux" and getattr(sys, "frozen", False):
        bundle_library_path = os.environ.get("LD_LIBRARY_PATH")
    _restore_host_library_path()
    if sys.argv[1:2] == ["agent"]:
        from .agent_pair import main as agent_main

        sys.exit(agent_main(sys.argv[2:]))

    # --help/-h before anything else (including update flags)
    if "--help" in sys.argv or "-h" in sys.argv:
        print(f"SilentSuite Bridge v{__version__}")
        print("E2EE CalDAV/CardDAV sync daemon\n")
        print("Usage: silentsuite-bridge [OPTIONS]\n")
        print("  agent pair --help     Request access to shared collections without signing in\n")
        print("While the bridge runs, its dashboard (default http://localhost:37358/) shows")
        print("the status and DAV URLs and has Report a problem.\n")
        print("Options:")
        print("  --help, -h            Show this help message and exit")
        print("  --version             Show version and exit")
        print("  --dashboard-url       Print the configured loopback dashboard URL and exit")
        print("  --check-update        Check for a newer release (no mutation)")
        print("  --self-update         Download, verify, and install the latest")
        print("                        release (requires a frozen release binary)")
        print("  --login               Add or re-authenticate an account")
        print("  --list-accounts       List configured bridge accounts")
        print("  --reset-dav-password ACCOUNT")
        print("                        Generate a replacement DAV password for that account")
        print("  --external-calendar   Connect or manage a work calendar on this Bridge")
        print("  --logout ACCOUNT      Sign out locally and keep the local cache")
        print("  --remove-account ACCOUNT")
        print("                        Remove credentials plus that account's cache")
        print("  --server URL          Etebase server URL (for self-hosters)")
        print("  --manual-login        Run CLI login (for development/testing)")
        print("  --install-autostart   Install auto-start for current platform; persists")
        print("                        explicitly set listen/hosts/remote settings into")
        print("                        settings.json so the clean-environment restart keeps them")
        print("  --remove-autostart    Remove auto-start for current platform (keeps settings;")
        print("                        on Windows a running bridge is not stopped)")
        print("  --no-tray             Start without the tray icon (source installs; the")
        print("                        release binaries have no tray)")
        print("  --background          Windows: start the bridge without a window, so closing")
        print("                        the terminal does not stop it")
        print("  --setup-macos-apple-accounts")
        print("                        Generate/reuse a localhost HTTPS certificate")
        print("                        and print Apple Internet Accounts setup steps")
        print("  --dns-san HOST        Add a DNS name to the certificate (repeatable)")
        print("  --ip-san ADDRESS      Add an IP address to the certificate (repeatable)")
        print("  --replace-existing    Confirm replacing an existing certificate")
        print("  --save-client-certificate-password")
        print("                        Check and save the password of the configured PKCS#12")
        print("                        client certificate in the operating system credential store")
        print("  --forget-client-certificate-password")
        print("                        Remove that saved password")
        print()
        print("Environment variables:")
        print("  SILENTSUITE_SERVER_URL       Etebase server URL")
        print("  SILENTSUITE_LISTEN_ADDRESS   Listen address (default: 127.0.0.1)")
        print("  SILENTSUITE_LISTEN_PORT      Listen port (default: 37358)")
        print("  SILENTSUITE_SERVER_HOSTS     Radicale host specs (default: listen address:port)")
        print("  SILENTSUITE_ALLOW_REMOTE     Allow non-loopback bind; the dashboard is served")
        print("                              only on explicitly configured loopback listeners")
        print("  (Environment overrides the persisted settings.json network profile.)")
        print("  SILENTSUITE_DATA_DIR         Data directory path (not supported with --install-autostart)")
        print("  SILENTSUITE_LOG_LEVEL        Log level (default: INFO)")
        print("  SILENTSUITE_LOG_FILE         Log file path")
        print(f"  {LISTENER_DETAIL_ENV:<28} Print listener addresses even when stdout is not a")
        print("                              terminal (default: addresses only on a terminal)")
        print("  SILENTSUITE_SYNC_INTERVAL    Sync interval in seconds (default: 900)")
        print("  SILENTSUITE_BRIDGE_SSL       Enable HTTPS for the bridge listener (opt-in)")
        print("  SILENTSUITE_BRIDGE_SSL_CERT  Path to the SSL certificate file")
        print("  SILENTSUITE_BRIDGE_SSL_KEY   Path to the SSL private key file")
        print("  SILENTSUITE_BRIDGE_MTLS_SERVER_URL, _MTLS_CERT and _MTLS_KEY, or _MTLS_PKCS12")
        print("                              Client certificate for one self-hosted server")
        print("  SILENTSUITE_BRIDGE_MTLS_PKCS12_PASSWORD")
        print("                              Password of that PKCS#12 file for this run only")
        sys.exit(0)

    if "--external-calendar" in sys.argv:
        if sys.argv[1:] != ["--external-calendar"]:
            print("Run --external-calendar on its own. Enter credentials at the prompt.", file=sys.stderr)
            sys.exit(2)
        from .external_host import cli

        sys.exit(cli())

    for flag, action in (
        ("--save-client-certificate-password", "save"),
        ("--forget-client-certificate-password", "forget"),
    ):
        if flag in sys.argv:
            if sys.argv[1:] != [flag]:
                print(f"Run {flag} on its own. Enter the password at the prompt.", file=sys.stderr)
                sys.exit(2)
            sys.exit(_client_certificate_password_command(action))

    unknown = _unknown_option(sys.argv[1:])
    if unknown is not None:
        print(f"Unknown option {unknown}. Run silentsuite-bridge --help.", file=sys.stderr)
        sys.exit(2)

    # Handle --version before any side effects
    if "--version" in sys.argv:
        print(f"SilentSuite Bridge v{__version__}")
        sys.exit(0)

    if "--dashboard-url" in sys.argv:
        try:
            config.validate_network_config()
        except config.NetworkConfigError as exc:
            print(f"Error: {exc}", file=sys.stderr)
            sys.exit(1)
        listener = config.requested_dashboard_listener()
        if listener is not None:
            base_url = config.listener_base_url(listener["host"], listener["port"])
            print(f"{base_url}/.web/")
        sys.exit(0)

    # Reject contradictory update flags
    has_check = "--check-update" in sys.argv
    has_self = "--self-update" in sys.argv

    # A desktop install is a bundle, not the single executable the updater
    # replaces: refuse before the updater is imported or called.
    if flavor == "desktop" and (has_check or has_self):
        print(DESKTOP_UPDATE_REFUSAL, file=sys.stderr)
        sys.exit(1)

    # Reject contradictory update flags
    if has_check and has_self:
        print("Error: --check-update and --self-update cannot be used together.", file=sys.stderr)
        sys.exit(1)

    # --check-update / --self-update must run before config/data-dir init
    if has_check:
        from .update import check_for_update

        try:
            result = check_for_update()
        except Exception:
            print("Error: update check failed.", file=sys.stderr)
            sys.exit(1)
        _print_check_result(result)
        sys.exit(_check_result_exit_code(result))

    if has_self:
        from .update import perform_update

        try:
            result = perform_update()
            if not result.success:
                print(
                    result.recovery_instruction
                    or "Update failed; the installed Bridge is unchanged.",
                    file=sys.stderr,
                )
                sys.exit(1)
            if result.pending_completion:
                print(
                    "The verified update is staged and will finish after this "
                    "process exits."
                )
            else:
                print("Bridge updated.")
                if result.recovery_instruction:
                    print(result.recovery_instruction)
        except RuntimeError as exc:
            print(f"Error: {exc}", file=sys.stderr)
            sys.exit(1)
        except Exception:
            print(
                "Error: update failed; the installed Bridge was preserved.",
                file=sys.stderr,
            )
            sys.exit(1)
        sys.exit(0)

    # Apply the startup override before restoring accounts or signing in.
    if "--server" in sys.argv:
        idx = sys.argv.index("--server")
        if idx + 1 < len(sys.argv):
            config.ETEBASE_STARTUP_SERVER_URL = config.ETEBASE_SERVER_URL = sys.argv[idx + 1]
            # Provenance for the dashboard: the CLI destination outranks the
            # environment and the saved default, and is not editable there.
            config.SERVER_URL_CLI = sys.argv[idx + 1]
        else:
            print("Error: --server requires a URL argument")
            sys.exit(1)

    if flavor == "desktop":
        configure_logging(default_log_file=_desktop_default_log_file())
    else:
        configure_logging()

    # Handle --setup-macos-apple-accounts before validating existing SSL files:
    # this command is how users create the missing cert/key in the first place.
    if "--setup-macos-apple-accounts" in sys.argv:
        dns_names = []
        ip_addresses = []
        replace_existing = "--replace-existing" in sys.argv
        value_flags = {"--dns-san": dns_names, "--ip-san": ip_addresses}
        allowed = {"--setup-macos-apple-accounts", "--replace-existing", *value_flags}
        args = sys.argv[1:]
        index = 0
        while index < len(args):
            flag = args[index]
            if flag in value_flags:
                if index + 1 >= len(args) or args[index + 1].startswith("--"):
                    print(f"Error: {flag} requires a value")
                    sys.exit(1)
                value_flags[flag].append(args[index + 1])
                index += 2
                continue
            if flag not in allowed:
                print(f"Error: unsupported option with --setup-macos-apple-accounts: {flag}")
                sys.exit(1)
            index += 1
        if replace_existing and not (dns_names or ip_addresses):
            print("Error: --replace-existing requires at least one --dns-san or --ip-san value")
            sys.exit(1)
        sys.exit(setup_macos_apple_accounts(dns_names, ip_addresses, replace_existing))

    # Handle --remove-autostart before network/SSL validation: removal starts
    # no listener and writes no settings, and an operator with a corrupt
    # persisted profile must still be able to remove the auto-start entry.
    if "--remove-autostart" in sys.argv:
        from .autostart import remove_autostart

        sys.exit(remove_autostart())

    try:
        config.validate_network_config()
        config.validate_ssl_config()
        validate_radicale_ssl_schema()
    except RuntimeError as exc:
        log_bounded_failure(
            logger,
            logging.ERROR,
            "Bridge configuration is invalid",
            exc,
        )
        if isinstance(exc, config.NetworkConfigError):
            # Network refusals name settings and rules only, never supplied
            # values, so the actionable text is safe to show the operator.
            print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)

    config.ensure_data_dir()

    action_count = sum(1 for flag in _ACCOUNT_ACTION_FLAGS if flag in sys.argv)
    if action_count > 1:
        print("Error: account action flags cannot be combined")
        sys.exit(1)

    # Handle --list-accounts before any bridge startup side effects.
    if "--list-accounts" in sys.argv:
        from .accounts import list_accounts, list_signed_out_accounts
        from .radicale.creds import Credentials

        creds = Credentials()
        users = list_accounts(credentials=creds)
        if not users:
            print("No accounts configured.")
        else:
            print("Configured accounts:")
            for user in users:
                print(f"- {user} ({creds.get_server_url(user)})")
        try:
            signed_out = list_signed_out_accounts(credentials=creds)
        except Exception:  # noqa: BLE001 - configured accounts are already listed
            print(
                "Warning: could not read the local cache, so signed-out accounts are not listed.",
                file=sys.stderr,
            )
            signed_out = []
        if signed_out:
            print("Signed out, local copy kept:")
            for user in signed_out:
                print(f"- {user}")
            print("To remove a local copy, run silentsuite-bridge --remove-account ACCOUNT.")
            print("Replace ACCOUNT with the email address, quoted for your shell.")
        sys.exit(0)

    if "--reset-dav-password" in sys.argv:
        idx = sys.argv.index("--reset-dav-password")
        if idx + 1 >= len(sys.argv) or sys.argv[idx + 1].startswith("--"):
            print("Error: --reset-dav-password requires an account argument")
            sys.exit(1)
        from .auth_cli import reset_dav_password

        sys.exit(reset_dav_password(sys.argv[idx + 1]))

    if "--logout" in sys.argv:
        idx = sys.argv.index("--logout")
        if idx + 1 >= len(sys.argv) or sys.argv[idx + 1].startswith("--"):
            print("Error: --logout requires an account argument")
            sys.exit(1)

        from .accounts import logout_account

        result = logout_account(sys.argv[idx + 1])
        if result.existed:
            print(f"Logged out {result.username} on this computer. Local cache was retained.")
            if result.server_logout == "pending":
                from .accounts import SERVER_LOGOUT_PENDING

                print(SERVER_LOGOUT_PENDING)
            if not result.sync_stopped:
                print("Warning: sync thread is still shutting down; no duplicate will be started.")
        else:
            print(f"Account {result.username} is not configured; nothing to do.")
        sys.exit(0)

    if "--remove-account" in sys.argv:
        idx = sys.argv.index("--remove-account")
        if idx + 1 >= len(sys.argv) or sys.argv[idx + 1].startswith("--"):
            print("Error: --remove-account requires an account argument")
            sys.exit(1)

        from .accounts import remove_account

        result = remove_account(sys.argv[idx + 1])
        if result.existed:
            # Claim deleted credentials only when they were: not for a signed-out account's
            # cache, and not while a server credential is kept for the retry.
            claim = result.credentials_deleted
            if result.cache_cleanup == "deferred":
                print(
                    f"Removed {result.username}. Credentials were deleted; local cache "
                    "cleanup is deferred until the active sync exits."
                    if claim else
                    f"Removed {result.username}. Local cache cleanup is deferred until the active sync exits."
                )
            elif result.cache_cleared:
                print(f"Removed {result.username}. " + (
                    "Credentials and local cache were deleted." if claim else "Local cache was deleted."
                ))
            elif claim:
                print(f"Removed {result.username}. Credentials were deleted; no cache rows were found.")
            else:
                print(f"Removed {result.username}. No cache rows were found.")
            if result.server_logout == "pending":
                from .accounts import SERVER_LOGOUT_PENDING

                print(SERVER_LOGOUT_PENDING)
            if not result.sync_stopped:
                print("Warning: sync thread is still shutting down; no duplicate will be started.")
        else:
            print(f"Account {result.username} is not configured; nothing to do.")
        sys.exit(0)

    # Handle --login (browser-based auth)
    if "--login" in sys.argv:
        from .auth_browser import browser_login

        email = browser_login()
        sys.exit(0 if email else 1)

    # Handle --manual-login (temporary CLI auth for development/testing)
    if "--manual-login" in sys.argv:
        from .auth_cli import manual_login

        manual_login()
        sys.exit(0)

    # Handle --install-autostart. The network profile is validated and
    # persisted inside install_autostart() before any platform entry is written.
    if "--install-autostart" in sys.argv:
        from .autostart import install_autostart

        sys.exit(install_autostart())

    # Handle --background (Windows): start a windowless copy and return, so the
    # bridge keeps running after this terminal window is closed. The copy
    # carries CHILD_FLAG and takes ownership when it starts the server below.
    from .windows_background import BACKGROUND_FLAG, CHILD_FLAG

    if flavor == "cli" and BACKGROUND_FLAG in sys.argv and CHILD_FLAG not in sys.argv:
        if config.get_platform() != "windows":
            print(
                "Error: --background is only available on Windows. On Linux and macOS, "
                "--install-autostart runs the bridge as a background service.",
                file=sys.stderr,
            )
            sys.exit(1)
        from .autostart import _get_binary_path
        from .windows_background import start_background

        sys.exit(start_background(_get_binary_path()))

    # Only a server start owns the data directory. Ownership is taken before any
    # readiness work (cleanup, credential check, dashboard opener, workers,
    # listeners) and held until the server stops, including early exits.
    from .instance import (
        ALREADY_RUNNING_MESSAGE,
        LOCK_UNAVAILABLE_MESSAGE,
        InstanceBusyError,
        instance_ownership,
    )

    with contextlib.ExitStack() as ownership:
        try:
            ownership.enter_context(instance_ownership())
        except InstanceBusyError:
            if flavor == "desktop":
                # Busy lock: hand over to the running owner (b"show" only) or
                # say it is running. Nothing else of this launch runs.
                from .desktop_ipc import handover_to_owner

                sys.exit(handover_to_owner())
            print(ALREADY_RUNNING_MESSAGE, file=sys.stderr)
            sys.exit(1)
        except OSError as exc:
            log_bounded_failure(logger, logging.ERROR, "Bridge instance lock unavailable", exc)
            print(LOCK_UNAVAILABLE_MESSAGE, file=sys.stderr)
            sys.exit(1)

        if flavor == "desktop":
            from .desktop import resolve_legacy_conflicts, run_desktop
            from .desktop_ipc import start_owner_ipc

            # Lock owner only: the reopen endpoint listens from here, before
            # the legacy gate, and is closed (ExitStack order) before the lock
            # is released on every exit path.
            ipc = start_owner_ipc()
            if ipc is not None:
                ownership.callback(ipc.close)

            # Lock owner only: a command-line bridge (its start-at-login entry
            # or a listener on the loopback port) is resolved before any
            # preparation, worker or listener of this process.
            code = resolve_legacy_conflicts()
            if code:
                sys.exit(code)

            # The window is the dashboard: never open a system browser tab.
            if not _prepare_server_start(open_browser=False):
                sys.exit(1)

            # WebEngine launches its renderer from the Qt event loop and
            # inherits this path. Host tools in the desktop window use their
            # own environment. Keep the legacy gate and CLI on the host path.
            if bundle_library_path is not None:
                os.environ["LD_LIBRARY_PATH"] = bundle_library_path
                ownership.callback(_restore_host_library_path)

            code = run_desktop(
                build_configuration=build_radicale_configuration,
                start_workers=_start_sync_threads,
                serve=_serve_radicale_with_bridge_application,
                ipc=ipc,
                # The desktop start-at-login entry serves without showing the window.
                background=BACKGROUND_FLAG in sys.argv,
            )
            if code:
                sys.exit(code)
            return

        # Resume durable cleanup before checking whether account state allows startup.
        if not _prepare_server_start():
            sys.exit(1)

        # Start the server
        run_server()


if __name__ == "__main__":
    main()
