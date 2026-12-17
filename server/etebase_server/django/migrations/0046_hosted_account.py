import django.db.models.deletion
from django.conf import settings
from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
        ("django_etebase", "0045_hosted_limits"),
    ]

    operations = [
        migrations.AlterField(model_name="collectionitemchunk", name="staged_until",
                              field=models.DateTimeField(null=True, db_index=True)),
        migrations.CreateModel(
            name="HostedAccount",
            fields=[
                ("user", models.OneToOneField(on_delete=django.db.models.deletion.CASCADE,
                                              primary_key=True, serialize=False, to=settings.AUTH_USER_MODEL)),
                ("legacy", models.BooleanField()),
                ("revision", models.PositiveBigIntegerField(default=0, db_default=0)),
            ],
        ),
        migrations.AddField(
            model_name="collectionmember",
            name="paused",
            field=models.BooleanField(default=False, db_default=False),
        ),
        migrations.CreateModel(
            name="HostedUpload",
            fields=[
                ("name", models.CharField(primary_key=True, serialize=False, max_length=150)),
                ("owner", models.ForeignKey(on_delete=django.db.models.deletion.CASCADE, to=settings.AUTH_USER_MODEL)),
                ("size", models.PositiveBigIntegerField()),
                ("expires", models.DateTimeField(db_index=True)),
            ],
        ),
    ]
