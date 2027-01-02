import dataclasses

from django.db.models import Exists, OuterRef, Prefetch, QuerySet
from django.utils import timezone
from fastapi import Depends, Path
from fastapi.security import APIKeyHeader

from etebase_server.django import app_settings, models
from etebase_server.django.token_auth.models import REFRESH_GRACE_PERIOD, AuthToken, get_default_expiry
from etebase_server.django.utils import CallbackContext, get_user_queryset
from etebase_server.myauth.models import UserType, get_typed_user_model

from . import hosted
from .db_hack import django_db_cleanup_decorator
from .exceptions import AuthenticationFailed
from .utils import get_object_or_404

User = get_typed_user_model()
token_scheme = APIKeyHeader(name="Authorization")
AUTO_REFRESH = True
MIN_REFRESH_INTERVAL = 60


@dataclasses.dataclass(frozen=True)
class AuthData:
    user: UserType
    token: AuthToken


def __renew_token(auth_token: AuthToken):
    current_expiry = auth_token.expiry
    new_expiry = get_default_expiry()
    # Throttle refreshing of token to avoid db writes
    delta = (new_expiry - current_expiry).total_seconds()
    if delta > MIN_REFRESH_INTERVAL:
        # Rotation or revocation may have changed the row since authentication.
        tokens = AuthToken.objects.filter(pk=auth_token.pk, key=auth_token.key, expiry=current_expiry)
        if app_settings.GET_USER_QUERYSET_FUNC is not None:
            # Same rule as /refresh_session/: a user the filter excludes keeps the current expiry.
            users = get_user_queryset(User.objects.all(), CallbackContext({}))
            tokens = tokens.filter(Exists(users.filter(pk=OuterRef("user_id"))))
        if tokens.update(expiry=new_expiry):
            auth_token.expiry = new_expiry


def authenticate_token(api_token: str, *, renew: bool = True):
    parts = api_token.split()
    if len(parts) != 2:
        raise AuthenticationFailed(detail="Malformed Authorization header.")
    if parts[0].lower() == "refresh":
        raise AuthenticationFailed(detail="Invalid token.")
    api_token = parts[1]
    try:
        token: AuthToken = AuthToken.objects.select_related("user").get(key=api_token)
    except AuthToken.DoesNotExist:
        raise AuthenticationFailed(detail="Invalid token.")
    if not token.user.is_active:
        raise AuthenticationFailed(detail="User inactive or deleted.")

    if token.expiry is not None:
        now = timezone.now()
        if token.expiry < now:
            if token.refresh_digest is None or token.expiry <= now - REFRESH_GRACE_PERIOD:
                AuthToken.objects.filter(
                    pk=token.pk, key=token.key, expiry=token.expiry, refresh_digest=token.refresh_digest
                ).delete()
            raise AuthenticationFailed(detail="Invalid token.")

        if renew and AUTO_REFRESH:
            __renew_token(token)

    return token.user, token


@django_db_cleanup_decorator
def check_upload_session(api_token: str) -> None:
    authenticate_token(api_token, renew=False)


@django_db_cleanup_decorator
def get_auth_data(api_token: str = Depends(token_scheme)) -> AuthData:
    user, token = authenticate_token(api_token)
    return AuthData(user, token)


@django_db_cleanup_decorator
def get_authenticated_user(api_token: str = Depends(token_scheme)) -> UserType:
    user, _ = authenticate_token(api_token)
    return user


@django_db_cleanup_decorator
def get_collection_queryset(user: UserType = Depends(get_authenticated_user)) -> QuerySet:
    default_queryset: QuerySet = models.Collection.objects.all()
    return hosted.accessible(default_queryset.filter(members__user=user), user.pk)


@django_db_cleanup_decorator
def get_collection(
    collection_uid: str = Path(...),
    user: UserType = Depends(get_authenticated_user),
) -> models.Collection:
    queryset = models.Collection.objects.filter(members__user=user)
    collection = get_object_or_404(queryset, uid=collection_uid)
    hosted.require_active(collection.owner_id, user.pk)
    if collection.owner_id != user.pk and hosted.enabled():
        if hosted.owner_plan(collection.owner_id) == "free":
            raise hosted.limited()
        if hosted.plan(user.pk) == "free" and collection.uid not in hosted.incoming_choice(user.pk):
            raise hosted.limited()
    return collection


def current_revision_prefetch(lookup: str) -> Prefetch:
    current_revisions = models.CollectionItemRevision.objects.filter(current=True).prefetch_related(
        Prefetch(
            "chunks_relation",
            queryset=models.RevisionChunkRelation.objects.select_related("chunk"),
        )
    )
    return Prefetch(lookup, queryset=current_revisions, to_attr="_prefetched_current_revisions")


def build_item_queryset(collection: models.Collection) -> QuerySet:
    """Queryset for items in a collection, with the per-item revision +
    chunk graph prefetched.

    Serializing this queryset is the hot read path for sync polls and import
    refresh. Per-item access to `obj.content` (current revision) and the
    chunk graph below it must avoid an N+1 — see `test_item_list_queryset.py`
    and the 2026-03-25 revert (commit 4d7893f3) for why we are deliberate
    about the relation names.

    `to_attr` puts the filtered current revisions on `_prefetched_current_revisions`
    so `CollectionItem.content` can read it without a separate filter query.
    """
    return models.CollectionItem.objects.filter(
        collection__pk=collection.pk, revisions__current=True
    ).prefetch_related(
        current_revision_prefetch("revisions")
    )


def get_item_queryset(collection: models.Collection = Depends(get_collection)) -> QuerySet:
    return build_item_queryset(collection)
