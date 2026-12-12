from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('django_etebase', '0043_mfa_server_enforcement'),
    ]

    operations = [
        migrations.AddField(
            model_name='mfastate',
            name='failed_attempts',
            field=models.PositiveIntegerField(default=0),
        ),
        migrations.AddField(
            model_name='mfastate',
            name='locked_until',
            field=models.DateTimeField(blank=True, null=True),
        ),
    ]
