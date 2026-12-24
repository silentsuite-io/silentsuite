"""Runs the connected-calendar provider client, as shipped, against real CalDAV servers.

servers.sh starts them on the CI runner. Only the two test names resolve to loopback here,
because the client refuses non-public addresses; all other checks stay as shipped.
"""

import base64
import http.client
import ssl
import sys
import time
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from etebase_server.hosted_caldav import provider, transport  # noqa: E402

resolve = transport._resolve
transport._resolve = lambda host: "127.0.0.2" if host.endswith(".interop.test") else resolve(host)

SERVERS = {
    "radicale": ("/", "test-only-password"),
    "nextcloud": ("/remote.php/dav/", "test-only-Password-1"),
}


def event(uid, title, start, extra=""):
    return (
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Other App//EN\r\n"
        "BEGIN:VTIMEZONE\r\nTZID:Europe/Berlin\r\n"
        "BEGIN:STANDARD\r\nDTSTART:19701025T030000\r\nRRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU\r\n"
        "TZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nTZNAME:CET\r\nEND:STANDARD\r\n"
        "BEGIN:DAYLIGHT\r\nDTSTART:19700329T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU\r\n"
        "TZOFFSETFROM:+0100\r\nTZOFFSETTO:+0200\r\nTZNAME:CEST\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n"
        f"BEGIN:VEVENT\r\nUID:{uid}\r\nDTSTAMP:20270101T080000Z\r\nDTSTART;TZID=Europe/Berlin:{start}T100000\r\n"
        f"DTEND;TZID=Europe/Berlin:{start}T110000\r\nSUMMARY:{title}\r\n{extra}END:VEVENT\r\nEND:VCALENDAR\r\n"
    )


class Other:
    """Another CalDAV app that uses the same calendar."""

    def __init__(self, host, password):
        self.host, self.auth = host, "Basic " + base64.b64encode(f"qa:{password}".encode()).decode()

    def send(self, method, path, body=None, headers=None):
        context = ssl.create_default_context()
        connection = http.client.HTTPSConnection("127.0.0.2", 443, context=context, timeout=60)
        raw = __import__("socket").create_connection(("127.0.0.2", 443), 60)
        connection.sock = context.wrap_socket(raw, server_hostname=self.host)
        connection.request(method, path, body=body, headers={
            "Host": self.host, "Authorization": self.auth, "Content-Type": "text/calendar; charset=utf-8", **(headers or {})})
        response = connection.getresponse()
        data = response.read()
        connection.close()
        return response.status, data


def poll(profile, previous):
    stage = None
    for _ in range(200):
        stage = provider.snapshot(profile, previous, stage)
        if stage["done"]:
            profile["token"] = stage["token"]
            return stage["resources"]
    raise AssertionError("poll did not finish")


def find(items, title):
    return next((item for item in items if "SUMMARY:" + title in item["ics"]), None)


def write(profile, proposal, base=None):
    """As the worker does it: one send, then one read-back. "unknown" would be raised here."""
    began = time.monotonic()
    intent = provider.prepare(profile, proposal, base)
    provider.dispatch(profile, intent)
    result = provider.reconcile(profile, intent)
    print(f"  {proposal['action']} took {time.monotonic() - began:.2f} s")
    return result


def check(name, condition, detail=""):
    print(("  ok    " if condition else "  FAIL  ") + name + (f"  {detail}" if detail else ""), flush=True)
    if not condition:
        FAILED.append(name)


FAILED = []


