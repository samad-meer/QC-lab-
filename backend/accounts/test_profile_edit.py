"""
Changing one's own photo, phone and email is a permission the administrator gives a role
("Edit their own profile"). Reading one's own record, and changing one's own password, are not.
"""
import shutil
import tempfile
from io import BytesIO

from django.test import TestCase, override_settings
from PIL import Image
from rest_framework.test import APIClient

from audit.models import AuditEvent
from .models import Role, User
from .permissions_registry import ALL_PERMISSIONS

PW = "test-pass-123"
MEDIA_TMP = tempfile.mkdtemp(prefix="qclab-profile-edit-")
KEY = "profile.edit"


def picture():
    buf = BytesIO()
    Image.new("RGB", (300, 300), (40, 120, 200)).save(buf, format="PNG")
    buf.seek(0)
    buf.name = "me.png"
    return buf


@override_settings(MEDIA_ROOT=MEDIA_TMP)
class ProfileEditPermissionTests(TestCase):
    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(MEDIA_TMP, ignore_errors=True)
        super().tearDownClass()

    def setUp(self):
        self.roles = {r.code: r for r in Role.objects.all()}
        self.analyst = User.objects.create_user(
            username="ahmed", password=PW, role=self.roles["ANALYST"], first_name="Ahmed", phone="+92 300 000",
        )
        self.admin = User.objects.create_user(username="sysadmin", password=PW, role=self.roles["ADMIN"])
        self.client = APIClient()

    def as_(self, user):
        user._perm_cache = None
        self.client.force_authenticate(user)

    def give_the_analysts(self, keys, reason):
        """As the administrator on the Roles screen: the analyst role's whole permission set."""
        self.as_(self.admin)
        role = self.roles["ANALYST"]
        r = self.client.put(f"/api/auth/roles/{role.id}/permissions/",
                            {"permissions": sorted(keys), "reason": reason}, format="json")
        self.assertEqual(r.status_code, 200, r.content)

    def test_it_is_a_permission_only_the_system_administrator_starts_with(self):
        self.assertIn(KEY, ALL_PERMISSIONS)
        self.assertIn(KEY, self.roles["ADMIN"].permissions())
        for code, role in self.roles.items():
            if code != "ADMIN":
                self.assertNotIn(KEY, role.permissions(), code)

    def test_without_it_they_read_their_record_but_change_nothing(self):
        self.as_(self.analyst)
        r = self.client.get("/api/auth/profile/")
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(r.data["phone"], "+92 300 000")

        r = self.client.patch("/api/auth/profile/",
                              {"first_name": "Someone", "phone": "+92 333 999", "email": "a@lab.test"}, format="json")
        self.assertEqual(r.status_code, 403, r.content)
        self.assertIn("Edit their own profile", r.data["detail"])
        r = self.client.post("/api/auth/profile/photo/", {"photo": picture()}, format="multipart")
        self.assertEqual(r.status_code, 403, r.content)
        self.assertEqual(self.client.delete("/api/auth/profile/photo/").status_code, 403)

        self.analyst.refresh_from_db()
        self.assertEqual((self.analyst.first_name, self.analyst.phone, self.analyst.email), ("Ahmed", "+92 300 000", ""))
        self.assertFalse(self.analyst.photo)
        self.assertFalse(AuditEvent.objects.filter(action__startswith="PROFILE_").exists())

    def test_their_password_stays_theirs_to_change(self):
        self.as_(self.analyst)
        r = self.client.post("/api/auth/change-password/",
                             {"current_password": PW, "new_password": "Brand-new-pass-77"}, format="json")
        self.assertEqual(r.status_code, 200, r.content)
        self.analyst.refresh_from_db()
        self.assertTrue(self.analyst.check_password("Brand-new-pass-77"))

    def test_once_the_administrator_gives_it_to_their_role_they_can_and_after_taking_it_away_they_cannot(self):
        held = self.roles["ANALYST"].permissions()
        self.give_the_analysts(held | {KEY}, "Analysts keep their own contact details")

        self.as_(self.analyst)
        r = self.client.patch("/api/auth/profile/", {"phone": "+92 333 999"}, format="json")
        self.assertEqual(r.status_code, 200, r.content)
        r = self.client.post("/api/auth/profile/photo/", {"photo": picture()}, format="multipart")
        self.assertEqual(r.status_code, 200, r.content)
        self.assertTrue(r.data["photo_url"])
        self.assertEqual(
            set(AuditEvent.objects.filter(action__startswith="PROFILE_").values_list("action", flat=True)),
            {"PROFILE_UPDATED", "PROFILE_PHOTO_CHANGED"},
        )

        self.give_the_analysts(held, "Contact details are kept by HR")
        self.as_(self.analyst)
        r = self.client.patch("/api/auth/profile/", {"phone": "+92 311 111"}, format="json")
        self.assertEqual(r.status_code, 403, r.content)
        self.assertEqual(self.client.delete("/api/auth/profile/photo/").status_code, 403)
        self.analyst.refresh_from_db()
        self.assertEqual(self.analyst.phone, "+92 333 999")
        self.assertTrue(self.analyst.photo)

    def test_with_it_they_change_their_own_name_and_the_old_one_stays_in_the_activity_log(self):
        self.give_the_analysts(self.roles["ANALYST"].permissions() | {KEY}, "Analysts keep their own details")
        self.as_(self.analyst)
        r = self.client.patch("/api/auth/profile/", {"first_name": "Ahmad", "last_name": "Raza Khan"}, format="json")
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(r.data["name"], "Ahmad Raza Khan")
        event = AuditEvent.objects.get(action="PROFILE_UPDATED")
        self.assertEqual(event.details["first_name"], "Ahmad")
        self.assertEqual(event.details["was"], {"first_name": "Ahmed", "last_name": "—"})

        for body, words in [({"first_name": "  "}, "cannot be blank"), ({"last_name": "x" * 151}, "too long")]:
            r = self.client.patch("/api/auth/profile/", body, format="json")
            self.assertEqual(r.status_code, 400, r.content)
            self.assertIn(words, r.data["detail"])
        self.analyst.refresh_from_db()
        self.assertEqual(self.analyst.display_name(), "Ahmad Raza Khan")

    def test_an_administrator_can_still_change_their_phone_and_email(self):
        self.as_(self.admin)
        r = self.client.patch(f"/api/auth/users/{self.analyst.id}/",
                              {"phone": "+92 321 555", "email": "ahmed@lab.test"}, format="json")
        self.assertEqual(r.status_code, 200, r.content)
        self.analyst.refresh_from_db()
        self.assertEqual((self.analyst.phone, self.analyst.email), ("+92 321 555", "ahmed@lab.test"))

    def test_my_account_lists_it_under_its_own_area_for_those_who_hold_it(self):
        self.as_(self.admin)
        groups = {g["key"]: g for g in self.client.get("/api/auth/profile/").data["permission_groups"]}
        self.assertEqual([p["key"] for p in groups["account"]["permissions"]], [KEY])
        self.as_(self.analyst)
        groups = {g["key"] for g in self.client.get("/api/auth/profile/").data["permission_groups"]}
        self.assertNotIn("account", groups)
