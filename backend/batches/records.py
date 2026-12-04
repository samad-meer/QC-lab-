"""
Batch records: what a recorded stage asks for, and what a batch writes on it.

A recorded stage holds steps (Premixing, Preparation of binding solution, Drying),
each with its instructions and check points: a number with its unit, a percentage,
a start and end time, a time, a date, text or yes / no, a photo or file, or a value
calculated by a formula from the others (formulas.py). A number, a percentage or a
calculated value can have limits, such as LOD 3.00 – 4.50 %. The stage also has its
sign-off columns, each signed by whoever holds its role, in order: Done by (Operator),
Checked by (Production), Checked by (QA).

A step can be a table: its check points are the columns, and a row is written each
time, such as an in-process check every 30 minutes, a drum weighed, or a re-line
clearance. A table can ask for signatures on every row: Checked by (QA), say.

These are the pieces that do not depend on the rest of the stage rules: reading and
checking a template, building a batch's record from its entries and signatures,
and reading a typed value. The actions that write live in stages.py.
"""
from datetime import timedelta
from decimal import Decimal, InvalidOperation
from typing import NamedTuple

from django.utils import timezone
from django.utils.dateparse import parse_date, parse_datetime

from accounts.lab_zone import clock
from accounts.models import Role
from execution.files import FileRejected, check_upload, safe_display_name
from . import formulas
from .formulas import FormulaError
from .models import CheckpointKind, QcCheckpoint, QcRowSignoff, QcSignoff, QcStep, StageKind

MAX_STEPS = 40
MAX_CHECKPOINTS = 40  # in one step
MAX_SIGNOFFS = 10
NUMERIC = (CheckpointKind.NUMBER, CheckpointKind.PERCENT)
# What has a unit, decimals and limits: a typed number or percentage, and a calculated value.
LIMITED = (*NUMERIC, CheckpointKind.CALCULATED)
MAX_ROWS = 200  # the most rows a table can ever have
# A time a few minutes ahead of the server is a slow clock; more is a mistake.
FUTURE_SLACK = timedelta(minutes=10)
# What a Photo or file check point takes: pictures from a phone or a scanner, and PDFs.
FILE_TYPES = ["jpg", "jpeg", "png", "webp", "pdf"]
FILE_MAX_MB = 10


class StageError(Exception):
    """A refused stage action. The message is written for the person who tried."""


# --- the template ----------------------------------------------------------------------

def _decimal(raw, what: str) -> Decimal | None:
    if raw is None or str(raw).strip() == "":
        return None
    try:
        value = Decimal(str(raw).strip())
    except InvalidOperation:
        raise StageError(f"{what} must be a number.") from None
    if not value.is_finite() or abs(value) >= Decimal(10) ** 12:
        raise StageError(f"{what} must be a number.")
    return value


def _text(raw, limit: int, what: str) -> str:
    value = str(raw or "").strip()
    if len(value) > limit:
        raise StageError(f"Keep {what} to {limit} characters.")
    return value


MAX_CHOICES = 20


def _clean_choices(raw, what: str) -> list[dict]:
    """A choice's options, each with whether it is acceptable. Plain strings are all acceptable."""
    if not isinstance(raw, list):
        raise StageError(f"Give {what} its options, such as Complies and Does not comply.")
    out, seen = [], set()
    for item in raw:
        label = str(item.get("label") if isinstance(item, dict) else item or "").strip()
        if not label:
            continue
        if len(label) > 100:
            raise StageError(f"Keep each option of {what} to 100 characters.")
        if label.lower() in seen:
            raise StageError(f"{what} has the option “{label}” twice.")
        seen.add(label.lower())
        out.append({"label": label, "ok": bool(item.get("ok", True)) if isinstance(item, dict) else True})
    if len(out) < 2:
        raise StageError(f"Give {what} at least two options to choose from.")
    if len(out) > MAX_CHOICES:
        raise StageError(f"{what} can have at most {MAX_CHOICES} options.")
    if not any(c["ok"] for c in out):
        raise StageError(f"Mark at least one option of {what} as acceptable.")
    return out


