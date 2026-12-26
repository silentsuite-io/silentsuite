from __future__ import annotations

import itertools
from unittest.mock import patch

import pytest
from asgiref.sync import async_to_sync
from django.core.files.base import ContentFile
from django.db import IntegrityError
from fastapi import BackgroundTasks, status

from etebase_server.django import models
from etebase_server.fastapi.exceptions import HttpError, PermissionDenied
from etebase_server.fastapi.routers import collection as routes
from etebase_server.fastapi.routers.collection import collection_list_common
from etebase_server.fastapi.routers.invitation import (
    CollectionInvitationAcceptIn,
    CollectionInvitationIn,
    incoming_accept,
    outgoing_create,
)
from etebase_server.fastapi.routers.member import CollectionMemberModifyAccessLevelIn, member_patch

_COUNTER = itertools.count(1)


def _invite(member, recipient):
    return models.CollectionInvitation.objects.create(
        uid=_uid("invite"), fromMember=member, user=recipient,
        signedEncryptionKey=b"synthetic-signed-key", accessLevel=models.AccessLevels.READ_WRITE,
    )


def _uid(prefix: str) -> str:
    nonce = next(_COUNTER)
    return f"{prefix}{nonce:04d}" + "a" * 24


def _bytes(prefix: str) -> bytes:
    return _uid(prefix).encode("ascii")


def _make_collection(owner):
    collection = models.Collection.objects.create(uid=_uid("col"), owner=owner)
    item = models.CollectionItem.objects.create(uid=collection.uid, collection=collection, version=1)
    collection.main_item = item
    collection.save(update_fields=("main_item",))
    revision = models.CollectionItemRevision.objects.create(
        uid=_uid("rev"),
        stoken=models.Stoken.objects.create(),
        item=item,
        meta=b"{}",
        current=True,
    )
    chunk = models.CollectionItemChunk(uid=_uid("chunk"), collection=collection)
    chunk.chunkFile.save("IGNORED", ContentFile(b"\x00"))
    chunk.save()
    models.RevisionChunkRelation.objects.create(chunk=chunk, revision=revision)
    return collection


def _add_member(user, collection, *, access_level=models.AccessLevels.ADMIN, collection_type: bytes | None = None):
    collection_type_obj, _ = models.CollectionType.objects.get_or_create(
        uid=collection_type if collection_type is not None else _bytes("type"),
        defaults={"owner": user},
    )
    return models.CollectionMember.objects.create(
        collection=collection,
        stoken=models.Stoken.objects.create(),
        user=user,
        accessLevel=access_level,
        encryptionKey=_bytes("key"),
        collectionType=collection_type_obj,
    )


