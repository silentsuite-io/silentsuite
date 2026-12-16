import uuid

from django.conf import settings
from django.db import migrations, models
from django.db.models import Q
from django.utils import timezone


def sealed_fields():
    return [
        ("id", models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
        ("key_version", models.PositiveIntegerField()),
        ("nonce", models.BinaryField(max_length=24)),
        ("ciphertext", models.BinaryField()),
    ]


def initialize(apps, schema_editor):
    gate = apps.get_model("hosted_caldav", "DeploymentGate")
    gate.objects.using(schema_editor.connection.alias).create(id=1)
    if schema_editor.connection.vendor != "postgresql":
        return
    # Bulk deactivation bypasses Django signals. Delete the dependents explicitly
    # because Django's on_delete cascade runs in the ORM, not in PostgreSQL.
    owner = schema_editor.quote_name(apps.get_model(settings.AUTH_USER_MODEL)._meta.db_table)
    schema_editor.execute("""
        CREATE FUNCTION hosted_caldav_deactivate() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            DELETE FROM hosted_caldav_requestbudget WHERE owner_id = NEW.id;
            DELETE FROM hosted_caldav_job WHERE
                source_id IN (SELECT id FROM hosted_caldav_source WHERE owner_id = NEW.id)
                OR discovery_id IN (SELECT id FROM hosted_caldav_discovery WHERE owner_id = NEW.id);
            DELETE FROM hosted_caldav_operation WHERE
                source_id IN (SELECT id FROM hosted_caldav_source WHERE owner_id = NEW.id);
            DELETE FROM hosted_caldav_resource WHERE
                source_id IN (SELECT id FROM hosted_caldav_source WHERE owner_id = NEW.id);
            DELETE FROM hosted_caldav_source WHERE owner_id = NEW.id;
            DELETE FROM hosted_caldav_discovery WHERE owner_id = NEW.id;
            RETURN NEW;
        END;
        $$
    """)
    schema_editor.execute(f"""
        CREATE TRIGGER hosted_caldav_deactivate
        AFTER UPDATE OF is_active ON {owner}
        FOR EACH ROW WHEN (OLD.is_active AND NOT NEW.is_active)
        EXECUTE FUNCTION hosted_caldav_deactivate()
    """)


def uninstall(apps, schema_editor):
    for model in ("Source", "Discovery"):
        if apps.get_model("hosted_caldav", model).objects.using(schema_editor.connection.alias).exists():
            raise RuntimeError("Disconnect hosted calendars and clear pending discoveries before downgrading.")
    if schema_editor.connection.vendor == "postgresql":
        owner = schema_editor.quote_name(apps.get_model(settings.AUTH_USER_MODEL)._meta.db_table)
        schema_editor.execute(f"DROP TRIGGER hosted_caldav_deactivate ON {owner}")
        schema_editor.execute("DROP FUNCTION hosted_caldav_deactivate()")


class Migration(migrations.Migration):
    initial = True
    dependencies = [
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
        ("token_auth", "0002_session_refresh"),
    ]

    operations = [
        migrations.CreateModel(
            name="DeploymentGate",
            fields=[
                ("id", models.PositiveSmallIntegerField(default=1, primary_key=True, serialize=False)),
                ("enabled", models.BooleanField(default=False)),
                ("generation", models.PositiveBigIntegerField(default=0)),
                ("heartbeat", models.DateTimeField(null=True)),
            ],
            options={"constraints": [models.CheckConstraint(condition=Q(id=1), name="hosted_single_gate")]},
        ),
        migrations.CreateModel(
            name="Source",
            fields=sealed_fields() + [
                ("owner", models.ForeignKey(on_delete=models.CASCADE, to=settings.AUTH_USER_MODEL)),
                ("request_id", models.UUIDField()),
                ("selection_digest", models.CharField(max_length=64)),
                ("epoch", models.PositiveBigIntegerField(default=1)),
                ("revision", models.PositiveBigIntegerField(default=0)),
                ("reset_floor", models.PositiveBigIntegerField(default=0)),
                ("state", models.CharField(default="initializing", max_length=24)),
                ("state_changed_at", models.DateTimeField(default=timezone.now)),
                ("valid_until", models.DateTimeField(null=True)),
                ("last_success", models.DateTimeField(null=True)),
                ("next_poll", models.DateTimeField(null=True)),
            ],
        ),
        migrations.CreateModel(
            name="Discovery",
            fields=sealed_fields() + [
                ("owner", models.ForeignKey(on_delete=models.CASCADE, to=settings.AUTH_USER_MODEL)),
                ("token", models.ForeignKey(on_delete=models.CASCADE, to="token_auth.authtoken")),
                ("expires_at", models.DateTimeField(db_index=True)),
                ("state", models.CharField(default="pending", max_length=24)),
            ],
        ),
        migrations.CreateModel(
            name="Resource",
            fields=sealed_fields() + [
                ("source", models.ForeignKey(on_delete=models.CASCADE, to="hosted_caldav.source")),
                ("version", models.UUIDField(default=uuid.uuid4)),
                ("revision", models.PositiveBigIntegerField(default=0)),
                ("removed_at", models.DateTimeField(null=True)),
            ],
            options={
                "indexes": [models.Index(fields=["source", "revision", "id"], name="hosted_resource_changes")],
            },
        ),
        migrations.CreateModel(
            name="Operation",
            fields=sealed_fields() + [
                ("source", models.ForeignKey(on_delete=models.CASCADE, to="hosted_caldav.source")),
                ("op_id", models.UUIDField()),
                ("epoch", models.PositiveBigIntegerField()),
                ("phase", models.CharField(default="queued", max_length=24)),
                ("resource_id", models.UUIDField(null=True)),
                ("created_at", models.DateTimeField(auto_now_add=True)),
                ("dispatch_at", models.DateTimeField(null=True)),
                ("settled_at", models.DateTimeField(null=True)),
            ],
            options={
                "constraints": [models.UniqueConstraint(fields=["source", "op_id"], name="hosted_source_op")],
                "indexes": [models.Index(fields=["source", "phase"], name="hosted_pending_ops")],
            },
        ),
        migrations.CreateModel(
            name="Job",
            fields=[
                ("id", models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ("source", models.OneToOneField(null=True, on_delete=models.CASCADE, to="hosted_caldav.source")),
                ("discovery", models.OneToOneField(null=True, on_delete=models.CASCADE, to="hosted_caldav.discovery")),
                ("due_at", models.DateTimeField(db_index=True, default=timezone.now)),
                ("lease_id", models.UUIDField(null=True)),
                ("lease_until", models.DateTimeField(null=True)),
            ],
            options={"constraints": [
                models.CheckConstraint(
                    condition=Q(source__isnull=False, discovery__isnull=True)
                    | Q(source__isnull=True, discovery__isnull=False),
                    name="hosted_one_job_parent",
                )
            ]},
        ),
        migrations.CreateModel(
            name="RequestBudget",
            fields=[
                ("owner", models.OneToOneField(
                    on_delete=models.CASCADE, primary_key=True, serialize=False, to=settings.AUTH_USER_MODEL
                )),
                ("requests", models.JSONField(default=list)),
                ("discoveries", models.JSONField(default=list)),
            ],
        ),
        migrations.RunPython(initialize, uninstall),
    ]