def clean_kind(data: dict, what: str) -> dict:
    """
    What kind of value something is, and its unit, decimals, limits or options,
    checked: for a check point, and for one of the lab's own kinds alike.
    """
    kind = data.get("kind")
    if kind not in CheckpointKind.values:
        raise StageError(f"Choose what kind of value {what} is.")
    numeric = kind in LIMITED
    low = _decimal(data.get("min_value"), f"The lower limit of {what}") if numeric else None
    high = _decimal(data.get("max_value"), f"The upper limit of {what}") if numeric else None
    if low is not None and high is not None and low > high:
        raise StageError(f"The lower limit of {what} is above its upper limit.")
    try:
        decimals = int(data.get("decimals", 2))
    except (TypeError, ValueError):
        decimals = 2
    return {
        "kind": kind,
        "unit": "%" if kind == CheckpointKind.PERCENT
        else _text(data.get("unit"), 30, f"the unit of {what}")
        if kind in (CheckpointKind.NUMBER, CheckpointKind.CALCULATED) else "",
        "min_value": low, "max_value": high,
        "decimals": min(max(decimals, 0), 6) if numeric else 0,
        "choices": _clean_choices(data.get("choices"), what) if kind == CheckpointKind.CHOICE else [],
    }


def clean_steps(where: str, rows) -> list[dict]:
    """A recorded stage's steps and their check points, checked. `where` names the stage in messages."""
    if rows in (None, ""):
        return []
    if not isinstance(rows, list):
        raise StageError(f"Send the steps of {where} as a list.")
    if len(rows) > MAX_STEPS:
        raise StageError(f"{where} can have at most {MAX_STEPS} steps.")
    out = []
    for i, row in enumerate(rows, start=1):
        row = row if isinstance(row, dict) else {}
        at = f"{where}, step {i}"
        title = _text(row.get("title"), 200, f"the title of {at}")
        if not title:
            raise StageError(f"{at} needs a title, such as Premixing.")
        points_in = row.get("checkpoints") or []
        if not isinstance(points_in, list):
            raise StageError(f"Send the check points of {at} as a list.")
        if len(points_in) > MAX_CHECKPOINTS:
            raise StageError(f"{at} can have at most {MAX_CHECKPOINTS} check points.")
        points, seen = [], set()
        for j, cp in enumerate(points_in, start=1):
            cp = cp if isinstance(cp, dict) else {}
            label = _text(cp.get("label"), 200, f"the name of check point {j} of {at}")
            if not label:
                raise StageError(f"Check point {j} of {at} needs a name, such as Ciprofloxacin HCl.")
            if label.lower() in seen:
                raise StageError(f"{at} has two check points called “{label}”.")
            seen.add(label.lower())
            kind = clean_kind(cp, f"“{label}”")
            try:
                code = formulas.check_code(cp.get("code"), f"“{label}”")
            except FormulaError as e:
                raise StageError(str(e)) from None
            formula = _text(cp.get("formula"), formulas.MAX_LENGTH, f"the formula of “{label}”")
            if kind["kind"] == CheckpointKind.CALCULATED and not formula:
                raise StageError(f"“{label}” on {at} is calculated: write its formula, such as gross - tare.")
            points.append({
                "label": label, **kind,
                "kind_name": _text(cp.get("kind_name"), 60, f"the kind of “{label}”"),
                "required": bool(cp.get("required", True)),
                "code": code,
                "formula": formula if kind["kind"] == CheckpointKind.CALCULATED else "",
            })
        repeats = bool(row.get("repeats", False))
        min_rows, max_rows = _rows_wanted(row, at) if repeats else (1, None)
        row_signoffs = clean_signoffs(f"the rows of {at}", row.get("row_signoffs")) if repeats else []
        if repeats and not points:
            raise StageError(f"{at} is a table: give it at least one column.")
        out.append({"title": title, "instructions": _text(row.get("instructions"), 4000, f"the instructions of {at}"),
                    "checkpoints": points, "repeats": repeats, "min_rows": min_rows, "max_rows": max_rows,
                    "row_signoffs": row_signoffs})
    check_formulas(where, out)
    return out