@pytest.mark.django_db(transaction=True)
class TestInvitationLifecycle:
    def test_accept_clears_other_admin_invites_before_later_removal(self, user_factory):
        owner = user_factory(username="test_user_multi_owner")
        admin = user_factory(username="test_user_multi_admin")
        recipient = user_factory(username="test_user_multi_recipient")
        other = user_factory(username="test_user_multi_other")
        col = _make_collection(owner)
        owner_member = _add_member(owner, col)
        admin_member = _add_member(admin, col)
        first, second = _invite(owner_member, recipient), _invite(admin_member, recipient)
        unrelated_user = _invite(owner_member, other)
        other_col = _make_collection(owner)
        unrelated_col = _invite(_add_member(owner, other_col), recipient)
        data = CollectionInvitationAcceptIn(collectionType=b"etebase.vtodo", encryptionKey=b"accepted-key")
        incoming_accept(first.uid, data, queryset=models.CollectionInvitation.objects.filter(user=recipient))
        assert not models.CollectionInvitation.objects.filter(user=recipient, fromMember__collection=col).exists()
        models.CollectionMember.objects.get(user=recipient, collection=col).revoke()
        with pytest.raises(HttpError) as rejected:
            incoming_accept(second.uid, data, queryset=models.CollectionInvitation.objects.filter(user=recipient))
        assert rejected.value.status_code == 404
        assert not models.CollectionMember.objects.filter(user=recipient, collection=col).exists()
        assert set(models.CollectionInvitation.objects.values_list("pk", flat=True)) == {unrelated_user.pk, unrelated_col.pk}

    @pytest.mark.parametrize("removal", ["revoke", "member_delete", "member_leave"])
    def test_removal_clears_old_invites_only_for_affected_recipient_and_collection(self, user_factory, removal):
        from etebase_server.fastapi.routers.member import member_delete, member_leave

        owner = user_factory(username="test_user_remove_owner")
        admin = user_factory(username="test_user_remove_admin")
        recipient = user_factory(username="test_user_remove_recipient")
        other = user_factory(username="test_user_remove_other")
        col = _make_collection(owner)
        owner_member, admin_member = _add_member(owner, col), _add_member(admin, col)
        member = _add_member(recipient, col, access_level=models.AccessLevels.READ_WRITE)
        _invite(owner_member, recipient)
        stale = _invite(admin_member, recipient)
        unrelated_user = _invite(owner_member, other)
        other_col = _make_collection(owner)
        unrelated_col = _invite(_add_member(owner, other_col), recipient)
        if removal == "revoke":
            member.revoke()
        elif removal == "member_delete":
            member_delete(obj=member, user=owner)
        else:
            member_leave(user=recipient, collection=col)
        assert not models.CollectionMember.objects.filter(user=recipient, collection=col).exists()
        assert models.CollectionMemberRemoved.objects.filter(user=recipient, collection=col).exists()
        assert set(models.CollectionInvitation.objects.values_list("pk", flat=True)) == {unrelated_user.pk, unrelated_col.pk}
        with pytest.raises(HttpError) as rejected:
            incoming_accept(stale.uid, CollectionInvitationAcceptIn(collectionType=b"etebase.vtodo", encryptionKey=b"key"),
                            queryset=models.CollectionInvitation.objects.filter(user=recipient))
        assert rejected.value.status_code == 404

    def test_accept_rechecks_invitation_loaded_before_removal(self, user_factory, monkeypatch):
        from etebase_server.fastapi.routers import invitation as router

        owner = user_factory(username="test_user_stale_lookup_owner")
        recipient = user_factory(username="test_user_stale_lookup_recipient")
        col = _make_collection(owner)
        invitation = _invite(_add_member(owner, col), recipient)
        original = router.get_object_or_404
        calls = []

        def removed_between_lookup_and_lock(*args, **kwargs):
            value = original(*args, **kwargs)
            calls.append(value.pk)
            if len(calls) == 1:
                models.CollectionInvitation.objects.filter(pk=value.pk).delete()
            return value

        monkeypatch.setattr(router, "get_object_or_404", removed_between_lookup_and_lock)
        with pytest.raises(HttpError) as rejected:
            incoming_accept(invitation.uid,
                            CollectionInvitationAcceptIn(collectionType=b"etebase.vtodo", encryptionKey=b"key"),
                            queryset=models.CollectionInvitation.objects.filter(user=recipient))
        assert rejected.value.status_code == 404
        assert not models.CollectionMember.objects.filter(user=recipient, collection=col).exists()

    def test_role_edit_rejects_removed_membership(self, user_factory):
        owner = user_factory(username="test_user_role_removed_owner", email="role-removed-owner@example.com")
        recipient = user_factory(username="test_user_role_removed_member", email="role-removed-member@example.com")
        collection = _make_collection(owner)
        _add_member(owner, collection)
        original = _add_member(recipient, collection, access_level=models.AccessLevels.READ_WRITE)
        members = collection.members.filter(user=recipient)
        removed = collection.removed_members.filter(user=recipient)
        members.get(pk=original.pk).revoke()
        tombstone = removed.get()
        tokens = set(models.Stoken.objects.values_list("pk", flat=True))
        data = CollectionMemberModifyAccessLevelIn(accessLevel=models.AccessLevels.READ_ONLY)

        with patch.object(original, "save", side_effect=AssertionError("Attempted to save a removed membership")):
            with pytest.raises(HttpError) as rejected:
                member_patch(data, instance=original, user=owner)

        assert rejected.value.status_code == status.HTTP_404_NOT_FOUND
        assert not members.exists()
        assert removed.values_list("pk", "stoken_id").get() == (tombstone.pk, tombstone.stoken_id)
        assert set(models.Stoken.objects.values_list("pk", flat=True)) == tokens

    def test_role_edit_rejects_original_membership_after_readmission(self, user_factory):
        owner = user_factory(username="test_user_role_readmit_owner", email="role-readmit-owner@example.com")
        recipient = user_factory(username="test_user_role_readmit_member", email="role-readmit-member@example.com")
        collection = _make_collection(owner)
        owner_member = _add_member(owner, collection)
        original = _add_member(recipient, collection, access_level=models.AccessLevels.READ_WRITE)
        original_id = original.pk
        members = collection.members.filter(user=recipient)
        removed = collection.removed_members.filter(user=recipient)
        members.get(pk=original_id).revoke()
        invitation = _invite(owner_member, recipient)
        incoming_accept(
            invitation.uid,
            CollectionInvitationAcceptIn(collectionType=b"etebase.vtodo", encryptionKey=b"accepted-key"),
            queryset=models.CollectionInvitation.objects.filter(user=recipient),
        )
        readmitted = members.get()
        assert readmitted.pk != original_id
        assert not removed.exists()
        tokens = set(models.Stoken.objects.values_list("pk", flat=True))
        data = CollectionMemberModifyAccessLevelIn(accessLevel=models.AccessLevels.READ_ONLY)

        with patch.object(original, "save", side_effect=AssertionError("Attempted to save a removed membership")):
            with pytest.raises(HttpError) as rejected:
                member_patch(data, instance=original, user=owner)

        assert rejected.value.status_code == status.HTTP_404_NOT_FOUND
        assert members.values_list("pk", "accessLevel", "stoken_id").get() == (
            readmitted.pk,
            readmitted.accessLevel,
            readmitted.stoken_id,
        )
        assert not removed.exists()
        assert set(models.Stoken.objects.values_list("pk", flat=True)) == tokens

    def test_revoking_an_already_removed_membership_keeps_the_readmitted_member(self, user_factory):
        owner = user_factory(username="test_user_stale_revoke_owner", email="stale-revoke-owner@example.com")
        recipient = user_factory(username="test_user_stale_revoke_member", email="stale-revoke-member@example.com")
        collection = _make_collection(owner)
        owner_member = _add_member(owner, collection)
        original = _add_member(recipient, collection)
        models.CollectionMember.objects.get(pk=original.pk).revoke()
        incoming_accept(
            _invite(owner_member, recipient).uid,
            CollectionInvitationAcceptIn(collectionType=b"etebase.vtodo", encryptionKey=b"accepted-key"),
            queryset=models.CollectionInvitation.objects.filter(user=recipient),
        )

        original.revoke()

        assert collection.members.filter(user=recipient).exists()
        assert not collection.removed_members.filter(user=recipient).exists()

    def test_role_edit_updates_role_and_allocates_one_token(self, user_factory):
        owner = user_factory(username="test_user_role_edit_owner", email="role-edit-owner@example.com")
        recipient = user_factory(username="test_user_role_edit_member", email="role-edit-member@example.com")
        collection = _make_collection(owner)
        _add_member(owner, collection)
        member = _add_member(recipient, collection, access_level=models.AccessLevels.READ_ONLY)
        tokens = set(models.Stoken.objects.values_list("pk", flat=True))
        data = CollectionMemberModifyAccessLevelIn(accessLevel=models.AccessLevels.READ_WRITE)

        assert member_patch(data, instance=member, user=owner) is None

        member.refresh_from_db()
        assert member.accessLevel == models.AccessLevels.READ_WRITE
        assert member.stoken_id not in tokens
        assert set(models.Stoken.objects.values_list("pk", flat=True)) == tokens | {member.stoken_id}

    def test_role_edit_with_same_role_preserves_token(self, user_factory):
        owner = user_factory(username="test_user_role_noop_owner", email="role-noop-owner@example.com")
        recipient = user_factory(username="test_user_role_noop_member", email="role-noop-member@example.com")
        collection = _make_collection(owner)
        _add_member(owner, collection)
        member = _add_member(recipient, collection, access_level=models.AccessLevels.READ_WRITE)
        old_token_id = member.stoken_id
        tokens = set(models.Stoken.objects.values_list("pk", flat=True))
        data = CollectionMemberModifyAccessLevelIn(accessLevel=models.AccessLevels.READ_WRITE)

        assert member_patch(data, instance=member, user=owner) is None

        member.refresh_from_db()
        assert member.accessLevel == models.AccessLevels.READ_WRITE
        assert member.stoken_id == old_token_id
        assert set(models.Stoken.objects.values_list("pk", flat=True)) == tokens

    def test_accept_creates_member_clears_removed_membership_and_lists_collection(self, user_factory):
        owner = user_factory(username="test_user_share_owner", email="owner@example.com")
        invited = user_factory(username="test_user_share_invited", email="invited@example.com")
        collection = _make_collection(owner)
        owner_member = _add_member(owner, collection)
        invitation = models.CollectionInvitation.objects.create(
            uid=_uid("invite"),
            fromMember=owner_member,
            user=invited,
            signedEncryptionKey=b"signed-key",
            accessLevel=models.AccessLevels.READ_WRITE,
        )
        removed = models.CollectionMemberRemoved.objects.create(
            collection=collection,
            user=invited,
            stoken=models.Stoken.objects.create(),
        )

        incoming_accept(
            invitation.uid,
            CollectionInvitationAcceptIn(collectionType=b"etebase.vtodo", encryptionKey=b"accepted-key"),
            queryset=models.CollectionInvitation.objects.filter(user=invited),
        )

        member = models.CollectionMember.objects.get(collection=collection, user=invited)
        assert member.accessLevel == models.AccessLevels.READ_WRITE
        assert bytes(member.encryptionKey) == b"accepted-key"
        assert bytes(member.collectionType.uid) == b"etebase.vtodo"
        assert not models.CollectionInvitation.objects.filter(pk=invitation.pk).exists()
        assert not models.CollectionMemberRemoved.objects.filter(pk=removed.pk).exists()

        response = collection_list_common(
            models.Collection.objects.filter(members__user=invited),
            invited,
            stoken=None,
            limit=50,
            prefetch="medium",
        )
        assert [item.item.uid for item in response.data] == [collection.uid]
        assert response.data[0].collectionKey == b"accepted-key"
        assert response.data[0].accessLevel == models.AccessLevels.READ_WRITE

    def test_accept_reuses_existing_collection_type_uid(self, user_factory):
        owner = user_factory(username="test_user_type_owner", email="type-owner@example.com")
        invited = user_factory(username="test_user_type_invited", email="type-invited@example.com")
        collection = _make_collection(owner)
        owner_member = _add_member(owner, collection, collection_type=b"etebase.vevent")
        invitation = models.CollectionInvitation.objects.create(
            uid=_uid("invite"),
            fromMember=owner_member,
            user=invited,
            signedEncryptionKey=b"signed-key",
            accessLevel=models.AccessLevels.READ_ONLY,
        )

        incoming_accept(
            invitation.uid,
            CollectionInvitationAcceptIn(collectionType=b"etebase.vevent", encryptionKey=b"accepted-key"),
            queryset=models.CollectionInvitation.objects.filter(user=invited),
        )

        member = models.CollectionMember.objects.get(collection=collection, user=invited)
        assert member.collectionType_id == owner_member.collectionType_id

    def test_outgoing_invite_rejects_already_member_target(self, user_factory):
        owner = user_factory(username="test_user_invite_owner", email="invite-owner@example.com")
        already_member = user_factory(username="test_user_already_member", email="already@example.com")
        collection = _make_collection(owner)
        _add_member(owner, collection)
        _add_member(already_member, collection, access_level=models.AccessLevels.READ_ONLY)

        with pytest.raises(HttpError) as excinfo:
            outgoing_create(
                CollectionInvitationIn(
                    uid=_uid("invite"),
                    version=1,
                    accessLevel=models.AccessLevels.READ_ONLY,
                    username=already_member.username,
                    collection=collection.uid,
                    signedEncryptionKey=b"signed-key",
                ),
                request=type("Request", (), {"path_params": {}})(),
                user=owner,
            )

        assert excinfo.value.status_code == status.HTTP_409_CONFLICT
        assert excinfo.value.code == "already_member"
        assert not models.CollectionInvitation.objects.filter(user=already_member, fromMember__collection=collection).exists()

    def test_incoming_accept_rejects_stale_invite_for_existing_member(self, user_factory):
        owner = user_factory(username="test_user_stale_owner", email="stale-owner@example.com")
        invited = user_factory(username="test_user_stale_invited", email="stale-invited@example.com")
        collection = _make_collection(owner)
        owner_member = _add_member(owner, collection)
        invitation = models.CollectionInvitation.objects.create(
            uid=_uid("invite"),
            fromMember=owner_member,
            user=invited,
            signedEncryptionKey=b"signed-key",
            accessLevel=models.AccessLevels.READ_WRITE,
        )
        _add_member(invited, collection, access_level=models.AccessLevels.READ_ONLY)

        with pytest.raises(HttpError) as excinfo:
            incoming_accept(
                invitation.uid,
                CollectionInvitationAcceptIn(collectionType=b"etebase.vevent", encryptionKey=b"accepted-key"),
                queryset=models.CollectionInvitation.objects.filter(user=invited),
            )

        assert excinfo.value.status_code == status.HTTP_409_CONFLICT
        assert excinfo.value.code == "already_member"
        assert models.CollectionInvitation.objects.filter(pk=invitation.pk).exists()
        assert models.CollectionMember.objects.filter(collection=collection, user=invited).count() == 1

    def test_accept_rejects_invite_from_demoted_admin(self, user_factory):
        owner = user_factory(username="test_user_demote_owner")
        admin = user_factory(username="test_user_demote_admin")
        recipient = user_factory(username="test_user_demote_recipient")
        collection = _make_collection(owner)
        owner_member, admin_member = _add_member(owner, collection), _add_member(admin, collection)
        stale, valid = _invite(admin_member, recipient), _invite(owner_member, recipient)
        member_patch(
            CollectionMemberModifyAccessLevelIn(accessLevel=models.AccessLevels.READ_WRITE), admin_member, owner
        )
        data = CollectionInvitationAcceptIn(collectionType=b"etebase.vevent", encryptionKey=b"accepted-key")
        incoming = models.CollectionInvitation.objects.filter(user=recipient)

        with pytest.raises(PermissionDenied) as rejected:
            incoming_accept(stale.uid, data, queryset=incoming)
        assert rejected.value.code == "sender_not_admin"
        assert not collection.members.filter(user=recipient).exists()

        incoming_accept(valid.uid, data, queryset=incoming)
        assert collection.members.filter(user=recipient).exists()

    def test_only_the_owner_can_change_or_remove_the_owner(self, user_factory):
        from etebase_server.fastapi.routers.member import member_delete

        owner = user_factory(username="test_user_kept_owner")
        admin = user_factory(username="test_user_other_admin")
        collection = _make_collection(owner)
        owner_member, admin_member = _add_member(owner, collection), _add_member(admin, collection)
        read_only = CollectionMemberModifyAccessLevelIn(accessLevel=models.AccessLevels.READ_ONLY)

        with pytest.raises(PermissionDenied) as demoted:
            member_patch(read_only, owner_member, admin)
        with pytest.raises(PermissionDenied) as removed:
            member_delete(owner_member, admin)
        assert demoted.value.code == removed.value.code == "owner_protected"
        owner_member.refresh_from_db()
        assert owner_member.accessLevel == models.AccessLevels.ADMIN

        # The owner still manages everyone, themselves included, and admins still manage each other.
        member_patch(read_only, admin_member, owner)
        admin_member.refresh_from_db()
        assert admin_member.accessLevel == models.AccessLevels.READ_ONLY
        member_patch(read_only, owner_member, owner)
        owner_member.refresh_from_db()
        assert owner_member.accessLevel == models.AccessLevels.READ_ONLY

    def test_demoted_admin_cannot_change_members_or_invite(self, user_factory):
        from etebase_server.fastapi.routers.member import member_delete

        owner = user_factory(username="test_user_admin")
        target = user_factory(username="test_user_target")
        recipient = user_factory(username="test_user_invitee")
        collection = _make_collection(owner)
        actor = _add_member(owner, collection)
        member = _add_member(target, collection)
        routes.verify_collection_admin(collection, owner)
        collection.members.filter(pk=actor.pk).update(accessLevel=models.AccessLevels.READ_WRITE)
        with pytest.raises(PermissionDenied):
            member_patch(CollectionMemberModifyAccessLevelIn(accessLevel=models.AccessLevels.READ_ONLY), member, owner)
        with pytest.raises(PermissionDenied):
            member_delete(member, owner)
        member.refresh_from_db()
        assert member.accessLevel == models.AccessLevels.ADMIN

        data = CollectionInvitationIn(
            uid=_uid("invite"), version=1, accessLevel=models.AccessLevels.READ_ONLY,
            username=recipient.username, collection=collection.uid, signedEncryptionKey=b"signed-key",
        )
        with patch("etebase_server.fastapi.routers.invitation.is_collection_admin", return_value=True):
            with pytest.raises(PermissionDenied):
                outgoing_create(data, type("Request", (), {"path_params": {}})(), owner)
        assert not models.CollectionInvitation.objects.filter(user=recipient).exists()

    @pytest.mark.parametrize("validate_etag", [True, False])
    def test_demoted_writer_cannot_submit_items(self, user_factory, validate_etag):
        writer = user_factory(username="test_user_writer")
        collection = _make_collection(writer)
        actor = _add_member(writer, collection, access_level=models.AccessLevels.READ_WRITE)
        routes.has_write_access(collection, writer)
        collection.members.filter(pk=actor.pk).update(accessLevel=models.AccessLevels.READ_ONLY)
        with pytest.raises(PermissionDenied):
            routes.item_bulk_common(routes.ItemBatchIn(items=[]), writer, None, collection.uid,
                                    validate_etag, BackgroundTasks())

    def test_chunk_cleanup_preserves_original(self, user_factory, settings, tmp_path):
        settings.MEDIA_ROOT = str(tmp_path)
        writer = user_factory(username="test_user_chunk_writer")
        collection = _make_collection(writer)
        actor = _add_member(writer, collection, access_level=models.AccessLevels.READ_WRITE)
        save = async_to_sync(routes.chunk_save)
        uid = _uid("chunk")
        save(uid, collection, ContentFile(b"original"), writer)
        files = {path for path in tmp_path.rglob("*") if path.is_file()}
        assert files
        with pytest.raises(IntegrityError):
            save(uid, collection, ContentFile(b"duplicate"), writer)
        collection.members.filter(pk=actor.pk).update(accessLevel=models.AccessLevels.READ_ONLY)
        with pytest.raises(PermissionDenied):
            save(_uid("other"), collection, ContentFile(b"denied"), writer)
        assert {path for path in tmp_path.rglob("*") if path.is_file()} == files
        with patch.object(routes, "sendfile", side_effect=lambda path: open(path, "rb")):
            with routes.chunk_download(uid, collection) as downloaded:
                assert downloaded.read() == b"original"


