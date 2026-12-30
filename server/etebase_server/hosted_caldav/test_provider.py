"""Synthetic DAV exchanges through the worker's public provider interface."""

from email.message import Message

import pytest

from . import provider as p

ORIGIN = "https://dav.example.org"
URL = ORIGIN + "/cal/"
MEMBER = URL + "item.ics"
CREDENTIALS = {"endpoint": URL, "username": "u", "appPassword": "pw", "consent": True}
ACL = "<current-user-privilege-set><privilege><read/></privilege><privilege><write/></privilege></current-user-privilege-set>"
PRINCIPAL = "<current-user-principal><href>/u/</href></current-user-principal>"
CAL = (
    "<resourcetype><collection/><c:calendar/></resourcetype><displayname>Work</displayname>"
    '<c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>'
    + PRINCIPAL + ACL
)
SYNC = "<supported-report-set><supported-report><report><sync-collection/></report></supported-report></supported-report-set>"
PROPS = '<resourcetype/><getetag>"one"</getetag>' + ACL
ICS = (
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:Test\r\nBEGIN:VEVENT\r\nUID:item\r\n"
    "DTSTAMP:20261010T000000Z\r\nDTSTART:20261215T120000Z\r\nSUMMARY:Lunch\r\n"
    "CATEGORIES:Keep\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
)
BASE = {"href": MEMBER, "etag": '"one"', "ics": ICS, "rights": ["read", "update", "delete"]}
UPDATE = {"action": "update", "componentKey": {"uid": "item", "recurrenceId": None},
          "changes": [{"field": "SUMMARY", "before": "Lunch", "after": "Dinner"}]}
DELETE = {"action": "delete", "scope": "series"}
CREATE = {"action": "create", "fields": {
    "SUMMARY": "Lunch\nATTENDEE:literal", "DTSTART": {"form": "date", "value": "20261215"},
    "DTEND": {"form": "date", "value": "20261216"},
}}


def row(href, props):
    return (f"<response><href>{href}</href><propstat><prop>{props}</prop>"
            "<status>HTTP/1.1 200 OK</status></propstat></response>")


def reply(status, body="", **fields):
    headers = Message()
    headers["Content-Type"] = "text/calendar" if status == 200 else "application/xml"
    for name, value in fields.items():
        headers[name] = value
    return status, headers, body.encode()


def multi(*rows):
    return reply(207, '<multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
                 + "".join(rows) + "</multistatus>")


@pytest.fixture
def wire(monkeypatch):
    class Wire:
        cal = CAL
        props = PROPS
        body = ICS
        headers = {"ETag": '"one"'}
        listing = multi(row(URL, CAL), row(MEMBER, PROPS))
        status = 204
        writes = []
        reports = []
        requests = []

        def request(self, method, url, *, headers=None, body=None, discovery=False):
            self.requests.append((method, url, headers, body))
            if method == "REPORT":
                return self.reports.pop(0)
            if method == "PROPFIND":
                if url == URL:
                    return self.listing if headers["Depth"] == "1" else multi(row(URL, self.cal))
                assert url.startswith(URL)
                return multi(row(url, self.props)) if self.props else reply(404)
            if method == "GET":
                return reply(200, self.body, **self.headers) if self.body else reply(404)
            self.writes.append((method, url, headers, body))
            return reply(self.status)

    wire = Wire()
    monkeypatch.setattr(p.Transport, "request", wire.request)
    wire.profile = {"input": CREDENTIALS, "candidate": p.discover(CREDENTIALS)[0], "consent": "write"}
    wire.requests.clear()
    return wire


def test_missing_service_address(monkeypatch):
    monkeypatch.setattr(p.Transport, "request", lambda *args, **kwargs: reply(404))
    with pytest.raises(p.ProviderError, match="not_found"):
        p.discover(CREDENTIALS)


