"""One disposable provider for the opt-in loopback adapter test only."""

from datetime import timedelta
from uuid import UUID

from django.utils import timezone

from etebase_server.hosted_caldav import config, control, keys, provider, worker
from etebase_server.hosted_caldav.models import DeploymentGate, Job
from etebase_server.hosted_caldav.test_provider import CAL, PROPS, multi, reply, row

from . import dav, dav_v2_store, service

DESTINATION = "https://provider.invalid/work/"
OTHER = "https://provider.invalid/other/"
EDITABLE = DESTINATION + "private.ics"
MEETING = OTHER + "meeting.ics"


class SyntheticProvider:
    def __init__(self):
        self.day = (timezone.now() + timedelta(days=2)).date()
        date = self.day.strftime("%Y%m%d")

        def event(hour, title, extra):
            return "\r\n".join((
                "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:Private Provider", "BEGIN:VEVENT",
                f"UID:private-provider-{hour}", f"DTSTAMP:{date}T000000Z",
                f"DTSTART:{date}T{hour}0000Z", f"DTEND:{date}T{hour + 1}0000Z",
                f"SUMMARY:{title}", extra, "END:VEVENT", "END:VCALENDAR", "",
            ))

        self.initial = {
            EDITABLE: event(13, "Office", "URL:https://provider.invalid/private"),
            MEETING: event(15, "Meeting", "ORGANIZER:mailto:a@fixture.invalid\r\nATTENDEE:mailto:b@fixture.invalid"),
        }
        self.events = self.initial.copy()
        self.etags = dict.fromkeys(self.events, '"one"')
        self.writes = []
        self.posts = self.notifications = 0

    def request(self, method, url, *, headers, body):
        def member(path):
            return row(path, PROPS.replace('"one"', self.etags[path]))

        if method == "PROPFIND":
            if url in (DESTINATION, OTHER):
                listing = [row(url, CAL.replace("Work", "Other" if url == OTHER else "Work"))]
                if headers["Depth"] == "1":
                    listing.extend(member(path) for path in self.events if path.startswith(url))
                return multi(*listing)
            return multi(member(url)) if url in self.events else reply(404)
        if method == "GET":
            return reply(200, self.events[url], ETag=self.etags[url]) if url in self.events else reply(404)
        if method == "POST":
            self.posts += 1
            return reply(405)
        assert method in ("PUT", "DELETE")
        previous = self.events.get(url, "")
        submitted = body.decode() if body else ""
        if any(marker in (previous + submitted).upper() for marker in ("ATTENDEE", "ORGANIZER", "METHOD:")):
            self.notifications += 1
        self.writes.append((method, url, submitted))
        if previous:
            assert headers.get("If-Match") == self.etags[url]
        else:
            assert method == "PUT" and headers.get("If-None-Match") == "*"
        if method == "DELETE":
            del self.events[url], self.etags[url]
            return reply(204)
        self.events[url] = submitted
        self.etags[url] = f'"revision-{len(self.writes)}"'
        return reply(204 if previous else 201)

    def verify(self):
        assert self.posts == self.notifications == 0
        assert self.events[MEETING] == self.initial[MEETING]
        assert self.events[EDITABLE] == self.initial[EDITABLE].replace("SUMMARY:Office", "SUMMARY:Revised")
        assert len(self.writes) == 5
        edit, create, update, delete, last = self.writes
        assert edit[:2] == ("PUT", EDITABLE)
        assert delete == ("DELETE", create[1], "") and update[1] == create[1] != last[1]
        for (method, url, text), hour in ((create, 11), (update, 12), (last, 14)):
            assert method == "PUT" and url.startswith(DESTINATION)
            uid = url.removeprefix(DESTINATION).removesuffix(".ics")
            assert str(UUID(uid)) == uid
            lines = text.split("\r\n")
            assert lines[5].startswith("DTSTAMP:")
            date = self.day.strftime("%Y%m%d")
            assert lines == [
                "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//SilentSuite//Calendar//EN",
                "BEGIN:VEVENT", "UID:" + uid, lines[5],
                f"DTSTART:{date}T{hour}0000Z", f"DTEND:{date}T{hour}3000Z",
                "SUMMARY:Booking", "END:VEVENT", "END:VCALENDAR", "",
            ]
        assert "ATTENDEE:" in self.events[last[1]]


def install_provider(settings, monkeypatch, origin):
    # The offline image uses disposable SQLite and an in-memory keyring.
    # Substitute deployment prerequisites, keeping owner and database gate checks.
    settings.ETEBASE_OUTBOUND_CALDAV_GRANTS_V2_ENABLED = True
    settings.ETEBASE_HOSTED_CALDAV_SAFE_INGRESS = True
    settings.ETEBASE_HOSTED_CALDAV_ORIGIN = settings.ETEBASE_HOSTED_CALDAV_WEB_ORIGIN = origin
    settings.ETEBASE_HOSTED_CALDAV_DEPLOYMENT = "synthetic-loopback"
    monkeypatch.setattr(config, "configured", lambda: True)
    monkeypatch.setattr(keys, "load_keyring", lambda: keys.Keyring(1, {1: bytes(32)}))
    DeploymentGate.objects.update_or_create(pk=1, defaults={"enabled": True, "heartbeat": timezone.now()})
    wire = SyntheticProvider()

    def request(client, method, url, *, headers=None, body=None, discovery=False):
        client.guard()
        return wire.request(method, url, headers=headers, body=body)

    monkeypatch.setattr(provider.Transport, "request", request)

    # Advance due jobs between requests, without a second SQLite writer.
    # This includes the complete poll after each operation's read-back.
    @service.clean_database
    def advance():
        for _ in range(12):
            now = timezone.now()
            if not Job.objects.filter(due_at__lte=now, lease_id=None).update(due_at=now - timedelta(seconds=1)):
                return
            ticket = worker.claim()
            assert ticket
            worker.process(ticket)
        raise AssertionError("Synthetic provider did not settle")

    dispatch = control.dispatch

    def provision(action, *args, **kwargs):
        response = dispatch(action, *args, **kwargs)
        if action in ("discover", "connect"):
            advance()
        return response

    stage, result = dav_v2_store.stage, dav_v2_store.result
    delayed = set()

    def submit(grant, collection, href, method, *args, **kwargs):
        outcome = stage(grant, collection, href, method, *args, **kwargs)
        if outcome["status"] == 102:
            if collection == "events-1":
                # Hold the full edit until the HTTP waiter has timed out.
                delayed.add(outcome["intentId"])
            else:
                if method == "DELETE" and any(write[0] == "DELETE" for write in wire.writes):
                    # Another client invited a participant after admission.
                    path = wire.writes[-1][1]
                    wire.events[path] = wire.events[path].replace(
                        "END:VEVENT", "ATTENDEE:mailto:new@fixture.invalid\r\nEND:VEVENT",
                    )
                    wire.etags[path] = '"participant-added"'
                advance()
        return outcome

    def wait(grant, receipt, expire=False):
        response = result(grant, receipt, expire=expire)
        if expire and receipt in delayed:
            delayed.remove(receipt)
            advance()
        return response

    monkeypatch.setattr(control, "dispatch", provision)
    monkeypatch.setattr(dav_v2_store, "stage", submit)
    monkeypatch.setattr(dav_v2_store, "result", wait)
    monkeypatch.setattr(dav, "WAIT_SECONDS", 2)
    return wire
