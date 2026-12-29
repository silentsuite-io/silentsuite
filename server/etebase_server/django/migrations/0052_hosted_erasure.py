import django.utils.timezone
from django.conf import settings
from django.db import migrations, models


# Both DAV apps normally purge data on deactivation, including bulk SQL updates.
# A reversible reservation must only suspend access. Preserve normal deactivation
# and let the bounded eraser invoke the ORM hooks after Billing accepts.
TRIGGERS = (
    ("outbound_deactivate", "BEFORE"),
    ("hosted_caldav_deactivate", "AFTER"),
    ("hosted_caldav_drop_access", "AFTER"),
)


def configure(apps, editor, *, install=True):
    owner = editor.quote_name(apps.get_model(settings.AUTH_USER_MODEL)._meta.db_table)
    work = editor.quote_name(apps.get_model("django_etebase", "DeletionOperation")._meta.db_table)
    if not install and apps.get_model("django_etebase", "DeletionOperation").objects.using(
        editor.connection.alias
    ).exclude(state="pending").exists():
        raise RuntimeError("Reconcile hosted deletion work before downgrade")
    if editor.connection.vendor == "sqlite":
        if install:
            editor.execute(f"""
                CREATE TRIGGER deletion_identity BEFORE UPDATE ON {owner}
                WHEN NOT OLD.is_active AND EXISTS (
                    SELECT 1 FROM {work} WHERE principal = OLD.id AND state <> 'pending'
                )
                BEGIN SELECT RAISE(ABORT, 'Deletion in progress'); END
            """)
        else:
            editor.execute("DROP TRIGGER deletion_identity")
        return
    if editor.connection.vendor != "postgresql":
        return
    if install:
        editor.execute(f"""
            CREATE FUNCTION deletion_fenced(bigint) RETURNS boolean LANGUAGE sql AS $$
                SELECT EXISTS (SELECT 1 FROM {work} WHERE principal = $1 AND state <> 'pending')
            $$;
            CREATE FUNCTION deletion_identity() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                RAISE EXCEPTION 'Deletion in progress' USING ERRCODE = '23514';
            END;
            $$;
            CREATE TRIGGER deletion_identity BEFORE UPDATE ON {owner}
            FOR EACH ROW WHEN (NOT OLD.is_active AND deletion_fenced(OLD.id))
            EXECUTE FUNCTION deletion_identity()
        """)
    condition = " AND NOT deletion_fenced(OLD.id)" if install else ""
    for trigger, timing in TRIGGERS:
        editor.execute(f"DROP TRIGGER {trigger} ON {owner}")
        editor.execute(f"""
            CREATE TRIGGER {trigger} {timing} UPDATE OF is_active ON {owner}
            FOR EACH ROW WHEN (OLD.is_active AND NOT NEW.is_active{condition})
            EXECUTE FUNCTION {trigger}()
        """)
    if not install:
        editor.execute(f"DROP TRIGGER deletion_identity ON {owner}")
        editor.execute("DROP FUNCTION deletion_identity()")
        editor.execute("DROP FUNCTION deletion_fenced(bigint)")


def uninstall(apps, editor):
    configure(apps, editor, install=False)


class Migration(migrations.Migration):
    dependencies = [
        ("outbound_caldav", "0007_calendar_colors"),
        ("hosted_caldav", "0002_access"),
        # SQLite rebuilds the user table in 0003, dropping attached triggers.
        ("myauth", "0003_auto_20201119_0810"),
        ("django_etebase", "0051_invitation_recipient_uid"),
    ]
    operations = [
        migrations.CreateModel(
            name="DeletionOperation",
            fields=[
                ("operation_id", models.UUIDField(primary_key=True, serialize=False)),
                ("billing_id", models.UUIDField()),
                ("epoch", models.PositiveBigIntegerField()),
                ("principal", models.PositiveBigIntegerField(db_index=True)),
                ("login_version", models.PositiveIntegerField()),
                ("fingerprint", models.CharField(max_length=64)),
                ("created_at", models.DateTimeField(db_index=True, default=django.utils.timezone.now)),
                ("challenge_hash", models.CharField(max_length=64, unique=True, null=True)),
                ("proof_hash", models.CharField(max_length=64, null=True)),
                ("state", models.CharField(max_length=12, default="pending")),
                ("files_after", models.DateTimeField(null=True)),
            ],
            options={"constraints": [
                models.UniqueConstraint(fields=[field], condition=~models.Q(state="pending"), name="deletion_" + field)
                for field in ("principal", "billing_id")
            ]},
        ),
        migrations.AddField(
            model_name="heldusername", name="operation",
            field=models.ForeignKey(null=True, on_delete=models.PROTECT, to="django_etebase.deletionoperation"),
        ),
        migrations.CreateModel(
            name="DeletionFile",
            fields=[
                ("id", models.AutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
                ("operation", models.ForeignKey(on_delete=models.PROTECT, to="django_etebase.deletionoperation")),
                ("name", models.CharField(max_length=150, unique=True)),
            ],
        ),
        migrations.CreateModel(
            name="DeletionRemoval",
            fields=[
                ("id", models.AutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
                ("user", models.ForeignKey(on_delete=models.CASCADE, to=settings.AUTH_USER_MODEL)),
                ("uid", models.CharField(max_length=43)),
                ("stoken", models.OneToOneField(on_delete=models.PROTECT, to="django_etebase.stoken")),
            ],
            options={"unique_together": {("user", "uid")}},
        ),
        migrations.RunPython(configure, uninstall),
    ]
