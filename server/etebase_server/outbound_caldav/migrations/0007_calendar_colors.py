from django.db import migrations, models


def restore_trigger(apps, schema_editor):
    # SQLite can rebuild the table on either column change, dropping the 0005 trigger.
    if schema_editor.connection.vendor == "sqlite":
        schema_editor.execute("""
            CREATE TRIGGER IF NOT EXISTS outbound_immutable BEFORE UPDATE OF contract_version ON outbound_caldav_grant
            WHEN OLD.contract_version != NEW.contract_version
            BEGIN SELECT RAISE(ABORT, 'immutable contract'); END
        """)


class Migration(migrations.Migration):
    dependencies = [("outbound_caldav", "0006_calendar_names")]

    operations = [
        migrations.RunPython(migrations.RunPython.noop, restore_trigger),
        migrations.AddField(
            model_name="grant",
            name="calendar_colors",
            field=models.JSONField(default=list, db_default=[]),
        ),
        migrations.RunPython(restore_trigger, migrations.RunPython.noop),
    ]
