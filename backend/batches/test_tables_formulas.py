"""
Tables, row sign-offs and calculated values on batch records: a step written as rows (an
in-process check every 30 minutes, a drum weighed, a re-line clearance round), each row with its
own values and, if the stage asks, its own signatures; and values the system works out from
others (net = gross - tare, the average of twenty weights, the yield) and judges against their
limits. All of it set up by whoever keeps the product's stages, for any product.
"""
from decimal import Decimal as D

from django.db import DatabaseError, connection, transaction
from django.test import SimpleTestCase

from audit.describe import describe
from audit.models import AuditEvent
from certificates.tests import PW
from . import formulas
from .models import BatchCheckpointEntry, BatchRowSignature, QcRowSignoff
from .stages import RECALCULATED
from .test_batch_records import RecordBase, yesterday


class FormulaTests(SimpleTestCase):
    def value(self, text, **values):
        return formulas.evaluate(formulas.parse(text), lambda n: values.get(n), lambda n: None)

    def test_numbers_names_and_functions_are_worked_out(self):
        self.assertEqual(self.value("gross - tare", gross=D("25.40"), tare=D("0.40")), D("25.00"))
        self.assertEqual(self.value("AVG(w1:w4)", w1=D(1), w2=D(2), w3=D(3), w4=D(6)), D(3))
        self.assertEqual(self.value("ROUND(after / before * 100, 2)", after=D("98.765"), before=D(100)), D("98.77"))
        self.assertEqual(self.value("2 + 3 × 4 ÷ 2"), D(8))
        self.assertEqual(self.value("-(a - b)", a=D(1), b=D(3)), D(2))
        self.assertEqual(self.value("MAX(a, b) - MIN(a, b)", a=D(5), b=D(2)), D(3))
        self.assertEqual(self.value("ABS(a) + COUNT(a, b)", a=D(-4), b=D(1)), D(6))
        self.assertEqual(self.value("GROSS - Tare", gross=D(3), tare=D(1)), D(2))  # names ignore case

    def test_what_cannot_be_worked_out_yet_is_nothing(self):
        self.assertIsNone(self.value("a / b", a=D(1), b=D(0)))
        self.assertIsNone(self.value("a + b", a=D(1)))
        self.assertIsNone(self.value("AVG(w1:w2)", w1=D(1)))

    def test_a_column_is_read_over_its_rows(self):
        column = {"net": [D(2), None, D(4)]}
        tree = formulas.parse("SUM(net) / COUNT(net)")
        self.assertEqual(formulas.evaluate(tree, lambda n: None, column.get), D(3))
        self.assertEqual(formulas.names(formulas.parse("SUM(net) + net")), [("net", True), ("net", False)])

    def test_a_formula_that_cannot_be_read_is_refused_in_plain_words(self):
        for text, words in (("", "Write the formula"), ("gross -", "ends early"), ("(a + b", "ends early"),
                            ("SQRT(a)", "not a function"), ("a $ b", "not something a formula can use"),
                            ("AVG(w1:x3)", "two numbered names"), ("AVG(w5:w1)", "must count up"),
                            ("ROUND(a, 1, 2)", "ROUND takes"), ("a b", "in the wrong place")):
            with self.subTest(text=text), self.assertRaisesMessage(formulas.FormulaError, words):
                formulas.parse(text)

    def test_short_names(self):
        self.assertEqual(formulas.check_code(" w1 ", "x"), "w1")
        self.assertEqual(formulas.check_code("", "x"), "")
        with self.assertRaisesMessage(formulas.FormulaError, "must start with a letter"):
            formulas.check_code("1w", "x")
        with self.assertRaisesMessage(formulas.FormulaError, "the name of a function"):
            formulas.check_code("sum", "x")