@pytest.mark.django_db(transaction=True)
def test_invitation_uid_is_unique_per_recipient(user_factory):
    owner = user_factory(username="test_user_invite_owner")
    recipient = user_factory(username="test_user_invite_target")
    other = user_factory(username="test_user_invite_other")
    first = _invite(_add_member(owner, _make_collection(owner)), recipient)
    second = _add_member(other, _make_collection(other))
    fields = dict(uid=first.uid, fromMember=second, signedEncryptionKey=b"key")
    with pytest.raises(IntegrityError):
        models.CollectionInvitation.objects.create(user=recipient, **fields)
    models.CollectionInvitation.objects.create(user=owner, **fields)
    assert models.CollectionInvitation.objects.get(user=recipient, uid=first.uid) == first


def test_invitation_key_size():
    from pydantic import ValidationError

    fields = dict(uid=_uid("invite"), version=1, accessLevel=models.AccessLevels.READ_WRITE,
                  username="recipient", collection=_uid("col"))
    CollectionInvitationIn(**fields, signedEncryptionKey=b"x" * 4096)
    with pytest.raises(ValidationError):
        CollectionInvitationIn(**fields, signedEncryptionKey=b"x" * 4097)


@pytest.mark.django_db(transaction=True)
def test_migration_preserves_pending_invitations_with_duplicate_ids(user_factory):
    from django.db import connection
    from django.db.migrations.executor import MigrationExecutor

    owner = user_factory(username="test_user_migrate_owner")
    recipient = user_factory(username="test_user_migrate_target")
    first = _invite(_add_member(owner, _make_collection(owner)), recipient)
    second = _invite(_add_member(owner, _make_collection(owner)), recipient)
    executor = MigrationExecutor(connection)
    latest = executor.loader.graph.leaf_nodes()
    try:
        executor.migrate([("django_etebase", "0050_revision_deleted_at")])
        models.CollectionInvitation.objects.filter(pk=second.pk).update(uid=first.uid)
    finally:
        MigrationExecutor(connection).migrate(latest)
    second.refresh_from_db()
    assert second.uid != first.uid
    assert bytes(second.signedEncryptionKey) == b"synthetic-signed-key"
    assert models.CollectionInvitation.objects.get(user=recipient, uid=first.uid) == first
