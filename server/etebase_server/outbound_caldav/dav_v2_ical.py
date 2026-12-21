"""The DAV recipient and the hosted provider have distinct object identities."""

import re
from dataclasses import replace
from datetime import datetime, timedelta, timezone

from etebase_server.hosted_caldav import provider
from etebase_server.hosted_caldav.parsing import external_ical as ical

from . import config
from .dav_ical import validate_calendar
from .service import ShareError, digest


def require(condition):
    if not condition:
        raise ShareError(403, "unsupported_calendar")


# The UTC fixture from the pinned Cal.diy adapter and ics 2.37.0. Validate
# physical components after unfolding, including the injected timezone and
# schedule parameters. None of these recipient lines become provider input.
_CALDIY = re.compile(
    r"BEGIN:VCALENDAR\nVERSION:2\.0\nCALSCALE:GREGORIAN\nPRODID:adamgibbons/ics\n"
    r"X-PUBLISHED-TTL:PT1H\nBEGIN:VTIMEZONE\nTZID:UTC\nBEGIN:STANDARD\n"
    r"TZOFFSETFROM:\+0000\nTZOFFSETTO:\+0000\nTZNAME:UTC\nDTSTART:19700101T000000\n"
    r"END:STANDARD\nEND:VTIMEZONE\nBEGIN:VEVENT\n"
    r"UID:(?P<uid>[A-Za-z0-9._~-]{1,124})\nSUMMARY:[^\n]+\nDTSTAMP:(?P<stamp>[0-9]{8}T[0-9]{6}Z)\n"
    r"DTSTART;TZID=UTC:(?P<start>[0-9]{8}T[0-9]{6})\n"
    r"(?:DESCRIPTION:[^\n]+\n)?(?:LOCATION:[^\n]+\n)?"
    r"ORGANIZER;CN=[^:;,\n]+;SCHEDULE-AGENT=CLIENT:mailto:[^\s@:;,]+@[^\s@:;,]+\n"
    r"ATTENDEE;RSVP=FALSE;PARTSTAT=NEEDS-ACTION;CN=[^:;,\n]+;SCHEDULE-AGENT=CLIENT:"
    r"mailto:[^\s@:;,]+@[^\s@:;,]+\nDURATION:PT(?P<minutes>[1-9][0-9]{0,3})M\nEND:VEVENT\nEND:VCALENDAR"
)
_FMT = "%Y%m%dT%H%M%S"


def booking_fields(text, href, interval):
    body = text.encode()
    require(len(body) <= config.MAX_OBJECT)
    lines = []
    for span in ical._logical_lines(body):
        ical._read_line(*span)
        lines.append(span[3].decode())
    match = _CALDIY.fullmatch("\n".join(lines))
    require(match and href == match["uid"] + ".ics")
    datetime.strptime(match["stamp"], _FMT + "Z")
    start = datetime.strptime(match["start"], _FMT).replace(tzinfo=timezone.utc)
    end = start + timedelta(minutes=int(match["minutes"]))
    require((start, end) == interval)
    return {
        "SUMMARY": "Booking",
        "DTSTART": {"form": "utc", "value": start.strftime(_FMT + "Z")},
        "DTEND": {"form": "utc", "value": end.strftime(_FMT + "Z")},
    }


def _wire(value):
    if not isinstance(value, ical.TemporalValue):
        return value
    data = {"form": value.form, "value": value.value}
    if value.tzid:
        data["tzid"] = value.tzid
    return data


def plain_fields(body, *, booking=False):
    require(provider._ordinary(body))
    calendar = ical._parse(body)
    events = ical._events(calendar)
    require(set(calendar.properties) == {"VERSION", "PRODID"} and len(calendar.children) == len(events) == 1)
    event = next(iter(events.values()))
    required = {"UID", "DTSTAMP", "DTSTART", "DTEND", "SUMMARY"}
    require(not event.children and required <= event.properties.keys())
    require(not event.properties.keys() - required - (set() if booking else {"DESCRIPTION", "LOCATION"}))
    for component in (calendar, event):
        for name in component.properties:
            line = ical._single(component, name)
            require(not line.params or (
                not booking and name in ("DTSTART", "DTEND") and line.params == {"VALUE": ("DATE",)}
            ))
    fields = {name: _wire(ical._value(ical._single(event, name)))
              for name in event.properties if name not in ("UID", "DTSTAMP")}
    if booking:
        require(fields["SUMMARY"] == "Booking" and fields["DTSTART"]["form"] == fields["DTEND"]["form"] == "utc")
        require(ical._single(calendar, "PRODID").value == "-//SilentSuite//Calendar//EN")
    return fields


