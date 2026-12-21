from django.conf import settings
from django.db import migrations, models
from django.utils import timezone


def set_delete_action(apps, editor, action):
    # Older servers do not know to collect these rows when deleting a user.
    if editor.connection.vendor != "postgresql":
        return
    key = apps.get_model("django_etebase", "MfaSecurityKey")
    field = key._meta.get_field("user")
    quote = editor.quote_name
    table = quote(key._meta.db_table)
    user = quote(field.related_model._meta.db_table)
    column = quote(field.target_field.column)
    with editor.connection.cursor() as cursor:
        constraints = editor.connection.introspection.get_constraints(cursor, key._meta.db_table)
    (fk,) = [quote(name) for name, info in constraints.items() if info["foreign_key"]]
    editor.execute(
        f"ALTER TABLE {table} DROP CONSTRAINT {fk}, ADD CONSTRAINT {fk} "
        f"FOREIGN KEY (user_id) REFERENCES {user} ({column}) ON DELETE {action} DEFERRABLE INITIALLY DEFERRED"
    )


def cascade(apps, editor):
    set_delete_action(apps, editor, "CASCADE")


def restore(apps, editor):
    set_delete_action(apps, editor, "NO ACTION")


class Migration(migrations.Migration):
    dependencies = [("django_etebase", "0046_hosted_account")]

    operations = [
        migrations.AddField("mfastate", "webauthn_handle", models.BinaryField(max_length=32, null=True)),
        migrations.AddField("mfastate", "registration_challenge", models.BinaryField(max_length=32, null=True)),
        migrations.AddField("mfastate", "registration_expires_at", models.DateTimeField(null=True)),
        migrations.AddField("mfastate", "registration_origin", models.CharField(max_length=270, null=True)),
        migrations.AddField("mfastate", "registration_totp_at", models.DateTimeField(null=True)),
        migrations.AddField("mfastate", "registration_session_hash", models.CharField(max_length=64, null=True)),
        migrations.AddField("mfapendinglogin", "webauthn_challenge", models.BinaryField(max_length=32, null=True)),
        migrations.AddField("mfapendinglogin", "webauthn_origin", models.CharField(max_length=270, null=True)),
        migrations.CreateModel(
            name="MfaSecurityKey",
            fields=[
                ("id", models.AutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
                ("credential_id", models.BinaryField(max_length=1023, unique=True)),
                ("public_key", models.BinaryField()),
                ("sign_count", models.PositiveBigIntegerField()),
                ("transports", models.CharField(max_length=64)),
                ("rp_id", models.CharField(max_length=253)),
                ("name", models.CharField(max_length=40)),
                ("created_at", models.DateTimeField(default=timezone.now)),
                ("last_used_at", models.DateTimeField(null=True)),
            ],
        ),
        # PostgreSQL adds this FK inline on ADD COLUMN. CREATE TABLE would
        # defer its creation until after RunPython.
        migrations.AddField(
            "mfasecuritykey", "user",
            models.ForeignKey(on_delete=models.CASCADE, related_name="mfa_security_keys", to=settings.AUTH_USER_MODEL),
        ),
        migrations.RunPython(cascade, restore),
    ]
