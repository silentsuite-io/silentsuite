import django.utils.timezone
from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("cloud_backup", "0001_initial"),
    ]

    operations = [
        migrations.AddField(
            model_name="backupconfig",
            name="previous_digest",
            field=models.CharField(max_length=64, null=True),
        ),
        migrations.AddField(
            model_name="backupconfig",
            name="folder_id",
            field=models.CharField(max_length=128, null=True),
        ),
        migrations.AddField(
            model_name="backupfile",
            name="remote_id",
            field=models.CharField(max_length=128, null=True),
        ),
        migrations.CreateModel(
            name="PendingRevoke",
            fields=[
                ("id", models.AutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
                ("user_id", models.BigIntegerField(db_index=True)),
                ("account_digest", models.CharField(max_length=64)),
                ("key_version", models.PositiveIntegerField()),
                ("sealed", models.BinaryField()),
                ("created_at", models.DateTimeField(default=django.utils.timezone.now)),
                ("attempts", models.PositiveIntegerField(default=0)),
                ("next_try_at", models.DateTimeField(db_index=True, default=django.utils.timezone.now)),
            ],
        ),
    ]
