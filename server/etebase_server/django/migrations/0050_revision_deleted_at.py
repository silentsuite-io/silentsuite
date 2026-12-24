from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("django_etebase", "0049_calendar_wake"),
    ]

    operations = [
        migrations.AddField(
            model_name="collectionitemrevision",
            name="deleted_at",
            field=models.DateTimeField(null=True),
        ),
    ]