def _rows_wanted(row: dict, at: str) -> tuple[int, int | None]:
    """How many rows a table needs before the stage is signed, and the most it may have."""
    def number(raw, what):
        if raw in (None, ""):
            return None
        try:
            value = int(str(raw).strip())
        except ValueError:
            raise StageError(f"{what} of {at} must be a whole number.") from None
        if value < 0 or value > MAX_ROWS:
            raise StageError(f"{what} of {at} must be between 0 and {MAX_ROWS}.")
        return value

    low = number(row.get("min_rows"), "The rows needed")
    high = number(row.get("max_rows"), "The most rows")
    low = 1 if low is None else low
    if high == 0:
        raise StageError(f"The most rows of {at} must be at least 1, or left empty for no limit.")
    if high is not None and low > high:
        raise StageError(f"{at} needs more rows ({low}) than it may have ({high}).")
    return low, high


def check_formulas(where: str, steps: list[dict]) -> None:
    """
    Every formula of a stage read and checked against the stage: each name is a check point's short
    name, a number; a table's column is read from elsewhere only through SUM, AVG, MIN, MAX or COUNT;
    and no value is worked out from itself, however far round.
    """
    owners: dict[str, tuple[int, dict]] = {}
    for i, st in enumerate(steps):
        for cp in st["checkpoints"]:
            if cp["code"]:
                key = cp["code"].lower()
                if key in owners:
                    raise StageError(f"{where}: two check points have the short name {cp['code']}. "
                                     "Give each its own.")
                owners[key] = (i, cp)
    uses: dict[str, set[str]] = {}
    for i, st in enumerate(steps):
        for cp in st["checkpoints"]:
            if cp["kind"] != CheckpointKind.CALCULATED:
                continue
            what = f"“{cp['label']}” on {where}, step {i + 1}"
            try:
                tree = formulas.parse(cp["formula"])
            except FormulaError as e:
                raise StageError(f"The formula of {what}: {e}") from None
            names = set()
            for name, in_aggregate in formulas.names(tree):
                owner = owners.get(name)
                if owner is None:
                    raise StageError(f"The formula of {what} uses {name}, but no check point of this stage has "
                                     "that short name.")
                j, ref = owner
                if ref["kind"] not in LIMITED:
                    raise StageError(f"The formula of {what} uses {name} (“{ref['label']}”), which is not a number.")
                if steps[j]["repeats"] and j != i and not in_aggregate:
                    raise StageError(
                        f"The formula of {what} uses {name}, a column of the table “{steps[j]['title']}”: "
                        f"read it through SUM, AVG, MIN, MAX or COUNT, such as SUM({name})."
                    )
                names.add(name)
            if cp["code"]:
                uses[cp["code"].lower()] = names
    # Worked out from itself, however far round: refused.
    state: dict[str, int] = {}

    def visit(code: str, path: list[str]):
        if state.get(code) == 2:
            return
        if state.get(code) == 1:
            loop = " → ".join(path[path.index(code):] + [code])
            raise StageError(f"{where}: these formulas use each other in a circle: {loop}.")
        state[code] = 1
        for nxt in uses.get(code, ()):
            if nxt in uses:
                visit(nxt, path + [code])
        state[code] = 2

    for code in uses:
        visit(code, [])


