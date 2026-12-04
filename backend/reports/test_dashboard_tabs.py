"""
The dashboard's Trends, Workload and Equipment views are permissions of their own: the administrator
chooses who sees them on the Roles screen. Without one, its figures are not sent at all, so hiding a tab
is not the only thing standing between a person and the figures.
"""
from accounts.models import Role, User
from accounts.permissions_registry import ALL_PERMISSIONS, DASHBOARD_TABS, NEEDS, report_permission
from certificates.tests import PW
from labrecords.models import Instrument, InstrumentStatus
from .test_dashboard_insights import InsightBase

OVERVIEW = ("report.view", report_permission("sample-register"), "sample.view.all")


class DashboardTabTests(InsightBase):
    def setUp(self):
        super().setUp()
        Instrument.objects.create(code="HPLC-1", name="HPLC-1", type="HPLC", location="Lab",
                                  status=InstrumentStatus.IN_SERVICE, created_by=self.admin)
        self.register_sample()

    def person(self, name, *keys):
        """Someone who may open the dashboard's overview, with only the permissions given."""
        role = Role.objects.create(code=f"R_{name.upper()}", name=f"Role of {name}")
        for key in (*OVERVIEW, *keys):
            role.grants.create(permission=key, reason="test")
        return User.objects.create_user(username=name, password=PW, role=role, first_name=name.title())

    def board(self, user):
        self.login(user)
        r = self.client.get("/api/reports/dashboard/?period=month")
        self.assertEqual(r.status_code, 200, r.content)
        return r.data

    def test_each_view_is_a_permission_that_needs_the_overview(self):
        for key in DASHBOARD_TABS:
            self.assertIn(key, ALL_PERMISSIONS)
            self.assertEqual(NEEDS[key], report_permission("sample-register"))

    def test_without_the_permissions_none_of_the_three_views_is_sent(self):
        data = self.board(self.person("plain", "instrument.view"))
        self.assertNotIn("flow", data["charts"])
        self.assertNotIn("outcomes", data["charts"])
        for key in ("outlook", "ageing", "turnaround", "equipment"):
            self.assertNotIn(key, data["insights"], key)
        self.assertNotIn("instruments", {l["key"] for l in data["insights"]["scorecard"]["limits"]})
        # What everyone who opens the overview sees is still there.
        self.assertIn("status", data["charts"])
        self.assertIn("failures", data["insights"])
        self.assertIn("tiles", data["insights"])

    def test_each_permission_opens_only_its_own_view(self):
        data = self.board(self.person("trends", "dashboard.trends"))
        self.assertIn("flow", data["charts"])
        self.assertIn("outcomes", data["charts"])
        self.assertNotIn("outlook", data["insights"])

        data = self.board(self.person("load", "dashboard.workload"))
        for key in ("outlook", "ageing", "turnaround"):
            self.assertIn(key, data["insights"], key)
        self.assertNotIn("flow", data["charts"])
        self.assertNotIn("equipment", data["insights"])

        data = self.board(self.person("kit", "dashboard.equipment", "instrument.view"))
        self.assertIn("instruments", data["insights"]["equipment"])
        self.assertIn("instruments", {l["key"] for l in data["insights"]["scorecard"]["limits"]})
        self.assertNotIn("outlook", data["insights"])

    def test_equipment_still_needs_its_register(self):
        self.assertNotIn("equipment", self.board(self.person("onlytab", "dashboard.equipment"))["insights"])

    def test_the_system_administrator_starts_with_all_three_and_nobody_else(self):
        self.assertTrue(set(DASHBOARD_TABS) <= Role.objects.get(code="ADMIN").permissions())
        # (This class's setUp gives them to the approver's and the analyst's roles for the tests it shares.)
        self.assertFalse(set(DASHBOARD_TABS) & self.checker.role.permissions())
