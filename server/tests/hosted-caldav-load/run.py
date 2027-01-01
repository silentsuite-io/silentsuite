"""Renewal load test for hosted calendar shares, against synthetic local services only.

Runs the unmodified worker supervisor (four provider children and the renewal child)
on a throwaway PostgreSQL database, with a slow synthetic CalDAV provider and a
synthetic access service behind a test CA on loopback. Prepare the host with
setup-host.sh first. Never point it at real hosts, accounts or databases.

Prints one RESULT line per phase and a final SUMMARY line, all JSON, with aggregate
counts and timings only.
"""

import argparse
import collections
import json
import multiprocessing
import os
import random
import secrets
import signal
import socket
import ssl
import sys
import tempfile
import threading
import time
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import UUID, uuid4

SERVER = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(SERVER))

PROVIDER_HOST = "caldav.loadtest.test"
ACCESS_HOST = "access.loadtest.test"
PROVIDER_ADDRESS = "127.0.0.1"
ACCESS_ADDRESS = "127.0.0.2"
LOGIN = {
    "endpoint": f"https://{PROVIDER_HOST}/home/",
    "username": "synthetic",
    "appPassword": "synthetic-app-password",
    "consent": True,
}

WINDOW = 20  # Renewal starts 20 s before a 60 s lease expires: one check per owner every 40 s.
PROVIDER_DELAY = 25  # Longer than the worker's 20 s per-request deadline.
SLOW_ACCESS = 2.9  # "Three-second" responses, just inside the 3 s client socket timeout.
BURST_SECONDS = 25
CONFIRM_SECONDS = 100  # The simultaneous expiry plus two 40 s renewal cycles.
OUTAGE_SECONDS = 70  # Longer than a 60 s lease, so every owner's access lapses.
CONFIRM_ATTEMPTS = 4
# The access service limits each process to four concurrent database requests and each
# credential to 3,000 checks a minute. The synthetic service applies both, and holds the
# delay inside a request slot as the worst case.
ACCESS_CONCURRENCY = 4
ACCESS_RATE = 3000
# A renewal is timed by a test-only trigger when its lease row changes. The transaction
# commits a few milliseconds later, so a renewal counts as in time only with this margin.
COMMIT_MARGIN = timedelta(seconds=0.25)
AUDIT = "loadtest_lease_audit"
RECOVERY_LIMIT = 180

# The worker accepts only public provider addresses. Spawned children import this file as
# their main module, so in every process here the synthetic provider name, and only that
# name, resolves to loopback. All other address, TLS and request checks stay as shipped.
from etebase_server.hosted_caldav import transport  # noqa: E402

_resolve = transport._resolve


def _synthetic_resolve(host):
    return PROVIDER_ADDRESS if host == PROVIDER_HOST else _resolve(host)


transport._resolve = _synthetic_resolve


class Failure(Exception):
    pass


def check(name, condition):
    if not condition:
        raise Failure(name)


# --- Synthetic services ---------------------------------------------------------------


class _TLSServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128

    def get_request(self):
        sock, address = super().get_request()
        return self.tls.wrap_socket(sock, server_side=True, do_handshake_on_connect=False), address

    def handle_error(self, request, client_address):
        # Clients that hit their own deadline close first. That is expected here.
        pass