_EVENT = {
    "UID", "DTSTAMP", "DTSTART", "DTEND", "DURATION", "SUMMARY", "DESCRIPTION", "LOCATION",
    "RRULE", "RDATE", "EXDATE", "RECURRENCE-ID", "TRANSP", "STATUS", "CLASS",
}
_ZONE = {"TZID", "DTSTART", "TZOFFSETFROM", "TZOFFSETTO", "RRULE", "RDATE", "TZNAME"}
_SENSITIVE = re.compile(r"(?:[a-z][a-z0-9+.-]*://|mailto:|[^\s]+@[^\s]+)", re.I)


def safe_uid(value):
    return re.fullmatch(r"[a-zA-Z0-9._~@-]{1,255}", value)


def project(grant_id, resource, original, identity=None):
    """Project supported fields only. An unsupported time domain fails the entire read."""
    prefix = (str(grant_id), str(resource.pk))
    href = identity["href"] if identity else digest("href", *prefix) + ".ics"
    uid = identity["uid"] if identity else digest("uid", *prefix)
    require(safe_uid(uid))
    stack = []
    output = []
    provider_uids = set()
    for span in ical._logical_lines(original.encode()):
        line = ical._read_line(*span)
        name = line.name
        if name == "BEGIN":
            parent = stack[-1] if stack else None
            component = line.value.upper()
            require(not line.params and component in (
                {"VCALENDAR"} if parent is None else ical._CHILDREN.get(parent, ())
            ))
            stack.append(component)
        require(stack)
        component = stack[-1]
        if name == "END":
            require(not line.params and component == line.value.upper())
            stack.pop()
        if component == "VALARM":
            continue
        if name in ("BEGIN", "END"):
            output.append(f"{name}:{component}\r\n".encode())
            if name == "BEGIN" and component == "VCALENDAR":
                output.append(b"VERSION:2.0\r\nPRODID:-//SilentSuite//Shared Calendar//EN\r\n")
            continue
        if component == "VCALENDAR":
            continue
        if name not in (_EVENT if component == "VEVENT" else _ZONE):
            require(name not in ("EXRULE", "RSCALE"))
            continue
        require(not line.params.keys() - {"VALUE", "TZID", "RANGE", "LANGUAGE"})
        require(not _SENSITIVE.search(line.header))
        if name == "UID":
            require(line.value and not line.params)
            provider_uids.add(line.value)
            output.append(ical._fold("UID:", uid, b"\r\n"))
        elif not _SENSITIVE.search(line.value):
            output.append(ical._fold(line.header, line.value, b"\r\n"))
        else:
            require(name in ("DESCRIPTION", "LOCATION", "SUMMARY"))
    text = b"".join(output).decode()
    require(len(provider_uids) == 1 and not stack and len(text.encode()) <= config.MAX_OBJECT)
    require(validate_calendar(text) == uid)
    ical._events(ical._parse(text.encode()))
    return dict(href=href, uid=uid, ics=text, etag=digest(*prefix, str(resource.version), text))


def update(original, served, submitted):
    require(provider._ordinary(original) and provider._ordinary(submitted))
    change = ical.derive_dav_update(served, submitted)
    require(change)
    # This recipient contract is narrower than the general editor. Reject
    # ignored metadata edits too, and never replace a withheld property.
    require(ical.apply_update(served, change) == submitted)
    provider_key = next(iter(ical._events(ical._parse(original))))
    key = replace(change.component_key, uid=provider_key.uid)
    change = replace(change, component_key=key)
    require(provider._ordinary(ical.apply_update(original, change)))
    return {
        "action": "update",
        "componentKey": {"uid": key.uid, "recurrenceId": _wire(key.recurrence_id)},
        "changes": [
            {"field": field.field, "before": _wire(field.before), "after": _wire(field.after)}
            for field in change.changes
        ],
    }
