"""Required data disposition for a new, accepted hosted account deletion.

This is a schema review guard. It neither performs deletion nor proves cleanup.
Each entry covers the entire matching row, including sealed data. Keep unrelated
accounts and shared infrastructure. Review payload writers separately when the
meaning of existing JSON, session data or sealed fields changes.
"""

import pytest
from django.apps import apps
from django.contrib.auth import get_user_model
from django.db import connection, models

# Physical table -> (required handling, complete column list). Mark account
# relations even without a database constraint. Bare identifiers stay explicit.
INVENTORY = {
    "auth_group": ("Keep shared roles", "id name"),
    "auth_permission": ("Keep shared permissions", "id name content_type_id codename"),
    "auth_group_permissions": ("Keep role permissions", "id group_id permission_id"),
    "django_content_type": ("Keep model metadata", "id app_label model"),
    "django_admin_log": (
        "Erase actor rows and attributable target records, including object representations and change messages",
        "id action_time user_id:user content_type_id object_id object_repr action_flag change_message",
    ),
    "django_session": (
        "Invalidate and erase sessions bound by the decoded authentication user ID",
        "session_key session_data expire_date",
    ),
    "myauth_user": (
        "Erase the pinned principal last, after draining dependents",
        "id password last_login is_superuser username first_name last_name email is_staff is_active date_joined",
    ),
    "myauth_user_groups": ("Erase memberships", "id user_id:user group_id"),
    "myauth_user_user_permissions": ("Erase grants", "id user_id:user permission_id"),
    "token_auth_authtoken": (
        "Revoke and erase sessions and refresh grants",
        "id key user_id:user created expiry refresh_digest generation",
    ),
    "django_etebase_userinfo": (
        "Erase keys and encrypted profile",
        "owner_id:user version loginPubkey pubkey encryptedContent salt login_version",
    ),
    "django_etebase_hostedaccount": (
        "Erase own row and bump revisions for affected surviving recipients",
        "user_id:user legacy revision",
    ),
    "django_etebase_billinglinkproof": (
        "Invalidate and erase link proofs",
        "id proof_hash user_id:user audience expires_at consumed_at",
    ),
    "django_etebase_loginemailchange": (
        "Resolve pending changes and erase history and proofs",
        "id user_id:user old_username new_username from_version login_pubkey_hash challenge_hash handoff_hash "
        "grant_hash status refusal created_at expires_at ended_at committed_version committed_at acknowledged_at",
    ),
    "django_etebase_heldusername": (
        "Reserve current and former names until final acknowledgment, then release. Keep preexisting orphan holds",
        "id name user_id:user",
    ),
    "django_etebase_signuppass": (
        "Erase attributable passes by locked current and held email names. Preserve unrelated pending destinations",
        "id pass_hash legacy email created_at expires_at consumed_at",
    ),
    "django_etebase_mfastate": (
        "Erase factors and pending enrollment",
        "id user_id:user totp_secret encryption_key_version totp_enabled_at last_accepted_totp_step "
        "totp_pending_expires_at enrollment_token_hash webauthn_handle registration_challenge registration_expires_at "
        "registration_origin registration_totp_at registration_session_hash failed_attempts locked_until created_at updated_at",
    ),
    "django_etebase_mfasecuritykey": (
        "Erase registered keys",
        "id user_id:user credential_id public_key sign_count transports rp_id name created_at last_used_at",
    ),
    "django_etebase_mfarecoverycode": ("Erase codes", "id user_id:user code_hash batch_id created_at consumed_at"),
    "django_etebase_mfapendinglogin": (
        "Invalidate and erase challenges",
        "id user_id:user challenge_hash expires_at consumed_at webauthn_challenge webauthn_origin refreshable "
        "attempts last_attempt_at created_at",
    ),
    "django_etebase_mfaratelimitevent": (
        "Erase linked events. Never attribute anonymous events by shared network",
        "id user_id:user scope ip_hash created_at",
    ),
    "django_etebase_stoken": ("Keep opaque sync cursors", "id uid"),
    "django_etebase_collectiontype": (
        "Transfer types referenced by surviving memberships to a surviving member and erase the rest",
        "id owner_id:user uid",
    ),
    "django_etebase_collection": ("Erase owned collections only", "id main_item_id uid owner_id:user"),
    "django_etebase_collectionmember": (
        "Remove own and owned-collection memberships with access-loss hooks and recipient notifications",
        "id preferred paused stoken_id collection_id user_id:user encryptionKey collectionType_id accessLevel",
    ),
    "django_etebase_collectionmemberremoved": (
        "Erase departing recipient rows. For lost collections preserve only surviving recipient, UID and cursor "
        "until rejoin or recipient deletion",
        "id stoken_id collection_id user_id:user",
    ),
    "django_etebase_collectioninvitation": (
        "Erase incoming invitations and those sent by removed memberships",
        "id uid version fromMember_id user_id:user signedEncryptionKey accessLevel",
    ),
    "django_etebase_collectionitem": ("Erase owned collection items", "id uid collection_id version encryptionKey"),
    "django_etebase_collectionitemrevision": (
        "Erase all owned item history including trash",
        "id stoken_id uid item_id meta current deleted deleted_at",
    ),
    "django_etebase_revisionchunkrelation": ("Erase owned revision links", "id chunk_id revision_id"),
    "django_etebase_collectionitemchunk": (
        "Manifest exact paths before row removal and verify stored bytes gone, including staged and unlinked chunks",
        "id uid collection_id chunkFile byte_size staged_until",
    ),
    "django_etebase_hostedupload": (
        "Drain uploads, manifest exact names and verify staged bytes gone",
        "name owner_id:user size expires",
    ),
    "django_etebase_calendarwakeuser": ("Erase wake budget", "user_id:user verify_window_started verify_count"),
    "django_etebase_calendarwakeregistration": (
        "Stop delivery and erase registration and push keys",
        "id session_id user_id:user enrollment_id nonce version endpoint p256dh auth active checked_stoken "
        "next_attempt_at attempts last_error expires_at",
    ),
    "django_etebase_calendarwakecollection": (
        "Erase links for removed registrations or collections",
        "id registration_id collection_id",
    ),
    "hosted_caldav_deploymentgate": ("Keep deployment state", "id enabled generation heartbeat"),
    "hosted_caldav_source": (
        "Drain access, erase credentials and source, preserve remote calendar",
        "id key_version nonce ciphertext owner_id:user request_id selection_digest epoch revision reset_floor "
        "state state_changed_at valid_until last_success next_poll",
    ),
    "hosted_caldav_discovery": (
        "Erase pending discoveries and credentials",
        "id key_version nonce ciphertext owner_id:user token_id expires_at state",
    ),
    "hosted_caldav_resource": (
        "Erase cached source resources",
        "id key_version nonce ciphertext source_id version revision removed_at",
    ),
    "hosted_caldav_operation": (
        "Settle and erase source operations",
        "id key_version nonce ciphertext source_id op_id epoch phase resource_id created_at dispatch_at settled_at",
    ),
    "hosted_caldav_job": (
        "Fence claims, drain and erase source and discovery jobs",
        "id source_id discovery_id due_at lease_id lease_until",
    ),
    "hosted_caldav_requestbudget": ("Erase budgets", "owner_id:user requests:json discoveries:json"),
    "hosted_caldav_accesslease": (
        "Fence and erase leases",
        "owner_id:user deployment generation fence claim_until granted valid_until renew_at",
    ),
    "outbound_caldav_grant": (
        "Revoke and erase owned grants. Apply access loss to other grants including secondary JSON sources and busy data",
        "id owner_id:user source_id hosted_source_id contract_version expected_count active published_hosted:json "
        "mode username salt verifier label zone fallback_id generation published_token published_at valid_until "
        "coverage_start coverage_end busy:json conflicted busy_source_uids:json source_kind extra_sources:json "
        "access_level publish_failure published_stokens:json calendar_names:json calendar_colors:json",
    ),
    "outbound_caldav_grantsource": (
        "Erase revoked grant sources and handle non-anchor source loss before removal",
        "id grant_id ordinal native_source_id hosted_source_id expected_epoch key_version nonce ciphertext",
    ),
    "outbound_caldav_davmapping": (
        "Erase grant mappings",
        "id grant_id source_index key_version nonce ciphertext href_digest size provider_id provider_version "
        "booking_start booking_end",
    ),
    "outbound_caldav_reservation": (
        "Erase owned reservations even if detached. Preserve other owners' uncertain booking holds safely",
        "id owner_id:user grant_id mapping_id provider_id scope:json start end uncertain revision fence",
    ),
    "outbound_caldav_davreceipt": (
        "Erase grant receipts",
        "id grant_id source_index key_version nonce ciphertext request_hash operation_id status created_at",
    ),
    "outbound_caldav_journal": (
        "Erase grant journal",
        "id grant_id source_index key_version nonce ciphertext href_digest item_digest request_hash size conflict created_at",
    ),
    "outbound_caldav_resource": (
        "Erase grant resources including detached copies",
        "id grant_id source_index href uid native_uid native_etag ics size etag booking_start booking_end "
        "version copied_version cancelled detached",
    ),
    "outbound_caldav_intent": (
        "Drain and erase grant intents and results",
        "id grant_id source_index kind generation source_token href href_digest fingerprint uid ics size resource_id "
        "native_uid native_etag expires_at status retain_until result_etag result_revision commit_fingerprint finished_at",
    ),
    "outbound_caldav_pairing": (
        "Invalidate pickup and erase grant pairings. Leave unbound requests to expire",
        "id code_index poll_index salt code_verifier poll_verifier label access_level kinds:json created_at "
        "expires_at next_poll_at state grant_id",
    ),
}

