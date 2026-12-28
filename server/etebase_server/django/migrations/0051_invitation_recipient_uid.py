import secrets

from django.db import migrations, models


def separate_invitations(apps, schema_editor):
    invitations = apps.get_model("django_etebase", "CollectionInvitation").objects.using(
        schema_editor.connection.alias
    )
    duplicates = invitations.values("user_id", "uid").annotate(total=models.Count("pk")).filter(total__gt=1)
    # Keep the oldest handle and preserve every pending invitation and its sealed key.
    for group in list(duplicates):
        matches = invitations.filter(user_id=group["user_id"], uid=group["uid"]).order_by("pk")
        for pk in list(matches.values_list("pk", flat=True)[1:]):
            invitations.filter(pk=pk).update(uid=secrets.token_urlsafe(24))


class Migration(migrations.Migration):
    dependencies = [("django_etebase", "0050_revision_deleted_at")]

    operations = [
        migrations.RunPython(separate_invitations, migrations.RunPython.noop),
        migrations.AlterUniqueTogether(
            name="collectioninvitation",
            unique_together={("user", "fromMember"), ("user", "uid")},
        ),
    ]