def test_principal_home_discovery(monkeypatch):
    responses = iter([
        multi(row("/", PRINCIPAL)),
        multi(row("/u/", "<c:calendar-home-set><href>/home/</href></c:calendar-home-set>")),
        multi(row("/home/", "<resourcetype><collection/></resourcetype>"), row("/home/calendar/", CAL)),
    ])
    monkeypatch.setattr(p.Transport, "request", lambda *a, **kw: next(responses))
    choice, = p.discover(dict(CREDENTIALS, endpoint=ORIGIN))
    assert choice["collection"] == ORIGIN + "/home/calendar/"
    assert choice["principal"] == ORIGIN + "/u/" and choice["label"] == "Work"
    assert choice["rights"] == ["read", "create", "update", "delete"]


@pytest.mark.parametrize("body", [
    "<multistatus", '<!DOCTYPE a [<!ENTITY x "x">]><a>&x;</a>', "<a>" * 25 + "</a>" * 25,
    '<multistatus xmlns="DAV:"><error/></multistatus>',
])
def test_bad_xml(wire, body):
    wire.listing = reply(207, body)
    with pytest.raises(p.ProviderError):
        p.snapshot(wire.profile, [BASE])


@pytest.mark.parametrize("href", ["/other/item.ics", "/cal/sub/item.ics", "https://else.example.org/cal/e", MEMBER])
def test_alias_duplicate_or_outside_collection(wire, href):
    wire.listing = multi(row(URL, CAL), row(MEMBER, PROPS), row(href, PROPS))
    with pytest.raises(p.ProviderError):
        p.snapshot(wire.profile, [])


def test_paged_sync_and_invalid_token_fallback(wire):
    wire.cal += SYNC
    wire.profile["token"] = "old"
    wire.reports = [
        multi(row(MEMBER, PROPS), "<response><href>/cal/</href><status>HTTP/1.1 507 Limit</status></response>",
              "<sync-token>middle</sync-token>"),
        multi("<sync-token>new</sync-token>"),
    ]
    first = p.snapshot(wire.profile, [])
    assert not first["done"]
    second = p.snapshot(wire.profile, [], first)
    assert not second["done"]
    final = p.snapshot(wire.profile, [], second)
    assert final["done"] and final["resources"] == [BASE] and final["token"] == "new"
    wire.reports = [reply(403, '<error xmlns="DAV:"><valid-sync-token/></error>')]
    result = p.snapshot(wire.profile, [BASE])
    assert result["done"] and result["token"] is None and result["resources"] == [BASE]


def test_disappearance_requires_confirmation(wire):
    wire.listing = multi(row(URL, CAL))
    stage = p.snapshot(wire.profile, [BASE])
    with pytest.raises(p.ProviderError, match="uncertain"):
        p.snapshot(wire.profile, [BASE], stage)
    wire.body = wire.props = None
    stage = p.snapshot(wire.profile, [BASE])
    assert p.snapshot(wire.profile, [BASE], stage)["resources"] == []


@pytest.mark.parametrize("headers", [{}, {"ETag": 'W/"one"'}, {"ETag": '"one"', "Schedule-Tag": '"s"'}])
def test_read_only(wire, headers):
    wire.headers = headers
    stage = p.snapshot(wire.profile, [])
    resource, = p.snapshot(wire.profile, [], stage)["resources"]
    assert resource["rights"] == ["read"]
    with pytest.raises(p.ProviderError):
        p.prepare(wire.profile, DELETE, resource)
    assert not wire.writes


@pytest.mark.parametrize("marker", [
    "AtTeN\r\n DEE:mailto:example@example.org", "ORGANIZER;CN=User:mailto:u@example.org",
    "METHOD:REQUEST", "COMMENT;SCHEDULE-AGENT=SERVER:test", "COMMENT;RSVP=TRUE:test",
    "X-SEND-INVITATIONS:TRUE",
])
def test_scheduling_in_exception_blocks_update_and_delete(wire, marker):
    exception = ("BEGIN:VEVENT\r\nUID:item\r\nDTSTAMP:20261010T000000Z\r\n"
                 "RECURRENCE-ID:20261216T120000Z\r\nDTSTART:20261216T120000Z\r\n"
                 + marker + "\r\nEND:VEVENT\r\n")
    wire.body = ICS.replace("END:VCALENDAR", exception + "END:VCALENDAR")
    for proposal in (UPDATE, DELETE):
        with pytest.raises(p.ProviderError, match="denied"):
            p.prepare(wire.profile, proposal, dict(BASE, ics=wire.body))
    assert not wire.writes