class TableBase(RecordBase):
    def compression(self, **extra):
        approver = self.roles["APPROVER"].id
        return {
            "name": "Compression", "kind": "RECORDED", "required": True, **extra,
            "steps": [
                {"title": "In-process checks", "instructions": "Every 30 minutes, weigh three tablets.",
                 "repeats": True, "min_rows": 2, "max_rows": 3,
                 "checkpoints": [
                     {"label": "Time", "kind": "TIME"},
                     {"label": "Weight 1", "kind": "NUMBER", "unit": "mg", "decimals": 1, "code": "w1"},
                     {"label": "Weight 2", "kind": "NUMBER", "unit": "mg", "decimals": 1, "code": "w2"},
                     {"label": "Weight 3", "kind": "NUMBER", "unit": "mg", "decimals": 1, "code": "w3"},
                     {"label": "Average weight", "kind": "CALCULATED", "unit": "mg", "decimals": 1, "code": "avg_wt",
                      "formula": "AVG(w1:w3)", "min_value": "495", "max_value": "505"},
                 ],
                 "row_signoffs": [
                     {"title": "Done by", "holder": "Operator", "role_id": self.op_role.id},
                     {"title": "Checked by", "holder": "QA", "role_id": approver},
                 ]},
                {"title": "Drums", "repeats": True,
                 "checkpoints": [
                     {"label": "Gross", "kind": "NUMBER", "unit": "kg", "decimals": 2, "code": "gross"},
                     {"label": "Tare", "kind": "NUMBER", "unit": "kg", "decimals": 2, "code": "tare"},
                     {"label": "Net", "kind": "CALCULATED", "unit": "kg", "decimals": 2, "code": "net",
                      "formula": "gross - tare"},
                 ]},
                {"title": "Yield",
                 "checkpoints": [
                     {"label": "Theoretical", "kind": "NUMBER", "unit": "kg", "decimals": 2, "code": "theory"},
                     {"label": "Total net", "kind": "CALCULATED", "unit": "kg", "decimals": 2, "code": "total",
                      "formula": "SUM(net)"},
                     {"label": "Yield", "kind": "CALCULATED", "unit": "%", "decimals": 2, "code": "yld",
                      "formula": "total / theory * 100", "min_value": "98", "max_value": "100.5"},
                 ]},
            ],
            "signoffs": [
                {"title": "Done by", "holder": "Operator", "role_id": self.op_role.id},
                {"title": "Checked by", "holder": "Production", "role_id": self.sup_role.id},
            ],
        }

    def compression_batch(self, stage=None):
        batch, ids = self.batch_with(stage or self.compression())
        return batch, ids["Compression"]

    def ids(self, batch_id, stage="Compression"):
        st = self.stage(batch_id, stage)
        return {cp["code"] or cp["label"]: cp["id"] for s in st["record"]["steps"] for cp in s["checkpoints"]}

    def table(self, batch_id, title, stage="Compression"):
        return next(s for s in self.stage(batch_id, stage)["record"]["steps"] if s["title"] == title)

    def cell(self, batch_id, title, n, cp_id):
        row = next(r for r in self.table(batch_id, title)["rows"] if r["n"] == n)
        return row["cells"][str(cp_id)]["entry"]

    def once(self, batch_id, title, cp_id):
        return next(cp for cp in self.table(batch_id, title)["checkpoints"] if cp["id"] == cp_id)["entry"]

    def check_row(self, batch_id, sid, n, weights=("500", "501", "499"), user=None, **extra):
        c = self.ids(batch_id)
        return self.write(batch_id, sid, [
            {"checkpoint_id": c["Time"], "row": n, "start": yesterday(9, 30 * n % 60)},
            *({"checkpoint_id": c[f"w{i}"], "row": n, "number": w} for i, w in enumerate(weights, start=1)),
            *([{"checkpoint_id": c["avg_wt"], "row": n, "reason": extra["reason"]}] if extra.get("reason") else []),
        ], user=user)

    def row_sign(self, batch_id, sid, step_id, n, signoff_id, user, password=PW, **extra):
        self.login(user)
        return self.client.post(f"/api/batches/{batch_id}/qc-stages/{sid}/rows/sign/", {
            "step_id": step_id, "row": n, "signoff_id": signoff_id, "password": password, **extra,
        }, format="json")

    def refused(self, response, words):
        self.assertEqual(response.status_code, 400, response.content)
        self.assertIn(words, response.data["detail"])


