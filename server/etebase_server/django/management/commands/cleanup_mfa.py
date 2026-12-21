from datetime import timedelta

from django.core.management.base import BaseCommand
from django.db.models import Q
from django.utils import timezone

from etebase_server.django.models import MfaPendingLogin, MfaRateLimitEvent, MfaRecoveryCode, MfaState

PENDING_LOGIN_RETENTION = timedelta(days=1)
RATE_LIMIT_RETENTION = timedelta(days=1)


class Command(BaseCommand):
    help = "Prune expired MFA challenges, abandoned enrollments and old rate-limit events."

    def handle(self, *args, **options):
        now = timezone.now()

        expired_enrollments = MfaState.objects.filter(
            totp_enabled_at__isnull=True, totp_pending_expires_at__lte=now
        ).update(
            totp_secret=None,
            totp_pending_expires_at=None,
            enrollment_token_hash=None,
        )
        self.stdout.write(f"Expired {expired_enrollments} MFA enrollment(s).")

        MfaState.objects.filter(registration_expires_at__lte=now).update(**MfaState.EMPTY_REGISTRATION)
        MfaPendingLogin.objects.filter(expires_at__lte=now, webauthn_challenge__isnull=False).update(
            webauthn_challenge=None, webauthn_origin=None
        )
        login_cutoff = now - PENDING_LOGIN_RETENTION
        deleted, _ = MfaPendingLogin.objects.filter(
            Q(consumed_at__lte=login_cutoff) | Q(expires_at__lte=login_cutoff)
        ).delete()
        self.stdout.write(f"Deleted {deleted} MFA pending login(s).")

        rate_cutoff = now - RATE_LIMIT_RETENTION
        deleted, _ = MfaRateLimitEvent.objects.filter(created_at__lt=rate_cutoff).delete()
        self.stdout.write(f"Deleted {deleted} MFA rate-limit event(s).")

        # A state row with no secret, no enabled factor and no codes holds no
        # security decision; removing it keeps the one-to-one table tidy.  One
        # conditional DELETE re-checks every predicate on the row it removes,
        # so an enrollment that starts meanwhile keeps its row.
        MfaState.objects.filter(
            totp_enabled_at__isnull=True,
            totp_secret__isnull=True,
            totp_pending_expires_at__isnull=True,
        ).exclude(user_id__in=MfaRecoveryCode.objects.values("user_id")).delete()