def test_final_body_and_current_rights_revalidated(wire):
    intent = p.prepare(wire.profile, UPDATE, BASE)
    with pytest.raises(p.ProviderError, match="unsupported"):
        p.dispatch(wire.profile, dict(intent, ics=ICS.replace("SUMMARY", "ATTENDEE")))
    wire.props = PROPS.replace("<privilege><write/></privilege>", "")
    with pytest.raises(p.ProviderError, match="denied"):
        p.dispatch(wire.profile, intent)
    wire.props = PROPS
    wire.body = ICS.replace("Lunch", "Breakfast")
    with pytest.raises(p.ProviderError, match="conflict"):
        p.dispatch(wire.profile, intent)
    for cal in (CAL.replace("/u/", "/another/"), CAL.replace("<read/>", "<write-content/>")):
        wire.cal = cal
        with pytest.raises(p.ProviderError, match="revoked"):
            p.dispatch(wire.profile, intent)
    assert not wire.writes


def test_create_conditional_escaped(wire):
    intent = p.prepare(wire.profile, CREATE)
    p.dispatch(wire.profile, intent)
    method, url, headers, body = wire.writes.pop()
    assert method == "PUT" and headers["If-None-Match"] == "*"
    assert ("UID:" + url[len(URL):-4] + "\r\n").encode() in body
    assert b"DTSTART;VALUE=DATE:20261215" in body and b"\r\nATTENDEE:" not in body


def test_update_and_readback(wire):
    intent = p.prepare(wire.profile, UPDATE, BASE)
    p.dispatch(wire.profile, intent)
    method, url, headers, body = wire.writes[0]
    assert (method, url, headers["If-Match"]) == ("PUT", MEMBER, '"one"')
    assert body == ICS.replace("Lunch", "Dinner").encode()
    with pytest.raises(p.ProviderError, match="unknown"):
        p.reconcile(wire.profile, intent)
    wire.body = body.decode()
    assert p.reconcile(wire.profile, intent)["ics"] == wire.body
    assert len(wire.writes) == 1


def test_unbind_on_calendar_allows_deleting_a_writable_member(wire):
    wire.cal = CAL.replace("<write/>", "<unbind/></privilege><privilege><write-content/>")
    wire.props = PROPS.replace("<write/>", "<write-content/>")
    wire.listing = multi(row(URL, wire.cal), row(MEMBER, wire.props))
    wire.profile["candidate"] = p.discover(CREDENTIALS)[0]
    stage = p.snapshot(wire.profile, [])
    resource, = p.snapshot(wire.profile, [], stage)["resources"]
    assert resource["rights"] == ["read", "update", "delete"]
    intent = p.prepare(wire.profile, DELETE, resource)
    p.dispatch(wire.profile, intent)
    assert wire.writes == [("DELETE", MEMBER, {"If-Match": '"one"'}, None)]


def test_member_write_content_does_not_grant_calendar_unbind(wire):
    wire.cal = CAL.replace("<write/>", "<write-content/>")
    wire.profile["candidate"] = p.discover(CREDENTIALS)[0]
    with pytest.raises(p.ProviderError, match="denied"):
        p.prepare(wire.profile, DELETE, BASE)
    assert not wire.writes


def test_delete_and_precondition_failure(wire):
    intent = p.prepare(wire.profile, DELETE, BASE)
    wire.status = 412
    with pytest.raises(p.ProviderError, match="conflict"):
        p.dispatch(wire.profile, intent)
    assert wire.writes == [("DELETE", MEMBER, {"If-Match": '"one"'}, None)]
    wire.body = wire.props = None
    assert p.reconcile(wire.profile, intent) is None
    assert len(wire.writes) == 1