def clean_signoffs(where: str, rows) -> list[dict]:
    """A recorded stage's sign-off columns, in the order they are signed."""
    if rows in (None, ""):
        return []
    if not isinstance(rows, list):
        raise StageError(f"Send the sign-off columns of {where} as a list.")
    if len(rows) > MAX_SIGNOFFS:
        raise StageError(f"{where} can have at most {MAX_SIGNOFFS} sign-off columns.")
    out = []
    for i, row in enumerate(rows, start=1):
        row = row if isinstance(row, dict) else {}
        title = _text(row.get("title"), 60, f"the title of sign-off column {i} of {where}")
        if not title:
            raise StageError(f"Sign-off column {i} of {where} needs a title, such as Done by.")
        role_id = row.get("role_id")
        role = Role.objects.filter(pk=role_id if str(role_id).isdigit() else 0, is_active=True).first()
        if role is None:
            raise StageError(f"Choose the role that signs “{title}” on {where}.")
        out.append({"title": title, "holder": _text(row.get("holder"), 60, f"who holds “{title}”"),
                    "role_id": role.id})
    return out


def template_rows(stage) -> tuple[list[dict], list[dict]]:
    """A stage's steps and sign-off columns as clean_steps and clean_signoffs write them, to compare."""
    steps = [
        {"title": s.title, "instructions": s.instructions, "checkpoints": [
            {"label": c.label, "kind": c.kind, "unit": c.unit, "min_value": c.min_value, "max_value": c.max_value,
             "decimals": c.decimals, "choices": c.choices, "kind_name": c.kind_name, "required": c.required,
             "code": c.code, "formula": c.formula}
            for c in s.checkpoints.all()
        ], "repeats": s.repeats, "min_rows": s.min_rows if s.repeats else 1, "max_rows": s.max_rows if s.repeats else None,
            "row_signoffs": [{"title": r.title, "holder": r.holder, "role_id": r.role_id} for r in s.row_signoffs.all()]}
        for s in stage.steps.all()
    ]
    signoffs = [{"title": s.title, "holder": s.holder, "role_id": s.role_id} for s in stage.signoffs.all()]
    return steps, signoffs


def create_template(stage, steps: list[dict], signoffs: list[dict]) -> None:
    for order, s in enumerate(steps, start=1):
        step = QcStep.objects.create(
            stage=stage, order=order, title=s["title"], instructions=s["instructions"],
            repeats=s.get("repeats", False), min_rows=s.get("min_rows", 1), max_rows=s.get("max_rows"),
        )
        for n, c in enumerate(s["checkpoints"], start=1):
            QcCheckpoint.objects.create(step=step, order=n, **c)
        for n, r in enumerate(s.get("row_signoffs") or [], start=1):
            QcRowSignoff.objects.create(step=step, order=n, **r)
    for order, s in enumerate(signoffs, start=1):
        QcSignoff.objects.create(stage=stage, order=order, **s)


# --- a batch's record ---------------------------------------------------------------------

def is_record(stage) -> bool:
    """Is this stage filled and signed on the batch record, rather than recorded passed or failed by QA?"""
    return stage.kind == StageKind.RECORDED and len(stage.signoffs.all()) > 0


class Missing(NamedTuple):
    """Something still to write that is not one check point: a value on a row, or rows a table needs."""

    label: str


