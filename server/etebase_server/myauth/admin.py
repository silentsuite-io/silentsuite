from django.contrib import admin
from django.contrib.auth.admin import UserAdmin as DjangoUserAdmin
from django.db import transaction

from etebase_server.django import app_settings, models
from etebase_server.fastapi import hosted
from etebase_server.fastapi.hosted_uploads import discard

from .forms import AdminUserCreationForm
from .models import User


class UserAdmin(DjangoUserAdmin):
    @staticmethod
    def _schedule_cleanup(owners):
        # Hosted erasure has its own manifest. A custom storage layout may
        # share names outside the default per-owner directory.
        if hosted.enabled() or app_settings.CHUNK_PATH_FUNC:
            return owners
        # Freeze the selection before the cascade. New collections need their owner,
        # and uploads lock the collection before committing a staged file.
        ids = list(
            User.objects.filter(pk__in=owners.values("pk"))
            .order_by("pk")
            .select_for_update()
            .values_list("pk", flat=True)
        )
        collections = models.Collection.objects.filter(owner_id__in=ids).order_by("pk")
        list(collections.select_for_update().values_list("pk", flat=True))
        chunks = models.CollectionItemChunk.objects.filter(collection__owner_id__in=ids)
        for name in chunks.values_list("chunkFile", flat=True).iterator():
            if name:
                transaction.on_commit(lambda path=name: discard(path), robust=True)

        return User.objects.filter(pk__in=ids)

    @transaction.atomic
    def delete_model(self, request, obj):
        self._schedule_cleanup(User.objects.filter(pk=obj.pk))
        super().delete_model(request, obj)

    @transaction.atomic
    def delete_queryset(self, request, queryset):
        queryset = self._schedule_cleanup(queryset)
        super().delete_queryset(request, queryset)

    add_form = AdminUserCreationForm
    add_fieldsets = (
        (
            None,
            {
                "classes": ("wide",),
                "fields": ("username",),
            },
        ),
    )


admin.site.register(User, UserAdmin)