def test_incremental_refresh_rechecks_acl_in_one_listing(wire):
    wire.cal += SYNC
    wire.profile["token"] = "old"
    wire.reports = [multi("<sync-token>new</sync-token>")]
    restricted = PROPS.replace("<privilege><write/></privilege>", "")
    wire.listing = multi(row(URL, CAL), row(MEMBER, restricted))
    result = p.snapshot(wire.profile, [BASE])
    assert result["done"] and result["token"] == "new"
    assert result["resources"] == [dict(BASE, rights=["read"])]
    assert [req[:2] for req in wire.requests] == [("PROPFIND", URL), ("REPORT", URL), ("PROPFIND", URL)]


def test_incremental_weak_validator_always_refetched(wire):
    wire.cal += SYNC
    wire.profile["token"] = "old"
    wire.reports = [multi("<sync-token>new</sync-token>")]
    old = dict(BASE, etag=None, rights=["read"])
    stage = p.snapshot(wire.profile, [old])
    wire.body = ICS.replace("Lunch", "Dinner")
    wire.headers = {"ETag": 'W/"one"'}
    assert p.snapshot(wire.profile, [], stage)["resources"] == [dict(old, ics=wire.body)]


def test_no_progress_or_explicitly_partial_report(wire):
    wire.cal += SYNC
    wire.profile["token"] = "old"
    wire.reports = [
        multi("<response><href>/cal/</href><status>HTTP/1.1 507 Limit</status></response>",
              "<sync-token>old</sync-token>"),
        multi(row(MEMBER, PROPS), "<error/>", "<sync-token>new</sync-token>"),
    ]
    for _ in range(2):
        with pytest.raises(p.ProviderError):
            p.snapshot(wire.profile, [BASE])


def test_read_consent_never_mutates(wire):
    wire.profile["consent"] = "read"
    for proposal in (CREATE, UPDATE, DELETE):
        with pytest.raises(p.ProviderError, match="denied"):
            p.prepare(wire.profile, proposal, None if proposal == CREATE else BASE)
    assert not wire.writes


@pytest.mark.parametrize("proposal", [UPDATE, DELETE, CREATE])
def test_expiry_only_releases_confirmed_unapplied_intent(wire, proposal):
    intent = p.prepare(wire.profile, proposal, None if proposal == CREATE else BASE)
    if proposal == CREATE:
        wire.props = wire.body = None
    with pytest.raises(p.ProviderError, match="unknown"):
        p.reconcile(wire.profile, intent)
    with pytest.raises(p.ProviderError, match="conflict"):
        p.reconcile(wire.profile, intent, expired=True)
    assert not wire.writes


def test_expiry_does_not_confirm_weak_or_inconsistent_evidence(wire):
    intent = p.prepare(wire.profile, DELETE, BASE)
    wire.headers = {"ETag": 'W/"one"'}
    with pytest.raises(p.ProviderError, match="unknown"):
        p.reconcile(wire.profile, intent, expired=True)
    wire.props = None
    with pytest.raises(p.ProviderError, match="uncertain"):
        p.reconcile(wire.profile, intent, expired=True)
    assert not wire.writes


@pytest.mark.parametrize("proposal", [UPDATE, CREATE])
def test_normalized_postcondition_returns_provider_representation(wire, proposal):
    intent = p.prepare(wire.profile, proposal, BASE if proposal == UPDATE else None)
    normalized = intent["ics"].replace("PRODID:", "PRODID:Server-").replace("SUMMARY:", "SUM\r\n MARY:")
    wire.body = normalized.replace("END:VEVENT", "LAST-MODIFIED:20261216T000000Z\r\nEND:VEVENT")
    wire.props = PROPS.replace('"one"', '"two"')
    wire.headers = {"ETag": '"two"'}
    result = p.reconcile(wire.profile, intent, expired=True)
    assert result["ics"] == wire.body and result["etag"] == '"two"'
    assert not wire.writes


