"""
The dashboard's Trends, Workload and Equipment views become permissions of their own, so the
administrator chooses who sees them. Until now everyone who opened the dashboard's overview saw them.
Only the System administrator, who holds every permission, starts with them; anyone else is given
them on the Roles screen.
"""
from django.db import migrations
from django.utils import timezone

KEYS = ["dashboard.trends", "dashboard.workload", "dashboard.equipment"]
ROLES = ["ADMIN"]
REASON = "Granted with the release that made the dashboard's views permissions"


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
    dependencies = [("accounts", "0028_team_task_reports")]

    operations = [migrations.RunPython(add, remove)]
