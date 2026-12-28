"""What the server keeps about automatic backups. The login to the user's cloud is stored sealed.

None of these keys has a database constraint, so an older server image, which does not know the tables,
can still delete an account. The worker removes the rows it leaves behind.
"""

from django.conf import settings
from django.db import models
from django.utils import timezone


class BackupConfig(models.Model):
    """One account's connection to its cloud, and the state of its backups."""

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL, primary_key=True, on_delete=models.CASCADE, db_constraint=False
    )
    # New with every connect. A job started for an older one may not send or store anything any more.
    generation = models.UUIDField()
    kind = models.CharField(max_length=16)
    host = models.CharField(max_length=255)
    # Says whether a new connection uses the same folder, without opening the login.
    target_digest = models.CharField(max_length=64)
    key_version = models.PositiveIntegerField()
    sealed = models.BinaryField()
    interval_days = models.PositiveSmallIntegerField()
    keep = models.PositiveSmallIntegerField()
    state = models.CharField(max_length=16, default="checking")  # checking, active or error
    # Whether this connection has passed its check. Until then every job is a check.
    checked = models.BooleanField(default=False)
    error = models.CharField(max_length=32, blank=True, default="")
    damaged = models.PositiveIntegerField(default=0)
    can_delete = models.BooleanField(default=True)
    # Empty: nothing happens until the user acts.
    next_run_at = models.DateTimeField(null=True, db_index=True)
    lease_id = models.UUIDField(null=True)
    lease_until = models.DateTimeField(null=True)
    attempts = models.PositiveIntegerField(default=0)
    last_attempt_at = models.DateTimeField(null=True)
    # The last complete backup and its size. One with missing data changes neither.
    last_success_at = models.DateTimeField(null=True)
    last_size = models.BigIntegerField(null=True)
    created_at = models.DateTimeField(default=timezone.now)


class BackupFile(models.Model):
    """A file we uploaded. No other file in the user's cloud is ever deleted."""

    config = models.ForeignKey(BackupConfig, related_name="files", on_delete=models.CASCADE, db_constraint=False)
    name = models.CharField(max_length=100)
    size = models.BigIntegerField()
    sha256 = models.CharField(max_length=64)
    damaged = models.PositiveIntegerField()
    state = models.CharField(max_length=16, default="uploading")  # uploading or verified
    created_at = models.DateTimeField(default=timezone.now)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["config", "name"], name="cloud_backup_file_name")]


class BackupUser(models.Model):
    """Limits that must outlive a connection, or disconnecting would reset them."""

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL, primary_key=True, on_delete=models.CASCADE, db_constraint=False
    )
    connect_window_start = models.DateTimeField(null=True)
    connect_count = models.PositiveSmallIntegerField(default=0)
    run_requested_at = models.DateTimeField(null=True)