@pytest.mark.parametrize("change", [
    ("UID:item", "UID:other"), ("Dinner", "Breakfast"),
    ("CATEGORIES:Keep", "CATEGORIES:Other"), ("END:VEVENT", "X-EXTRA:Added\r\nEND:VEVENT"),
    ("END:VEVENT", "ATTENDEE:mailto:u@example.org\r\nEND:VEVENT"),
])
def test_postcondition_rejects_identity_field_or_protected_changes(wire, change):
    intent = p.prepare(wire.profile, UPDATE, BASE)
    wire.body = intent["ics"].replace(*change)
    with pytest.raises(p.ProviderError, match="conflict"):
        p.reconcile(wire.profile, intent)


@pytest.mark.parametrize("sync", [False, True])
def test_listing_supplies_member_metadata_without_individual_propfind(wire, sync):
    if sync:
        wire.cal += SYNC
        wire.reports = [multi(row(MEMBER, PROPS), "<sync-token>new</sync-token>")]
    stage = p.snapshot(wire.profile, [])
    assert not stage["done"]
    assert all(name in wire.requests[1][3] for name in (
        b"current-user-privilege-set", b"getetag", b"resourcetype", b"schedule-tag",
    ))
    result = p.snapshot(wire.profile, [], stage)
    assert result["resources"] == [BASE]
    assert [req[0] for req in wire.requests if req[1] == MEMBER] == ["GET"]


def test_unchanged_large_listing_reuses_only_strong_matches(wire):
    previous = [dict(BASE, href=URL + f"{index}.ics") for index in range(100)]
    wire.listing = multi(row(URL, CAL), *(row(item["href"], PROPS) for item in previous))
    result = p.snapshot(wire.profile, previous)
    assert result["done"] and sorted(result["resources"], key=lambda item: item["href"]) == sorted(
        previous, key=lambda item: item["href"]
    )
    assert len(wire.requests) == 2


@pytest.mark.parametrize("etag", ["", '<getetag>W/"one"</getetag>'])
def test_listing_without_strong_etag_refetches_read_only(wire, etag):
    wire.listing = multi(row(URL, CAL), row(MEMBER, PROPS.replace('<getetag>"one"</getetag>', etag)))
    stage = p.snapshot(wire.profile, [BASE])
    assert not stage["done"]
    wire.body = ICS.replace("Lunch", "Dinner")
    result = p.snapshot(wire.profile, [], stage)
    assert result["resources"] == [dict(BASE, ics=wire.body, etag=None, rights=["read"])]


def test_member_read_loss_prevents_cache_reuse(wire):
    wire.listing = multi(row(URL, CAL), row(MEMBER, PROPS.replace("<read/>", "<write-content/>")))
    with pytest.raises(p.ProviderError, match="uncertain"):
        p.snapshot(wire.profile, [BASE])


def test_listing_validator_race_discards_checkpoint(wire):
    stage = p.snapshot(wire.profile, [])
    wire.headers = {"ETag": '"two"'}
    with pytest.raises(p.ProviderError, match="uncertain"):
        p.snapshot(wire.profile, [], stage)


def test_acl_listing_cannot_skip_a_reported_addition(wire):
    wire.cal += SYNC
    wire.profile["token"] = "old"
    wire.reports = [multi(row(URL + "new.ics", PROPS), "<sync-token>new</sync-token>")]
    with pytest.raises(p.ProviderError, match="uncertain"):
        p.snapshot(wire.profile, [BASE])


