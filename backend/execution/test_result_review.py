"""
Each result checked at each review stage: the reviewer marks every result of the certificate checked, or
queries it with a remark. A stage can be set to need every result checked before it is signed; a result
still queried holds the stage's signature either way. Every mark is kept, the stages after it read it,
and a query reaches the analyst, also after the work is sent back.
"""
from django.db import DatabaseError, transaction

from audit.models import AuditEvent
from notifications.models import Notification
from .models import ResultMark, ResultReview
from .tests import ExecutionTestBase


class ResultReviewTests(ExecutionTestBase):
    def in_review(self):
        sample = self.register_sample()
        self.enter_results(sample)
        return sample, self.sign_analyst(sample)

    def mark(self, sample, user, line, mark="CHECKED", stage="CHECKED", **extra):
        self.login(user)
        return self.client.post(f"/api/samples/{sample.id}/result-reviews/",
                                {"stage": stage, "line": line, "mark": mark, **extra}, format="json")

    def review(self, sample, user):
        return self.state(sample, user)["results_review"]

    def test_with_the_stage_set_every_result_is_checked_before_signing(self):
        self.configure(stages={0: {"check_each_result": True}})
        sample, cert = self.in_review()
        r = self.sign(cert, self.checker)
        self.assertEqual(r.status_code, 400)
        self.assertIn("2 of 2 results not yet checked at this review level", r.data["detail"])

        self.assertEqual(self.mark(sample, self.checker, 0).status_code, 200)
        r = self.mark(sample, self.checker, 1, "QUERY")
        self.assertEqual(r.status_code, 400)
        self.assertIn("Say what the query is", r.data["detail"])
        r = self.mark(sample, self.checker, 1, "QUERY", remark="Recalculate against the second standard weighing")
        self.assertEqual(r.status_code, 200, r.content)
        r = self.sign(cert, self.checker)
        self.assertEqual(r.status_code, 400)
        self.assertIn("“Assay” is queried at this review level", r.data["detail"])

        r = self.mark(sample, self.checker, 1)
        self.assertEqual(r.status_code, 400)
        self.assertIn("Say why the mark on “Assay” is changing", r.data["detail"])
        r = self.mark(sample, self.checker, 1, reason="Analyst showed the second weighing; the result stands")
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(self.sign(cert, self.checker).status_code, 200)

        # The lab head reads every mark of the stage before theirs, the replaced one included.
        seen = self.review(sample, self.approver)
        self.assertEqual([l["name"] for l in seen["lines"]], ["Description", "Assay"])
        self.assertEqual([s["key"] for s in seen["stages"]], ["CHECKED", "APPROVED"])
        self.assertTrue(seen["stages"][0]["check_each_result"])
        current = [(m["line"], m["mark"]) for m in seen["marks"] if m["current"]]
        self.assertEqual(sorted(current), [(0, "CHECKED"), (1, "CHECKED")])
        replaced = [m for m in seen["marks"] if not m["current"]]
        self.assertEqual(len(replaced), 1)
        self.assertEqual(replaced[0]["remark"], "Recalculate against the second standard weighing")
        self.assertEqual(replaced[0]["change_reason"], "Analyst showed the second weighing; the result stands")
        self.assertEqual(seen["can_mark"], "APPROVED")
        actions = list(AuditEvent.objects.filter(entity_id=sample.sample_no, action__startswith="RESULT")
                       .values_list("action", flat=True))
        self.assertEqual(actions.count("RESULT_REVIEWED"), 2)
        self.assertEqual(actions.count("RESULT_REVIEW_CHANGED"), 1)

    def test_only_whoever_may_sign_the_stage_marks_its_results(self):
        sample, cert = self.in_review()
        self.assertEqual(self.mark(sample, self.analyst, 0).status_code, 400)
        r = self.mark(sample, self.approver, 0)
        self.assertEqual(r.status_code, 400)
        self.assertIn("Checker", r.data["detail"])
        # Not the stage the sample waits at.
        self.assertEqual(self.mark(sample, self.approver, 0, stage="APPROVED").status_code, 400)
        self.assertEqual(self.mark(sample, self.checker, 7).status_code, 400)
        self.assertIsNone(self.review(sample, self.analyst)["can_mark"])
        self.assertEqual(self.review(sample, self.checker)["can_mark"], "CHECKED")

    def test_the_rest_can_be_marked_checked_at_once(self):
        sample, cert = self.in_review()
        self.mark(sample, self.checker, 0, "QUERY", remark="Which batch of reference standard?")
        r = self.mark(sample, self.checker, "rest", "QUERY", remark="All of them")
        self.assertEqual(r.status_code, 400)
        r = self.mark(sample, self.checker, "rest")
        self.assertEqual(r.status_code, 200, r.content)
        marks = {m.line: m.mark for m in ResultReview.objects.filter(certificate=cert, replaced_at__isnull=True)}
        self.assertEqual(marks, {0: ResultMark.QUERY, 1: ResultMark.CHECKED})
        self.assertIn("already has a mark", self.mark(sample, self.checker, "rest").data["detail"])

    def test_without_the_setting_marks_are_optional_but_a_query_still_holds_the_signature(self):
        sample, cert = self.in_review()
        self.mark(sample, self.checker, 1, "QUERY", remark="Integration of the second peak?")
        r = self.sign(cert, self.checker)
        self.assertEqual(r.status_code, 400)
        self.assertIn("queried at this review level", r.data["detail"])

        other, other_cert = self.in_review()
        self.assertEqual(self.sign(other_cert, self.checker).status_code, 200)

    def test_a_query_reaches_the_analyst_and_stays_readable_after_a_send_back(self):
        sample, cert = self.in_review()
        self.mark(sample, self.checker, 1, "QUERY", remark="Integration of the second peak?")
        note = Notification.objects.get(recipient=self.analyst, kind="RESULT_QUERIED")
        self.assertIn("Assay", note.title)
        self.assertEqual(self.send_back(cert, self.checker, "See the query on the assay").status_code, 200)
        seen = self.review(sample, self.analyst)
        self.assertTrue(seen["sent_back"])
        self.assertEqual(seen["certificate_version"], 1)
        self.assertEqual([(m["line"], m["remark"]) for m in seen["marks"]], [(1, "Integration of the second peak?")])
        self.assertIsNone(seen["can_mark"])

    def test_a_mark_is_never_edited_or_deleted(self):
        sample, cert = self.in_review()
        self.mark(sample, self.checker, 0)
        mark = ResultReview.objects.get(certificate=cert)
        with self.assertRaises(PermissionError):
            mark.delete()
        mark.mark = ResultMark.QUERY
        with self.assertRaises(PermissionError):
            mark.save()
        with self.assertRaises(DatabaseError):
            with transaction.atomic():
                ResultReview.objects.filter(pk=mark.pk).update(mark=ResultMark.QUERY)
        with self.assertRaises(DatabaseError):
            with transaction.atomic():
                ResultReview.objects.filter(pk=mark.pk).delete()

    def test_the_setting_is_part_of_the_workflow_version(self):
        before = self.workflow.versions.count()
        self.configure(stages={0: {"check_each_result": True}})
        self.assertEqual(self.workflow.versions.count(), before + 1)
        stage = self.workflow.current_version().stages.get(order=1)
        self.assertTrue(stage.check_each_result)
        self.login(self.admin)
        listed = self.client.get("/api/workflows/").data["workflows"]
        mine = next(w for w in listed if w["id"] == self.workflow.id)
        self.assertTrue(mine["stages"][0]["check_each_result"])


