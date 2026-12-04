import { useEffect, useMemo, useRef, useState } from "react";
import { apiPost, apiUpload } from "../api";
import { valueKey, workOut } from "../formulas";
import type {
  BatchDetail, BatchStageRecord, CheckpointKind, RecordColumn, RecordEntry, RecordFile, RecordFlag, RecordTableRow,
} from "../types";
import { fmtDate, fmtSize, nowLocalInput, todayInput, toLocalInput } from "../util";
import CommentModal from "./CommentModal";
import { Message } from "./Feedback";
import Stamp from "./Stamp";
import { useToast } from "./Toast";

type Step = BatchStageRecord["steps"][number];
type Point = Step["checkpoints"][number];
/** One value being written: its check point and, on a table, its row. */
type Item = { step: Step; p: Point; row: number | null };

/** What is typed for one check point, before it is saved. */
interface Typed {
  number: string;
  text: string;
  date: string;
  start: string;
  end: string;
  yes_no: "" | "yes" | "no";
  /** A photo or file chosen but not saved yet. */
  file: File | null;
  reason: string;
  correction: string;
}

const NUMERIC: CheckpointKind[] = ["NUMBER", "PERCENT"];
/** The most a photo or file may weigh; the server holds to the same figure. */
const FILE_LIMIT_MB = 10;

function fromEntry(e: RecordEntry | null): Typed {
  return {
    number: e?.number ?? "",
    text: e?.text ?? "",
    date: e?.date ?? "",
    start: e?.start ? toLocalInput(e.start) : "",
    end: e?.end ? toLocalInput(e.end) : "",
    yes_no: e?.yes_no === true ? "yes" : e?.yes_no === false ? "no" : "",
    file: null,
    reason: e?.reason ?? "",
    correction: "",
  };
}

/** The value part of what is typed, to tell whether it differs from what is saved. */
function valueOf(kind: CheckpointKind, t: Typed): string {
  switch (kind) {
    case "NUMBER":
    case "PERCENT": {
      const n = t.number.trim();
      return n === "" || Number.isNaN(Number(n)) ? n : String(Number(n));
    }
    case "TIME_RANGE": return t.start && t.end ? `${t.start}|${t.end}` : t.start || t.end ? "partial" : "";
    case "TIME": return t.start;
    case "DATE": return t.date;
    case "TEXT": return t.text.trim();
    case "CHOICE": return t.text;
    case "YES_NO": return t.yes_no;
    case "FILE": return t.file ? `${t.file.name}:${t.file.size}:${t.file.lastModified}` : "";
    case "CALCULATED": return ""; // worked out, never typed
  }
}

/** A photo as a small picture that opens in full, or a PDF as a link: what the record keeps. */
function FileView({ file }: { file: RecordFile }) {
  return file.image ? (
    <a className="rec-photo-link" href={file.url} target="_blank" rel="noreferrer" title="Open the photo in full">
      <img className="rec-photo" src={file.url} alt={file.name} loading="lazy" />
      <span className="cell-sub">{file.name} · {fmtSize(file.size)}</span>
    </a>
  ) : (
    <a className="rec-file-link" href={file.url} target="_blank" rel="noreferrer">
      {file.name} <span className="cell-sub">· PDF, {fmtSize(file.size)}</span>
    </a>
  );
}

function outsideNumber(p: Point, n: number): boolean {
  return (p.min_value !== null && n < Number(p.min_value)) || (p.max_value !== null && n > Number(p.max_value));
}

function outside(p: Point, t: Typed): boolean {
  if (p.kind === "CHOICE") return p.choices.some((c) => c.label === t.text && !c.ok);
  if (!NUMERIC.includes(p.kind) || t.number.trim() === "") return false;
  const n = Number(t.number);
  return !Number.isNaN(n) && outsideNumber(p, n);
}

/** A worked-out number as the record writes it: 25.00 kg. */
const shownNumber = (p: Point, n: number) => `${n.toFixed(p.decimals)}${p.unit ? ` ${p.unit}` : ""}`;