def test_transient_absence_probe_keeps_checkpoint(wire, monkeypatch):
    wire.listing = multi(row(URL, CAL))
    stage = p.snapshot(wire.profile, [BASE])
    original = wire.request

    def throttled(method, url, **kwargs):
        if url == MEMBER:
            raise p.ProviderError("transient", 90)
        return original(method, url, **kwargs)

    monkeypatch.setattr(p.Transport, "request", staticmethod(throttled))
    with pytest.raises(p.ProviderError, match="transient") as caught:
        p.snapshot(wire.profile, [], stage)
    assert caught.value.retry_after == 90 and stage["pending"] == [MEMBER]
    monkeypatch.setattr(p.Transport, "request", original)
    wire.body = wire.props = None
    assert p.snapshot(wire.profile, [], stage)["resources"] == []


def test_etag_only_report_uses_complete_listing_instead_of_guessing_access(wire):
    wire.cal += SYNC
    wire.profile["token"] = "old"
    wire.reports = [multi(row(MEMBER, '<getetag>"one"</getetag>'), "<sync-token>new</sync-token>")]
    restricted = PROPS.replace("<privilege><write/></privilege>", "")
    wire.listing = multi(row(URL, CAL), row(MEMBER, restricted))
    result = p.snapshot(wire.profile, [BASE])
    assert result["done"] and result["token"] is None
    assert result["resources"] == [dict(BASE, rights=["read"])]


@pytest.mark.parametrize("endpoint", ["/remote.php/dav", "/cloud/remote.php/dav", "/remote.php/dav/"])
def test_nextcloud_service_address(monkeypatch, endpoint):
    canonical = ORIGIN + endpoint.rstrip("/") + "/"
    calls = []

    def request(self, method, url, **kwargs):
        calls.append((method, url))
        return multi(row(url, CAL))

    monkeypatch.setattr(p.Transport, "request", request)
    choice, = p.discover(dict(CREDENTIALS, endpoint=ORIGIN + endpoint))
    assert calls == [("PROPFIND", canonical)]
    assert choice["collection"] == canonical


@pytest.mark.parametrize("root_status", [None, 404, 405])
@pytest.mark.parametrize("location", ["/remote.php/dav", ORIGIN + "/remote.php/dav/"])
def test_discovery_hint(monkeypatch, root_status, location):
    known = ORIGIN + "/.well-known/caldav"
    service = ORIGIN + "/remote.php/dav/"
    calls = []

    def request(self, method, url, *, discovery, headers, body):
        assert method == "PROPFIND" and headers["Depth"] == "0"
        calls.append((url, discovery))
        if url == ORIGIN + "/":
            return reply(root_status)
        if url == known:
            return reply(301, Location=location)
        return multi(row(service, CAL))

    monkeypatch.setattr(p.Transport, "request", request)
    choice, = p.discover(dict(CREDENTIALS, endpoint=ORIGIN if root_status else known))
    assert choice["collection"] == service
    assert calls == ([(ORIGIN + "/", True)] if root_status else []) + [(known, True), (service, False)]


@pytest.mark.parametrize("locations", [
    [], ["/cal/", "/cal/"], ["/.well-known/caldav"], ["https://other.example.org/cal/"],
    ["//dav.example.org/cal/"], ["http://dav.example.org/cal/"], [ORIGIN + ":8443/cal/"],
    ["/cal/../"], ["/cal/?query"], ["/cal/%2F"], ["cal/"],
])
def test_bad_discovery_hint_stops_before_second_request(monkeypatch, locations):
    calls = []

    def request(self, method, url, **kwargs):
        calls.append(url)
        result = reply(302)
        for location in locations:
            result[1]["Location"] = location
        return result

    monkeypatch.setattr(p.Transport, "request", request)
    known = ORIGIN + "/.well-known/caldav"
    with pytest.raises(p.ProviderError):
        p.discover(dict(CREDENTIALS, endpoint=known))
    assert calls == [known]


@pytest.mark.parametrize("status", [401, 403, 429, 503])
def test_root_denial_or_outage_never_probes_another_address(monkeypatch, status):
    calls = []

    def request(self, method, url, **kwargs):
        calls.append(url)
        return reply(status)

    monkeypatch.setattr(p.Transport, "request", request)
    with pytest.raises(p.ProviderError):
        p.discover(dict(CREDENTIALS, endpoint=ORIGIN))
    assert calls == [ORIGIN + "/"]


