from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("django_etebase", "0047_security_keys")]

    operations = [
        migrations.AddField(
            model_name="signuppass",
            name="legacy",
            field=models.BooleanField(default=True, db_default=True),
        ),
    ]