class TableTemplateTests(TableBase):
    def test_a_table_keeps_its_rows_sign_offs_short_names_and_formulas(self):
        self.set_up_stages([self.compression()])
        self.login(self.admin)
        stage = self.client.get(f"/api/products/{self.product.id}/qc-stages/").data["current"]["stages"][0]
        checks, drums, yield_step = stage["steps"]
        self.assertEqual((checks["repeats"], checks["min_rows"], checks["max_rows"]), (True, 2, 3))
        self.assertEqual([(r["title"], r["holder"], r["role"]) for r in checks["row_signoffs"]],
                         [("Done by", "Operator", "Production operator"), ("Checked by", "QA", "Lab head (QCM / HOD)")])
        avg = checks["checkpoints"][4]
        self.assertEqual((avg["kind"], avg["code"], avg["formula"], avg["limit_text"]),
                         ("CALCULATED", "avg_wt", "AVG(w1:w3)", "495.0 – 505.0 mg"))
        self.assertEqual((drums["repeats"], drums["row_signoffs"]), (True, []))
        self.assertEqual((yield_step["repeats"], yield_step["max_rows"]), (False, None))
        self.assertEqual(QcRowSignoff.objects.count(), 2)
        # Saved again unchanged, it makes no new version.
        self.assertEqual(self.put_stages([self.compression()], reason="").data["current"]["version"], 1)

    def test_a_bad_table_or_formula_is_refused_in_plain_words(self):
        def changed(edit):
            stage = self.compression()
            edit(stage["steps"])
            return stage

        def point(steps, step, i, **fields):
            steps[step]["checkpoints"][i].update(fields)

        for edit, words in (
            (lambda s: point(s, 1, 2, formula="gross - nothing"), "uses nothing, but no check point"),
            (lambda s: point(s, 1, 2, formula=""), "write its formula"),
            (lambda s: point(s, 1, 2, formula="gross -"), "The formula of “Net”"),
            (lambda s: point(s, 2, 1, formula="gross"), "read it through SUM, AVG, MIN, MAX or COUNT"),
            (lambda s: point(s, 2, 1, formula="SUM(net) + yld"), "use each other in a circle"),
            (lambda s: point(s, 0, 0, code="w1"), "two check points have the short name w1"),
            (lambda s: point(s, 0, 0, code="sum"), "the name of a function"),
            (lambda s: (point(s, 0, 0, code="t"), point(s, 0, 4, formula="t + w1")), "which is not a number"),
            (lambda s: s.append({"title": "Empty", "repeats": True, "checkpoints": []}), "give it at least one column"),
            (lambda s: s[0].update(min_rows=5, max_rows=2), "needs more rows (5) than it may have (2)"),
            (lambda s: s[0]["row_signoffs"][0].update(role_id=99999), "Choose the role"),
        ):
            with self.subTest(words=words):
                self.refused(self.put_stages([changed(edit)]), words)

    def test_a_calculated_value_is_never_one_of_the_labs_kinds(self):
        self.set_up_stages([self.compression()])
        self.login(self.admin)
        self.refused(self.client.post("/api/checkpoint-kinds/", {"name": "Net weight", "kind": "CALCULATED"},
                                      format="json"), "cannot be one of the lab's kinds")
        used = self.client.get("/api/checkpoint-kinds/in-use/").data
        self.assertTrue(used)
        self.assertNotIn("CALCULATED", {g["kind"] for g in used})

    def test_a_new_version_says_what_changed_in_its_tables_and_formulas(self):
        self.set_up_stages([self.compression()])
        second = self.compression()
        second["steps"][1]["max_rows"] = 10
        second["steps"][1]["row_signoffs"] = [{"title": "Weighed by", "holder": "Operator",
                                               "role_id": self.op_role.id}]
        second["steps"][2]["checkpoints"][2]["formula"] = "ROUND(total / theory * 100, 1)"
        second["steps"][2]["repeats"] = True
        self.set_up_stages([second])
        self.login(self.admin)
        changes = self.client.get(f"/api/products/{self.product.id}/qc-stages/versions/2/").data["changes"]
        for words in ("Drums: rows needed 1 → 1, most no limit → 10.",
                      "Drums: every row signed by Weighed by (Operator).",
                      "Yield › Yield: formula total / theory * 100 → ROUND(total / theory * 100, 1).",
                      "Yield: now a table, a row written each time."):
            self.assertTrue(any(words in c for c in changes), (words, changes))


