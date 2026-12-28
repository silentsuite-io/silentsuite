import uuid

from django.conf import settings
from django.db import models
from django.db.models import Q


class Grant(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    source = models.ForeignKey("django_etebase.Collection", null=True, on_delete=models.CASCADE)
    hosted_source = models.ForeignKey("hosted_caldav.Source", null=True, on_delete=models.CASCADE)
    contract_version = models.PositiveSmallIntegerField(default=1, db_default=1, editable=False)
    expected_count = models.PositiveSmallIntegerField(default=0, db_default=0)
    active = models.BooleanField(default=False, db_default=False)
    published_hosted = models.JSONField(default=dict, db_default={})
    mode = models.CharField(max_length=9, choices=[("full", "Full detail"), ("scheduler", "Scheduling")])
    username = models.CharField(max_length=43, unique=True)
    salt = models.BinaryField(max_length=32)
    verifier = models.BinaryField(max_length=32)
    label = models.CharField(max_length=100)
    zone = models.CharField(max_length=100)
    fallback_id = models.UUIDField(default=uuid.uuid4, editable=False)
    generation = models.PositiveBigIntegerField(default=0)
    published_token = models.CharField(max_length=43, blank=True)
    published_at = models.DateTimeField(null=True)
    valid_until = models.DateTimeField(null=True)
    coverage_start = models.DateTimeField(null=True)
    coverage_end = models.DateTimeField(null=True)
    busy = models.JSONField(default=list)
    conflicted = models.BooleanField(default=False)
    # Scheduler only: extra busy calendars by uid, sorted, never the destination.
    # Uids rather than foreign keys, so a removed calendar makes the share stale
    # instead of silently shrinking the busy time it covers.
    busy_source_uids = models.JSONField(default=list)
    source_kind = models.CharField(max_length=8, default="events")
    # Full detail only. Keep the chosen order and retain missing source UIDs so
    # a deleted collection invalidates the publication instead of shrinking it.
    extra_sources = models.JSONField(default=list)
    # Owner-approved display names in source order, never refreshed from live metadata.
    calendar_names = models.JSONField(default=list, db_default=[])
    # [] means no consent. A full list of nulls still permits later color changes.
    calendar_colors = models.JSONField(default=list, db_default=[])
    access_level = models.CharField(max_length=10, default="read_write")
    publish_failure = models.CharField(max_length=20, blank=True)
    # {calendar uid: stoken uid} at the last publication, busy-add or copy.
    published_stokens = models.JSONField(default=dict)

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=(
                    Q(contract_version=1, source__isnull=False, hosted_source__isnull=True)
                    | (
                        Q(contract_version=2, source_kind="events", expected_count__range=(1, 8),
                          busy_source_uids=[], extra_sources=[], mode__in=("scheduler", "full"),
                          access_level__in=("read_write", "read_only"))
                        & (Q(source__isnull=True) ^ Q(hosted_source__isnull=True))
                    )
                ),
                name="outbound_contract_anchor",
            )
        ]


