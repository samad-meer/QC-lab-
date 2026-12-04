"""
Changing one's own photo, phone and email on My account becomes a permission, so the administrator
chooses which roles may. Until now everyone could. Only the System administrator, who holds every
permission, starts with it; anyone else is given it on the Roles screen. Changing one's own password
stays open to everyone.
"""
from django.db import migrations
from django.utils import timezone

KEYS = ["profile.edit"]
ROLES = ["ADMIN"]
REASON = "Granted with the release that made editing one's own profile a permission"


def add(apps, schema_editor):
    Role = apps.get_model("accounts", "Role")
    Grant = apps.get_model("accounts", "RolePermissionGrant")
    for role in Role.objects.filter(code__in=ROLES):
        for key in KEYS:
            if not Grant.objects.filter(role=role, permission=key, revoked_at__isnull=True).exists():
                Grant.objects.create(role=role, permission=key, reason=REASON)


def remove(apps, schema_editor):
    # Revoked, not deleted: grants are history, and the database refuses to lose them.
    Grant = apps.get_model("accounts", "RolePermissionGrant")
    Grant.objects.filter(reason=REASON, revoked_at__isnull=True).update(revoked_at=timezone.now())


class Migration(migrations.Migration):
    dependencies = [("accounts", "0029_dashboard_tabs")]

    operations = [migrations.RunPython(add, remove)]