class TableFillingTests(TableBase):
    def test_rows_are_written_in_order_each_with_its_own_values(self):
        batch, sid = self.compression_batch()
        c = self.ids(batch.id)
        drum = lambda n, gross, tare, **x: [{"checkpoint_id": c["gross"], "row": n, "number": gross, **x},  # noqa: E731
                                            {"checkpoint_id": c["tare"], "row": n, "number": tare}]
        self.assertEqual(self.write(batch.id, sid, drum(1, "25.40", "0.40")).status_code, 200)
        self.refused(self.write(batch.id, sid, drum(3, "30", "0.4")), "Write row 2 of “Drums” next")
        self.refused(self.write(batch.id, sid, [{"checkpoint_id": c["gross"], "number": "1"}]),
                     "Say which row of “Drums”")
        self.refused(self.write(batch.id, sid, [{"checkpoint_id": c["theory"], "row": 1, "number": "1"}]),
                     "“Yield” is written once, not in rows")
        self.assertEqual(self.write(batch.id, sid, drum(2, "30.10", "0.45")).status_code, 200)
        drums = self.table(batch.id, "Drums")
        self.assertEqual([r["n"] for r in drums["rows"]], [1, 2])
        self.assertEqual(self.cell(batch.id, "Drums", 1, c["net"])["shown"], "25.00 kg")
        self.assertEqual(self.cell(batch.id, "Drums", 2, c["net"])["shown"], "29.65 kg")
        self.assertEqual(self.once(batch.id, "Yield", c["total"])["shown"], "54.65 kg")
        self.assertEqual(sorted(BatchCheckpointEntry.objects.filter(checkpoint_id=c["net"])
                                .values_list("row", flat=True)), [1, 2])
        # A row's value changed needs a reason, like any other.
        self.refused(self.write(batch.id, sid, drum(1, "25.50", "0.40")), "“Gross” on row 1 already reads 25.40 kg")
        event = AuditEvent.objects.filter(action="BATCH_RECORD_WRITTEN").order_by("id").first()
        self.assertIn("Gross, row 1: 25.40 kg", event.details["values"])
        self.assertIn("Net, row 1: 25.00 kg", event.details["values"])

    def test_a_table_takes_at_most_its_rows(self):
        batch, sid = self.compression_batch()
        for n in (1, 2, 3):
            self.assertEqual(self.check_row(batch.id, sid, n).status_code, 200)
        self.refused(self.check_row(batch.id, sid, 4), "“In-process checks” has at most 3 rows")
        self.assertFalse(self.table(batch.id, "In-process checks")["can_add_row"])
        self.assertTrue(self.table(batch.id, "Drums")["can_add_row"])

    def test_calculated_values_are_worked_out_not_typed_and_judged_against_their_limits(self):
        batch, sid = self.compression_batch()
        c = self.ids(batch.id)
        # A number sent for a calculated value is not taken: only the system writes it.
        r = self.write(batch.id, sid, [{"checkpoint_id": c["theory"], "number": "60"},
                                       {"checkpoint_id": c["yld"], "number": "100"}])
        self.assertEqual(r.status_code, 200, r.content)
        self.assertFalse(BatchCheckpointEntry.objects.filter(checkpoint_id=c["yld"]).exists())
        first = [{"checkpoint_id": c["gross"], "row": 1, "number": "25.40"},
                 {"checkpoint_id": c["tare"], "row": 1, "number": "0.40"}]
        self.refused(self.write(batch.id, sid, first),
                     "“Yield” works out at 41.67 %, outside its limit of 98.00 – 100.50 %")
        r = self.write(batch.id, sid, first + [{"checkpoint_id": c["yld"], "reason": "Only the first drum so far"}])
        self.assertEqual(r.status_code, 200, r.content)
        yld = self.once(batch.id, "Yield", c["yld"])
        self.assertEqual((yld["shown"], yld["out_of_limit"], yld["reason"]),
                         ("41.67 %", True, "Only the first drum so far"))
        # The second drum: worked out again, now within its limit, with the change said.
        self.write(batch.id, sid, [{"checkpoint_id": c["gross"], "row": 2, "number": "35.60"},
                                   {"checkpoint_id": c["tare"], "row": 2, "number": "0.60"}])
        yld = self.once(batch.id, "Yield", c["yld"])
        self.assertEqual((yld["shown"], yld["out_of_limit"], yld["correction"]), ("100.00 %", False, RECALCULATED))
        self.assertEqual(len(self.table(batch.id, "Yield")["checkpoints"][2]["history"]), 1)
        # A drum corrected: its net, the total and the yield follow.
        r = self.write(batch.id, sid, [{"checkpoint_id": c["gross"], "row": 1, "number": "25.50",
                                        "correction": "Misread the scale"}])
        self.assertEqual(r.status_code, 200, r.content)
        self.assertEqual(self.cell(batch.id, "Drums", 1, c["net"])["shown"], "25.10 kg")
        self.assertEqual(self.once(batch.id, "Yield", c["total"])["shown"], "60.10 kg")
        self.assertEqual(self.once(batch.id, "Yield", c["yld"])["shown"], "100.17 %")

    def test_an_average_out_of_limit_on_a_row_needs_a_reason(self):
        batch, sid = self.compression_batch()
        self.refused(self.check_row(batch.id, sid, 1, weights=("520", "521", "519")),
                     "“Average weight” on row 1 works out at 520.0 mg, outside its limit of 495.0 – 505.0 mg")
        r = self.check_row(batch.id, sid, 1, weights=("520", "521", "519"), reason="Punch sticking; adjusted")
        self.assertEqual(r.status_code, 200, r.content)
        row = self.table(batch.id, "In-process checks")["rows"][0]
        self.assertEqual([(f["label"], f["shown"]) for f in row["out_of_limit"]], [("Average weight, row 1", "520.0 mg")])