class GrantSource(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    grant = models.ForeignKey(Grant, on_delete=models.CASCADE)
    ordinal = models.PositiveSmallIntegerField()
    native_source = models.ForeignKey("django_etebase.Collection", null=True, on_delete=models.CASCADE)
    hosted_source = models.ForeignKey("hosted_caldav.Source", null=True, on_delete=models.CASCADE)
    expected_epoch = models.PositiveBigIntegerField(null=True)
    key_version = models.PositiveIntegerField(null=True)
    nonce = models.BinaryField(max_length=24, null=True)
    ciphertext = models.BinaryField(null=True)

    class Meta:
        ordering = ["ordinal"]
        constraints = [
            models.UniqueConstraint(fields=["grant", "ordinal"], name="outbound_scope_order"),
            models.UniqueConstraint(fields=["grant", "native_source"], name="outbound_scope_native"),
            models.UniqueConstraint(fields=["grant", "hosted_source"], name="outbound_scope_hosted"),
            models.CheckConstraint(
                condition=Q(ordinal__lt=8) & (
                    Q(native_source__isnull=False, hosted_source__isnull=True, expected_epoch__isnull=True,
                      key_version__isnull=True, nonce__isnull=True, ciphertext__isnull=True)
                    | Q(native_source__isnull=True, hosted_source__isnull=False, expected_epoch__isnull=False,
                        expected_epoch__gte=1, key_version__isnull=False, nonce__isnull=False, ciphertext__isnull=False)
                ),
                name="outbound_scope_binding",
            ),
        ]


class SealedGrantRow(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    grant = models.ForeignKey(Grant, on_delete=models.CASCADE)
    source_index = models.PositiveSmallIntegerField(default=0)
    key_version = models.PositiveIntegerField()
    nonce = models.BinaryField(max_length=24)
    ciphertext = models.BinaryField()

    class Meta:
        abstract = True


class DavMapping(SealedGrantRow):
    href_digest = models.CharField(max_length=64)
    size = models.PositiveIntegerField(default=0)
    provider_id = models.UUIDField(null=True)
    provider_version = models.UUIDField(null=True)
    booking_start = models.DateTimeField(null=True)
    booking_end = models.DateTimeField(null=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["grant", "source_index", "href_digest"], name="outbound_mapping_href")
        ]


class Reservation(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    grant = models.ForeignKey(Grant, null=True, on_delete=models.SET_NULL)
    mapping = models.ForeignKey(DavMapping, null=True, on_delete=models.SET_NULL)
    provider_id = models.UUIDField(null=True)
    scope = models.JSONField()
    start = models.DateTimeField()
    end = models.DateTimeField()
    uncertain = models.BooleanField(default=False)
    revision = models.PositiveBigIntegerField(null=True)
    fence = models.DateTimeField(null=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=Q(start__lt=models.F("end")), name="outbound_slot_order")
        ]


class DavReceipt(SealedGrantRow):
    request_hash = models.CharField(max_length=64)
    operation = models.ForeignKey("hosted_caldav.Operation", null=True, on_delete=models.SET_NULL)
    status = models.PositiveSmallIntegerField(default=102)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["grant", "request_hash"], name="outbound_receipt_request")
        ]


class Journal(SealedGrantRow):
    href_digest = models.CharField(max_length=64)
    item_digest = models.CharField(max_length=64)
    request_hash = models.CharField(max_length=64)
    size = models.PositiveIntegerField()
    conflict = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["grant", "source_index", "href_digest"], name="outbound_journal_href")
        ]


class Resource(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    grant = models.ForeignKey(Grant, on_delete=models.CASCADE)
    source_index = models.PositiveSmallIntegerField(default=0)
    href = models.CharField(max_length=128)
    uid = models.CharField(max_length=1024)
    # Null for a scheduler booking that no owner app has copied yet.
    native_uid = models.CharField(max_length=43, null=True)
    native_etag = models.CharField(max_length=43, null=True)
    ics = models.TextField()
    size = models.PositiveIntegerField()
    etag = models.CharField(max_length=64)
    booking_start = models.DateTimeField(null=True)
    booking_end = models.DateTimeField(null=True)
    # Scheduler bookings: version bumps on every recipient write; copied_version
    # is the last version an owner app wrote into the encrypted calendar.
    version = models.PositiveIntegerField(default=1)
    copied_version = models.PositiveIntegerField(default=0)
    cancelled = models.BooleanField(default=False)
    detached = models.BooleanField(default=False)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=("grant", "source_index", "href"), name="outbound_resource_href"),
            models.UniqueConstraint(fields=("grant", "source_index", "uid"), name="outbound_resource_uid"),
            models.UniqueConstraint(fields=("grant", "source_index", "native_uid"), name="outbound_resource_native"),
        ]


