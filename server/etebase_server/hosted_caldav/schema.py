"""Strict JSON contracts. Provider addresses enter only through discovery."""

import re
from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, field_validator, model_validator

Identifier = Annotated[str, Field(pattern=r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")]
Line = Annotated[str, Field(min_length=1, max_length=1024, pattern=r"^[^\x00-\x1f\x7f]+$")]
Text = Annotated[str, Field(max_length=4096, pattern=r"^[^\x00-\x08\x0b-\x1f\x7f]*$")]
Consent = Literal["read", "write"]


class Input(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", hide_input_in_errors=True)


class Discover(Input):
    endpoint: Annotated[Line, Field(pattern=r"^https://[^/@?#\s\\]+(/[^?#\s\\]*)?$")]
    username: Line
    appPassword: Line
    consent: bool

    @model_validator(mode="after")
    def explicit_consent(self):
        if not self.consent or ":" in self.username:
            raise ValueError
        return self


class Discovery(Input):
    discoveryId: Identifier


class Selection(Input):
    candidateId: Identifier
    consent: Consent


class Connect(Discovery):
    requestId: Identifier
    selections: Annotated[list[Selection], Field(min_length=1, max_length=8)]


class Guard(Input):
    epoch: Annotated[int, Field(gt=0, le=2**53 - 1)]


class Reauthorize(Guard, Discovery, Selection):
    pass


class Changes(Guard):
    sinceRevision: Annotated[int, Field(ge=0, le=2**53 - 1)]
    cursor: Annotated[str, Field(min_length=1, max_length=1024)] | None = None


class Temporal(Input):
    form: Literal["date", "utc", "floating", "tzid"]
    value: str
    tzid: Annotated[Line, Field(max_length=256)] | None = None

    @model_validator(mode="after")
    def calendar_value(self):
        if ("tzid" in self.model_fields_set) != (self.form == "tzid") or self.form == "tzid" and not self.tzid:
            raise ValueError
        pattern, fmt = r"[0-9]{8}", "%Y%m%d"
        if self.form != "date":
            pattern += r"T[0-9]{6}"
            fmt += "T%H%M%S"
        if self.form == "utc":
            pattern += "Z"
            fmt += "Z"
        if not re.fullmatch(pattern, self.value):
            raise ValueError
        datetime.strptime(self.value, fmt)
        return self


class Event(Input):
    SUMMARY: Annotated[Text, Field(min_length=1)]
    DTSTART: Temporal
    DTEND: Temporal
    DESCRIPTION: Text | None = None
    LOCATION: Text | None = None

    @model_validator(mode="after")
    def interval(self):
        if self.DTSTART.form == "tzid" or self.DTSTART.form != self.DTEND.form or self.DTSTART.value >= self.DTEND.value:
            raise ValueError
        return self


class Component(Input):
    uid: Line
    recurrenceId: Temporal | None


class Change(Input):
    field: Literal["SUMMARY", "DESCRIPTION", "LOCATION", "DTSTART", "DTEND"]
    before: Temporal | Text | None
    after: Temporal | Text | None

    @model_validator(mode="after")
    def typed_values(self):
        if self.before == self.after:
            raise ValueError
        for value in (self.before, self.after):
            if value is None and self.field != "DTSTART":
                continue
            if isinstance(value, Temporal) != (self.field in ("DTSTART", "DTEND")):
                raise ValueError
        return self


class Status(Input):
    opId: Identifier


class Create(Guard, Status):
    action: Literal["create"]
    fields: Event


class Target(Guard, Status):
    resourceId: Identifier
    baseVersion: Identifier


class Update(Target):
    action: Literal["update"]
    componentKey: Component
    changes: Annotated[list[Change], Field(min_length=1, max_length=5)]

    @field_validator("changes")
    @classmethod
    def distinct(cls, changes):
        if len({item.field for item in changes}) != len(changes):
            raise ValueError
        return changes


class Delete(Target):
    action: Literal["delete"]
    scope: Literal["series"]


REQUESTS = {
    "discover": Discover,
    "discovery": Discovery,
    "connect": Connect,
    "sources": Input,
    "changes": Changes,
    "pause": Guard,
    "resume": Guard,
    "disconnect": Guard,
    "reauthorize": Reauthorize,
    "operations": TypeAdapter(Annotated[Create | Update | Delete, Field(discriminator="action")]),
    "operation-status": Status,
}