class RowSigningTests(TableBase):
    def test_each_row_is_signed_in_order_by_its_roles_and_its_values_are_then_final(self):
        batch, sid = self.compression_batch()
        c = self.ids(batch.id)
        self.check_row(batch.id, sid, 1)
        step = self.table(batch.id, "In-process checks")
        done, checked = (s["id"] for s in step["rows"][0]["signoffs"])
        self.refused(self.row_sign(batch.id, sid, step["id"], 1, checked, self.approver), "“Done by” is signed first")
        self.refused(self.row_sign(batch.id, sid, step["id"], 1, done, self.supervisor), "signed by Production operator")
        self.refused(self.row_sign(batch.id, sid, step["id"], 1, done, self.operator, password="wrong"),
                     "Password incorrect")
        self.refused(self.row_sign(batch.id, sid, step["id"], 2, done, self.operator), "Row 2 of “In-process checks” "
                                                                                     "has nothing written on it yet")
        r = self.row_sign(batch.id, sid, step["id"], 1, done, self.operator)
        self.assertEqual(r.status_code, 200, r.content)
        # Row 1 is final; row 2 can still be written.
        self.refused(self.write(batch.id, sid, [{"checkpoint_id": c["w1"], "row": 1, "number": "502",
                                                 "correction": "x"}]),
                     "Row 1 of “In-process checks” has been signed, so its values are final")
        self.assertEqual(self.check_row(batch.id, sid, 2).status_code, 200)
        self.refused(self.row_sign(batch.id, sid, step["id"], 1, checked, self.operator), "signed by Lab head")
        self.assertEqual(self.row_sign(batch.id, sid, step["id"], 1, checked, self.approver).status_code, 200)
        row = self.table(batch.id, "In-process checks")["rows"][0]
        self.assertEqual([s["signature"]["by"]["name"] for s in row["signoffs"]], ["Operator", "Labhead"])
        self.assertTrue(row["locked"])
        self.refused(self.row_sign(batch.id, sid, step["id"], 1, checked, self.approver), "is signed on row 1")
        event = AuditEvent.objects.filter(action="BATCH_ROW_SIGNED").order_by("id").first()
        self.assertEqual(event.details["stage"], "Compression, Step 1, In-process checks, row 1")

    def test_a_row_is_signed_only_once_its_values_are_written(self):
        batch, sid = self.compression_batch()
        c = self.ids(batch.id)
        self.write(batch.id, sid, [{"checkpoint_id": c["w1"], "row": 1, "number": "500"}])
        step = self.table(batch.id, "In-process checks")
        self.assertEqual(step["rows"][0]["missing"][:2], ["Time, row 1", "Weight 2, row 1"])
        self.refused(self.row_sign(batch.id, sid, step["id"], 1, step["rows"][0]["signoffs"][0]["id"], self.operator),
                     "Fill row 1 first: Time, row 1, Weight 2, row 1")

    def test_the_stage_waits_for_its_rows_needed_and_their_signatures(self):
        batch, sid = self.compression_batch()
        done = self.columns(batch.id, "Compression")[0]["id"]
        self.refused(self.sign(batch.id, sid, done, self.operator), "2 rows of “In-process checks” (0 written)")
        self.check_row(batch.id, sid, 1)
        self.refused(self.sign(batch.id, sid, done, self.operator),
                     "Sign every row of “In-process checks” first: row 1 waits for “Done by”")

    def test_the_last_sign_off_of_a_row_acknowledges_its_values_out_of_limit(self):
        batch, sid = self.compression_batch()
        self.check_row(batch.id, sid, 1, weights=("520", "521", "519"), reason="Punch sticking; adjusted")
        step = self.table(batch.id, "In-process checks")
        done, checked = (s["id"] for s in step["rows"][0]["signoffs"])
        self.assertTrue(step["rows"][0]["signoffs"][1]["acknowledges"])
        self.row_sign(batch.id, sid, step["id"], 1, done, self.operator)
        self.refused(self.row_sign(batch.id, sid, step["id"], 1, checked, self.approver),
                     "Row 1 has 1 value out of limit (Average weight 520.0 mg)")
        self.refused(self.row_sign(batch.id, sid, step["id"], 1, checked, self.approver, acknowledge=True),
                     "with a comment")
        r = self.row_sign(batch.id, sid, step["id"], 1, checked, self.approver, acknowledge=True,
                          comment="Reviewed; machine adjusted at 09:35")
        self.assertEqual(r.status_code, 200, r.content)
        self.assertTrue(BatchRowSignature.objects.get(signoff_id=checked).acknowledged)

    def test_re_line_clearance_rounds_each_carry_their_own_readings_and_signatures(self):
        stage = {
            "name": "Line clearance", "kind": "RECORDED", "required": True,
            "steps": [{"title": "Rounds", "repeats": True, "checkpoints": [
                {"label": "Previous product removed", "kind": "YES_NO"},
                {"label": "Observations", "kind": "TEXT", "required": False},
            ], "row_signoffs": [
                {"title": "Production", "holder": "Production", "role_id": self.sup_role.id},
                {"title": "QA", "holder": "QA", "role_id": self.roles["APPROVER"].id},
            ]}],
            "signoffs": [{"title": "Cleared by", "holder": "QA", "role_id": self.roles["APPROVER"].id}],
        }
        batch, ids = self.batch_with(stage)
        sid = ids["Line clearance"]
        cps = self.points(batch.id, "Line clearance")
        removed, notes = cps["Previous product removed"]["id"], cps["Observations"]["id"]
        step = self.table(batch.id, "Rounds", "Line clearance")
        for n, (yes, note) in enumerate(((False, "Tablets found under the hopper"), (True, "")), start=1):
            r = self.write(batch.id, sid, [{"checkpoint_id": removed, "row": n, "yes_no": yes},
                                           {"checkpoint_id": notes, "row": n, "text": note}])
            self.assertEqual(r.status_code, 200, r.content)
            row = self.table(batch.id, "Rounds", "Line clearance")["rows"][n - 1]
            for signoff, who in zip(row["signoffs"], (self.supervisor, self.approver)):
                r = self.row_sign(batch.id, sid, step["id"], n, signoff["id"], who)
                self.assertEqual(r.status_code, 200, r.content)
        rows = self.table(batch.id, "Rounds", "Line clearance")["rows"]
        self.assertEqual([r["cells"][str(removed)]["entry"]["shown"] for r in rows], ["No", "Yes"])
        self.assertEqual(BatchRowSignature.objects.count(), 4)
        r = self.sign(batch.id, sid, self.columns(batch.id, "Line clearance")[0]["id"], self.approver)
        self.assertEqual(r.status_code, 200, r.content)

    def test_row_sign_offs_and_row_signatures_are_never_changed_in_the_database(self):
        if connection.vendor != "postgresql":
            self.skipTest("The locks are PostgreSQL triggers.")
        batch, sid = self.compression_batch()
        self.check_row(batch.id, sid, 1)
        step = self.table(batch.id, "In-process checks")
        self.row_sign(batch.id, sid, step["id"], 1, step["rows"][0]["signoffs"][0]["id"], self.operator)
        signature, signoff = BatchRowSignature.objects.get(), QcRowSignoff.objects.first()
        for sql in (f"UPDATE batches_batchrowsignature SET row = 9 WHERE id = {signature.id}",
                    f"DELETE FROM batches_batchrowsignature WHERE id = {signature.id}",
                    f"UPDATE batches_qcrowsignoff SET title = 'x' WHERE id = {signoff.id}",
                    "TRUNCATE batches_qcrowsignoff CASCADE"):
            with self.subTest(sql=sql), self.assertRaises(DatabaseError), transaction.atomic(), \
                    connection.cursor() as cursor:
                cursor.execute(sql)