def record_of(stage, entries, signatures, row_signatures=()) -> dict:
    """
    One recorded stage of one batch: each check point with its latest value and the
    ones before it, its sign-off columns with their signatures, and what is missing
    or out of limit. Signed at every step, each step has its own columns, and its
    values are final once its first column is signed; otherwise the stage has one
    set, and every value is final once its first column is signed.

    A table step has rows instead of single values: each row its values, its row
    sign-offs, and what it still needs. A row's values are final once its first row
    sign-off is signed.
    """
    by_point: dict[tuple, list] = {}
    for e in entries:
        by_point.setdefault((e.checkpoint_id, e.row), []).append(e)
    signoffs = list(stage.signoffs.all())
    per_step = bool(stage.sign_each_step) and bool(signoffs)

    def columns_for(step_id):
        signed = {g.signoff_id: g for g in signatures if g.step_id == step_id}
        return [{"signoff": so, "signature": signed.get(so.pk)} for so in signoffs]

    def point(cp, row):
        history = by_point.get((cp.pk, row), [])
        return {"checkpoint": cp, "entry": history[-1] if history else None, "history": history[:-1]}

    steps, missing, outside_limits, touched = [], [], [], False
    for step in stage.steps.all():
        cps = list(step.checkpoints.all())
        points, rows, step_missing, step_outside, unsigned = [], [], [], [], []
        if step.repeats:
            row_cols = list(step.row_signoffs.all())
            mine = {cp.pk for cp in cps}
            numbers = sorted({r for (cp_id, r) in by_point if r is not None and cp_id in mine})
            for n in numbers:
                cells = [point(cp, n) for cp in cps]
                need = [Missing(f"{c['checkpoint'].label}, row {n}") for c in cells
                        if c["entry"] is None and c["checkpoint"].required]
                flagged = [(c["checkpoint"], c["entry"]) for c in cells if c["entry"] is not None and c["entry"].out_of_limit]
                signed = {g.signoff_id: g for g in row_signatures if g.row == n}
                cols = [{"signoff": rs, "signature": signed.get(rs.pk)} for rs in row_cols]
                rows.append({"n": n, "points": cells, "missing": need, "out_of_limit": flagged, "columns": cols,
                             "locked": any(c["signature"] for c in cols),
                             "signed_all": all(c["signature"] for c in cols)})
                step_missing += need
                step_outside += flagged
                if cols and not all(c["signature"] for c in cols):
                    unsigned.append(n)
            if len(rows) < step.min_rows:
                step_missing.insert(0, Missing(
                    f"{step.min_rows} row{'s' if step.min_rows != 1 else ''} of “{step.title}” ({len(rows)} written)"))
            touched = touched or bool(rows)
        else:
            for cp in cps:
                p = point(cp, None)
                touched = touched or p["entry"] is not None
                if p["entry"] is None and cp.required:
                    step_missing.append(cp)
                if p["entry"] is not None and p["entry"].out_of_limit:
                    step_outside.append((cp, p["entry"]))
                points.append(p)
        columns = columns_for(step.pk) if per_step else []
        steps.append({
            "step": step, "points": points, "rows": rows, "unsigned_rows": unsigned,
            "missing": step_missing, "out_of_limit": step_outside,
            "columns": columns,
            "locked": any(c["signature"] for c in columns),
            "signed_all": bool(columns) and all(c["signature"] for c in columns),
        })
        missing += step_missing
        outside_limits += step_outside
    if per_step:
        columns = []
        locked = any(s["locked"] for s in steps)
        signed_all = bool(steps) and all(s["signed_all"] for s in steps)
        # Acknowledged by the last column of their own step.
        unacknowledged = [pair for s in steps if not s["signed_all"] for pair in s["out_of_limit"]]
    else:
        columns = columns_for(None)
        locked = any(c["signature"] for c in columns)
        signed_all = all(c["signature"] for c in columns)
        unacknowledged = [] if signed_all else list(outside_limits)
    return {
        "per_step": per_step, "steps": steps, "columns": columns, "missing": missing,
        "out_of_limit": outside_limits, "unacknowledged": unacknowledged,
        "touched": touched or locked, "locked": locked, "signed_all": signed_all,
    }


def flag_label(cp, entry) -> str:
    """“Net weight” or “Net weight, row 3”: a value out of limit, said where it is."""
    return f"{cp.label}, row {entry.row}" if getattr(entry, "row", None) else cp.label


def _moment(raw, what: str):
    if raw is None or str(raw).strip() == "":
        return None
    value = parse_datetime(str(raw).strip())
    if value is None:
        raise StageError(f"{what}: that is not a date and time.")
    if timezone.is_naive(value):
        # Typed on the screen, so read in the lab's time zone.
        value = timezone.make_aware(value)
    if value > timezone.now() + FUTURE_SLACK:
        raise StageError(f"{what} cannot be in the future.")
    return value


