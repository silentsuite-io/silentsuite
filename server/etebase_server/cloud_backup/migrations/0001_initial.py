import django.db.models.deletion
import django.utils.timezone
from django.conf import settings
from django.db import migrations, models


class Migration(migrations.Migration):
    initial = True

    dependencies = [
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.CreateModel(
            name="BackupConfig",
            fields=[
                (
                    "user",
                    models.OneToOneField(
                        db_constraint=False,
                        on_delete=django.db.models.deletion.CASCADE,
                        primary_key=True,
                        serialize=False,
                        to=settings.AUTH_USER_MODEL,
                    ),
                ),
                ("generation", models.UUIDField()),
                ("kind", models.CharField(max_length=16)),
                ("host", models.CharField(max_length=255)),
                ("target_digest", models.CharField(max_length=64)),
                ("key_version", models.PositiveIntegerField()),
                ("sealed", models.BinaryField()),
                ("interval_days", models.PositiveSmallIntegerField()),
                ("keep", models.PositiveSmallIntegerField()),
                ("state", models.CharField(default="checking", max_length=16)),
                ("checked", models.BooleanField(default=False)),
                ("error", models.CharField(blank=True, default="", max_length=32)),
                ("damaged", models.PositiveIntegerField(default=0)),
                ("can_delete", models.BooleanField(default=True)),
                ("next_run_at", models.DateTimeField(db_index=True, null=True)),
                ("lease_id", models.UUIDField(null=True)),
                ("lease_until", models.DateTimeField(null=True)),
                ("attempts", models.PositiveIntegerField(default=0)),
                ("last_attempt_at", models.DateTimeField(null=True)),
                ("last_success_at", models.DateTimeField(null=True)),
                ("last_size", models.BigIntegerField(null=True)),
                ("created_at", models.DateTimeField(default=django.utils.timezone.now)),
            ],
        ),
        migrations.CreateModel(
            name="BackupUser",
            fields=[
                (
                    "user",
                    models.OneToOneField(
                        db_constraint=False,
                        on_delete=django.db.models.deletion.CASCADE,
                        primary_key=True,
                        serialize=False,
                        to=settings.AUTH_USER_MODEL,
                    ),
                ),
                ("connect_window_start", models.DateTimeField(null=True)),
                ("connect_count", models.PositiveSmallIntegerField(default=0)),
                ("run_requested_at", models.DateTimeField(null=True)),
            ],
        ),
        migrations.CreateModel(
            name="BackupFile",
            fields=[
                ("id", models.AutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
                ("name", models.CharField(max_length=100)),
                ("size", models.BigIntegerField()),
                ("sha256", models.CharField(max_length=64)),
                ("damaged", models.PositiveIntegerField()),
                ("state", models.CharField(default="uploading", max_length=16)),
                ("created_at", models.DateTimeField(default=django.utils.timezone.now)),
                (
                    "config",
                    models.ForeignKey(
                        db_constraint=False,
                        on_delete=django.db.models.deletion.CASCADE,
                        related_name="files",
                        to="cloud_backup.backupconfig",
                    ),
                ),
            ],
            options={
                "constraints": [
                    models.UniqueConstraint(fields=("config", "name"), name="cloud_backup_file_name"),
                ],
            },
        ),
    ]
