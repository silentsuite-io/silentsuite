"""Changes a shared collection refuses because the member may no longer write.

They would wait for upload forever, so the dashboard can download them as one
file and then replace them with the server's versions.
"""

import re
import time
import uuid
from base64 import b64encode

from . import local_cache
from .birthdays import _escape_text, _fold


def pending(username):
    """Refused changes per collection of one account. Local only: no network."""
    # Most accounts have none; do not open a session only to learn that.
    if not local_cache.has_pending_items(username):
        return []
    from .radicale import etesync_cache

    with etesync_cache.etesync_for_user(username, exclusive=False) as (service, _created):
        return service.refused_edits()


def download(username, collection, state):
    """(suffix, file) with the changes shown as ``state``, or None when they changed."""
    from .radicale import etesync_cache

    with etesync_cache.etesync_for_user(username, exclusive=False) as (service, _created):
        result = service.read_refused_edits(collection, state)
    if result is None:
        return None
    suffix, entries = result
    return suffix, build_file(suffix, entries)


def discard(username, collection, state):
    """Drop the changes shown as ``state``; False when they or the access changed."""
    from .radicale import etesync_cache

    # The same per-account serialization the sync thread uses.
    with etesync_cache.etesync_for_user(username, exclusive=True, read_only=False) as (service, _created):
        return service.discard_refused_edits(collection, state)


def _read(content, kind):
    """(lines, components) of one stored card or calendar, or None if it is not one."""
    try:
        text = content.decode("utf-8")
    except (AttributeError, UnicodeDecodeError):
        return None
    lines = [line for line in text.replace("\r\n", "\n").split("\n") if line]
    stack, components = [], []
    for line in lines:
        name, _, value = line.partition(":")
        name, value = name.upper(), value.strip().upper()
        if not stack and (name, value) != ("BEGIN", kind):
            return None
        if name == "BEGIN":
            stack.append(value)
            if len(stack) == 2:
                components.append([])
        if len(stack) > 1:
            components[-1].append(line)
        if name == "END" and stack.pop() != value:
            return None
    if stack or not lines or (kind == "VCALENDAR" and not components):
        return None
    return lines, components


# IANA and Windows time zone names. Calendar apps look these up themselves, so they
# must stay as they are, whatever definition an item brings along.
_KNOWN_ZONE = re.compile(
    r"[^\s:]+/[^\s:]+|(?:UTC|GMT)(?:[+-]?\d+)?|[A-Z]{2,3}(?:\d[A-Z]{3})?|GB-Eire|NZ-CHAT|W-SU"
    r"|Cuba|Egypt|Eire|Greenwich|Hongkong|Iceland|Iran|Israel|Jamaica|Japan|Kwajalein|Libya"
    r"|Navajo|Poland|Portugal|Singapore|Turkey|Universal|Zulu"
    r"|.+ Standard Time(?: \(Mexico\))?|Russia Time Zone \d+"
)


def _unfold(lines):
    return re.sub(r"\n[ \t]", "", "\n".join(lines)).split("\n")


def _plain(name):
    return re.sub(r"\\([,;\\])", r"\1", name)


def _merge_zones(blocks, zones):
    """Add an item's time zones to ``zones`` and return its other lines.

    Items repeat the zones they use, and a file may define each name once. Two
    items can use one made-up name for different rules (Outlook's "Customized
    Time Zone"), so a different definition gets its own name, here and in the
    item. A known name keeps its first definition.
    """
    renamed, lines = {}, []
    for block in blocks:
        if not block[0].upper().startswith("BEGIN:VTIMEZONE"):
            lines += block
            continue
        zone = _unfold(block)
        at = next((i for i, line in enumerate(zone) if re.match(r"TZID[;:]", line, re.I)), None)
        if at is None:
            lines += block
            continue
        prop, _, name = zone[at].partition(":")
        if _KNOWN_ZONE.fullmatch(name.strip()):
            zones.setdefault(name, zone)
            continue
        free, number = name, 1
        while free in zones and zones[free] != zone:
            number += 1
            free = f"{name} {number}"
            zone[at] = f"{prop}:{free}"
        zones[free] = zone
        if free != name:
            # The property escapes commas and semicolons, the parameter quotes them.
            renamed[_plain(name)] = _plain(free)
    if not renamed:
        return lines

    def rename(match):
        name = _plain(match[2].strip('"'))
        return match[1] + (f'"{renamed[name]}"' if name in renamed else match[2])

    # Only the parameter, never the same words in a title or description.
    param = re.compile(r'^((?:[^":]|"[^"]*")*?;TZID=)("[^"]*"|[^";:,]*)', re.I)
    return [_fold(param.sub(rename, line)) for line in _unfold(lines)]


def build_file(suffix, entries):
    """One .ics or .vcf file with every ``(uid, deleted, content)`` change.

    Edited and new items keep their own properties; what a calendar file says about
    itself (its name, for example) is left out. Deletions, and content that is
    not a readable item, are listed in one extra entry (a journal note or a
    contact) so that nothing is left out silently. Their UIDs are in X-
    properties only: importing the file must not touch the real items.
    """
    kind = "VCARD" if suffix == ".vcf" else "VCALENDAR"
    encoding = "ENCODING=b" if kind == "VCARD" else "ENCODING=BASE64;VALUE=BINARY"
    cards, zones, components, notes = [], {}, [], []
    deleted = unreadable = 0
    for uid, is_deleted, content in entries:
        parsed = None if is_deleted else _read(content, kind)
        if parsed is not None:
            lines, blocks = parsed
            if kind == "VCARD":
                cards += lines
                continue
            components += _merge_zones(blocks, zones)
        elif is_deleted:
            deleted += 1
            notes.append("X-SILENTSUITE-DELETED:" + _escape_text(uid))
        else:
            unreadable += 1
            notes.append("X-SILENTSUITE-UNREADABLE:" + _escape_text(uid))
            if content:
                notes.append(f"X-SILENTSUITE-CONTENT;{encoding}:" + b64encode(content).decode("ascii"))
    title = "Refused changes: " + " and ".join(
        f"{count} {what}" for count, what in ((deleted, "deleted"), (unreadable, "unreadable")) if count
    )
    notes = [_fold(line) for line in notes]
    if kind == "VCARD":
        lines = cards
        if notes:
            lines += ["BEGIN:VCARD", "VERSION:3.0", "FN:" + title, f"N:{title};;;;", *notes, "END:VCARD"]
    else:
        lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//SilentSuite//Bridge//EN"]
        lines += [_fold(line) for zone in zones.values() for line in zone]
        lines += components
        if notes:
            lines += [
                "BEGIN:VJOURNAL", f"UID:{uuid.uuid4()}", time.strftime("DTSTAMP:%Y%m%dT%H%M%SZ", time.gmtime()),
                "SUMMARY:" + title, *notes, "END:VJOURNAL",
            ]
        lines.append("END:VCALENDAR")
    return ("\r\n".join(lines) + "\r\n").encode("utf-8")
