"""What the server keeps about automatic backups. The login to the user's cloud is stored sealed.

None of these keys has a database constraint, so an older server image, which does not know the tables,
can still delete an account. The worker removes the rows it leaves behind.
"""

from django.conf import settings
from django.db import models
from django.db.models.signals import pre_delete
from django.dispatch import receiver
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
    # Says whether a new connection uses the same folder, without opening the login. For Google Drive a one-way
    # digest of the Google account's opaque id, which only the worker learns. Empty until then.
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
    # Google Drive only, and empty otherwise. Older server images do not know these two and must be able to
    # add rows. The first is the digest of the account that `files` and `folder_id` belong to.
    previous_digest = models.CharField(max_length=64, null=True)
    folder_id = models.CharField(max_length=128, null=True)


class BackupFile(models.Model):
    """A file we uploaded. No other file in the user's cloud is ever deleted."""

    config = models.ForeignKey(BackupConfig, related_name="files", on_delete=models.CASCADE, db_constraint=False)
    name = models.CharField(max_length=100)
    size = models.BigIntegerField()
    sha256 = models.CharField(max_length=64)
    damaged = models.PositiveIntegerField()
    state = models.CharField(max_length=16, default="uploading")  # uploading or verified
    created_at = models.DateTimeField(default=timezone.now)
    # The id of a file in Google Drive, where a name can occur more than once.
    remote_id = models.CharField(max_length=128, null=True)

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


class PendingRevoke(models.Model):
    """A permission for a Google account that we no longer use. The worker gives it back and deletes the row.

    Only the worker can open the permission, so the server that answers requests can only put it here.
    """

    user_id = models.BigIntegerField(db_index=True)  # No relation: the account may be gone.
    account_digest = models.CharField(max_length=64)  # Like target_digest.
    key_version = models.PositiveIntegerField()
    sealed = models.BinaryField()
    created_at = models.DateTimeField(default=timezone.now)
    attempts = models.PositiveIntegerField(default=0)
    next_try_at = models.DateTimeField(default=timezone.now, db_index=True)

    @classmethod
    def take_from(cls, config):
        """Call before the connection's row is deleted or gets another login, with that row locked."""
        if config.kind == "gdrive":
            cls.objects.create(
                user_id=config.pk, account_digest=config.target_digest, key_version=config.key_version,
                sealed=config.sealed,
            )


@receiver(pre_delete, sender=BackupConfig)
def _keep_permission_to_revoke(instance, **_):
    """However a connection is deleted: by its user, with the account, or as a leftover of a deleted account."""
    if instance.kind == "gdrive":
        # The worker may have stored the permission after this row was read.
        config = BackupConfig.objects.select_for_update().filter(pk=instance.pk).first()
        if config is not None:
            PendingRevoke.take_from(config)