# The operation, storage manifest, recipient notifications and name holds
# must be reviewed together when the hosted deletion schema is installed.
DELETION_INVENTORY = {
    "django_etebase_deletionoperation": (
        "Discard expired pending proofs. Keep reserved work until reconciled and accepted bindings through "
        "final acknowledgment, then erase the operation",
        "operation_id billing_id epoch principal login_version fingerprint created_at challenge_hash proof_hash state files_after",
    ),
    "django_etebase_deletionfile": (
        "Erase each operation's exact path only after verifying the stored bytes are absent",
        "id operation_id name",
    ),
    "django_etebase_deletionremoval": (
        "Keep only the surviving recipient, collection UID and cursor until rejoin or recipient deletion",
        "id user_id:user uid stoken_id",
    ),
}

# The backup app can be present without persistent models. Once any of its
# tables exist, require the entire reviewed set, including the bare user ID.
BACKUP_INVENTORY = {
    "cloud_backup_backupconfig": (
        "Fence setup and claims, drain leases and delete through the credential revocation hook",
        "user_id:user generation kind host target_digest key_version sealed interval_days keep state checked error "
        "damaged can_delete next_run_at lease_id lease_until attempts last_attempt_at last_success_at last_size "
        "created_at",
    ),
    "cloud_backup_backupfile": (
        "Erase inventory and verify hosted bytes gone. Leave files in the customer's cloud",
        "id config_id name size sha256 damaged state created_at",
    ),
    "cloud_backup_backupuser": (
        "Erase limits",
        "user_id:user connect_window_start connect_count run_requested_at",
    ),
}
DRIVE_INVENTORY = {
    "cloud_backup_pendingrevoke": (
        "Settle all credentials by bare user ID, including old ones. Verify revocation or expire under the lease "
        "guard after 24 hours, alert on age and verify no sealed token remains",
        "id user_id account_digest key_version sealed created_at attempts next_try_at",
    ),
}


