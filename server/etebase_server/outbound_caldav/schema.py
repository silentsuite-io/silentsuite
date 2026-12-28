import base64
import binascii
import re
from datetime import datetime, timezone
from typing import Annotated, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from etebase_server.fastapi.routers.collection import CollectionItemIn, CollectionItemRevisionInOut

from .config import (
    ITEM_BYTES,
    MAX_BUSY_ADD_CHANGED,
    MAX_BUSY_ADD_INTERVALS,
    MAX_BUSY_INTERVALS,
    MAX_FULL_SOURCES,
    MAX_OBJECTS,
    MAX_SCHEDULER_SOURCES,
)

NativeId = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{20,43}$")]
Generation = Annotated[int, Field(ge=0, le=2**53 - 1)]
UTC_SECOND = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.000)?Z")
UUID4 = r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
SourceKind = Literal["events", "tasks", "contacts", "notes"]
AccessLevel = Literal["read_write", "read_only"]
PublishFailure = Literal["item_too_large", "share_too_large", "invalid_item", "source_unavailable"]


def utc_instant(value: str) -> datetime:
    if not UTC_SECOND.fullmatch(value):
        raise ValueError("invalid instant")
    return datetime.fromisoformat(value[:-1]).replace(tzinfo=timezone.utc)


def utc_string(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


class StrictInput(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", hide_input_in_errors=True)


class SourceSelection(StrictInput):
    uid: NativeId
    kind: SourceKind


CalendarNames = Annotated[list[str | None], Field(min_length=1, max_length=MAX_FULL_SOURCES)]
CalendarColor = Annotated[str, Field(pattern=r"^#[0-9A-Fa-f]{6}$")]
CalendarColors = Annotated[list[CalendarColor | None], Field(min_length=1, max_length=MAX_FULL_SOURCES)]


def valid_color_slots(mode, eligible, colors):
    return (
        mode == "full" and any(eligible) and isinstance(colors, list) and len(eligible) == len(colors)
        and all(allowed or color is None for allowed, color in zip(eligible, colors, strict=True))
    )


def validate_calendar_names(mode, sources, names):
    if mode != "full" or not sources or len(names) != len(sources) or not any(names):
        raise ValueError("invalid calendar selection")
    for source, name in zip(sources, names, strict=True):
        if name is None:
            continue
        if isinstance(source, SourceSelection) and source.kind != "events":
            raise ValueError("not a calendar")
        # XML text without C0 controls. Preserve the exact confirmed Unicode, including joiners.
        if len(name) > 128 or re.search(r"[\x00-\x1f\ud800-\udfff\ufffe\uffff]", name):
            raise ValueError("invalid calendar name")
        # Match the browser's trim() whitespace after excluding controls.
        if not re.search(r"[^ \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]", name):
            raise ValueError("invalid calendar name")


class CreateGrant(StrictInput):
    sourceUid: NativeId | None = None
    mode: Literal["full", "scheduler"]
    sources: Annotated[list[SourceSelection], Field(min_length=1, max_length=MAX_FULL_SOURCES)] | None = None
    accessLevel: AccessLevel = "read_write"
    label: Annotated[str, Field(min_length=1, max_length=100)]
    zone: Annotated[str, Field(min_length=1, max_length=100)]
    # Scheduler only: extra calendars whose busy time the share also covers.
    busySourceUids: Annotated[list[NativeId], Field(max_length=MAX_SCHEDULER_SOURCES - 1)] | None = None
    calendarNames: CalendarNames = Field(default_factory=list)
    calendarColors: CalendarColors = Field(default_factory=list)

    @model_validator(mode="after")
    def check_calendar_metadata(self):
        if "sourceUid" in self.model_fields_set and self.model_fields_set & {"calendarNames", "calendarColors"}:
            raise ValueError("explicit sources required")
        if self.calendarColors and not valid_color_slots(
            self.mode, [s.kind == "events" for s in self.sources or []], self.calendarColors
        ):
            raise ValueError("invalid calendar colors")
        if "calendarNames" in self.model_fields_set:
            validate_calendar_names(self.mode, self.sources, self.calendarNames)
        return self

    @field_validator("label")
    @classmethod
    def validate_label(cls, value):
        value = value.strip()
        if not value or not all(char.isprintable() for char in value):
            raise ValueError("invalid label")
        return value

    @field_validator("zone")
    @classmethod
    def validate_zone(cls, value):
        try:
            ZoneInfo(value)
        except (ValueError, ZoneInfoNotFoundError):
            raise ValueError("invalid zone") from None
        # The tzdata implementation also has local/internal zone files.
        if value not in ("UTC", "GMT") and ("/" not in value or value.startswith(("right/", "posix/"))):
            raise ValueError("invalid zone")
        return value


class RevisionGuard(StrictInput):
    generation: Generation
    sourceToken: NativeId


class NativeBinding(StrictInput):
    nativeUid: NativeId
    nativeEtag: NativeId
    sourceUid: NativeId | None = None


class FullResource(NativeBinding):
    href: Annotated[str, Field(min_length=1, max_length=128)]
    ics: str | None = None
    content: str | None = None

    @model_validator(mode="after")
    def one_body(self):
        if (self.ics is None) == (self.content is None):
            raise ValueError("one body required")
        return self


class FullProjection(RevisionGuard):
    full: Annotated[list[FullResource], Field(max_length=MAX_OBJECTS)]
    skipped: Annotated[list[NativeBinding], Field(max_length=MAX_OBJECTS)] = Field(default_factory=list)


class FullPublication(FullProjection):
    calendarColors: CalendarColors = Field(default_factory=list)


class Unavailable(RevisionGuard):
    reason: PublishFailure | None = None


class BusyInterval(StrictInput):
    id: Annotated[str, Field(pattern=UUID4)]
    start: Annotated[str, Field(max_length=24)]
    end: Annotated[str, Field(max_length=24)]


class BusyPublication(RevisionGuard):
    coverageStart: Annotated[str, Field(max_length=24)]
    coverageEnd: Annotated[str, Field(max_length=24)]
    busy: Annotated[list[BusyInterval], Field(max_length=MAX_BUSY_INTERVALS)]


class BusySpan(StrictInput):
    start: Annotated[str, Field(max_length=24)]
    end: Annotated[str, Field(max_length=24)]


class ChangedItem(StrictInput):
    sourceUid: NativeId
    nativeUid: NativeId


class BusyAdd(RevisionGuard):
    changed: Annotated[list[ChangedItem], Field(max_length=MAX_BUSY_ADD_CHANGED)]
    intervals: Annotated[list[BusySpan], Field(max_length=MAX_BUSY_ADD_INTERVALS)]


def decode_binary(value: str) -> bytes:
    try:
        decoded = base64.b64decode(value, validate=True)
    except (ValueError, binascii.Error):
        raise ValueError("invalid base64") from None
    if not decoded or base64.b64encode(decoded).decode("ascii") != value:
        raise ValueError("invalid base64")
    return decoded


class NativeRevision(StrictInput):
    uid: NativeId
    meta: Annotated[str, Field(min_length=4, max_length=256 * 1024)]
    deleted: bool
    # JSON arrays are required. Validate their length/element types without
    # enabling Pydantic's general JSON-to-Python coercions.
    chunks: Annotated[list[Annotated[list, Field(min_length=2, max_length=2)]], Field(max_length=128)]

    @field_validator("chunks")
    @classmethod
    def validate_chunks(cls, chunks):
        for uid, body in chunks:
            if not isinstance(uid, str) or not re.fullmatch(r"[A-Za-z0-9_-]{20,60}", uid):
                raise ValueError("invalid chunk uid")
            if body is not None and (not isinstance(body, str) or len(body) > 1024 * 1024):
                raise ValueError("invalid chunk body")
        return chunks


class NativeItem(StrictInput):
    uid: NativeId
    version: Annotated[int, Field(ge=1, le=32767)]
    encryptionKey: Annotated[str, Field(max_length=1024)] | None
    etag: NativeId | None
    content: NativeRevision

    def decoded(self) -> CollectionItemIn:
        return CollectionItemIn(
            uid=self.uid,
            version=self.version,
            encryptionKey=decode_binary(self.encryptionKey) if self.encryptionKey is not None else None,
            etag=self.etag,
            content=CollectionItemRevisionInOut(
                uid=self.content.uid,
                meta=decode_binary(self.content.meta),
                deleted=self.content.deleted,
                chunks=[(uid, decode_binary(body) if body is not None else None) for uid, body in self.content.chunks],
            ),
        )


class Commit(RevisionGuard):
    sourceUid: NativeId | None = None
    item: NativeItem


class Reject(StrictInput):
    generation: Generation
    sourceUid: NativeId | None = None
    reason: Literal["conflict", "unsupported", "unavailable"]


CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
CODE_PATTERN = re.compile(rf"[{CODE_ALPHABET}]{{5}}-?[{CODE_ALPHABET}]{{5}}")
PairingId = Annotated[str, Field(pattern=UUID4)]


class PairStart(StrictInput):
    label: Annotated[str, Field(min_length=1, max_length=64)]
    accessLevel: AccessLevel
    kinds: Annotated[list[SourceKind], Field(min_length=1, max_length=4)] = Field(
        default_factory=lambda: list(ITEM_BYTES)
    )

    @field_validator("label")
    @classmethod
    def printable(cls, value):
        if not value.isprintable() or value != value.strip():
            raise ValueError("invalid label")
        return value

    @field_validator("kinds")
    @classmethod
    def distinct(cls, value):
        if len(set(value)) != len(value):
            raise ValueError("duplicate kind")
        return value


class PairPoll(StrictInput):
    pollSecret: Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{43}$")]


class PairLookup(StrictInput):
    userCode: str

    @field_validator("userCode")
    @classmethod
    def normalize(cls, value):
        if not value.isascii() or not CODE_PATTERN.fullmatch(value.strip().upper()):
            raise ValueError("invalid code")
        return value.strip().upper().replace("-", "")


class PairDecision(PairLookup):
    requestId: PairingId


class PairPrepare(PairDecision):
    share: CreateGrant

    @field_validator("share")
    @classmethod
    def full_only(cls, share):
        required = {"mode", "label", "zone", "accessLevel", "sources"}
        if share.mode != "full" or share.model_fields_set - {"calendarNames", "calendarColors"} != required:
            raise ValueError("full selection required")
        if not share.sources:
            raise ValueError("sources required")
        return share


class PairFinish(StrictInput):
    requestId: PairingId
    grantId: PairingId


class DestinationV2(StrictInput):
    origin: Literal["native", "hosted"]
    uid: NativeId

    @model_validator(mode="after")
    def check_origin(self):
        if self.origin == "hosted" and not re.fullmatch(UUID4, self.uid):
            raise ValueError("invalid source")
        return self


class SourceV2(DestinationV2):
    epoch: Annotated[int, Field(ge=1, le=2**53 - 1)] | None

    @model_validator(mode="after")
    def check_epoch(self):
        if (self.origin == "hosted") != (self.epoch is not None):
            raise ValueError("invalid epoch")
        return self


SourcesV2 = Annotated[list[SourceV2], Field(min_length=1, max_length=MAX_FULL_SOURCES)]


class ScopeV2(StrictInput):
    sources: SourcesV2
    mode: Literal["full", "scheduler"]
    accessLevel: AccessLevel
    zone: Annotated[str, Field(min_length=1, max_length=100)]
    destination: DestinationV2 | None
    durable: bool

    @model_validator(mode="after")
    def validate_scope(self):
        CreateGrant.validate_zone(self.zone)
        selected = {(s.origin, s.uid) for s in self.sources}
        writable = self.mode == "scheduler" and self.accessLevel == "read_write"
        if not self.durable or len(selected) != len(self.sources) or writable != bool(self.destination):
            raise ValueError("invalid scope")
        if self.destination and (self.destination.origin, self.destination.uid) not in selected:
            raise ValueError("invalid destination")
        return self


class CreateV2(ScopeV2):
    label: Annotated[str, Field(min_length=1, max_length=100)]
    calendarNames: CalendarNames = Field(default_factory=list)
    calendarColors: CalendarColors = Field(default_factory=list)

    @model_validator(mode="after")
    def check_calendar_metadata(self):
        if self.calendarColors and not valid_color_slots(
            self.mode, [s.origin == "native" for s in self.sources], self.calendarColors
        ):
            raise ValueError("invalid calendar colors")
        if "calendarNames" in self.model_fields_set:
            validate_calendar_names(self.mode, self.sources, self.calendarNames)
        return self

    @field_validator("label")
    @classmethod
    def validate_label(cls, value):
        return CreateGrant.validate_label(value)


class ApprovalV2(ScopeV2):
    generation: Generation
    proposedSources: SourcesV2
    approved: bool


class PublishV2(RevisionGuard):
    projection: dict
    calendarColors: CalendarColors = Field(default_factory=list)


class ConfirmV2(RevisionGuard):
    result: dict
