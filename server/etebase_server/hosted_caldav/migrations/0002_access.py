from django.conf import settings
from django.db import migrations, models


def install(apps, schema_editor):
    if schema_editor.connection.vendor != "postgresql":
        return
    owner = schema_editor.quote_name(apps.get_model(settings.AUTH_USER_MODEL)._meta.db_table)
    # A bulk deactivation followed by immediate reactivation must force a new check.
    schema_editor.execute("""
        CREATE FUNCTION hosted_caldav_drop_access() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            DELETE FROM hosted_caldav_accesslease WHERE owner_id = NEW.id;
            RETURN NEW;
        END;
        $$
    """)
    schema_editor.execute(f"""
        CREATE TRIGGER hosted_caldav_drop_access
        AFTER UPDATE OF is_active ON {owner}
        FOR EACH ROW WHEN (OLD.is_active AND NOT NEW.is_active)
        EXECUTE FUNCTION hosted_caldav_drop_access()
    """)


def uninstall(apps, schema_editor):
    if schema_editor.connection.vendor != "postgresql":
        return
    owner = schema_editor.quote_name(apps.get_model(settings.AUTH_USER_MODEL)._meta.db_table)
    schema_editor.execute(f"DROP TRIGGER hosted_caldav_drop_access ON {owner}")
    schema_editor.execute("DROP FUNCTION hosted_caldav_drop_access()")


class Migration(migrations.Migration):
    dependencies = [("hosted_caldav", "0001_initial")]

    operations = [
        migrations.CreateModel(
            name="AccessLease",
            fields=[
                ("owner", models.OneToOneField(
                    on_delete=models.CASCADE, primary_key=True, serialize=False, to=settings.AUTH_USER_MODEL
                )),
                ("deployment", models.CharField(max_length=64)),
                ("generation", models.PositiveBigIntegerField()),
                ("fence", models.PositiveBigIntegerField(default=0)),
                ("claim_until", models.DateTimeField(null=True)),
                ("granted", models.BooleanField(default=False)),
                ("valid_until", models.DateTimeField(null=True)),
            ],
        ),
        migrations.RunPython(install, uninstall),
    ]