function ValueInput({ p, t, set, refuse, inputId, fileKey }: {
  p: Point;
  t: Typed;
  set: (patch: Partial<Typed>) => void;
  refuse: (text: string) => void;
  inputId: string;
  /** Changes once a file is saved, so the box no longer shows the file now on the record. */
  fileKey: string;
}) {
  switch (p.kind) {
    case "NUMBER":
    case "PERCENT":
      return (
        <span className="rec-number">
          <input id={inputId} inputMode="decimal" value={t.number} onChange={(e) => set({ number: e.target.value })}
            placeholder={p.decimals ? `0.${"0".repeat(p.decimals)}` : "0"} aria-label={p.label} />
          {p.unit && <span className="rec-unit">{p.unit}</span>}
        </span>
      );
    case "TIME_RANGE":
      return (
        <span className="rec-range">
          <label>Start
            <input id={inputId} type="datetime-local" value={t.start} onChange={(e) => set({ start: e.target.value })}
              aria-label={`${p.label}, start`} />
          </label>
          <button type="button" className="link-btn" onClick={() => set({ start: nowLocalInput() })}>Now</button>
          <label>End
            <input type="datetime-local" value={t.end} onChange={(e) => set({ end: e.target.value })}
              aria-label={`${p.label}, end`} />
          </label>
          <button type="button" className="link-btn" onClick={() => set({ end: nowLocalInput() })}>Now</button>
        </span>
      );
    case "TIME":
      return (
        <span className="rec-range">
          <input id={inputId} type="datetime-local" value={t.start} onChange={(e) => set({ start: e.target.value })} aria-label={p.label} />
          <button type="button" className="link-btn" onClick={() => set({ start: nowLocalInput() })}>Now</button>
        </span>
      );
    case "DATE":
      return <input id={inputId} type="date" value={t.date} max={todayInput()} onChange={(e) => set({ date: e.target.value })} aria-label={p.label} />;
    case "TEXT":
      return <input id={inputId} value={t.text} maxLength={1000} onChange={(e) => set({ text: e.target.value })} aria-label={p.label} />;
    case "CHOICE":
      return (
        <select id={inputId} value={t.text} onChange={(e) => set({ text: e.target.value })} aria-label={p.label} style={{ width: "auto" }}>
          <option value="">— choose —</option>
          {p.choices.map((c) => <option key={c.label} value={c.label}>{c.label}</option>)}
        </select>
      );
    case "YES_NO":
      return (
        <div className="seg" role="group" aria-label={p.label}>
          {(["yes", "no"] as const).map((v) => (
            <button key={v} type="button" className={t.yes_no === v ? "on" : ""} aria-pressed={t.yes_no === v}
              onClick={() => set({ yes_no: v })}>{v === "yes" ? "Yes" : "No"}</button>
          ))}
        </div>
      );
    case "FILE":
      return (
        <span className="rec-file">
          <input key={fileKey} id={inputId} type="file" accept="image/*,.pdf,application/pdf" aria-label={p.label}
            onChange={(e) => {
              const chosen = e.target.files?.[0] ?? null;
              if (chosen && chosen.size > FILE_LIMIT_MB * 1024 * 1024) {
                e.target.value = "";
                refuse(`“${p.label}”: that file is ${fmtSize(chosen.size)}. The limit is ${FILE_LIMIT_MB} MB.`);
                return;
              }
              set({ file: chosen });
            }} />
          {t.file && <span className="cell-sub">{t.file.name} · {fmtSize(t.file.size)}, not saved yet</span>}
        </span>
      );
    case "CALCULATED":
      return null;
  }
}