def test_new_oversized_member_does_not_block_ordinary_files(wire):
    wire.cal += SYNC
    wire.reports = [multi(row(MEMBER, PROPS), row(URL + "big.ics", PROPS), "<sync-token>new</sync-token>")]
    stage = p.snapshot(wire.profile, [])
    wire.body = "x" * (p.ICS_LIMIT + 1)
    stage = p.snapshot(wire.profile, [], stage)
    assert not stage["done"] and stage["token"] is None
    wire.body = ICS
    result = p.snapshot(wire.profile, [], stage)
    assert result["resources"] == [BASE] and result["token"] is None and not result["removed"]
    assert result["overflow"] == {
        "listed": 2, "oversized": 1, "excess": 0, "fileLabel": "big.ics", "blocked": False,
    }


def test_existing_oversized_member_blocks_instead_of_skipping(wire):
    wire.listing = multi(row(URL, CAL), row(MEMBER, PROPS), row(URL + "a.ics", PROPS))
    stage = p.snapshot(wire.profile, [dict(BASE, etag='"old"')])
    wire.body = "x" * (p.ICS_LIMIT + 1)
    with pytest.raises(p.EventTooLarge, match="uncertain") as caught:
        p.snapshot(wire.profile, [], stage)
    assert caught.value.overflow["blocked"] and caught.value.overflow["fileLabel"] == "item.ics"
    assert stage["pending"][-1] == MEMBER


def test_over_capacity_preserves_known_members_and_confirms_removal(wire):
    previous = [dict(BASE, href=URL + f"z{i}.ics") for i in range(2000)]
    rows = [row(item["href"], PROPS) for item in previous]
    wire.listing = multi(row(URL, CAL), *rows, row(MEMBER, PROPS))
    result = p.snapshot(wire.profile, previous)
    assert result["done"] and result["overflow"]["excess"] == 1
    assert result["overflow"]["fileLabel"] == "item.ics"
    assert {item["href"] for item in result["resources"]} == {item["href"] for item in previous}
    assert not result["removed"] and all(method != "GET" for method, *_ in wire.requests)

    wire.listing = multi(row(URL, CAL), *rows[1:], row(MEMBER, PROPS), row(URL + "other.ics", PROPS))
    stage = p.snapshot(wire.profile, previous)
    wire.props = wire.body = None
    stage = p.snapshot(wire.profile, [], stage)
    assert stage["removed"] == [previous[0]["href"]]
    wire.body = ICS
    result = p.snapshot(wire.profile, [], stage)
    assert result["overflow"]["excess"] == 1 and BASE in result["resources"]
    wire.listing = multi(row(URL, CAL), *rows[1:], row(MEMBER, PROPS))
    recovered = p.snapshot(wire.profile, result["resources"])
    assert recovered["done"] and "overflow" not in recovered and len(recovered["resources"]) == 2000


@pytest.mark.parametrize("leaf", ["a@b.ics", "a%20b.ics", "x" * 61 + ".ics", "private"])
def test_overflow_label_excludes_provider_paths_and_unsafe_names(leaf):
    assert p._file_label(URL + leaf) is None


ESCAPED = URL + "item%40day%2B1%3A00.ics"
LITERAL = URL + "item@day+1:00.ics"


@pytest.mark.parametrize("href", [ESCAPED, URL + "check%2bone.ics", URL + "%7bM%c3%bcll%7d.ics"])
@pytest.mark.parametrize("proposal,method", [(UPDATE, "PUT"), (DELETE, "DELETE")])
def test_escaped_member_keeps_wire_spelling_through_readback(wire, proposal, method, href):
    wire.listing = multi(row(URL, CAL), row(href[len(ORIGIN):], PROPS))
    stage = p.snapshot(wire.profile, [])
    item, = p.snapshot(wire.profile, [], stage)["resources"]
    assert item == dict(BASE, href=href)
    intent = p.prepare(wire.profile, proposal, item)
    p.dispatch(wire.profile, intent)
    write, = wire.writes
    assert write[:2] == (method, href) and write[2]["If-Match"] == BASE["etag"]
    wire.body = intent["ics"]
    if method == "DELETE":
        wire.props = None
        assert p.reconcile(wire.profile, intent) is None
    else:
        assert p.reconcile(wire.profile, intent)["href"] == href
    assert {req[1] for req in wire.requests} == {URL, href}