def parse_value(cp, item: dict) -> dict | None:
    """The value typed for a check point, checked; None when nothing was typed."""
    kind, label = cp.kind, cp.label
    if kind in NUMERIC:
        number = _decimal(item.get("number"), f"“{label}”")
        return None if number is None else {"number": number}
    if kind == CheckpointKind.TIME_RANGE:
        start = _moment(item.get("start"), f"“{label}”, start")
        end = _moment(item.get("end"), f"“{label}”, end")
        if start is None and end is None:
            return None
        if start is None or end is None:
            raise StageError(f"“{label}”: give both the start and the end time.")
        if end < start:
            raise StageError(f"“{label}”: the end time is before the start time.")
        return {"start": start, "end": end}
    if kind == CheckpointKind.TIME:
        start = _moment(item.get("start"), f"“{label}”")
        return None if start is None else {"start": start}
    if kind == CheckpointKind.DATE:
        raw = str(item.get("date") or "").strip()
        if not raw:
            return None
        try:
            day = parse_date(raw)
        except ValueError:
            day = None
        if day is None:
            raise StageError(f"“{label}”: that is not a date.")
        if day > timezone.localdate():
            raise StageError(f"“{label}” cannot be in the future.")
        return {"date": day}
    if kind == CheckpointKind.TEXT:
        text = _text(item.get("text"), 1000, f"“{label}”")
        return {"text": text} if text else None
    if kind == CheckpointKind.CHOICE:
        picked = str(item.get("text") or "").strip()
        if not picked:
            return None
        match = next((c["label"] for c in cp.choices if c["label"].lower() == picked.lower()), None)
        if match is None:
            raise StageError(f"“{label}”: choose one of its options.")
        return {"text": match}
    if kind == CheckpointKind.YES_NO:
        answer = item.get("yes_no")
        if answer is None or answer == "":
            return None
        if not isinstance(answer, bool):
            raise StageError(f"“{label}”: answer yes or no.")
        return {"yes_no": answer}
    if kind == CheckpointKind.FILE:
        upload = item.get("file")
        if upload is None:
            return None
        if not hasattr(upload, "chunks"):
            raise StageError(f"“{label}”: choose a photo or file to attach.")
        try:
            extension, content_type, size, sha256 = check_upload(upload, FILE_TYPES, FILE_MAX_MB)
        except FileRejected as e:
            raise StageError(f"“{label}”: {e}") from None
        # The name is what the record shows; the file itself goes with it, apart from the typed value.
        return {"text": safe_display_name(upload.name), "file": {
            "upload": upload, "extension": extension, "content_type": content_type, "size": size, "sha256": sha256,
        }}
    return None


def outside(cp, value: dict) -> bool:
    """Is this number outside the check point's limits, or this choice not an acceptable one?"""
    if cp.kind == CheckpointKind.CHOICE:
        return any(c["label"] == value.get("text") and not c.get("ok") for c in cp.choices)
    number = value.get("number")
    if number is None:
        return False
    return (cp.min_value is not None and number < cp.min_value) or (cp.max_value is not None and number > cp.max_value)


EMPTY = {"number": None, "text": "", "date": None, "start": None, "end": None, "yes_no": None}


def fields_of(entry) -> dict:
    return {k: getattr(entry, k) for k in EMPTY}


def shown(cp, value: dict) -> str:
    """A value as the record writes it: 17.887 kg, 02:10 PM – 02:30 PM, Yes."""
    def at(moment):
        return timezone.localtime(moment).strftime(f"%d-%b-%Y {clock(seconds=False)}")

    if value.get("number") is not None:
        return f"{value['number']:.{cp.decimals}f}{' ' + cp.unit if cp.unit else ''}"
    if value.get("start") is not None and value.get("end") is not None:
        return f"{at(value['start'])} – {at(value['end'])}"
    if value.get("start") is not None:
        return at(value["start"])
    if value.get("date") is not None:
        return value["date"].strftime("%d-%b-%Y")
    if value.get("yes_no") is not None:
        return "Yes" if value["yes_no"] else "No"
    return value.get("text") or ""
