from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("django_etebase", "0044_mfa_failure_lockout")]

    operations = [
        migrations.AddField(
            model_name="collectionitemchunk",
            name="byte_size",
            field=models.PositiveBigIntegerField(null=True),
        ),
        migrations.AddField(
            model_name="collectionitemchunk",
            name="staged_until",
            field=models.DateTimeField(null=True),
        ),
        migrations.AddField(
            model_name="collectionmember",
            name="preferred",
            field=models.BooleanField(default=False, db_default=False),
        ),
    ]
