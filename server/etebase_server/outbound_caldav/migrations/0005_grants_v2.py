import uuid

from django.conf import settings
from django.db import migrations, models
from django.db.models import Q


def install(apps, schema_editor):
    if schema_editor.connection.vendor == "sqlite":
        schema_editor.execute("""
            CREATE TRIGGER outbound_immutable BEFORE UPDATE OF contract_version ON outbound_caldav_grant
            WHEN OLD.contract_version != NEW.contract_version
            BEGIN SELECT RAISE(ABORT, 'immutable contract'); END
        """)
    elif schema_editor.connection.vendor == "postgresql":
        schema_editor.execute("""
            CREATE FUNCTION outbound_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                RAISE EXCEPTION 'immutable contract' USING ERRCODE = '23514';
            END;
            $$;
            CREATE TRIGGER outbound_immutable BEFORE UPDATE OF contract_version ON outbound_caldav_grant
            FOR EACH ROW WHEN (OLD.contract_version <> NEW.contract_version)
            EXECUTE FUNCTION outbound_immutable()
        """)
        # Run before hosted_caldav_deactivate removes Operations and Sources.
        owner = schema_editor.quote_name(apps.get_model(settings.AUTH_USER_MODEL)._meta.db_table)
        schema_editor.execute(f"""
            CREATE FUNCTION outbound_deactivate() RETURNS trigger LANGUAGE plpgsql AS $$
            DECLARE ids uuid[];
            BEGIN
                SELECT array_agg(id) INTO ids FROM outbound_caldav_grant
                    WHERE owner_id = NEW.id AND contract_version = 2;
                DELETE FROM outbound_caldav_reservation WHERE owner_id = NEW.id;
                DELETE FROM outbound_caldav_davreceipt WHERE grant_id = ANY(ids);
                DELETE FROM outbound_caldav_journal WHERE grant_id = ANY(ids);
                DELETE FROM outbound_caldav_davmapping WHERE grant_id = ANY(ids);
                DELETE FROM outbound_caldav_grantsource WHERE grant_id = ANY(ids);
                DELETE FROM outbound_caldav_grant WHERE id = ANY(ids);
                RETURN NEW;
            END;
            $$;
            CREATE TRIGGER outbound_deactivate BEFORE UPDATE OF is_active ON {owner}
            FOR EACH ROW WHEN (OLD.is_active AND NOT NEW.is_active)
            EXECUTE FUNCTION outbound_deactivate()
        """)


def uninstall(apps, schema_editor):
    alias = schema_editor.connection.alias
    if apps.get_model("outbound_caldav", "Pairing").objects.using(alias).exists():
        raise RuntimeError("Drain outstanding DAV pairings before downgrading")
    if (apps.get_model("outbound_caldav", "Grant").objects.using(alias).filter(contract_version=2).exists()
            or apps.get_model("outbound_caldav", "Reservation").objects.using(alias).exists()):
        raise RuntimeError("Drain v2 grants and reservations before downgrade")
    if schema_editor.connection.vendor == "sqlite":
        schema_editor.execute("DROP TRIGGER outbound_immutable")
    elif schema_editor.connection.vendor == "postgresql":
        owner = schema_editor.quote_name(apps.get_model(settings.AUTH_USER_MODEL)._meta.db_table)
        schema_editor.execute(f"DROP TRIGGER outbound_deactivate ON {owner}")
        schema_editor.execute("DROP FUNCTION outbound_deactivate()")
        schema_editor.execute("DROP TRIGGER outbound_immutable ON outbound_caldav_grant")
        schema_editor.execute("DROP FUNCTION outbound_immutable()")