class ReviewerReadsEverythingTests(ExecutionTestBase):
    """The review screen shows every stage's answers and the batch record: both come to the reviewer."""

    def test_the_lab_head_reads_the_checkers_answers_and_the_batch_record(self):
        self.configure(stages={
            0: {"checklist": [{"label": "Raw data matches the worksheet", "response_type": "YES_NO", "expected": "YES"}]},
            1: {"checklist": [{"label": "Investigations closed", "response_type": "YES_NO", "expected": "YES"}]},
        })
        sample = self.register_sample()
        self.assertIsNotNone(sample.batch_id)
        self.enter_results(sample)
        cert = self.sign_analyst(sample)
        checked = next(s for s in self.state(sample, self.checker)["steps"] if s["key"] == "CHECKED")
        item = checked["checklist"][0]["item"]["id"]
        self.assertEqual(self.answer(sample, self.checker, item, "YES").status_code, 200)
        self.assertEqual(self.sign(cert, self.checker).status_code, 200)

        steps = {s["key"]: s for s in self.state(sample, self.approver)["steps"]}
        answer = steps["CHECKED"]["checklist"][0]["response"]
        self.assertEqual((answer["display"], answer["answered_by"]["id"]), ("Yes", self.checker.id))
        self.assertEqual(steps["APPROVED"]["checklist"][0]["item"]["label"], "Investigations closed")
        self.assertIsNone(steps["APPROVED"]["checklist"][0]["response"])

        self.login(self.approver)
        r = self.client.get(f"/api/batches/{sample.batch_id}/")
        self.assertEqual(r.status_code, 200, r.content)
        self.assertIn("qc_stages", r.data)