def _column(field):
    if field.related_model is get_user_model():
        return f"{field.column}:user"
    if isinstance(field, models.JSONField):
        return f"{field.column}:json"
    return field.column


def _inventory():
    expected = INVENTORY.copy()
    tables = {model._meta.db_table for model in apps.get_models()}
    if tables & DELETION_INVENTORY.keys():
        expected.update(DELETION_INVENTORY)
        handling, columns = expected["django_etebase_heldusername"]
        expected["django_etebase_heldusername"] = (handling, columns + " operation_id")
    if tables & BACKUP_INVENTORY.keys():
        expected.update(BACKUP_INVENTORY)
    if tables & DRIVE_INVENTORY.keys():
        expected.update(DRIVE_INVENTORY)
        for table, fields in (("cloud_backup_backupconfig", " previous_digest folder_id"),
                              ("cloud_backup_backupfile", " remote_id")):
            handling, columns = expected[table]
            expected[table] = handling, columns + fields
    return expected


def test_hosted_deletion_model_inventory():
    # Include automatic many-to-many tables and relations with db_constraint=False.
    registered = {
        model._meta.db_table: {_column(field) for field in model._meta.local_concrete_fields}
        for model in apps.get_models(include_auto_created=True)
    }
    expected = _inventory()
    assert set(registered) == set(expected)
    for table, (handling, columns) in expected.items():
        assert handling.strip(), table
        assert registered[table] == set(columns.split()), table


@pytest.mark.django_db
def test_hosted_deletion_migrated_tables():
    # The migration recorder lives outside the application registry.
    expected = {**_inventory(), "django_migrations": ("Keep schema history", "id app name applied")}
    schema = connection.introspection
    with connection.cursor() as cursor:
        assert set(schema.table_names(cursor)) == set(expected)
        for table, (_, columns) in expected.items():
            actual = {field.name for field in schema.get_table_description(cursor, table)}
            assert actual == {column.split(":")[0] for column in columns.split()}, table