def serve(kind, address, certs, delay, stats, token):
    """One synthetic HTTPS service: the access check or a provider that answers too late."""

    slots = threading.BoundedSemaphore(ACCESS_CONCURRENCY)
    recent = collections.deque()
    recent_lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _count(self, step):
            with stats.get_lock():
                stats[0] += step
                if step > 0:
                    stats[1] += 1
                    stats[2] = max(stats[2], stats[0])

        def _reply(self, status, body=b"", headers=()):
            self.send_response(status)
            for key, value in headers:
                self.send_header(key, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _provider(self):
            with stats.get_lock():
                stats[1] += 1
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            time.sleep(delay.value)
            self._reply(503, headers=[("Retry-After", "1")])

        def do_POST(self):
            if kind == "provider":
                return self._provider()
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            self._count(1)
            try:
                principal = json.loads(body)["principal"]
                valid = (self.path == "/internal/calendar-access"
                         and self.headers.get("Authorization") == "Bearer " + token
                         and principal.isdigit())
                with recent_lock:
                    now = time.monotonic()
                    while recent and recent[0] <= now - 60:
                        recent.popleft()
                    limited = len(recent) >= ACCESS_RATE
                    if not limited:
                        recent.append(now)
                if limited:
                    with stats.get_lock():
                        stats[3] += 1
                    return self._reply(429)
                with slots:
                    time.sleep(delay.value)
                    if valid:
                        self._reply(200, b'{"allowed":true}', [("Content-Type", "application/json")])
                    else:
                        self._reply(403)
            finally:
                self._count(-1)

        do_PROPFIND = do_REPORT = do_GET = do_PUT = do_DELETE = do_OPTIONS = _provider

    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(certs / f"{kind_file(kind)}.pem", certs / f"{kind_file(kind)}.key")
    server = _TLSServer((address, 443), Handler)
    server.tls = tls
    server.serve_forever()


def kind_file(kind):
    return {"provider": "caldav", "access": "access"}[kind]


# --- Database helpers (parent process) ------------------------------------------------


def db_now():
    from django.db import connection

    with connection.cursor() as cursor:
        cursor.execute("SELECT clock_timestamp()")
        return cursor.fetchone()[0]


def sample(owners):
    """Deployment-wide overdue renewals plus lapsed access for this phase's owners."""
    from django.db import connection

    from etebase_server.hosted_caldav.models import AccessLease, Job

    leases = connection.ops.quote_name(AccessLease._meta.db_table)
    jobs = connection.ops.quote_name(Job._meta.db_table)
    with connection.cursor() as cursor:
        cursor.execute(f"""
            SELECT
              count(*) FILTER (WHERE renew_at <= clock_timestamp()),
              coalesce(extract(epoch FROM clock_timestamp() - min(renew_at)
                FILTER (WHERE renew_at <= clock_timestamp())), 0),
              count(*) FILTER (WHERE owner_id = ANY(%s)
                AND NOT (granted AND coalesce(valid_until > clock_timestamp(), false))),
              (SELECT count(*) FROM {jobs} WHERE lease_until > clock_timestamp())
            FROM {leases}
        """, [list(owners)])
        overdue, oldest, lapsed, busy = cursor.fetchone()
    return {"overdue": overdue, "oldest": float(oldest), "lapsed": lapsed, "busy": busy}


def select(owners, background):
    """Only these owners have an active share. The others stay seeded but never renew.

    Provider children work only on background owners, and API calls come only from them,
    so every measured renewal is the renewal child's own work under that contention.
    """
    from django.db.models.functions import Now

    from etebase_server.hosted_caldav.models import AccessLease, Job
    from etebase_server.outbound_caldav.models import Grant

    Grant.objects.filter(owner_id__in=owners).update(active=True)
    Grant.objects.exclude(owner_id__in=owners).update(active=False)
    AccessLease.objects.exclude(owner_id__in=owners).update(renew_at=None)
    # Provider backoff would otherwise leave the children idle in later phases.
    Job.objects.filter(source__owner_id__in=background, lease_id=None).update(due_at=Now())


def expire_together(owners):
    """Simultaneous expiries: every lease is due now and lapses in exactly WINDOW seconds."""
    from etebase_server.hosted_caldav.models import AccessLease

    now = db_now()
    expiry = now + timedelta(seconds=WINDOW)
    AccessLease.objects.filter(owner_id__in=owners).update(
        granted=True, claim_until=None, valid_until=expiry, renew_at=now,
    )
    # Audit rows after this point are renewals, not the reset above.
    return db_now(), expiry


def install_audit():
    """Test database only: record when each lease's expiry changes, by database clock."""
    from django.db import connection

    from etebase_server.hosted_caldav.models import AccessLease

    leases = connection.ops.quote_name(AccessLease._meta.db_table)
    with connection.cursor() as cursor:
        cursor.execute(f"""CREATE TABLE {AUDIT} (owner_id bigint NOT NULL, old_valid timestamptz,
            new_valid timestamptz, at timestamptz NOT NULL DEFAULT clock_timestamp())""")
        cursor.execute(f"""CREATE FUNCTION {AUDIT}() RETURNS trigger LANGUAGE plpgsql AS $body$
            BEGIN
              IF NEW.valid_until IS DISTINCT FROM OLD.valid_until THEN
                INSERT INTO {AUDIT} (owner_id, old_valid, new_valid)
                VALUES (NEW.owner_id, OLD.valid_until, NEW.valid_until);
              END IF;
              RETURN NULL;
            END $body$""")
        cursor.execute(f"CREATE TRIGGER {AUDIT} AFTER UPDATE ON {leases} FOR EACH ROW EXECUTE FUNCTION {AUDIT}()")


def audit(owners, since, expiry):
    """Renewals after `since`: owners renewed before the shared expiry, and late renewals.

    Every gap in access ends either in a renewal recorded after the previous expiry or,
    if it has not ended, in a lease that is invalid at the end of the phase.
    """
    from django.db import connection

    from etebase_server.hosted_caldav.models import AccessLease

    leases = connection.ops.quote_name(AccessLease._meta.db_table)
    late = "at + %(margin)s >= old_valid"
    with connection.cursor() as cursor:
        cursor.execute(f"""
            SELECT
              count(DISTINCT owner_id) FILTER (WHERE old_valid = %(expiry)s AND NOT ({late})),
              count(*) FILTER (WHERE {late}),
              coalesce(max(extract(epoch FROM at - old_valid)) FILTER (WHERE {late}), 0),
              count(*),
              (SELECT count(*) FROM {leases} WHERE owner_id = ANY(%(owners)s)
                 AND NOT (granted AND coalesce(valid_until > clock_timestamp(), false)))
            FROM {AUDIT}
            WHERE owner_id = ANY(%(owners)s) AND at > %(since)s AND new_valid > old_valid
        """, {"owners": list(owners), "since": since, "expiry": expiry, "margin": COMMIT_MARGIN})
        in_time, late_count, latest, total, uncovered = cursor.fetchone()
    return {"renewed_within_window": in_time, "late_renewals": late_count,
            "latest_renewal_s": round(float(latest), 2), "renewals": total, "uncovered_at_end": uncovered}


# --- Seeding through the normal control and sharing paths -----------------------------


def seed(count, *, share):
    from django.contrib.auth import get_user_model
    from django.db.models.functions import Now
    from django.utils import timezone

    from etebase_server.django.token_auth.models import AuthToken
    from etebase_server.fastapi.test_list_limits import _add_collection
    from etebase_server.hosted_caldav import keys
    from etebase_server.hosted_caldav.control import RIGHTS, dispatch
    from etebase_server.hosted_caldav.models import DeploymentGate, Discovery, Source
    from etebase_server.outbound_caldav import grants_v2, schema

    owners = []
    for index in range(count):
        # Admission needs a heartbeat under two minutes old. The worker keeps it fresh once it runs.
        DeploymentGate.objects.filter(pk=1).update(heartbeat=Now())
        user = get_user_model().objects.create_user(username=f"loadtest-{'share' if share else 'background'}-{index:04d}", password=None)
        token = AuthToken.objects.create(user=user)
        started = dispatch("discover", user, token, LOGIN)
        # Stand in for provider discovery, which the slow provider never completes.
        row = Discovery.objects.get(pk=started["discoveryId"])
        data = keys.unseal(row)
        candidate = str(uuid4())
        data["candidates"].append({
            "candidateId": candidate,
            "principal": f"https://{PROVIDER_HOST}/me/",
            "collection": f"https://{PROVIDER_HOST}/home/work/",
            "label": "Work",
            "rights": list(RIGHTS),
        })
        row.state = "ready"
        keys.seal(row, data)
        row.save()
        body = {**started, "requestId": str(uuid4()), "selections": [{"candidateId": candidate, "consent": "write"}]}
        source = Source.objects.get(pk=dispatch("connect", user, token, body)["sourceIds"][0])
        source.state = "active"
        source.last_success = timezone.now()
        source.revision = 2
        source.save()
        owners.append(user.pk)
        if not share:
            continue
        native = _add_collection(user)
        sources = [
            {"origin": "native", "uid": native.uid, "epoch": None},
            {"origin": "hosted", "uid": str(source.pk), "epoch": source.epoch},
        ]
        request = dict(label="Synthetic", zone="UTC", mode="full", accessLevel="read_write", durable=True,
                       sources=sources, destination=None)
        grant = grants_v2.create(user.pk, schema.CreateV2.model_validate(request))["grant"]
        approval = {k: grant[k] for k in (
            "generation", "sources", "proposedSources", "mode", "zone", "accessLevel", "destination", "durable",
        )} | {"approved": True}
        grants_v2.approve(user.pk, UUID(grant["id"]), schema.ApprovalV2.model_validate(approval), reconfirm=False)
    return owners


# --- Worker processes -----------------------------------------------------------------


def supervise():
    import django

    django.setup()
    from django.core.management import call_command

    try:
        call_command("hosted_caldav_worker")
    except KeyboardInterrupt:
        pass


def api_load(owners, interval, stop, results):
    """Sign-in session writes and hosted API calls, each with its own access check."""
    import django

    django.setup()
    from django.contrib.auth import get_user_model

    from etebase_server.django.token_auth.models import AuthToken
    from etebase_server.hosted_caldav.control import dispatch

    rng = random.Random()
    latencies, disabled, denied, errors = [], 0, 0, 0
    users = get_user_model().objects
    while not stop.is_set():
        started = time.monotonic()
        try:
            user = users.get(pk=rng.choice(owners))
            token = AuthToken.objects.create(user=user)
            status = dispatch("sources", user, token, {})
            if not status["enabled"]:
                denied += int(status.get("premiumRequired", False))
                disabled += 1
            token.delete()
        except Exception:
            # Count, never print: errors can carry account details.
            errors += 1
        latencies.append(time.monotonic() - started)
        stop.wait(interval)
    results.put((latencies, disabled, denied, errors))


class Load:
    def __init__(self, context, owners, processes, interval):
        self.stop = context.Event()
        self.results = context.Queue()
        self.processes = [
            context.Process(target=api_load, args=(owners, interval, self.stop, self.results))
            for _ in range(processes)
        ]
        for process in self.processes:
            process.start()

    def finish(self):
        self.stop.set()
        latencies, disabled, denied, errors = [], 0, 0, 0
        for _ in self.processes:
            values, off, refused, failed = self.results.get(timeout=60)
            latencies += values
            disabled += off
            denied += refused
            errors += failed
        for process in self.processes:
            process.join(timeout=10)
        latencies.sort()

        def percentile(p):
            return round(latencies[min(len(latencies) - 1, int(p * len(latencies)))] * 1000) if latencies else None

        return {"api_calls": len(latencies), "api_enabled": len(latencies) - disabled - errors, "api_p50_ms": percentile(0.5), "api_p95_ms": percentile(0.95),
                "api_max_ms": percentile(1), "api_access_unavailable": disabled, "api_errors": errors,
                "api_explicit_denials": denied, "api_other_unavailable": disabled - denied}


# --- Harness --------------------------------------------------------------------------


def configure(work):
    token = secrets.token_hex(32)
    token_file = work / "access-token"
    descriptor = os.open(token_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, "w") as stream:
        stream.write(token)
    os.environ.update({
        "DJANGO_SETTINGS_MODULE": "etebase_server.postgres_test_settings",
        "ETEBASE_HOSTED_SIGNUP_PASS_REQUIRED": "true",
        "ETEBASE_OUTBOUND_CALDAV_ENABLED": "true",
        "ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS": "true",
        "ETEBASE_OUTBOUND_CALDAV_ORIGIN": "https://share.loadtest.test",
        "ETEBASE_OUTBOUND_CALDAV_GRANTS_V2_ENABLED": "true",
        "ETEBASE_HOSTED_CALDAV_ENABLED": "true",
        "ETEBASE_HOSTED_CALDAV_SAFE_INGRESS": "true",
        "ETEBASE_HOSTED_CALDAV_ISOLATED_EGRESS": "true",
        "ETEBASE_HOSTED_CALDAV_ORIGIN": "https://api.loadtest.test",
        "ETEBASE_HOSTED_CALDAV_WEB_ORIGIN": "https://app.loadtest.test",
        "ETEBASE_HOSTED_CALDAV_DEPLOYMENT": "loadtest",
        "ETEBASE_HOSTED_CALDAV_KEYRING": str(work / "keyring.json"),
        "ETEBASE_HOSTED_CALDAV_ACCESS_ORIGIN": f"https://{ACCESS_HOST}",
        "ETEBASE_HOSTED_CALDAV_ACCESS_TOKEN_FILE": str(token_file),
    })
    return token


def preflight():
    from etebase_server.hosted_caldav import access_transport

    check("preflight.access-lookup", access_transport.verify(1) is True)
    context = ssl.create_default_context()
    with socket.create_connection((transport._resolve(PROVIDER_HOST), 443), timeout=5) as raw:
        with context.wrap_socket(raw, server_hostname=PROVIDER_HOST) as tls:
            check("preflight.provider-tls", tls.version() is not None)


def wait_for_port(address, deadline=20):
    until = time.monotonic() + deadline
    while time.monotonic() < until:
        try:
            socket.create_connection((address, 443), timeout=1).close()
            return
        except OSError:
            time.sleep(0.2)
    raise Failure(f"listen.{address}")


def observe(owners, seconds, *, stop_when=None):
    """Sample every half second, as production monitoring would. Lapses come from audit()."""
    started = time.monotonic()
    peaks = {"overdue_max": 0, "oldest_overdue_max_s": 0.0, "lapsed_max": 0, "busy_provider_min": None}
    busy = []
    while time.monotonic() - started < seconds:
        values = sample(owners)
        peaks["overdue_max"] = max(peaks["overdue_max"], values["overdue"])
        peaks["oldest_overdue_max_s"] = round(max(peaks["oldest_overdue_max_s"], values["oldest"]), 1)
        peaks["lapsed_max"] = max(peaks["lapsed_max"], values["lapsed"])
        busy.append(values["busy"])
        if stop_when and stop_when(values):
            break
        time.sleep(0.5)
    peaks["elapsed_s"] = round(time.monotonic() - started, 1)
    if busy:
        peaks["busy_provider_min"] = min(busy)
        peaks["busy_provider_mean"] = round(sum(busy) / len(busy), 2)
    return peaks


def report(phase, result, results):
    result = {"phase": phase, **result}
    results.append(result)
    print("RESULT " + json.dumps(result, separators=(",", ":")), flush=True)


def run(args, work, certs):
    token = configure(work)
    import django

    django.setup()
    from django.core.management import call_command
    from django.db.models.functions import Now

    from etebase_server.hosted_caldav.models import Job

    context = multiprocessing.get_context("spawn")
    access_delay = context.Value("d", 0.0, lock=False)
    provider_delay = context.Value("d", float(PROVIDER_DELAY), lock=False)
    access_stats = context.Array("i", 4)  # in flight, total, peak concurrency, rate limited
    provider_stats = context.Array("i", 4)

    def start_access():
        process = context.Process(target=serve, args=("access", ACCESS_ADDRESS, certs, access_delay, access_stats, token))
        process.start()
        wait_for_port(ACCESS_ADDRESS)
        return process

    def reset_stats():
        for stats in (access_stats, provider_stats):
            with stats.get_lock():
                stats[1] = stats[2] = stats[3] = 0

    def service_numbers():
        return {"access_requests": access_stats[1], "access_peak_concurrency": access_stats[2],
                "access_rate_limited": access_stats[3], "provider_requests": provider_stats[1]}

    access_server = start_access()
    provider_server = context.Process(
        target=serve, args=("provider", PROVIDER_ADDRESS, certs, provider_delay, provider_stats, token),
    )
    provider_server.start()
    wait_for_port(PROVIDER_ADDRESS)
    processes = [provider_server]
    supervisor = None
    results = []
    summary = None
    try:
        preflight()
        call_command("migrate", verbosity=0)
        install_audit()
        call_command("hosted_caldav_keygen", str(work / "keyring.json"))
        call_command("hosted_caldav_worker", enable_generation="0")
        seeding = time.monotonic()
        owners = seed(args.owners, share=True)
        background = seed(args.background, share=False)
        print(f"seeded {len(owners)} share and {len(background)} background owners"
              f" in {time.monotonic() - seeding:.0f} s", flush=True)
        Job.objects.filter(source__owner_id__in=owners).update(due_at=Now() + timedelta(days=1))

        supervisor = context.Process(target=supervise)
        supervisor.start()
        select(owners, background)
        # Let all four provider children enter their slow requests before measuring.
        observe(owners, 30, stop_when=lambda values: values["busy"] >= 4)
        check("provider-children-busy", sample(owners)["busy"] >= 4)

        def healthy(name, result):
            # The measurement is only valid while the contention it claims is present.
            check(f"{name}.provider-children-busy", result["busy_provider_mean"] >= 3.5)
            check(f"{name}.provider-requests", result["provider_requests"] > 0)
            check(f"{name}.api-traffic", result["api_enabled"] > 0 and result["api_errors"] == 0)
            # Background owners renew only through their own API calls. With slow access
            # answers, some of those lookups time out by design, so only fast phases
            # require that none came back without access.
            if result.get("access_delay_s") == 0.0:
                check(f"{name}.api-access", result["api_access_unavailable"] == 0)

        def phase(name, chosen, **fields):
            select(chosen, background)
            load = Load(context, background, args.api_processes, args.api_interval)
            reset_stats()
            since, expiry = expire_together(chosen)
            confirm = "confirm" in name
            # A sampled lapse ends a confirmation early. The verdict comes from the audit.
            peaks = observe(chosen, CONFIRM_SECONDS if confirm else BURST_SECONDS,
                            stop_when=(lambda values: values["lapsed"] > 0) if confirm else None)
            result = {"owners": len(chosen), **fields, **audit(chosen, since, expiry)}
            if confirm:
                # A sampled lapse also fails the attempt: the trigger margin only estimates
                # how long a commit can trail its recorded change.
                result["confirmed"] = (result["renewed_within_window"] == len(chosen)
                                       and result["late_renewals"] == 0 and result["uncovered_at_end"] == 0
                                       and peaks["lapsed_max"] == 0 and peaks["elapsed_s"] >= CONFIRM_SECONDS)
            result = {**result, **peaks, **service_numbers(), **load.finish()}
            report(name, result, results)
            healthy(name, result)
            return result

        supported = {}
        for name, delay in (("fast", 0.0), ("slow", SLOW_ACCESS)):
            access_delay.value = delay
            burst = phase(f"{name}-burst", owners, access_delay_s=delay)
            # Confirm the burst count. When an attempt fails, step down below what was
            # renewed in time. A count counts as supported only after a passing attempt.
            count = max(1, burst["renewed_within_window"])
            for attempt in range(1, CONFIRM_ATTEMPTS + 1):
                result = phase(f"{name}-confirm", owners[:count], access_delay_s=delay, attempt=attempt)
                if result["confirmed"]:
                    break
                check(f"{name}-confirm.supported-count-found", count > 1 and attempt < CONFIRM_ATTEMPTS)
                count = max(1, min(count - 1, int(result["renewed_within_window"] * 0.9)))
            supported[name] = {"owners": count, "attempts": attempt}

        # Outage longer than a lease, then recovery, at the confirmed fast count.
        access_delay.value = 0.0
        chosen = owners[:supported["fast"]["owners"]]
        select(chosen, background)
        expire_together(chosen)
        observe(chosen, WINDOW + 5)
        check("outage.covered-before", sample(chosen)["lapsed"] == 0)
        load = Load(context, background, args.api_processes, args.api_interval)
        reset_stats()
        access_server.kill()
        access_server.join()
        outage = observe(chosen, OUTAGE_SECONDS)
        lapsed_at_restore = sample(chosen)["lapsed"]
        access_server = start_access()
        recovery = observe(chosen, RECOVERY_LIMIT, stop_when=lambda values: values["lapsed"] == 0)
        recovered = sample(chosen)["lapsed"] == 0
        report("outage-recovery", {
            "owners": len(chosen), "outage_s": OUTAGE_SECONDS, "lapsed_at_restore": lapsed_at_restore,
            "recovered": recovered, "recovery_s": recovery["elapsed_s"] if recovered else None,
            "outage_overdue_max": outage["overdue_max"],
            "outage_oldest_overdue_max_s": outage["oldest_overdue_max_s"],
            "recovery_oldest_overdue_max_s": recovery["oldest_overdue_max_s"],
            "busy_provider_mean": outage.get("busy_provider_mean"),
            **service_numbers(), **load.finish(),
        }, results)
        check("outage.every-owner-lapsed", lapsed_at_restore == len(chosen))
        check("outage.recovered", recovered)
        summary = {
            "supported_owners_fast_access": supported["fast"],
            "supported_owners_slow_access": supported["slow"],
            "outage_recovery_s": recovery["elapsed_s"],
        }
        print("SUMMARY " + json.dumps(summary, separators=(",", ":")), flush=True)
    finally:
        write_summary(results, summary)
        if supervisor is not None and supervisor.is_alive():
            os.kill(supervisor.pid, signal.SIGINT)
            supervisor.join(timeout=15)
        for process in [supervisor, access_server, *processes]:
            if process is not None and process.is_alive():
                process.kill()
                process.join()


def write_summary(results, summary):
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not path:
        return
    keys = ["phase", "attempt", "owners", "access_delay_s", "renewed_within_window", "confirmed", "late_renewals",
            "uncovered_at_end", "overdue_max", "oldest_overdue_max_s", "busy_provider_mean", "access_peak_concurrency",
            "api_calls", "api_p95_ms"]
    lines = ["## Hosted calendar renewal load", "", "| " + " | ".join(keys) + " |",
             "|" + "---|" * len(keys)]
    for row in results:
        lines.append("| " + " | ".join(str(row.get(key, "")) for key in keys) + " |")
    if summary is None:
        lines += ["", "No supported count: the run failed (see FAIL in the log)."]
    else:
        lines += ["", "```json", json.dumps(summary, indent=2), "```"]
    lines.append("")
    with open(path, "a") as stream:
        stream.write("\n".join(lines))


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--certs", required=True, type=Path, help="directory written by setup-host.sh")
    parser.add_argument("--owners", type=int, default=300, help="owners with an active share")
    parser.add_argument("--background", type=int, default=40,
                        help="owners without a share whose provider jobs and API calls create contention")
    parser.add_argument("--api-processes", type=int, default=2)
    parser.add_argument("--api-interval", type=float, default=0.25, help="seconds between calls per process")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as work:
        try:
            run(args, Path(work), args.certs.resolve())
        except Failure as failure:
            print(f"FAIL {failure}", flush=True)
            sys.exit(1)


if __name__ == "__main__":
    main()