/** The sign-off columns of a stage, or of one step: each signed with a password, in order. */
function SignRow({ columns, label, withDate, onSign }: {
  columns: RecordColumn[];
  label: string;
  /** Signed under a step: a Date cell first, as the paper record has it. */
  withDate?: boolean;
  onSign: (c: RecordColumn) => void;
}) {
  const first = columns[0]?.signature;
  return (
    <div className={`rec-signoffs${withDate ? " rec-step-signs" : ""}`} role="table" aria-label={label}>
      {withDate && (
        <div className={`rec-signoff rec-date${first ? " signed" : ""}`} role="row">
          <div className="rec-signoff-title" role="cell"><b>Date</b><span className="cell-sub">When it was done</span></div>
          <div role="cell">{first ? <b>{fmtDate(first.at)}</b> : <span className="cell-sub">Not signed yet</span>}</div>
        </div>
      )}
      {columns.map((c) => (
        <div className={`rec-signoff${c.signature ? " signed" : ""}`} key={c.id} role="row">
          <div className="rec-signoff-title" role="cell">
            <b>{c.title}</b>
            <span className="cell-sub">{c.holder || c.role}</span>
          </div>
          <div role="cell">
            {c.signature ? (
              <>
                <b>{c.signature.by?.name}</b>
                <div className="cell-sub"><Stamp at={c.signature.at} /></div>
                {c.signature.acknowledged && <div className="cell-sub">Acknowledged the values out of limit</div>}
                {c.signature.comment && <div className="rec-quote">“{c.signature.comment}”</div>}
              </>
            ) : c.blocked ? (
              <span className="cell-sub">{c.blocked}</span>
            ) : (
              <button className="primary small" onClick={() => onSign(c)}>Sign “{c.title}”…</button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Who wrote a row last, and when: the newest of its values. */
function lastWriter(row: RecordTableRow): RecordEntry | null {
  let latest: RecordEntry | null = null;
  for (const cell of Object.values(row.cells)) {
    if (cell.entry && (!latest || cell.entry.entered_at > latest.entered_at)) latest = cell.entry;
  }
  return latest;
}

/**
 * A recorded stage of a batch, as the paper batch record has it: each step with its
 * instructions and the values it asks for, and the sign-off columns, signed in
 * order: once at the end of the stage, or under every step when the stage is
 * signed at every step. A value outside its limits is flagged and carries why; the
 * last column acknowledges it.
 *
 * A step can be a table: a row written each time, each with its own values, who wrote
 * them, and, if the stage asks, its own sign-offs. A calculated value is worked out by
 * the system from the others and judged against its limits like any typed value.
 */
export default function StageRecord({ batch, stageId, record, onChange }: {
  batch: BatchDetail;
  stageId: number;
  record: BatchStageRecord;
  onChange: (next: BatchDetail) => void;
}) {
  const toast = useToast();
  const oncePoints = useMemo(() => record.steps.filter((s) => !s.repeats).flatMap((s) => s.checkpoints), [record]);
  const [typed, setTyped] = useState<Record<string, Typed>>(
    () => Object.fromEntries(oncePoints.map((p) => [valueKey(p.id, null), fromEntry(p.entry)])),
  );
  // The row of each table being written or changed: step id → row number.
  const [editing, setEditing] = useState<Record<number, number>>({});
  // Why a worked-out value is outside its limit, by value key.
  const [calcWhy, setCalcWhy] = useState<Record<string, string>>({});
  // Where an error shows: "stage", "step-<id>" or "row-<step id>".
  const [error, setError] = useState<{ at: string; text: string } | null>(null);
  // Reason boxes still to fill before the values can be saved: "why-<key>" (out of limit),
  // "fix-<key>" (changing a value already on the record), "calc-<key>" (worked out out of limit).
  const [needReason, setNeedReason] = useState<Set<string>>(new Set());
  const reasonGiven = (key: string) =>
    setNeedReason((s) => (s.has(key) ? new Set([...s].filter((k) => k !== key)) : s));
  const [busy, setBusy] = useState(false);
  const [signing, setSigning] = useState<{ column: RecordColumn; step: Step | null; row: RecordTableRow | null } | null>(null);
  const [password, setPassword] = useState("");
  const [acknowledge, setAcknowledge] = useState(false);
  // Saved or signed: a value whose entry changed starts again from what the record now
  // says; what is still being typed elsewhere stays.
  const seen = useRef<Record<string, number | null>>({});
  useEffect(() => {
    const before = seen.current;
    seen.current = Object.fromEntries(oncePoints.map((p) => [valueKey(p.id, null), p.entry?.id ?? null]));
    setTyped((prev) => {
      const next = { ...prev };
      for (const p of oncePoints) {
        const k = valueKey(p.id, null);
        const keep = prev[k] && before[k] !== undefined && before[k] === (p.entry?.id ?? null);
        if (!keep) next[k] = fromEntry(p.entry);
      }
      return next;
    });
  }, [oncePoints]);

  const rowOf = (step: Step, n: number) => step.rows.find((r) => r.n === n) ?? null;
  const entryAt = (step: Step, p: Point, row: number | null): RecordEntry | null =>
    row === null ? p.entry : rowOf(step, row)?.cells[String(p.id)]?.entry ?? null;
  const historyAt = (step: Step, p: Point, row: number | null): RecordEntry[] =>
    row === null ? p.history : rowOf(step, row)?.cells[String(p.id)]?.history ?? [];
  const typedAt = (step: Step, p: Point, row: number | null): Typed =>
    typed[valueKey(p.id, row)] ?? fromEntry(entryAt(step, p, row));
  const set = (key: string, patch: Partial<Typed>) =>
    setTyped((all) => ({ ...all, [key]: { ...(all[key] ?? fromEntry(null)), ...patch } }));
  const changedAt = (step: Step, p: Point, row: number | null) =>
    valueOf(p.kind, typedAt(step, p, row)) !== valueOf(p.kind, fromEntry(entryAt(step, p, row)));
  const written = (i: Item) => changedAt(i.step, i.p, i.row) && valueOf(i.p.kind, typedAt(i.step, i.p, i.row)) !== "";
  const canFill = (step: Step) => record.can_fill && !step.locked;
  const dirtyOnce = (steps: Step[]): Item[] => steps.filter((s) => !s.repeats && canFill(s))
    .flatMap((s) => s.checkpoints.filter((p) => p.kind !== "CALCULATED").map((p) => ({ step: s, p, row: null })))
    .filter(written);
  const dirtyRow = (step: Step, n: number): Item[] => step.checkpoints.filter((p) => p.kind !== "CALCULATED")
    .map((p) => ({ step, p, row: n })).filter(written);
  // The row being edited on a table, unless it has been signed meanwhile.
  const editRowOf = (step: Step): number | null => {
    const n = editing[step.id];
    if (n === undefined || !canFill(step)) return null;
    return rowOf(step, n)?.locked ? null : n;
  };

  // --- calculated values: what the saved values give, and what saving would change ---------------
  const hasCalc = record.steps.some((s) => s.checkpoints.some((p) => p.kind === "CALCULATED"));
  const saved = useMemo(() => {
    const values = new Map<string, number>();
    const rowsOf = new Map<number, number[]>();
    for (const s of record.steps) {
      if (s.repeats) {
        rowsOf.set(s.id, s.rows.map((r) => r.n));
        for (const r of s.rows) {
          for (const p of s.checkpoints) {
            const n = r.cells[String(p.id)]?.entry?.number;
            if (n != null) values.set(valueKey(p.id, r.n), Number(n));
          }
        }
      } else {
        for (const p of s.checkpoints) if (p.entry?.number != null) values.set(valueKey(p.id, null), Number(p.entry.number));
      }
    }
    return { values, rowsOf };
  }, [record]);
  const workedWith = (items: Item[]) => {
    const values = new Map(saved.values);
    const rowsOf = new Map([...saved.rowsOf].map(([k, v]) => [k, [...v]]));
    for (const { step, p, row } of items) {
      const t = typedAt(step, p, row);
      if (NUMERIC.includes(p.kind) && t.number.trim() !== "" && !Number.isNaN(Number(t.number))) {
        values.set(valueKey(p.id, row), Number(t.number));
      }
      if (row !== null && !(rowsOf.get(step.id) ?? []).includes(row)) rowsOf.set(step.id, [...(rowsOf.get(step.id) ?? []), row]);
    }
    return { worked: workOut(record.steps, values, rowsOf), rowsOf };
  };
  /** The worked-out values these writes change: each with its new value and whether it is out of limit. */
  const calcChanges = (items: Item[]) => {
    if (!hasCalc || !items.length) return [];
    const { worked, rowsOf } = workedWith(items);
    const out: { key: string; p: Point; row: number | null; value: number; flagged: boolean }[] = [];
    for (const s of record.steps) {
      for (const p of s.checkpoints) {
        if (p.kind !== "CALCULATED") continue;
        for (const n of s.repeats ? [...(rowsOf.get(s.id) ?? [])].sort((a, b) => a - b) : [null]) {
          const key = valueKey(p.id, n);
          const v = worked.get(key);
          if (v === undefined) continue;
          const before = entryAt(s, p, n);
          if (before?.number != null && Number(before.number) === v) continue;
          out.push({ key, p, row: n, value: v, flagged: outsideNumber(p, v) });
        }
      }
    }
    return out;
  };
  // Everything being typed, worked out: what a calculated value will read once saved.
  const allDirty: Item[] = [
    ...dirtyOnce(record.steps),
    ...record.steps.flatMap((s) => { const n = editRowOf(s); return n === null ? [] : dirtyRow(s, n); }),
  ];
  const live = hasCalc ? workedWith(allDirty).worked : null;

  const save = async (items: Item[], at: string, label: string, done?: () => void) => {
    const changes = calcChanges(items);
    // The server asks for these reasons too; asked here first, at the box that takes them.
    const missing: { key: string; text: string }[] = [];
    for (const { step, p, row } of items) {
      const k = valueKey(p.id, row);
      const t = typedAt(step, p, row);
      const name = row !== null ? `“${p.label}” on row ${row}` : `“${p.label}”`;
      if (outside(p, t) && !t.reason.trim()) missing.push({ key: `why-${k}`, text: `${name} is out of limit: say why in the box under it.` });
      const before = entryAt(step, p, row);
      if (before !== null && !t.correction.trim()) {
        missing.push({ key: `fix-${k}`, text: `${name} already reads ${before.shown}: say why it is being changed, in the box under it.` });
      }
    }
    for (const c of changes) {
      if (c.flagged && !(calcWhy[c.key] ?? "").trim()) {
        missing.push({ key: `calc-${c.key}`, text: `“${c.p.label}”${c.row !== null ? ` on row ${c.row}` : ""} works out at ${shownNumber(c.p, c.value)}, outside its limit (${c.p.limit_text}): say why.` });
      }
    }
    if (missing.length) {
      const text = missing.length === 1 ? missing[0].text
        : `${missing.length} values need a reason before they are saved — the boxes outlined in red.`;
      setNeedReason(new Set(missing.map((m) => m.key)));
      setError({ at, text });
      toast("error", "Not saved", text);
      requestAnimationFrame(() => {
        const first = document.getElementById(missing[0].key);
        first?.scrollIntoView({ block: "center", behavior: "smooth" });
        first?.focus({ preventScroll: true });
      });
      return;
    }
    setNeedReason(new Set());
    setBusy(true);
    setError(null);
    try {
      const entries = [
        ...items.map(({ step, p, row }) => {
          const t = typedAt(step, p, row);
          const value = NUMERIC.includes(p.kind) ? { number: t.number.trim() }
            : p.kind === "TIME_RANGE" ? { start: t.start, end: t.end }
            : p.kind === "TIME" ? { start: t.start }
            : p.kind === "DATE" ? { date: t.date }
            : p.kind === "YES_NO" ? { yes_no: t.yes_no === "yes" }
            : p.kind === "FILE" ? {}
            : { text: t.text };
          return { checkpoint_id: p.id, ...(row !== null ? { row } : {}), ...value, reason: t.reason, correction: t.correction };
        }),
        // Why a worked-out value is out of limit travels with the values it is worked out from.
        ...changes.filter((c) => c.flagged).map((c) => ({
          checkpoint_id: c.p.id, ...(c.row !== null ? { row: c.row } : {}), reason: calcWhy[c.key] ?? "",
        })),
      ];
      const url = `/api/batches/${batch.id}/qc-stages/${stageId}/entries/`;
      const files = items.filter((i) => i.p.kind === "FILE" && typedAt(i.step, i.p, i.row).file);
      if (files.length) {
        // Photos and files travel as a form: the values as text, each file beside them.
        const form = new FormData();
        form.set("entries", JSON.stringify(entries));
        for (const i of files) {
          form.set(i.row !== null ? `file_${i.p.id}_${i.row}` : `file_${i.p.id}`, typedAt(i.step, i.p, i.row).file as File);
        }
        onChange(await apiUpload<BatchDetail>(url, form));
      } else {
        onChange(await apiPost<BatchDetail>(url, { entries }));
      }
      setCalcWhy((w) => Object.fromEntries(Object.entries(w).filter(([k]) => !changes.some((c) => c.key === k))));
      // Say what was saved, by name, and where.
      const names = items.map((i) => i.p.label);
      const listed = names.length <= 3 ? names.join(", ") : `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;
      const worked = changes.length ? ` ${changes.length} value${changes.length === 1 ? "" : "s"} worked out by the system.` : "";
      toast("ok", names.length === 1 ? `Saved: ${names[0]}` : `${names.length} values saved`,
        `${names.length === 1 ? "" : `${listed}. `}${label ? `${label}, ` : ""}on the batch record with your name and the time.${worked}`);
      done?.();
    } catch (err) {
      setError({ at, text: err instanceof Error ? err.message : "Could not save the values." });
    } finally {
      setBusy(false);
    }
  };

  const openRow = (step: Step, n: number) => {
    const fresh = rowOf(step, n) === null;
    setTyped((all) => {
      const next = { ...all };
      for (const p of step.checkpoints) {
        const t = fromEntry(entryAt(step, p, n));
        // A new row's time is now, as the operator writes it at the check; it can be changed.
        if (fresh && p.kind === "TIME") t.start = nowLocalInput();
        next[valueKey(p.id, n)] = t;
      }
      return next;
    });
    setEditing((e) => ({ ...e, [step.id]: n }));
    setNeedReason(new Set());
    setError(null);
  };
  const closeRow = (step: Step) => setEditing((e) => {
    const next = { ...e };
    delete next[step.id];
    return next;
  });

  const closeSign = () => {
    setSigning(null);
    setPassword("");
    setAcknowledge(false);
  };
  // What the column being signed acknowledges: its row's, its step's or the stage's values out of limit.
  const flags: RecordFlag[] = !signing?.column.acknowledges ? []
    : signing.row ? signing.row.out_of_limit
    : signing.step ? signing.step.out_of_limit : record.out_of_limit;
  const needsAck = flags.length > 0;
  const firstColumn = signing
    ? (signing.row ? signing.row.signoffs[0] : signing.step ? signing.step.signoffs[0] : record.signoffs[0]) : null;

  /** The worked-out values a save changes, said before it is saved, with a box for why where one is out of limit. */
  const calcPanel = (items: Item[]) => {
    const changes = calcChanges(items);
    if (!changes.length) return null;
    return (
      <div className="rec-calcs" aria-label="Worked out on saving">
        <span className="rec-calcs-head">Saving works out</span>
        <ul>
          {changes.map((c) => (
            <li key={c.key} className={c.flagged ? "flagged" : ""}>
              <span className="rec-calcs-name">{c.p.label}{c.row !== null ? `, row ${c.row}` : ""}</span>
              <b className="rec-calcs-value">{shownNumber(c.p, c.value)}</b>
              {c.flagged && <span className="badge fail">Out of limit{c.p.limit_text ? ` (${c.p.limit_text})` : ""}</span>}
              {c.flagged && (
                <input className="rec-why" id={`calc-${c.key}`} value={calcWhy[c.key] ?? ""} maxLength={500}
                  onChange={(e) => { setCalcWhy((w) => ({ ...w, [c.key]: e.target.value })); reasonGiven(`calc-${c.key}`); }}
                  data-flagged={needReason.has(`calc-${c.key}`) ? "" : undefined}
                  aria-invalid={needReason.has(`calc-${c.key}`) || undefined}
                  placeholder="Why is it outside the limit? QA acknowledges it."
                  aria-label={`${c.p.label}${c.row !== null ? `, row ${c.row}` : ""}: why out of limit`} />
              )}
            </li>
          ))}
        </ul>
      </div>
    );
  };

  const saveBar = (dirty: Item[], missing: string[], step: Step | null) => (
    <div className={`actions-bar rec-save${step ? " rec-step-save" : ""}`}>
      <span className="cell-sub">
        {dirty.length
          ? `${dirty.length} value${dirty.length === 1 ? "" : "s"} to save`
          : missing.length ? `${missing.length} required value${missing.length === 1 ? "" : "s"} still to write`
          : step ? "Every value of this step is written." : "Every value is written."}
      </span>
      <div className="spacer" />
      <button className="primary small" disabled={busy || dirty.length === 0}
        onClick={() => void save(dirty, step ? `step-${step.id}` : "stage", step?.title ?? "")}>
        {busy ? "Saving…"
          : dirty.length === 0 && missing.length === 0 ? "✓ All saved"
          : step ? "Save this step" : "Save values"}
      </button>
    </div>
  );
  const errorAt = (at: string) => (error && error.at === at ? <Message kind="error">{error.text}</Message> : null);

  /** One value of a step written once, or of the row being written: its name and limit, the box, who wrote it. */
  const renderPoint = (step: Step, p: Point, row: number | null, fill: boolean) => {
    const k = valueKey(p.id, row);
    const entry = entryAt(step, p, row);
    const history = historyAt(step, p, row);
    const t = typedAt(step, p, row);
    const calc = p.kind === "CALCULATED";
    const preview = calc && fill && live ? live.get(k) : undefined;
    const flagged = calc
      ? (preview !== undefined ? outsideNumber(p, preview) : Boolean(entry?.out_of_limit))
      : fill ? outside(p, t) : Boolean(entry?.out_of_limit);
    const isChanged = !calc && fill && entry !== null && changedAt(step, p, row) && valueOf(p.kind, t) !== "";
    const inputId = row === null ? `cp-${p.id}` : `cp-${p.id}-${row}`;
    const whyId = `why-${k}`;
    const fixId = `fix-${k}`;
    return (
      <div className={`rec-point${flagged ? " flagged" : ""}${calc ? " rec-calc" : ""}`} key={k}>
        <div className="rec-label">
          <label htmlFor={inputId}>{p.label}</label>
          {p.required ? null : <span className="note"> (optional)</span>}
          {p.limit_text && <div className="cell-sub">{p.kind === "CHOICE" ? p.limit_text : `Limit: ${p.limit_text}`}</div>}
          {calc && <div className="cell-sub rec-formula" title="Worked out by the system">= {p.formula}</div>}
        </div>
        <div className="rec-value">
          {calc ? (
            preview !== undefined ? <output className="rec-shown" id={inputId}>{shownNumber(p, preview)}</output>
              : entry ? <span className="rec-shown" id={inputId}>{entry.shown}</span>
              : <span className="cell-sub" id={inputId}>Worked out once the values it uses are written</span>
          ) : fill ? (
            <ValueInput p={p} t={t} set={(patch) => set(k, patch)} inputId={inputId} fileKey={String(entry?.id ?? "new")}
              refuse={(text) => {
                setError({ at: row !== null ? `row-${step.id}` : record.per_step ? `step-${step.id}` : "stage", text });
                toast("error", "Not attached", text);
              }} />
          ) : entry ? (
            entry.file ? <FileView file={entry.file} /> : <span className="rec-shown">{entry.shown}</span>
          ) : (
            <span className="cell-sub">Not written</span>
          )}
          {calc && preview !== undefined && entry?.number != null && Number(entry.number) !== preview && (
            <span className="cell-sub rec-was">Was {entry.shown}</span>
          )}
          {!calc && fill && entry?.file && <FileView file={entry.file} />}
          {flagged && <span className="badge fail">Out of limit</span>}
          {!calc && fill && flagged && (
            <input className="rec-why" id={whyId} value={t.reason} maxLength={500}
              onChange={(e) => { set(k, { reason: e.target.value }); reasonGiven(whyId); }}
              data-flagged={needReason.has(whyId) ? "" : undefined}
              aria-invalid={needReason.has(whyId) || undefined}
              placeholder="Why is it outside the limit? QA acknowledges it." aria-label={`${p.label}: why out of limit`} />
          )}
          {isChanged && <span className="cell-sub rec-was">Was {entry!.shown}</span>}
          {isChanged && (
            <input className="rec-why" id={fixId} value={t.correction} maxLength={500}
              onChange={(e) => { set(k, { correction: e.target.value }); reasonGiven(fixId); }}
              data-flagged={needReason.has(fixId) ? "" : undefined}
              aria-invalid={needReason.has(fixId) || undefined}
              placeholder="Why change it? (required)" title={`It read ${entry!.shown}. Why change it?`}
              aria-label={`${p.label}: why changed`} />
          )}
          {(calc || !fill) && entry?.out_of_limit && entry.reason && (preview === undefined || Number(entry.number) === preview) && (
            <span className="rec-quote">“{entry.reason}”</span>
          )}
        </div>
        <div className="rec-by">
          {entry && (
            <>
              <span>{entry.entered_by?.name}</span>
              <span className="cell-sub"><Stamp at={entry.entered_at} /></span>
              {history.length > 0 && (
                <details className="rec-history">
                  <summary>Changed {history.length} time{history.length === 1 ? "" : "s"}</summary>
                  <ul>
                    {[entry, ...history].map((h, i, all) => (
                      <li key={h.id}>
                        {h.file
                          ? <a href={h.file.url} target="_blank" rel="noreferrer"><b>{h.shown}</b></a>
                          : <b>{h.shown}</b>} · {h.entered_by?.name}, <Stamp at={h.entered_at} />
                        {i < all.length - 1 && all[i].correction && <span className="rec-quote"> “{all[i].correction}”</span>}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </>
          )}
        </div>
      </div>
    );
  };

  /** A table step: its rows as the paper sheet has them, each with its own sign-offs, and the row being written. */
  const renderTable = (step: Step) => {
    const fill = canFill(step);
    const editRow = editRowOf(step);
    const next = step.rows.length ? Math.max(...step.rows.map((r) => r.n)) + 1 : 1;
    const isNew = editRow !== null && rowOf(step, editRow) === null;
    const dirty = editRow !== null ? dirtyRow(step, editRow) : [];
    const rowsWanted = step.min_rows > 0
      ? `${step.min_rows} row${step.min_rows === 1 ? "" : "s"} needed` : "rows as needed";
    return (
      <div className="rtab-block">
        <div className="rtab-meta">
          <span className="badge">Table</span>
          <span className="cell-sub">
            {step.rows.length} row{step.rows.length === 1 ? "" : "s"} written · {rowsWanted}
            {step.max_rows ? ` · at most ${step.max_rows}` : ""}
            {step.row_signoffs.length > 0 && ` · every row signed by ${step.row_signoffs.map((s) => s.title).join(" → ")}`}
          </span>
          {step.unsigned_rows.length > 0 && (
            <span className="badge warn">{step.unsigned_rows.length} row{step.unsigned_rows.length === 1 ? "" : "s"} to sign</span>
          )}
        </div>
        {step.rows.length > 0 ? (
          <div className="rtab-scroll">
            <table className="rtab">
              <thead>
                <tr>
                  <th scope="col" className="rtab-n">#</th>
                  {step.checkpoints.map((p) => (
                    <th scope="col" key={p.id} className={p.kind === "CALCULATED" ? "rtab-calc" : undefined}>
                      {p.label}
                      {(p.unit || p.limit_text) && (
                        <span className="cell-sub">{p.limit_text ? p.limit_text : p.unit}</span>
                      )}
                      {p.kind === "CALCULATED" && <span className="cell-sub rec-formula">= {p.formula}</span>}
                    </th>
                  ))}
                  <th scope="col">Written by</th>
                  {step.row_signoffs.map((so) => (
                    <th scope="col" key={so.id} className="rtab-sign">{so.title}<span className="cell-sub">{so.holder || so.role}</span></th>
                  ))}
                  {fill && <th scope="col" className="rtab-act"><span className="sr-only">Change</span></th>}
                </tr>
              </thead>
              <tbody>
                {step.rows.map((r) => {
                  const by = lastWriter(r);
                  const flagged = r.out_of_limit.length > 0;
                  return (
                    <tr key={r.n} className={`${flagged ? "flagged " : ""}${r.locked ? "locked " : ""}${editRow === r.n ? "editing" : ""}`.trim() || undefined}>
                      <th scope="row" className="rtab-n">
                        {r.n}
                        {r.missing.length > 0 && <span className="rtab-dot" title={`Still to write: ${r.missing.join("; ")}`} aria-label="Values still to write">•</span>}
                      </th>
                      {step.checkpoints.map((p) => {
                        const cell = r.cells[String(p.id)];
                        const e = cell?.entry ?? null;
                        return (
                          <td key={p.id} className={`${e?.out_of_limit ? "out " : ""}${p.kind === "CALCULATED" ? "rtab-calc" : ""}`.trim() || undefined}
                            title={e?.out_of_limit && e.reason ? `Out of limit: “${e.reason}”` : undefined}>
                            {e ? (e.file ? <a href={e.file.url} target="_blank" rel="noreferrer">{e.file.name}</a> : e.shown) : <span className="cell-sub">—</span>}
                            {cell && cell.history.length > 0 && (
                              <span className="rtab-changed" title={[e, ...cell.history].filter(Boolean).map((h, i, all) =>
                                `${h!.shown} · ${h!.entered_by?.name ?? ""}${i < all.length - 1 && h!.correction ? ` — “${h!.correction}”` : ""}`).join("\n")}>
                                ✎{cell.history.length}
                              </span>
                            )}
                          </td>
                        );
                      })}
                      <td className="rtab-by">
                        {by ? <>{by.entered_by?.name}<span className="cell-sub"><Stamp at={by.entered_at} /></span></> : null}
                      </td>
                      {r.signoffs.map((c) => (
                        <td key={c.id} className={`rtab-sign${c.signature ? " signed" : ""}`}>
                          {c.signature ? (
                            <>
                              <b>{c.signature.by?.name}</b>
                              <span className="cell-sub"><Stamp at={c.signature.at} /></span>
                              {c.signature.comment && <span className="rec-quote" title={c.signature.comment}>“{c.signature.comment}”</span>}
                            </>
                          ) : c.blocked ? (
                            <span className="cell-sub rtab-blocked" title={c.blocked}>{c.blocked}</span>
                          ) : (
                            <button className="primary small" onClick={() => setSigning({ column: c, step, row: r })}>Sign</button>
                          )}
                        </td>
                      ))}
                      {fill && (
                        <td className="rtab-act">
                          {!r.locked && editRow !== r.n && (
                            <button type="button" className="link-btn" onClick={() => openRow(step, r.n)}>
                              {r.missing.length ? "Write" : "Change"}
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="cell-sub rtab-empty">No rows written yet.</div>
        )}

        {editRow !== null ? (
          <div className="rtab-edit" aria-label={`Row ${editRow} of ${step.title}`}>
            <div className="rtab-edit-head">
              <b>{isNew ? `New row ${editRow}` : `Row ${editRow}`}</b>
              <span className="cell-sub">
                {isNew ? "Written with your name and the time." : "A value changed needs a reason; the one before stays on the record."}
              </span>
              <div className="spacer" />
              <button type="button" className="ghost small" onClick={() => closeRow(step)}>Cancel</button>
            </div>
            <div className="rec-points rtab-points">
              {step.checkpoints.map((p) => renderPoint(step, p, editRow, true))}
            </div>
            {calcPanel(dirty)}
            {errorAt(`row-${step.id}`)}
            <div className="actions-bar rec-save">
              <span className="cell-sub">{dirty.length ? `${dirty.length} value${dirty.length === 1 ? "" : "s"} to save` : "Nothing changed yet"}</span>
              <div className="spacer" />
              <button className="primary small" disabled={busy || dirty.length === 0}
                onClick={() => void save(dirty, `row-${step.id}`, `${step.title}, row ${editRow}`, () => closeRow(step))}>
                {busy ? "Saving…" : `Save row ${editRow}`}
              </button>
            </div>
          </div>
        ) : fill && step.can_add_row ? (
          <button type="button" className="tpl-add-point rtab-add" onClick={() => openRow(step, next)}>
            + Write row {next}
            <span className="cell-sub">{step.instructions ? "As the instructions above say." : "A new row, with your name and the time."}</span>
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <div className="rec">
      {record.steps.map((step) => {
        const fill = canFill(step);
        return (
          <div className={`rec-step${record.per_step && step.locked ? " locked" : ""}`} key={step.id}>
            <div className="rec-step-head">
              <span className="rec-step-num">{step.order}</span>
              <b>{step.title}</b>
              {record.per_step && step.signoffs.length > 0 && (
                step.signoffs.every((c) => c.signature) ? <span className="badge pass">Signed</span>
                  : step.locked ? <span className="badge">Being signed</span> : null
              )}
            </div>
            {step.instructions && <div className="rec-instructions">{step.instructions}</div>}
            {step.repeats ? renderTable(step) : step.checkpoints.length > 0 && (
              <div className="rec-points">
                {step.checkpoints.map((p) => renderPoint(step, p, null, fill))}
              </div>
            )}
            {record.per_step && (
              <div className="rec-step-foot">
                {fill && !step.repeats && step.checkpoints.length > 0 && (
                  <>
                    {calcPanel(dirtyOnce([step]))}
                    {saveBar(dirtyOnce([step]), step.missing, step)}
                  </>
                )}
                {errorAt(`step-${step.id}`)}
                <SignRow columns={step.signoffs} label={`Step ${step.order} sign-offs`} withDate
                  onSign={(column) => setSigning({ column, step, row: null })} />
              </div>
            )}
          </div>
        );
      })}

      {!record.per_step && record.can_fill && oncePoints.length > 0 && (
        <>
          {calcPanel(dirtyOnce(record.steps))}
          {saveBar(dirtyOnce(record.steps), record.missing, null)}
        </>
      )}
      {errorAt("stage")}
      {!record.can_fill && record.fill_blocked && !record.locked && (
        <div className="cell-sub">{record.fill_blocked}</div>
      )}
      {!record.per_step && (
        <SignRow columns={record.signoffs} label="Sign-off columns" onSign={(column) => setSigning({ column, step: null, row: null })} />
      )}

      {signing && (
        <CommentModal
          title={`Sign “${signing.column.title}${signing.column.holder ? ` (${signing.column.holder})` : ""}”${
            signing.row ? ` on row ${signing.row.n} of ${signing.step?.title ?? "the table"}`
              : signing.step ? ` for step ${signing.step.order}, ${signing.step.title}` : ""}`}
          hint={firstColumn && firstColumn.id !== signing.column.id
            ? "Signed with your password, in your name. It cannot be undone."
            : signing.row
              ? `Signed with your password, in your name. Once this first sign-off is signed, the values of row ${signing.row.n} are final.`
              : signing.step
                ? "Signed with your password, in your name. Once this first column is signed, the values of this step are final."
                : "Signed with your password, in your name. Once this first column is signed, the values of this stage are final."}
          label={needsAck ? "Your comment on the values out of limit" : "Comment (optional)"}
          optional={!needsAck}
          placeholder={needsAck ? "e.g. Reviewed: re-dried, LOD 3.9 % on recheck; deviation DEV-2026-0012." : "Anything the record should say."}
          confirmText="Sign"
          tone="primary"
          onConfirm={async (comment) => {
            if (signing.row && signing.step) {
              onChange(await apiPost<BatchDetail>(`/api/batches/${batch.id}/qc-stages/${stageId}/rows/sign/`, {
                step_id: signing.step.id, row: signing.row.n, signoff_id: signing.column.id, password, comment, acknowledge,
              }));
              toast("ok", `Signed “${signing.column.title}”`, `Row ${signing.row.n} of ${signing.step.title}.`);
            } else {
              onChange(await apiPost<BatchDetail>(`/api/batches/${batch.id}/qc-stages/${stageId}/sign/`, {
                signoff_id: signing.column.id, password, comment, acknowledge,
                ...(signing.step ? { step_id: signing.step.id } : {}),
              }));
              toast("ok", `Signed “${signing.column.title}”`, signing.step ? `Step ${signing.step.order}, ${signing.step.title}.` : "It is on the batch record.");
            }
            closeSign();
          }}
          onClose={closeSign}
        >
          {needsAck && (
            <>
              <Message kind="warn">
                <b>{flags.length} value{flags.length === 1 ? " is" : "s are"} out of limit.</b>
                {flags.map((o) => (
                  <div key={`${o.label}-${o.row ?? ""}`}>{o.label}: {o.shown} (limit {o.limit}) — “{o.reason}”</div>
                ))}
              </Message>
              <label className="cl-flag">
                <input type="checkbox" checked={acknowledge} onChange={(e) => setAcknowledge(e.target.checked)} />
                I have reviewed these values
              </label>
            </>
          )}
          <label className="field">
            Your password <span className="note">this is a signature</span>
            <input type="password" required autoComplete="current-password" value={password}
              onChange={(e) => setPassword(e.target.value)} />
          </label>
        </CommentModal>
      )}
    </div>
  );
}