class TableLibraryTests(TableBase):
    """The lab's tables, kept under Admin and added to any product's stages."""

    def drum_table(self, **extra):
        return {
            "name": "Drum list", "description": "Every drum filled, weighed gross and tare",
            "min_rows": 1, "max_rows": 40,
            "columns": [
                {"label": "Drum no.", "kind": "TEXT"},
                {"label": "Gross", "kind": "NUMBER", "unit": "kg", "decimals": 2, "code": "gross"},
                {"label": "Tare", "kind": "NUMBER", "unit": "kg", "decimals": 2, "code": "tare"},
                {"label": "Net", "kind": "CALCULATED", "unit": "kg", "decimals": 2, "code": "net",
                 "formula": "gross - tare", "min_value": "20", "max_value": "30"},
            ],
            "row_signoffs": [{"title": "Weighed by", "holder": "Operator", "role_id": self.op_role.id},
                             {"title": "Checked by", "holder": "Production", "role_id": self.sup_role.id}],
            **extra,
        }

    def test_the_admin_keeps_a_table_and_every_product_is_offered_it(self):
        self.login(self.admin)
        r = self.client.post("/api/record-tables/", self.drum_table(), format="json")
        self.assertEqual(r.status_code, 201, r.content)
        table = r.data
        self.assertEqual([c["label"] for c in table["columns"]], ["Drum no.", "Gross", "Tare", "Net"])
        self.assertEqual((table["columns"][3]["formula"], table["columns"][3]["limit_text"]),
                         ("gross - tare", "20.00 – 30.00 kg"))
        self.assertEqual([(s["title"], s["role"]) for s in table["row_signoffs"]],
                         [("Weighed by", "Production operator"), ("Checked by", "Production supervisor")])
        listed = self.client.get("/api/record-tables/").data
        self.assertEqual([t["name"] for t in listed["tables"]], ["Drum list"])
        self.assertIn("Production operator", [x["name"] for x in listed["roles"]])
        offered = self.client.get(f"/api/products/{self.product.id}/qc-stages/").data["record_tables"]
        self.assertEqual([t["name"] for t in offered], ["Drum list"])
        event = AuditEvent.objects.get(action="RECORD_TABLE_CREATED")
        self.assertEqual(event.details["formulas"], ["Net = gross - tare"])
        self.assertIn("added the batch record table “Drum list” (4 columns)", describe(event)["sentence"])
        # A stage given the table keeps working as any table does.
        stage = self.compression()
        stage["steps"][1] = {"title": table["name"], "repeats": True, "min_rows": table["min_rows"],
                             "max_rows": table["max_rows"], "row_signoffs": table["row_signoffs"],
                             "checkpoints": table["columns"]}
        self.set_up_stages([stage])

    def test_a_bad_table_is_refused_in_plain_words(self):
        self.login(self.admin)
        self.client.post("/api/record-tables/", self.drum_table(), format="json")
        for change, words in (
            ({"name": " "}, "Give the table a name"),
            ({"name": "drum LIST"}, "There is already a table called"),
            ({"name": "Other", "columns": []}, "give it at least one column"),
            ({"name": "Other", "columns": [{"label": "Net", "kind": "CALCULATED", "formula": "gross - tare"}]},
             "no check point of this stage has that short name"),
            ({"name": "Other", "min_rows": 5, "max_rows": 2}, "needs more rows (5) than it may have (2)"),
        ):
            with self.subTest(words=words):
                self.refused(self.client.post("/api/record-tables/", self.drum_table(**change), format="json"), words)

    def test_changing_or_retiring_a_table_changes_no_stage_already_saved(self):
        self.login(self.admin)
        table = self.client.post("/api/record-tables/", self.drum_table(), format="json").data
        r = self.client.patch(f"/api/record-tables/{table['id']}/", {"max_rows": 60, "description": "All drums"},
                              format="json")
        self.assertEqual((r.status_code, r.data["max_rows"]), (200, 60), r.content)
        r = self.client.patch(f"/api/record-tables/{table['id']}/", {"is_active": False}, format="json")
        self.assertFalse(r.data["is_active"])
        self.assertEqual(self.client.get("/api/record-tables/").data["tables"], [])
        self.assertEqual(len(self.client.get("/api/record-tables/?all=1").data["tables"]), 1)
        self.assertEqual(self.client.get(f"/api/products/{self.product.id}/qc-stages/").data["record_tables"], [])
        changes = [e.details["changed"] for e in AuditEvent.objects.filter(action="RECORD_TABLE_CHANGED").order_by("id")]
        self.assertEqual(changes, [["description", "max rows"], ["retired"]])

    def test_only_whoever_keeps_the_products_keeps_the_tables(self):
        self.login(self.operator)
        self.assertEqual(self.client.get("/api/record-tables/").status_code, 403)
        self.assertEqual(self.client.post("/api/record-tables/", self.drum_table(), format="json").status_code, 403)
