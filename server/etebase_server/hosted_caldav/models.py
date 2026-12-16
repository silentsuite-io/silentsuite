import uuid

from django.conf import settings
from django.db import models
from django.db.models import Q
from django.utils import timezone


class DeploymentGate(models.Model):
    id = models.PositiveSmallIntegerField(primary_key=True, default=1)
    enabled = models.BooleanField(default=False)
    generation = models.PositiveBigIntegerField(default=0)
    heartbeat = models.DateTimeField(null=True)

    class Meta:
        constraints = [models.CheckConstraint(condition=Q(id=1), name="hosted_single_gate")]


class SealedRow(models.Model):
    """One authenticated payload per row keeps provider data out of queryable fields."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    key_version = models.PositiveIntegerField()
    nonce = models.BinaryField(max_length=24)
    ciphertext = models.BinaryField()

    class Meta:
        abstract = True


class Source(SealedRow):
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    request_id = models.UUIDField()
    selection_digest = models.CharField(max_length=64)
    epoch = models.PositiveBigIntegerField(default=1)
    revision = models.PositiveBigIntegerField(default=0)
    reset_floor = models.PositiveBigIntegerField(default=0)
    state = models.CharField(max_length=24, default="initializing")
    state_changed_at = models.DateTimeField(default=timezone.now)
    # Lifecycle expiry denies reads. A missed poll only makes the last snapshot stale.
    valid_until = models.DateTimeField(null=True)
    last_success = models.DateTimeField(null=True)
    next_poll = models.DateTimeField(null=True)


class Discovery(SealedRow):
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    # A token refresh preserves this row. Logging out deletes unfinished discovery.
    token = models.ForeignKey("token_auth.AuthToken", on_delete=models.CASCADE)
    expires_at = models.DateTimeField(db_index=True)
    state = models.CharField(max_length=24, default="pending")


class Resource(SealedRow):
    source = models.ForeignKey(Source, on_delete=models.CASCADE)
    version = models.UUIDField(default=uuid.uuid4)
    revision = models.PositiveBigIntegerField(default=0)
    removed_at = models.DateTimeField(null=True)

    class Meta:
        indexes = [models.Index(fields=["source", "revision", "id"], name="hosted_resource_changes")]


class Operation(SealedRow):
    source = models.ForeignKey(Source, on_delete=models.CASCADE)
    op_id = models.UUIDField()
    epoch = models.PositiveBigIntegerField()
    phase = models.CharField(max_length=24, default="queued")
    # Keep the opaque target on the receipt after its resource is removed.
    resource_id = models.UUIDField(null=True)
    created_at = models.DateTimeField(auto_now_add=True)
    dispatch_at = models.DateTimeField(null=True)
    settled_at = models.DateTimeField(null=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["source", "op_id"], name="hosted_source_op")]
        indexes = [models.Index(fields=["source", "phase"], name="hosted_pending_ops")]


class Job(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    source = models.OneToOneField(Source, null=True, on_delete=models.CASCADE)
    discovery = models.OneToOneField(Discovery, null=True, on_delete=models.CASCADE)
    due_at = models.DateTimeField(default=timezone.now, db_index=True)
    lease_id = models.UUIDField(null=True)
    lease_until = models.DateTimeField(null=True)

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=Q(source__isnull=False, discovery__isnull=True)
                | Q(source__isnull=True, discovery__isnull=False),
                name="hosted_one_job_parent",
            ),
        ]


class RequestBudget(models.Model):
    owner = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, primary_key=True)
    requests = models.JSONField(default=list)
    discoveries = models.JSONField(default=list)


class AccessLease(models.Model):
    owner = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, primary_key=True)
    deployment = models.CharField(max_length=64)
    generation = models.PositiveBigIntegerField()
    fence = models.PositiveBigIntegerField(default=0)
    claim_until = models.DateTimeField(null=True)
    granted = models.BooleanField(default=False)
    valid_until = models.DateTimeField(null=True)
    renew_at = models.DateTimeField(null=True)

    class Meta:
        indexes = [
            models.Index(
                fields=["renew_at", "owner"], condition=Q(renew_at__isnull=False), name="hosted_renew_due"
            ),
        ]