class Migration(migrations.Migration):
    dependencies = [("outbound_caldav", "0004_agent_pairing"), ("hosted_caldav", "0001_initial")]
    operations = [
        migrations.AlterField("grant", "source", models.ForeignKey("django_etebase.Collection", null=True, on_delete=models.CASCADE)),
        migrations.AddField("grant", "hosted_source", models.ForeignKey("hosted_caldav.Source", null=True, on_delete=models.CASCADE)),
        migrations.AddField("grant", "contract_version", models.PositiveSmallIntegerField(default=1, db_default=1, editable=False)),
        migrations.AddField("grant", "expected_count", models.PositiveSmallIntegerField(default=0, db_default=0)),
        migrations.AddField("grant", "active", models.BooleanField(default=False, db_default=False)),
        migrations.AddField("grant", "published_hosted", models.JSONField(default=dict, db_default={})),
        migrations.AddConstraint("grant",
                    models.CheckConstraint(
                        condition=(
                            Q(contract_version=1, source__isnull=False, hosted_source__isnull=True)
                            | (
                                Q(contract_version=2, source_kind="events", expected_count__range=(1, 8),
                                  busy_source_uids=[], extra_sources=[], mode__in=("scheduler", "full"),
                                  access_level__in=("read_write", "read_only"))
                                & (Q(source__isnull=True) ^ Q(hosted_source__isnull=True))
                            )
                        ),
                        name="outbound_contract_anchor",
                    )

        ),
        migrations.CreateModel(
            name="GrantSource",
            fields=[
                ("id", models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False, serialize=False)),
                ("grant", models.ForeignKey("outbound_caldav.grant", on_delete=models.CASCADE)),
                ("ordinal", models.PositiveSmallIntegerField()),
                ("native_source", models.ForeignKey("django_etebase.Collection", null=True, on_delete=models.CASCADE)),
                ("hosted_source", models.ForeignKey("hosted_caldav.Source", null=True, on_delete=models.CASCADE)),
                ("expected_epoch", models.PositiveBigIntegerField(null=True)),
                ("key_version", models.PositiveIntegerField(null=True)),
                ("nonce", models.BinaryField(max_length=24, null=True)),
                ("ciphertext", models.BinaryField(null=True)),
            ],
            options={
                "ordering": ["ordinal"],
                "constraints": [
                    models.UniqueConstraint(fields=["grant", "ordinal"], name="outbound_scope_order"),
                    models.UniqueConstraint(fields=["grant", "native_source"], name="outbound_scope_native"),
                    models.UniqueConstraint(fields=["grant", "hosted_source"], name="outbound_scope_hosted"),
                    models.CheckConstraint(
                        condition=Q(ordinal__lt=8) & (
                            Q(native_source__isnull=False, hosted_source__isnull=True, expected_epoch__isnull=True,
                              key_version__isnull=True, nonce__isnull=True, ciphertext__isnull=True)
                            | Q(native_source__isnull=True, hosted_source__isnull=False, expected_epoch__isnull=False,
                                expected_epoch__gte=1, key_version__isnull=False, nonce__isnull=False, ciphertext__isnull=False)
                        ),
                        name="outbound_scope_binding",
                    ),
                ]
            },
        ),
        migrations.CreateModel(
            name="DavMapping",
            fields=[
                ("id", models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False, serialize=False)),
                ("grant", models.ForeignKey("outbound_caldav.grant", on_delete=models.CASCADE)),
                ("source_index", models.PositiveSmallIntegerField(default=0)),
                ("key_version", models.PositiveIntegerField()),
                ("nonce", models.BinaryField(max_length=24)),
                ("ciphertext", models.BinaryField()),
                ("href_digest", models.CharField(max_length=64)),
                ("size", models.PositiveIntegerField(default=0)),
                ("provider_id", models.UUIDField(null=True)),
                ("provider_version", models.UUIDField(null=True)),
                ("booking_start", models.DateTimeField(null=True)),
                ("booking_end", models.DateTimeField(null=True)),
            ],
            options={
                "constraints": [
                    models.UniqueConstraint(fields=["grant", "source_index", "href_digest"], name="outbound_mapping_href")
                ]
            },
        ),
        migrations.CreateModel(
            name="Reservation",
            fields=[
                ("id", models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False, serialize=False)),
                ("owner", models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)),
                ("grant", models.ForeignKey("outbound_caldav.grant", null=True, on_delete=models.SET_NULL)),
                ("mapping", models.ForeignKey("outbound_caldav.davmapping", null=True, on_delete=models.SET_NULL)),
                ("provider_id", models.UUIDField(null=True)),
                ("scope", models.JSONField()),
                ("start", models.DateTimeField()),
                ("end", models.DateTimeField()),
                ("uncertain", models.BooleanField(default=False)),
                ("revision", models.PositiveBigIntegerField(null=True)),
                ("fence", models.DateTimeField(null=True)),
            ],
            options={
                "constraints": [
                    models.CheckConstraint(condition=Q(start__lt=models.F("end")), name="outbound_slot_order")
                ]
            },
        ),
        migrations.CreateModel(
            name="DavReceipt",
            fields=[
                ("id", models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False, serialize=False)),
                ("grant", models.ForeignKey("outbound_caldav.grant", on_delete=models.CASCADE)),
                ("source_index", models.PositiveSmallIntegerField(default=0)),
                ("key_version", models.PositiveIntegerField()),
                ("nonce", models.BinaryField(max_length=24)),
                ("ciphertext", models.BinaryField()),
                ("request_hash", models.CharField(max_length=64)),
                ("operation", models.ForeignKey("hosted_caldav.Operation", null=True, on_delete=models.SET_NULL)),
                ("status", models.PositiveSmallIntegerField(default=102)),
                ("created_at", models.DateTimeField(auto_now_add=True)),
            ],
            options={
                "constraints": [
                    models.UniqueConstraint(fields=["grant", "request_hash"], name="outbound_receipt_request")
                ]
            },
        ),
        migrations.CreateModel(
            name="Journal",
            fields=[
                ("id", models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False, serialize=False)),
                ("grant", models.ForeignKey("outbound_caldav.grant", on_delete=models.CASCADE)),
                ("source_index", models.PositiveSmallIntegerField(default=0)),
                ("key_version", models.PositiveIntegerField()),
                ("nonce", models.BinaryField(max_length=24)),
                ("ciphertext", models.BinaryField()),
                ("href_digest", models.CharField(max_length=64)),
                ("item_digest", models.CharField(max_length=64)),
                ("request_hash", models.CharField(max_length=64)),
                ("size", models.PositiveIntegerField()),
                ("conflict", models.BooleanField(default=False)),
                ("created_at", models.DateTimeField(auto_now_add=True)),
            ],
            options={
                "constraints": [
                    models.UniqueConstraint(fields=["grant", "source_index", "href_digest"], name="outbound_journal_href")
                ]
            },
        ),
        migrations.RunPython(install, uninstall),
    ]