def run(name, path, password):
    host = name + ".interop.test"
    other = Other(host, password)
    if name == "radicale":
        body = ('<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop>'
                "<D:displayname>Personal</D:displayname><C:supported-calendar-component-set>"
                '<C:comp name="VEVENT"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>')
        print("  mkcalendar", other.send("MKCALENDAR", "/qa/personal/", body, {"Content-Type": "application/xml"})[0])
    credentials = {"endpoint": f"https://{host}{path}", "username": "qa", "appPassword": password, "consent": True}
    choices = provider.discover(credentials)
    print("  found", [(c["label"], c["rights"]) for c in choices])
    candidate = next((c for c in choices if "personal" in c["collection"]), None)
    check("finds the calendar with all rights",
          candidate is not None and set(candidate["rights"]) == {"read", "create", "update", "delete"})
    profile = {"input": credentials, "candidate": candidate, "consent": "write", "token": None}
    collection = "/" + candidate["collection"].split("/", 3)[3]
    start = poll(profile, [])
    own = {item["href"] for item in start}  # Nextcloud may create a sample event in a new account.
    print("  already there", [line for item in start for line in item["ics"].splitlines() if line.startswith(("SUMMARY", "UID"))])
    profile["token"] = None

    def added(items):
        return sum(item["href"] not in own for item in items)

    print("  other app adds", other.send("PUT", collection + "o1.ics", event("o1@x", "Planning", "20270104", "BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:x\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n"))[0],
          other.send("PUT", collection + "o2.ics", event("o2@x", "Series", "20270105", "RRULE:FREQ=WEEKLY;COUNT=4\r\n"))[0])
    items = poll(profile, [])
    check("first sync shows both events", added(items) == 2 and find(items, "Planning") and find(items, "Series"),
          str([i["rights"] for i in items]))
    print("  other app adds", other.send("PUT", collection + "o3.ics", event("o3@x", "Added later", "20270106"))[0])
    items = poll(profile, items)
    check("next sync shows a new event", find(items, "Added later") is not None, "sync token" if profile["token"] else "full listing")

    made = write(profile, {"action": "create", "fields": {
        "SUMMARY": "Written, here; ümlaut", "DESCRIPTION": "Line 1\nLine 2", "LOCATION": "Room",
        "DTSTART": {"form": "utc", "value": "20270107T090000Z"}, "DTEND": {"form": "utc", "value": "20270107T100000Z"}}})
    check("create is confirmed", made is not None and "update" in made["rights"], str(made and made["rights"]))
    whole = write(profile, {"action": "create", "fields": {
        "SUMMARY": "All day", "DTSTART": {"form": "date", "value": "20270108"}, "DTEND": {"form": "date", "value": "20270109"}}})
    check("all-day create is confirmed", whole is not None)
    items = poll(profile, items)
    check("created events come back in the next sync", added(items) == 5)

    base = find(items, "Planning")
    changed = write(profile, {"action": "update", "componentKey": {"uid": "o1@x", "recurrenceId": None}, "changes": [
        {"field": "SUMMARY", "before": "Planning", "after": "Planning moved"}, {"field": "LOCATION", "before": None, "after": "Studio"}]}, base)
    check("editing another app's event is confirmed", changed is not None and "SUMMARY:Planning moved" in changed["ics"])
    check("the edit keeps time zone and reminder", "TZID=Europe/Berlin" in changed["ics"] and "VALARM" in changed["ics"])
    try:
        write(profile, {"action": "update", "componentKey": {"uid": "o1@x", "recurrenceId": None},
                        "changes": [{"field": "SUMMARY", "before": "Planning", "after": "Overwrite"}]}, base)
        check("an edit of an old version is refused", False)
    except provider.ProviderError as error:
        check("an edit of an old version is refused", error.code == "conflict", error.code)
    items = poll(profile, items)
    gone = write(profile, {"action": "delete", "scope": "series"}, find(items, "Series"))
    check("deleting a series is confirmed", gone is None)
    print("  other app deletes", other.send("DELETE", collection + "o3.ics")[0])
    items = poll(profile, items)
    check("both deletions reach the next sync", added(items) == 3 and not find(items, "Series") and not find(items, "Added later"))

    invited = event("o4@x", "Meeting", "20270111", "ORGANIZER:mailto:boss@example.com\r\nATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:qa@example.com\r\n")
    print("  other app adds a meeting", other.send("PUT", collection + "o4.ics", invited)[0])
    items = poll(profile, items)
    meeting = find(items, "Meeting")
    check("a meeting with guests is shown but not editable", meeting is not None and meeting["rights"] == ["read"], str(meeting and meeting["rights"]))
    try:
        provider.discover({**credentials, "appPassword": "wrong"})
        check("a wrong password is reported", False)
    except provider.ProviderError as error:
        check("a wrong password is reported", error.code == "unauthorized", error.code)


for server, (path, password) in SERVERS.items():
    print(server, flush=True)
    try:
        run(server, path, password)
    except Exception:
        FAILED.append(server + " stopped")
        traceback.print_exc()
print("failed:", FAILED or "none")
sys.exit(1 if FAILED else 0)
