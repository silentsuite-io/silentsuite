import typing as t

from django.db.models import QuerySet
from fastapi import APIRouter, Depends, Path, status

from etebase_server.django import models
from etebase_server.myauth.models import UserType, get_typed_user_model
from etebase_server.outbound_caldav.models import access_lost

from .. import hosted
from ..db_hack import django_db_cleanup_decorator
from ..exceptions import HttpError, PermissionDenied
from ..msgpack import MsgpackResponse, MsgpackRoute
from ..stoken_handler import filter_by_stoken_and_limit
from ..utils import (
    PERMISSIONS_READ,
    PERMISSIONS_READWRITE,
    BaseModel,
    clamp_list_limit,
    get_object_or_404,
    permission_responses,
)
from .authentication import get_authenticated_user
from .collection import get_collection, verify_collection_admin

User = get_typed_user_model()
member_router = APIRouter(route_class=MsgpackRoute, responses=permission_responses)
MemberQuerySet = QuerySet[models.CollectionMember]
default_queryset: MemberQuerySet = models.CollectionMember.objects.all()


def get_queryset(collection: models.Collection = Depends(get_collection)) -> MemberQuerySet:
    return default_queryset.filter(collection=collection)


@django_db_cleanup_decorator
def get_member(username: str, queryset: MemberQuerySet = Depends(get_queryset)) -> models.CollectionMember:
    return get_object_or_404(queryset, user__username__iexact=username)


class CollectionMemberModifyAccessLevelIn(BaseModel):
    accessLevel: models.AccessLevels


class CollectionMemberOut(BaseModel):
    username: str
    accessLevel: models.AccessLevels

    class Config:
        from_attributes = True

    @classmethod
    def from_orm(cls: t.Type["CollectionMemberOut"], obj: models.CollectionMember) -> "CollectionMemberOut":
        return cls(username=obj.user.username, accessLevel=obj.accessLevel)


class MemberListResponse(BaseModel):
    data: t.List[CollectionMemberOut]
    iterator: t.Optional[str] = None
    done: bool


@member_router.get(
    "/member/", response_model=MemberListResponse, dependencies=[Depends(verify_collection_admin), *PERMISSIONS_READ]
)
def member_list(
    iterator: t.Optional[str] = None,
    limit: int = 50,
    queryset: MemberQuerySet = Depends(get_queryset),
):
    queryset = queryset.order_by("id")
    result, new_stoken_obj, done = filter_by_stoken_and_limit(
        iterator, clamp_list_limit(limit), queryset, models.CollectionMember.stoken_annotation
    )
    new_stoken = new_stoken_obj and new_stoken_obj.uid

    return MsgpackResponse(
        MemberListResponse(
            data=[CollectionMemberOut.from_orm(item) for item in result],
            iterator=new_stoken,
            done=done,
        )
    )


def locked_member(instance: models.CollectionMember, user: UserType) -> models.CollectionMember:
    collection = get_object_or_404(models.Collection.objects.select_for_update(), pk=instance.collection_id)
    hosted.require_active(user.pk)
    hosted.require_not_erasing(collection.owner_id, instance.user_id)
    verify_collection_admin(collection, user)
    member = get_object_or_404(collection.members, pk=instance.pk)
    if member.user_id == collection.owner_id and user.pk != collection.owner_id:
        raise PermissionDenied("owner_protected", "Only the owner can change or remove the owner's membership.")
    return member


@member_router.delete(
    "/member/{username}/",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(verify_collection_admin), *PERMISSIONS_READWRITE],
)
def member_delete(
    obj: models.CollectionMember = Depends(get_member),
    user: UserType = Depends(get_authenticated_user),
):
    with models.stoken_write_transaction():
        locked_member(obj, user).revoke_locked()


@member_router.patch(
    "/member/{username}/",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(verify_collection_admin), *PERMISSIONS_READWRITE],
)
def member_patch(
    data: CollectionMemberModifyAccessLevelIn,
    instance: models.CollectionMember = Depends(get_member),
    user: UserType = Depends(get_authenticated_user),
):
    principals = (user.pk, instance.collection.owner_id) if hosted.enabled() else ()
    with hosted.sharing_write(*principals):
        member = locked_member(instance, user)
        if member.accessLevel == data.accessLevel:
            return

        stoken = models.Stoken.objects.create()
        if not default_queryset.filter(pk=member.pk).update(accessLevel=data.accessLevel, stoken=stoken):
            raise HttpError(
                "does_not_exist",
                "CollectionMember matching query does not exist.",
                status_code=status.HTTP_404_NOT_FOUND,
            )
        # update() sends no signal, so end the member's external shares here.
        if data.accessLevel != models.AccessLevels.ADMIN:
            access_lost(member)


@django_db_cleanup_decorator
def leave_target(collection_uid: str = Path(...), user: UserType = Depends(get_authenticated_user)):
    # Leaving a paused grant needs no access to the collection's encrypted contents.
    return get_object_or_404(models.Collection.objects.filter(members__user=user), uid=collection_uid)


@member_router.post("/member/leave/", status_code=status.HTTP_204_NO_CONTENT, dependencies=PERMISSIONS_READ)
def member_leave(
    user: UserType = Depends(get_authenticated_user), collection: models.Collection = Depends(leave_target)
):
    obj = get_object_or_404(collection.members, user=user)
    with models.stoken_write_transaction():
        get_object_or_404(models.Collection.objects.select_for_update(), pk=collection.pk)
        hosted.require_active(user.pk)
        hosted.require_not_erasing(collection.owner_id)
        if collection.members.filter(pk=obj.pk).exists():
            obj.revoke_locked()