class Intent(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    grant = models.ForeignKey(Grant, on_delete=models.CASCADE)
    source_index = models.PositiveSmallIntegerField(default=0)
    kind = models.CharField(max_length=7)
    generation = models.PositiveBigIntegerField()
    source_token = models.CharField(max_length=43)
    href = models.CharField(max_length=128, blank=True)
    href_digest = models.CharField(max_length=64)
    fingerprint = models.CharField(max_length=64)
    uid = models.CharField(max_length=1024, blank=True)
    ics = models.TextField(null=True)
    size = models.PositiveIntegerField(default=0)
    resource_id = models.UUIDField(null=True)
    native_uid = models.CharField(max_length=43, null=True)
    native_etag = models.CharField(max_length=43, null=True)
    expires_at = models.DateTimeField()
    status = models.PositiveSmallIntegerField(default=102)
    retain_until = models.DateTimeField()
    result_etag = models.CharField(max_length=64, blank=True)
    result_revision = models.CharField(max_length=43, blank=True)
    commit_fingerprint = models.CharField(max_length=64, blank=True)
    finished_at = models.DateTimeField(null=True)

    class Meta:
        indexes = [
            models.Index(fields=["grant", "source_index", "href_digest", "finished_at"], name="outbound_intent_href"),
            models.Index(fields=["status", "expires_at"], name="outbound_intent_pending"),
            models.Index(fields=["retain_until"], name="outbound_intent_retention"),
        ]
        constraints = [
            models.UniqueConstraint(
                fields=("grant", "source_index", "href_digest"), condition=Q(status=102), name="outbound_one_pending_href"
            )
        ]


class Pairing(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    code_index = models.BinaryField(max_length=32, unique=True)
    poll_index = models.BinaryField(max_length=32, unique=True)
    salt = models.BinaryField(max_length=32)
    code_verifier = models.BinaryField(max_length=32)
    poll_verifier = models.BinaryField(max_length=32)
    label = models.CharField(max_length=64)
    access_level = models.CharField(max_length=10)
    kinds = models.JSONField()
    created_at = models.DateTimeField()
    expires_at = models.DateTimeField(db_index=True)
    next_poll_at = models.DateTimeField()
    state = models.CharField(max_length=9, default="pending")
    # Only pickup removes this link without also deleting the grant.
    grant = models.OneToOneField(Grant, null=True, on_delete=models.CASCADE)

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=Q(state__in=("pending", "denied"), grant__isnull=True)
                | Q(state__in=("preparing", "ready"), grant__isnull=False),
                name="outbound_pairing_state",
            )
        ]


# Register here so worker, management commands and HTTP share the same purge
# behavior even when the DAV router is disabled. Imports in handlers are lazy
# because loading FastAPI during Django model discovery is unsafe.
def _grant_deleting(sender, instance, **kwargs):
    if instance.contract_version == 2:
        from .grants_v2 import before_removal

        before_removal(instance)


def _source_deleting(sender, instance, **kwargs):
    # Django collects anchor cascades itself. A source at any other ordinal
    # must also remove the parent grant, never just shrink its selected set.
    field = "hosted_source" if sender._meta.label_lower == "hosted_caldav.source" else "native_source"
    ids = GrantSource.objects.filter(ordinal__gt=0, **{field: instance}).values("grant_id")
    Grant.objects.filter(contract_version=2, pk__in=ids).delete()


def _hosted_saved(sender, instance, created, raw, **kwargs):
    if not created and not raw:
        from .grants_v2 import hosted_saved

        hosted_saved(instance)


def access_lost(member):
    """The account lost admin rights: remove its shares and their readable copies."""
    grants = Grant.objects.filter(owner_id=member.user_id)
    if not grants.exists():
        return
    grants.filter(contract_version=2, grantsource__native_source_id=member.collection_id).delete()
    if member.collection.owner_id != member.user_id:
        from .control import access_lost as end_shares

        end_shares(member.user_id, member.collection)


def _membership_changed(sender, instance, signal, **kwargs):
    from etebase_server.django.models import AccessLevels

    if signal is models.signals.post_save and (kwargs.get("created") or instance.accessLevel == AccessLevels.ADMIN):
        return
    access_lost(instance)


def _revision_saved(sender, instance, raw, **kwargs):
    if raw or not instance.current or not instance.deleted:
        return
    Grant.objects.filter(contract_version=2, grantsource__native_source__main_item_id=instance.item_id).delete()


def _account_saved(sender, instance, raw, **kwargs):
    if not raw and not instance.is_active:
        Grant.objects.filter(contract_version=2, owner=instance).delete()
        Reservation.objects.filter(owner=instance).delete()


models.signals.pre_delete.connect(_grant_deleting, sender=Grant)
models.signals.pre_delete.connect(_source_deleting, sender="hosted_caldav.Source")
models.signals.pre_delete.connect(_source_deleting, sender="django_etebase.Collection")
models.signals.post_save.connect(_hosted_saved, sender="hosted_caldav.Source")
models.signals.post_save.connect(_membership_changed, sender="django_etebase.CollectionMember")
models.signals.pre_delete.connect(_membership_changed, sender="django_etebase.CollectionMember")
models.signals.post_save.connect(_revision_saved, sender="django_etebase.CollectionItemRevision")
models.signals.post_save.connect(_account_saved, sender=settings.AUTH_USER_MODEL)
