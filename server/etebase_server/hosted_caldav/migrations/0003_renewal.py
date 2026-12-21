from django.conf import settings
from django.db import migrations, models
from django.db.models import F, Q
from django.utils import timezone


def seed(apps, schema_editor):
    if settings.ETEBASE_SIGNUP_MODE != "hosted-pass":
        return
    database = schema_editor.connection.alias
    now = timezone.now()
    rows = apps.get_model("outbound_caldav", "GrantSource").objects.using(database)
    owners = rows.filter(
        grant__contract_version=2, grant__active=True, grant__owner__is_active=True,
        hosted_source__owner_id=F("grant__owner_id"), hosted_source__state="active",
        expected_epoch=F("hosted_source__epoch"),
    ).filter(Q(hosted_source__valid_until=None) | Q(hosted_source__valid_until__gt=now))
    # Hosted approval already requires a lease. Never manufacture an authorization.
    leases = apps.get_model("hosted_caldav", "AccessLease").objects.using(database)
    leases.filter(owner_id__in=owners.values("grant__owner_id")).update(renew_at=now)


class Migration(migrations.Migration):
    dependencies = [("hosted_caldav", "0002_access"), ("outbound_caldav", "0005_grants_v2")]

    operations = [
        migrations.AddField("accesslease", "renew_at", models.DateTimeField(null=True)),
        migrations.RunPython(seed, migrations.RunPython.noop),
        migrations.AddIndex(
            model_name="accesslease",
            index=models.Index(
                fields=["renew_at", "owner"], condition=Q(renew_at__isnull=False), name="hosted_renew_due"
            ),
        ),
    ]