def test_nextcloud_member_spelling_survives_report_fallback(wire):
    href = URL + "check%2bone.ics"
    wire.cal += SYNC
    wire.reports = [multi(row(href, '<getetag>"one"</getetag>'), "<sync-token>new</sync-token>")]
    wire.listing = multi(row(URL, CAL), row(href, PROPS))
    stage = p.snapshot(wire.profile, [])
    assert p.snapshot(wire.profile, [], stage)["resources"] == [dict(BASE, href=href)]
    assert [(method, url) for method, url, *_ in wire.requests if method == "GET"] == [("GET", href)]


def test_escape_case_change_does_not_retarget_cached_member(wire):
    wire.listing = multi(row(URL, CAL), row(URL + "check%2bone.ics", PROPS))
    with pytest.raises(p.ProviderError, match="uncertain"):
        p.snapshot(wire.profile, [dict(BASE, href=URL + "check%2Bone.ics")])
    assert all(req[1] == URL for req in wire.requests)


@pytest.mark.parametrize("where", ["previous", "intent", "page", "fallback", "same"])
def test_member_alias_suspends_before_reuse_or_absence_probe(wire, where):
    previous = []
    stage = None
    wire.listing = multi(row(URL, CAL), row(ESCAPED, PROPS))
    if where == "previous":
        previous = [dict(BASE, href=LITERAL)]
    elif where == "intent":
        wire.profile["intentHrefs"] = [LITERAL]
    elif where == "same":
        wire.listing = multi(row(URL, CAL), row(ESCAPED, PROPS), row(LITERAL, PROPS))
    elif where == "page":
        wire.cal += SYNC
        wire.reports = [
            multi(row(LITERAL, PROPS), "<response><href>/cal/</href><status>HTTP/1.1 507 Limit</status></response>",
                  "<sync-token>middle</sync-token>"),
            multi(row(ESCAPED, PROPS), "<sync-token>next</sync-token>"),
        ]
        stage = p.snapshot(wire.profile, [])
    else:
        wire.cal += SYNC
        wire.reports = [multi(row(MEMBER, '<getetag>"one"</getetag>'), row(LITERAL, PROPS),
                              "<sync-token>new</sync-token>")]
    with pytest.raises(p.ProviderError, match="uncertain"):
        p.snapshot(wire.profile, previous, stage)
    assert all(req[1] == URL for req in wire.requests)


def test_member_alias_in_propfind_blocks_dispatch_and_readback(wire, monkeypatch):
    intent = p.prepare(wire.profile, UPDATE, dict(BASE, href=ESCAPED))

    def renamed(method, url, **kwargs):
        if url == ESCAPED and method == "PROPFIND":
            return multi(row(LITERAL, PROPS))
        return wire.request(method, url, **kwargs)

    monkeypatch.setattr(p.Transport, "request", staticmethod(renamed))
    for operation in (p.dispatch, p.reconcile):
        with pytest.raises(p.ProviderError, match="uncertain"):
            operation(wire.profile, intent)
    assert not wire.writes


def test_intent_cannot_retarget_an_edit_to_alias(wire):
    intent = p.prepare(wire.profile, DELETE, dict(BASE, href=ESCAPED))
    for operation in (p.dispatch, p.reconcile):
        with pytest.raises(p.ProviderError, match="uncertain"):
            operation(wire.profile, dict(intent, href=LITERAL))
    assert not wire.writes and all(req[1] != LITERAL for req in wire.requests)
