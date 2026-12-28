from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

from etebase_server.django import models
from etebase_server.myauth.models import UserType

from .. import hosted
from ..db_hack import django_db_cleanup_decorator
from ..dependencies import get_authenticated_user
from ..exceptions import HttpError
from ..request_limits import BoundedBodyRoute
from ..utils import PERMISSIONS_READ, PERMISSIONS_READWRITE

router = APIRouter(route_class=BoundedBodyRoute)
NO_STORE = {"Cache-Control": "no-store"}


class Selection(BaseModel):
    revision: int = Field(strict=True, ge=0)
    editableCollection: str | None = Field(default=None, min_length=1, max_length=43)
    vacateCollection: str | None = Field(default=None, min_length=1, max_length=43)


@router.get("/", dependencies=PERMISSIONS_READ)
@django_db_cleanup_decorator
def status(user: UserType = Depends(get_authenticated_user)):
    plan = hosted.plan(user.pk)
    result = {"plan": plan}
    if plan == "free":
        result["storagePercent"] = min(100, 100 * hosted.usage(user.pk) // hosted.LIMIT)
    return JSONResponse(result, headers=NO_STORE)


@router.get("/selection/", dependencies=PERMISSIONS_READ)
@django_db_cleanup_decorator
def selection(user: UserType = Depends(get_authenticated_user)):
    if hosted.plan(user.pk) == "legacy":
        raise hosted.limited()
    revision = models.HostedAccount.objects.get(pk=user.pk).revision
    owned, incoming, editable = hosted.selections(user.pk)
    return JSONResponse({
        "revision": revision, "ownedCollections": owned, "incomingCollections": incoming, "editableCollections": editable,
    }, headers=NO_STORE)


@router.post("/", status_code=204, dependencies=PERMISSIONS_READWRITE)
@django_db_cleanup_decorator
def select(data: Selection, user: UserType = Depends(get_authenticated_user)):
    plan = hosted.plan(user.pk)
    if plan == "legacy" or bool(data.editableCollection) == bool(data.vacateCollection):
        raise hosted.limited()
    with models.stoken_write_transaction():
        marker = hosted.locked(user.pk, plan)
        if data.revision != marker.revision:
            raise HttpError("stale_selection", "Refresh your collection choices.", status_code=409)
        members = models.CollectionMember.objects.filter(
            user=user, collection__owner__is_active=True, collection__main_item__revisions__current=True, collection__main_item__revisions__deleted=False
        )
        chosen = members.filter(
            collection__uid=data.editableCollection or data.vacateCollection
        ).select_related("collection").first()
        if chosen is None or chosen.collectionType_id is None:
            raise hosted.limited()
        owned = chosen.collection.owner_id == user.pk
        if owned:
            peers = members.filter(collection__owner=user, collectionType_id=chosen.collectionType_id)
        else:
            peers = members.exclude(collection__owner=user)
        # Only the client knows a sole calendar is generated. Allow one replacement
        # without disclosing that label or letting a second request vacate a group.
        if data.vacateCollection and (not owned or peers.count() != 1 or chosen.paused):
            raise hosted.limited()
        peers.update(preferred=False, paused=True)
        if data.editableCollection:
            chosen.preferred = True
            chosen.paused = False
            chosen.stoken = models.Stoken.objects.create()
            chosen.save(update_fields=["preferred", "paused", "stoken"])
        marker.revision += 1
        marker.save(update_fields=["revision"])
    return Response(status_code=204, headers=NO_STORE)
