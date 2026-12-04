import { useMemo, useState } from "react";
import { apiPost } from "../api";
import { codeProblem, formulaProblems, suggestCode } from "../formulas";
import type { CheckpointKind, CheckpointPreset, ChoiceOption, QcStagePlanStage, RecordTableDef } from "../types";
import { BLANK_CHOICES, BUILT_IN, ChoiceOptions, KindModal } from "./CheckpointKindForm";
import { Message } from "./Feedback";
import ModalBackdrop from "./ModalBackdrop";
import RowTools from "./RowTools";
import { useToast } from "./Toast";

export interface DraftPoint {
  key: number;
  label: string;
  kind: CheckpointKind;
  unit: string;
  min_value: string;
  max_value: string;
  decimals: number;
  required: boolean;
  /** A choice's options, with which answers are acceptable. */
  choices: ChoiceOption[];
  /** The lab's own kind it came from, such as Temperature; empty for a built-in kind. */
  kind_name: string;
  /** Its short name in formulas, such as gross or w1. */
  code: string;
  /** Calculated: what it is worked out from, such as gross - tare. */
  formula: string;
}

export interface DraftStep {
  key: number;
  title: string;
  instructions: string;
  checkpoints: DraftPoint[];
  /** A table: the check points are its columns and a row is written each time. */
  repeats: boolean;
  /** A table: the rows needed before the stage is signed, and the most it may have (empty: no limit). */
  min_rows: string;
  max_rows: string;
  /** A table: the signatures every row takes. */
  row_signoffs: DraftSignoff[];
}

export interface DraftSignoff {
  key: number;
  title: string;
  holder: string;
  role_id: string;
}

let nextKey = 1;
const fresh = () => nextKey++;
/** Kinds with a unit, limits and decimals. */
const NUMERIC: CheckpointKind[] = ["NUMBER", "PERCENT", "CALCULATED"];
/** Kinds a formula can read. */
const NUMBERS: CheckpointKind[] = ["NUMBER", "PERCENT", "CALCULATED"];
/** The most check points a step may have; the server holds to the same figure. */
const MAX_POINTS = 40;

const signoffDraft = (so: { title: string; holder: string; role_id: number }): DraftSignoff =>
  ({ key: fresh(), title: so.title, holder: so.holder, role_id: String(so.role_id) });

/** A saved stage's steps and sign-off columns, as the editor holds them. */
export function toDraft(stage: QcStagePlanStage): { steps: DraftStep[]; signoffs: DraftSignoff[]; sign_each_step: boolean } {
  return {
    sign_each_step: stage.sign_each_step,
    steps: stage.steps.map((st) => ({
      key: fresh(), title: st.title, instructions: st.instructions,
      repeats: Boolean(st.repeats), min_rows: String(st.min_rows ?? 1), max_rows: st.max_rows ? String(st.max_rows) : "",
      row_signoffs: (st.row_signoffs ?? []).map(signoffDraft),
      checkpoints: st.checkpoints.map((cp) => ({
        key: fresh(), label: cp.label, kind: cp.kind, unit: cp.unit, min_value: cp.min_value ?? "",
        max_value: cp.max_value ?? "", decimals: cp.decimals, required: cp.required,
        choices: cp.choices ?? [], kind_name: cp.kind_name ?? "", code: cp.code ?? "", formula: cp.formula ?? "",
      })),
    })),
    signoffs: stage.signoffs.map(signoffDraft),
  };
}

const signoffPayload = (so: DraftSignoff) =>
  ({ title: so.title, holder: so.holder, role_id: so.role_id ? Number(so.role_id) : null });

/** What the server is sent for one stage's steps and sign-off columns. */
export function toPayload(steps: DraftStep[], signoffs: DraftSignoff[], signEachStep: boolean) {
  return {
    sign_each_step: signEachStep,
    steps: steps.map((st) => ({
      title: st.title, instructions: st.instructions,
      repeats: st.repeats,
      min_rows: st.repeats ? st.min_rows.trim() || "1" : 1,
      max_rows: st.repeats && st.max_rows.trim() ? st.max_rows.trim() : null,
      row_signoffs: st.repeats ? st.row_signoffs.map(signoffPayload) : [],
      checkpoints: st.checkpoints.map((cp) => ({
        label: cp.label, kind: cp.kind, unit: cp.kind === "NUMBER" || cp.kind === "CALCULATED" ? cp.unit : "",
        min_value: NUMERIC.includes(cp.kind) && cp.min_value.trim() ? cp.min_value.trim() : null,
        max_value: NUMERIC.includes(cp.kind) && cp.max_value.trim() ? cp.max_value.trim() : null,
        decimals: cp.decimals, required: cp.required, kind_name: cp.kind_name,
        choices: cp.kind === "CHOICE" ? cp.choices.filter((c) => c.label.trim()) : [],
        code: cp.code.trim(),
        formula: cp.kind === "CALCULATED" ? cp.formula.trim() : "",
      })),
    })),
    signoffs: signoffs.map(signoffPayload),
  };
}

/** One of the lab's tables as a new table step of the stage being edited. */
export function tableToStep(table: RecordTableDef): DraftStep {
  return {
    key: fresh(), title: table.name, instructions: table.instructions, repeats: true,
    min_rows: String(table.min_rows), max_rows: table.max_rows ? String(table.max_rows) : "",
    row_signoffs: table.row_signoffs.map(signoffDraft),
    checkpoints: table.columns.map((cp) => ({
      key: fresh(), label: cp.label, kind: cp.kind, unit: cp.unit, min_value: cp.min_value ?? "",
      max_value: cp.max_value ?? "", decimals: cp.decimals, required: cp.required, choices: cp.choices ?? [],
      kind_name: cp.kind_name ?? "", code: cp.code ?? "", formula: cp.formula ?? "",
    })),
  };
}

/** A table step as the lab's library keeps it. */
export function stepToTable(step: DraftStep, name: string, description: string) {
  const [s] = toPayload([{ ...step, repeats: true }], [], false).steps;
  return {
    name: name.trim(), description: description.trim(), instructions: s.instructions,
    min_rows: s.min_rows, max_rows: s.max_rows, row_signoffs: s.row_signoffs, columns: s.checkpoints,
  };
}

/**
 * A table added to a stage whose numbers already use some of its short names: every short name
 * of the table gets the same letter in front (b_gross, b_w1 …), its formulas following, so the
 * two never mix. Returns the table as it is when nothing clashes.
 */
function withFreeNames(step: DraftStep, taken: Set<string>): { step: DraftStep; prefix: string } {
  const codes = step.checkpoints.map((c) => c.code.trim().toLowerCase()).filter(Boolean);
  if (!codes.some((c) => taken.has(c))) return { step, prefix: "" };
  for (const letter of "bcdefghijklmnopqrstuvwxyz") {
    const prefix = `${letter}_`;
    if (codes.every((c) => !taken.has(prefix + c) && (prefix + c).length <= 30)) {
      const rename = (text: string) =>
        text.replace(/[A-Za-z_][A-Za-z0-9_]*/g, (w) => (codes.includes(w.toLowerCase()) ? prefix + w : w));
      return {
        prefix,
        step: {
          ...step,
          checkpoints: step.checkpoints.map((c) => ({
            ...c, code: c.code.trim() ? prefix + c.code.trim() : "", formula: c.formula ? rename(c.formula) : "",
          })),
        },
      };
    }
  }
  return { step, prefix: "" };
}

/** The lab's tables, to give the stage one of them as a new step. */
function TablePicker({ tables, onPick, onClose }: {
  tables: RecordTableDef[];
  onPick: (table: RecordTableDef) => void;
  onClose: () => void;
}) {
  return (
    <ModalBackdrop onClick={onClose}>
      <div className="modal tlib-picker" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <h3>Add one of the lab's tables</h3>
        <p className="modal-sub">
          The stage gets its own copy, as a new step: change it here as you like. Tables are kept under
          Admin → Batch record tables.
        </p>
        {tables.length === 0 ? (
          <Message kind="info">
            No tables yet. Make one under Admin → Batch record tables, or build a table step here and choose
            “Save to the lab's tables…”.
          </Message>
        ) : (
          <div className="tlib-list">
            {tables.map((x) => (
              <button type="button" key={x.id} className="tlib-pick" onClick={() => onPick(x)}>
                <b>{x.name}</b>
                {x.description && <span className="cell-sub">{x.description}</span>}
                <span className="tlib-cols">
                  {x.columns.map((c) => (
                    <span key={c.label} className={c.kind === "CALCULATED" ? "calc" : undefined}
                      title={c.formula ? `= ${c.formula}` : c.limit_text || c.kind}>{c.label}</span>
                  ))}
                </span>
                <span className="cell-sub">
                  {x.columns.length} column{x.columns.length === 1 ? "" : "s"} · {x.min_rows} row{x.min_rows === 1 ? "" : "s"} needed
                  {x.max_rows ? `, at most ${x.max_rows}` : ""}
                  {x.row_signoffs.length > 0 && ` · every row signed by ${x.row_signoffs.map((s) => s.title).join(" → ")}`}
                </span>
              </button>
            ))}
          </div>
        )}
        <div className="actions">
          <button type="button" className="subtle" onClick={onClose}>Close</button>
        </div>
      </div>
    </ModalBackdrop>
  );
}

/** A table step of a stage kept in the lab's library, so any product can be given it. */
function SaveTableModal({ step, onSaved, onClose }: {
  step: DraftStep;
  onSaved: (table: RecordTableDef) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(step.title);
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      onSaved(await apiPost<RecordTableDef>("/api/record-tables/", stepToTable(step, name, description)));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the table.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalBackdrop onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <h3>Save to the lab's tables</h3>
        <p className="modal-sub">
          Kept under Admin → Batch record tables and offered to every product's stages. Its formulas may use only its
          own columns. This stage is not changed.
        </p>
        <label className="field">
          Name
          <input value={name} maxLength={200} onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
        <label className="field">
          <span>Description <span className="note">(optional)</span></span>
          <input value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)}
            placeholder="e.g. Compression in-process sheet, every 30 minutes" />
        </label>
        {error && <Message kind="error">{error}</Message>}
        <div className="actions">
          <button type="button" className="subtle" onClick={onClose}>Cancel</button>
          <button type="button" className="primary" disabled={busy || !name.trim()} onClick={() => void save()}>
            {busy ? "Saving…" : "Save the table"}
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
}

function swap<T>(list: T[], i: number, by: number): T[] {
  const next = [...list];
  [next[i], next[i + by]] = [next[i + by], next[i]];
  return next;
}

const BLANK_POINT = (): DraftPoint => ({
  key: fresh(), label: "", kind: "NUMBER", unit: "", min_value: "", max_value: "", decimals: 2, required: true,
  choices: [], kind_name: "", code: "", formula: "",
});

/** What a value with no unit or limits says in their place. */
const NO_LIMITS: Partial<Record<CheckpointKind, string>> = {
  TIME_RANGE: "A start and an end time: no unit or limits",
  TIME: "A time of day: no unit or limits",
  DATE: "A date: no unit or limits",
  TEXT: "Written text: no unit or limits",
  YES_NO: "Yes or no: no unit or limits",
  CHOICE: "One of the options below",
  FILE: "A photo or PDF (up to 10 MB) the operator attaches: no unit or limits",
};

/** The limit as the record will print it, while it is typed: “Limit: 3.00 – 4.50 %”. */
function limitPreview(cp: DraftPoint): { text: string; wrong: boolean } | null {
  const lo = cp.min_value.trim();
  const hi = cp.max_value.trim();
  if (!lo && !hi) return null;
  const bad = [lo, hi].filter(Boolean).some((v) => Number.isNaN(Number(v)));
  if (bad) return { text: "A limit must be a number.", wrong: true };
  if (lo && hi && Number(lo) > Number(hi)) return { text: "The lower limit is above the upper limit.", wrong: true };
  const unit = cp.kind === "PERCENT" ? " %" : cp.unit.trim() ? ` ${cp.unit.trim()}` : "";
  const shown = (v: string) => Number(v).toFixed(cp.decimals);
  const text = lo && hi ? `${shown(lo)} – ${shown(hi)}${unit}` : lo ? `NLT ${shown(lo)}${unit}` : `NMT ${shown(hi)}${unit}`;
  return { text: `Limit: ${text}`, wrong: false };
}

/** What a check point takes from one of the lab's own kinds. */
function fromPreset(k: CheckpointPreset): Partial<DraftPoint> {
  return {
    kind: k.kind, kind_name: k.name, unit: k.unit, decimals: k.decimals, formula: "",
    min_value: k.min_value ?? "", max_value: k.max_value ?? "", choices: k.choices.map((c) => ({ ...c })),
  };
}

/** A first step, ready to fill in: a title, its instructions and one check point. */
export function blankStep(): DraftStep {
  return {
    key: fresh(), title: "", instructions: "", checkpoints: [BLANK_POINT()],
    repeats: false, min_rows: "1", max_rows: "", row_signoffs: [],
  };
}

/** Done by (Operator) → Checked by (Production) → Checked by (QA), or the first `count`, with the roles that fit. */
function usualSignoffs(roles: { id: number; name: string }[], count: number): DraftSignoff[] {
  const find = (...words: string[]) =>
    String(roles.find((r) => words.some((w) => r.name.toLowerCase().includes(w)))?.id ?? "");
  const all = [
    { key: fresh(), title: "Done by", holder: "Operator", role_id: find("operator") },
    { key: fresh(), title: "Checked by", holder: "Production", role_id: find("supervisor") },
    { key: fresh(), title: "Checked by", holder: "QA", role_id: find("qa", "lab head") },
  ];
  return count === 2 ? [all[0], all[2]] : all;
}

/** Sign-off columns being set: each a title, who holds it, and the role that signs it, in order. */
function SignoffList({ list, onChange, roles, noun, label }: {
  list: DraftSignoff[];
  onChange: (next: DraftSignoff[]) => void;
  roles: { id: number; name: string }[];
  /** “sign-off” or “row sign-off”, for the buttons and what a screen reader says. */
  noun: string;
  label: string;
}) {
  const edit = (key: number, patch: Partial<DraftSignoff>) =>
    onChange(list.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  return (
    <>
      {list.length > 0 && (
        <div className="tpl-signoff tpl-signoff-head" aria-hidden="true">
          <span /><span>Title</span><span>Held by</span><span>Signed by (role)</span><span />
        </div>
      )}
      {list.map((so, i) => (
        <div className="tpl-signoff" key={so.key}>
          <span className="tpl-num" aria-hidden="true">{i + 1}</span>
          <input value={so.title} maxLength={60} onChange={(e) => edit(so.key, { title: e.target.value })}
            placeholder="e.g. Done by" aria-label={`${label} ${i + 1} title`} />
          <input value={so.holder} maxLength={60} onChange={(e) => edit(so.key, { holder: e.target.value })}
            placeholder="e.g. Operator" aria-label={`${label} ${i + 1} holder`} />
          <select value={so.role_id} onChange={(e) => edit(so.key, { role_id: e.target.value })}
            aria-label={`${label} ${i + 1} role`}>
            <option value="">— who signs it? —</option>
            {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
          <RowTools noun={noun} n={i + 1}
            onUp={i > 0 ? () => onChange(swap(list, i, -1)) : undefined}
            onDown={i < list.length - 1 ? () => onChange(swap(list, i, 1)) : undefined}
            onRemove={() => onChange(list.filter((s) => s.key !== so.key))} />
        </div>
      ))}
    </>
  );
}

/**
 * Many numbered check points at once, such as Weight 1 … Weight 20 with short names w1 … w20,
 * and if wanted their average, worked out and judged against its own limits.
 */
function NumberedSet({ room, onAdd, onClose }: {
  /** How many more check points the step can take. */
  room: number;
  onAdd: (points: DraftPoint[]) => void;
  onClose: () => void;
}) {
  const [f, setF] = useState({
    name: "Weight", code: "w", from: "1", to: "20", kind: "NUMBER" as CheckpointKind, unit: "mg", decimals: 1,
    min: "", max: "", average: true, avgName: "Average weight", avgCode: "avg_w", avgMin: "", avgMax: "",
  });
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));
  const lo = Number(f.from);
  const hi = Number(f.to);
  const count = Number.isInteger(lo) && Number.isInteger(hi) && hi >= lo ? hi - lo + 1 : 0;
  const total = count + (f.average ? 1 : 0);
  const problem = !f.name.trim() ? "Give the set a name, such as Weight."
    : codeProblem(f.code + "1") ? "The short name starts with a letter, such as w."
    : count < 2 ? "Count from a smaller number to a larger one, such as 1 to 20."
    : count > 100 ? "At most 100 at a time."
    : total > room ? `This step has room for ${room} more check point${room === 1 ? "" : "s"}; this adds ${total}.`
    : f.average && (!f.avgName.trim() || codeProblem(f.avgCode)) ? "Give the average a name and a short name."
    : "";
  const add = () => {
    const each = Array.from({ length: count }, (_, i): DraftPoint => ({
      ...BLANK_POINT(), label: `${f.name.trim()} ${lo + i}`, kind: f.kind, unit: f.kind === "PERCENT" ? "%" : f.unit,
      decimals: f.decimals, min_value: f.min, max_value: f.max, code: `${f.code.trim()}${lo + i}`,
    }));
    const avg: DraftPoint[] = f.average ? [{
      ...BLANK_POINT(), label: f.avgName.trim(), kind: "CALCULATED", unit: f.kind === "PERCENT" ? "%" : f.unit,
      decimals: f.decimals, min_value: f.avgMin, max_value: f.avgMax, code: f.avgCode.trim(),
      formula: `AVG(${f.code.trim()}${lo}:${f.code.trim()}${hi})`,
    }] : [];
    onAdd([...each, ...avg]);
  };
  return (
    <div className="tpl-nset" role="group" aria-label="Add a numbered set">
      <div className="tpl-nset-head">
        <b>A numbered set</b>
        <span className="cell-sub">Such as twenty tablet weights: each its own check point, each with a short name for formulas.</span>
      </div>
      <div className="tpl-nset-grid">
        <label>Name<input value={f.name} maxLength={180} onChange={(e) => set({ name: e.target.value })} /></label>
        <label>Short name<input value={f.code} maxLength={26} onChange={(e) => set({ code: e.target.value })} /></label>
        <label>From<input value={f.from} inputMode="numeric" onChange={(e) => set({ from: e.target.value })} /></label>
        <label>To<input value={f.to} inputMode="numeric" onChange={(e) => set({ to: e.target.value })} /></label>
        <label>Kind
          <select value={f.kind} onChange={(e) => set({ kind: e.target.value as CheckpointKind })}>
            <option value="NUMBER">Number</option>
            <option value="PERCENT">Percentage</option>
          </select>
        </label>
        <label>Unit<input value={f.kind === "PERCENT" ? "%" : f.unit} disabled={f.kind === "PERCENT"} maxLength={30}
          onChange={(e) => set({ unit: e.target.value })} /></label>
        <label>Decimals
          <select value={f.decimals} onChange={(e) => set({ decimals: Number(e.target.value) })}>
            {[0, 1, 2, 3, 4].map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
        <label>Lower limit, each<input value={f.min} inputMode="decimal" placeholder="none" onChange={(e) => set({ min: e.target.value })} /></label>
        <label>Upper limit, each<input value={f.max} inputMode="decimal" placeholder="none" onChange={(e) => set({ max: e.target.value })} /></label>
      </div>
      <label className="tpl-nset-avg">
        <input type="checkbox" checked={f.average} onChange={(e) => set({ average: e.target.checked })} />
        Add their average, worked out by the system
      </label>
      {f.average && (
        <div className="tpl-nset-grid">
          <label>Name of the average<input value={f.avgName} maxLength={200} onChange={(e) => set({ avgName: e.target.value })} /></label>
          <label>Its short name<input value={f.avgCode} maxLength={30} onChange={(e) => set({ avgCode: e.target.value })} /></label>
          <label>Lower limit<input value={f.avgMin} inputMode="decimal" placeholder="none" onChange={(e) => set({ avgMin: e.target.value })} /></label>
          <label>Upper limit<input value={f.avgMax} inputMode="decimal" placeholder="none" onChange={(e) => set({ avgMax: e.target.value })} /></label>
        </div>
      )}
      <div className="tpl-nset-foot">
        <span className={`cell-sub${problem ? " tpl-bad" : ""}`}>
          {problem || `Adds ${f.name.trim()} ${lo} … ${f.name.trim()} ${hi} (${f.code.trim()}${lo} … ${f.code.trim()}${hi})${f.average ? `, and ${f.avgName.trim()} = AVG(${f.code.trim()}${lo}:${f.code.trim()}${hi})` : ""}.`}
        </span>
        <div className="spacer" />
        <button type="button" className="ghost small" onClick={onClose}>Cancel</button>
        <button type="button" className="primary small" disabled={Boolean(problem)} onClick={add}>Add {total} check points</button>
      </div>
    </div>
  );
}

/**
 * One recorded stage's steps, with the values each asks for, and its sign-off
 * columns, in the order they are signed. What the paper batch record prints. A step
 * can be a table, a row written each time with its own signatures; a check point can
 * be worked out from others by a formula.
 */
export default function StageTemplateEditor({
  stageNo, steps, signoffs, signEachStep, presets, roles, onSteps, onSignoffs, onSignEachStep, onPresetAdded,
  tables = [], onTableSaved, single = false,
}: {
  stageNo: number;
  steps: DraftStep[];
  signoffs: DraftSignoff[];
  /** Signed under every step, as on the paper record, or once for the stage. */
  signEachStep: boolean;
  onSignEachStep: (next: boolean) => void;
  /** The lab's own kinds of value, offered after the built-in ones. */
  presets: CheckpointPreset[];
  roles: { id: number; name: string }[];
  onSteps: (next: DraftStep[]) => void;
  onSignoffs: (next: DraftSignoff[]) => void;
  onPresetAdded: (kind: CheckpointPreset) => void;
  /** The lab's tables, offered as new steps; and what to do when a step is saved as one. */
  tables?: RecordTableDef[];
  onTableSaved?: (table: RecordTableDef) => void;
  /** One table alone, as the lab's library keeps it: no other steps and no stage sign-offs. */
  single?: boolean;
}) {
  const toast = useToast();
  // Choosing one of the lab's tables, and the step being saved as one.
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState<DraftStep | null>(null);
  // The check point a new kind is being made for, from “+ New kind…”.
  const [newKindFor, setNewKindFor] = useState<{ step: number; point: number } | null>(null);
  // Steps whose instructions box has been opened while still empty.
  const [writing, setWriting] = useState<Set<number>>(new Set());
  // The step a numbered set is being added to.
  const [setFor, setSetFor] = useState<number | null>(null);
  const points = steps.reduce((n, s) => n + s.checkpoints.length, 0);
  const editStep = (key: number, patch: Partial<DraftStep>) =>
    onSteps(steps.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  const editPoint = (step: DraftStep, key: number, patch: Partial<DraftPoint>) =>
    editStep(step.key, { checkpoints: step.checkpoints.map((c) => (c.key === key ? { ...c, ...patch } : c)) });
  // Formulas in this stage: short names are asked for, and every formula checked as it is typed.
  const usesFormulas = steps.some((s) => s.checkpoints.some((c) => c.kind === "CALCULATED"));
  const problems = useMemo(() => formulaProblems(steps), [steps]);
  const numberNames = steps.flatMap((s) => s.checkpoints.filter((c) => NUMBERS.includes(c.kind) && c.code.trim())
    .map((c) => ({ code: c.code.trim(), label: c.label, table: s.repeats ? s.title || "a table" : "" })));
  // Every number of the stage without a short name gets one made from its name.
  const nameAll = () => {
    const taken = new Set(steps.flatMap((s) => s.checkpoints.map((c) => c.code.trim().toLowerCase()).filter(Boolean)));
    onSteps(steps.map((s) => ({
      ...s,
      checkpoints: s.checkpoints.map((c) => {
        if (c.code.trim() || !NUMBERS.includes(c.kind) || !c.label.trim()) return c;
        let code = suggestCode(c.label);
        for (let n = 2; taken.has(code.toLowerCase()); n++) code = `${suggestCode(c.label).slice(0, 27)}_${n}`;
        taken.add(code.toLowerCase());
        return { ...c, code };
      }),
    })));
  };
  const unnamed = steps.some((s) => s.checkpoints.some((c) => NUMBERS.includes(c.kind) && !c.code.trim() && c.label.trim()));

  return (
    <div className="tpl">
      <section className="tpl-section" aria-label={`Stage ${stageNo} steps`}>
        <div className="tpl-section-head">
          <b>Steps</b>
          <span className="cell-sub">
            {steps.length} step{steps.length === 1 ? "" : "s"} · {points} check point{points === 1 ? "" : "s"} · as printed on the batch record
          </span>
        </div>
        {usesFormulas && (
          <div className="tpl-fhelp">
            <b>Calculated values</b>
            <span>
              A formula uses the <b>short names</b> of this stage's numbers, with + − × ÷, brackets, and
              SUM, AVG, MIN, MAX, COUNT, ROUND, ABS. <code>w1:w20</code> means w1 to w20.
              In a table, a name of its own columns is that row's value; a column of another table is read through SUM, AVG, MIN, MAX or COUNT.
              Examples: <code>gross - tare</code>, <code>SUM(net)</code>, <code>ROUND(total / theory * 100, 2)</code>.
            </span>
            {numberNames.length > 0 && (
              <span className="tpl-fnames">
                {numberNames.map((n) => (
                  <code key={n.code} title={`${n.label}${n.table ? `, a column of ${n.table}` : ""}`}>{n.code}</code>
                ))}
              </span>
            )}
            {unnamed && (
              <button type="button" className="link-btn" onClick={nameAll}>Give every number a short name from its name</button>
            )}
          </div>
        )}
        {steps.map((step, i) => {
          const showInstructions = Boolean(step.instructions) || writing.has(step.key);
          return (
          <div className={`tpl-step${step.repeats ? " tpl-step-table" : ""}`} key={step.key}>
            <div className="tpl-step-head">
              <span className="tpl-step-label">{single ? "Table" : `Step ${i + 1}`}</span>
              <input className="tpl-step-title" value={step.title} maxLength={200}
                onChange={(e) => editStep(step.key, { title: e.target.value })}
                placeholder={single ? "Name, e.g. In-process checks (compression)"
                  : i === 0 ? "Title, e.g. Premixing" : "Title, e.g. Preparation of binding solution"}
                aria-label={single ? "Table name" : `Stage ${stageNo}, step ${i + 1} title`} />
              {!single && (
                <>
                  <div className="seg tpl-shape" role="group" aria-label={`Step ${i + 1}: written once or as a table`}>
                    <button type="button" className={step.repeats ? "" : "on"} aria-pressed={!step.repeats}
                      onClick={() => editStep(step.key, { repeats: false })}>Written once</button>
                    <button type="button" className={step.repeats ? "on" : ""} aria-pressed={step.repeats}
                      onClick={() => editStep(step.key, { repeats: true })}>Table of rows</button>
                  </div>
                  <RowTools noun="step" n={i + 1}
                    onUp={i > 0 ? () => onSteps(swap(steps, i, -1)) : undefined}
                    onDown={i < steps.length - 1 ? () => onSteps(swap(steps, i, 1)) : undefined}
                    onRemove={() => onSteps(steps.filter((s) => s.key !== step.key))} />
                </>
              )}
            </div>
            {showInstructions ? (
              <textarea className="tpl-instructions" rows={2} maxLength={4000} value={step.instructions}
                autoFocus={!step.instructions}
                onChange={(e) => editStep(step.key, { instructions: e.target.value })}
                onBlur={() => !step.instructions && setWriting((w) => { const n = new Set(w); n.delete(step.key); return n; })}
                placeholder={"As printed on the record, e.g.\na) Clean the Sigma Mixer thoroughly and dry it.\nb) Load the material and mix for 20 minutes."}
                aria-label={`Step ${i + 1} instructions`} />
            ) : (
              <button type="button" className="link-btn tpl-add-instructions"
                onClick={() => setWriting((w) => new Set(w).add(step.key))}>
                + Add instructions
              </button>
            )}

            {step.repeats && (
              <div className="tpl-rows">
                <span className="cell-sub tpl-rows-what">
                  A table: each check point below is a column, and a row is written each time, such as every 30 minutes,
                  each drum, or each clearance round. Every row keeps its own values, who wrote them and when.
                </span>
                <label className="tpl-rows-n">Rows needed before the stage is signed
                  <input value={step.min_rows} inputMode="numeric" maxLength={3}
                    onChange={(e) => editStep(step.key, { min_rows: e.target.value })} aria-label={`Step ${i + 1} rows needed`} />
                </label>
                <label className="tpl-rows-n">Most rows
                  <input value={step.max_rows} inputMode="numeric" maxLength={3} placeholder="no limit"
                    onChange={(e) => editStep(step.key, { max_rows: e.target.value })} aria-label={`Step ${i + 1} most rows`} />
                </label>
                <div className="tpl-row-signs">
                  <div className="tpl-row-signs-head">
                    <b>Every row signed by</b>
                    <span className="cell-sub">
                      Optional. Signed in order, with a password; a row's values are final once its first is signed, and its last
                      acknowledges the row's values out of limit.
                    </span>
                  </div>
                  <SignoffList list={step.row_signoffs} onChange={(row_signoffs) => editStep(step.key, { row_signoffs })}
                    roles={roles} noun="row sign-off" label={`Step ${i + 1} row sign-off`} />
                  <div className="actions-bar">
                    <button type="button" className="ghost small"
                      onClick={() => editStep(step.key, { row_signoffs: [...step.row_signoffs, { key: fresh(), title: "", holder: "", role_id: "" }] })}>
                      + Add row sign-off
                    </button>
                    {step.row_signoffs.length === 0 && (
                      <button type="button" className="ghost small"
                        onClick={() => editStep(step.key, { row_signoffs: usualSignoffs(roles, 2) })}>
                        Add Done by → Checked by (QA)
                      </button>
                    )}
                    {!single && onTableSaved && (
                      <>
                        <div className="spacer" />
                        <button type="button" className="link-btn" disabled={!step.title.trim() || step.checkpoints.length === 0}
                          title="Keep this table so any product's stages can be given it"
                          onClick={() => setSaving(step)}>
                          Save to the lab's tables…
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            )}

            <div className="tpl-points" role="table" aria-label={`Step ${i + 1} ${step.repeats ? "columns" : "check points"}`}>
              {step.checkpoints.length > 0 && (
                <div className="tpl-point tpl-point-head" role="row">
                  <span role="columnheader">{step.repeats ? "Column" : "Check point"}</span><span role="columnheader">Kind of value</span>
                  <span role="columnheader">Unit</span><span role="columnheader">Lower limit</span>
                  <span role="columnheader">Upper limit</span><span role="columnheader">Decimals</span>
                  <span role="columnheader" className="tpl-center">Required</span><span />
                </div>
              )}
              {step.checkpoints.map((cp, j) => {
                const numeric = NUMERIC.includes(cp.kind);
                const calculated = cp.kind === "CALCULATED";
                // Which entry of the list it shows: one of the lab's own kinds by name, else the built-in kind.
                const preset = cp.kind_name ? presets.find((k) => k.name === cp.kind_name) : undefined;
                const listed = preset ? `P:${preset.id}` : `K:${cp.kind}`;
                const limit = numeric ? limitPreview(cp) : null;
                const named = NUMBERS.includes(cp.kind) && (usesFormulas || Boolean(cp.code.trim()));
                const problem = problems.get(cp.key);
                return (
                  <div className={`tpl-point-wrap${numeric ? "" : " plain"}${calculated ? " tpl-calc" : ""}`} key={cp.key}>
                    <div className="tpl-point" role="row">
                      <input value={cp.label} maxLength={200} onChange={(e) => editPoint(step, cp.key, { label: e.target.value })}
                        placeholder={calculated ? "e.g. Net weight" : j === 0 ? "e.g. Ciprofloxacin HCl" : "e.g. Start and end of mixing"}
                        aria-label={`Step ${i + 1}, check point ${j + 1}`} />
                      <select value={listed} aria-label={`Check point ${j + 1} kind`}
                        onChange={(e) => {
                          const picked = e.target.value;
                          if (picked === "+new") {
                            setNewKindFor({ step: step.key, point: cp.key });
                            return;
                          }
                          const own = picked.startsWith("P:") ? presets.find((k) => `P:${k.id}` === picked) : undefined;
                          if (own) {
                            editPoint(step, cp.key, fromPreset(own));
                            return;
                          }
                          const kind = picked.slice(2) as CheckpointKind;
                          editPoint(step, cp.key, {
                            kind, kind_name: "",
                            choices: kind === "CHOICE" ? (cp.choices.length ? cp.choices : BLANK_CHOICES()) : [],
                            formula: kind === "CALCULATED" ? cp.formula : "",
                          });
                        }}>
                        <optgroup label="Built in">
                          {BUILT_IN.map((k) => <option key={k.value} value={`K:${k.value}`}>{k.label}</option>)}
                          <option value="K:CALCULATED">Calculated by a formula</option>
                        </optgroup>
                        {presets.length > 0 && (
                          <optgroup label="The lab's own kinds">
                            {presets.map((k) => <option key={k.id} value={`P:${k.id}`}>{k.name}</option>)}
                          </optgroup>
                        )}
                        {cp.kind_name && !preset && (
                          <option value={listed}>{cp.kind_name} (no longer offered)</option>
                        )}
                        <option value="+new">+ New kind…</option>
                      </select>
                      {numeric ? (
                        <>
                          {cp.kind === "PERCENT" ? (
                            <span className="tpl-unit-fixed" aria-label={`Check point ${j + 1} unit`}>%</span>
                          ) : (
                            <input value={cp.unit} maxLength={30} onChange={(e) => editPoint(step, cp.key, { unit: e.target.value })}
                              placeholder={calculated ? "kg, %" : "kg"} aria-label={`Check point ${j + 1} unit`} />
                          )}
                          <input value={cp.min_value} inputMode="decimal" placeholder="none"
                            onChange={(e) => editPoint(step, cp.key, { min_value: e.target.value })}
                            aria-label={`Check point ${j + 1} lower limit`} />
                          <input value={cp.max_value} inputMode="decimal" placeholder="none"
                            onChange={(e) => editPoint(step, cp.key, { max_value: e.target.value })}
                            aria-label={`Check point ${j + 1} upper limit`} />
                          <select value={cp.decimals} onChange={(e) => editPoint(step, cp.key, { decimals: Number(e.target.value) })}
                            aria-label={`Check point ${j + 1} decimals`}>
                            {[0, 1, 2, 3, 4].map((d) => <option key={d} value={d}>{d}</option>)}
                          </select>
                        </>
                      ) : (
                        <span className="tpl-no-limits">{NO_LIMITS[cp.kind]}</span>
                      )}
                      <span className="tpl-center">
                        <input type="checkbox" checked={cp.required} onChange={(e) => editPoint(step, cp.key, { required: e.target.checked })}
                          aria-label={`Check point ${j + 1} required`} />
                      </span>
                      <RowTools noun="check point" n={j + 1}
                        onUp={j > 0 ? () => editStep(step.key, { checkpoints: swap(step.checkpoints, j, -1) }) : undefined}
                        onDown={j < step.checkpoints.length - 1 ? () => editStep(step.key, { checkpoints: swap(step.checkpoints, j, 1) }) : undefined}
                        onRemove={() => editStep(step.key, { checkpoints: step.checkpoints.filter((c) => c.key !== cp.key) })} />
                    </div>
                    {limit && (
                      <div className={`tpl-limit${limit.wrong ? " wrong" : ""}`}>{limit.text}{calculated && !limit.wrong ? ", judged on the worked-out value" : ""}</div>
                    )}
                    {named && (
                      <div className="tpl-formula">
                        <label className="tpl-code">
                          <span>Short name</span>
                          <input value={cp.code} maxLength={30} spellCheck={false}
                            placeholder={cp.label.trim() ? suggestCode(cp.label) : "e.g. gross"}
                            onChange={(e) => editPoint(step, cp.key, { code: e.target.value.replace(/\s+/g, "_") })}
                            aria-label={`Check point ${j + 1} short name`} />
                        </label>
                        {calculated && (
                          <label className="tpl-expr">
                            <span>=</span>
                            <input value={cp.formula} maxLength={500} spellCheck={false}
                              placeholder={step.repeats ? "e.g. gross - tare, or AVG(w1:w20)" : "e.g. SUM(net), or ROUND(total / theory * 100, 2)"}
                              onChange={(e) => editPoint(step, cp.key, { formula: e.target.value })}
                              aria-invalid={Boolean(problem) || undefined}
                              aria-label={`Check point ${j + 1} formula`} />
                          </label>
                        )}
                        {problem ? (
                          <span className="tpl-bad" role="alert">{problem}</span>
                        ) : calculated ? (
                          <span className="cell-sub">Worked out by the system{step.repeats ? " on every row" : ""}; never typed.</span>
                        ) : !cp.code.trim() ? (
                          <span className="cell-sub">Needed only if a formula uses it.</span>
                        ) : null}
                      </div>
                    )}
                    {cp.kind === "CHOICE" && (
                      <div className="tpl-point-options">
                        <span className="cell-sub">
                          Options for “{cp.label || `check point ${j + 1}`}”. An answer not marked acceptable is flagged and needs a reason.
                        </span>
                        <ChoiceOptions value={cp.choices} onChange={(choices) => editPoint(step, cp.key, { choices })}
                          name={cp.label || `Check point ${j + 1}`} />
                      </div>
                    )}
                  </div>
                );
              })}
              {setFor === step.key ? (
                <NumberedSet room={MAX_POINTS - step.checkpoints.length} onClose={() => setSetFor(null)}
                  onAdd={(added) => {
                    // An empty first check point, as a new step has, gives way to the set.
                    const kept = step.checkpoints.filter((c) => c.label.trim() || c.code.trim() || c.formula.trim());
                    editStep(step.key, { checkpoints: [...kept, ...added] });
                    setSetFor(null);
                  }} />
              ) : (
                <div className="tpl-add-row">
                  <button type="button" className="tpl-add-point"
                    onClick={() => editStep(step.key, { checkpoints: [...step.checkpoints, BLANK_POINT()] })}>
                    + Add {step.repeats ? "column" : "check point"}
                    <span className="cell-sub">Not in the list? Choose <b>+ New kind…</b> at the end of “Kind of value”.</span>
                  </button>
                  <button type="button" className="ghost small tpl-add-set" onClick={() => setSetFor(step.key)}>
                    + Numbered set…
                  </button>
                </div>
              )}
            </div>
          </div>
          );
        })}
        {!single && (
          <div className="tpl-add-steps">
            <button type="button" className="qcs-add tpl-add-step" onClick={() => onSteps([...steps, blankStep()])}>
              + Add step
            </button>
            <button type="button" className="qcs-add tpl-add-step tpl-add-table" onClick={() => setPicking(true)}>
              + Add one of the lab's tables…
            </button>
          </div>
        )}
      </section>

      {!single && (
      <section className="tpl-section tpl-signoffs" aria-label={`Stage ${stageNo} sign-off columns`}>
        <div className="tpl-section-head">
          <b>Sign-off columns</b>
          <span className="cell-sub">Signed in this order, each by whoever holds its role; the last acknowledges values out of limit</span>
        </div>
        <div className="tpl-when">
          <span className="tpl-when-label" id={`when-${stageNo}`}>Where they are signed</span>
          <div className="seg" role="group" aria-labelledby={`when-${stageNo}`}>
            <button type="button" className={signEachStep ? "on" : ""} aria-pressed={signEachStep}
              onClick={() => onSignEachStep(true)}>Under every step</button>
            <button type="button" className={signEachStep ? "" : "on"} aria-pressed={!signEachStep}
              onClick={() => onSignEachStep(false)}>Once for the stage</button>
          </div>
          <span className="cell-sub">
            {signEachStep
              ? "Each step gets its own row: the date, then these columns, as on the paper record. A step's values are final once its first column is signed."
              : "One row of signatures at the end of the stage. Every value is final once the first column is signed."}
          </span>
        </div>
        <SignoffList list={signoffs} onChange={onSignoffs} roles={roles} noun="sign-off" label="Sign-off" />
        <div className="actions-bar">
          <button type="button" className="ghost small"
            onClick={() => onSignoffs([...signoffs, { key: fresh(), title: "", holder: "", role_id: "" }])}>
            + Add sign-off column
          </button>
          {signoffs.length === 0 && (
            <button type="button" className="ghost small" onClick={() => onSignoffs(usualSignoffs(roles, 3))}>
              Add Done by → Checked by (Production) → Checked by (QA)
            </button>
          )}
        </div>
      </section>
      )}
      {picking && (
        <TablePicker tables={tables} onClose={() => setPicking(false)}
          onPick={(table) => {
            const taken = new Set(steps.flatMap((s) => s.checkpoints.map((c) => c.code.trim().toLowerCase()).filter(Boolean)));
            const { step, prefix } = withFreeNames(tableToStep(table), taken);
            onSteps([...steps, step]);
            setPicking(false);
            toast("ok", `Added “${table.name}”`, prefix
              ? `As step ${steps.length + 1}. This stage already used some of its short names, so its start with ${prefix}.`
              : `As step ${steps.length + 1}, a copy this stage keeps. Save the stages to make it a new version.`);
          }} />
      )}
      {saving && (
        <SaveTableModal step={saving} onClose={() => setSaving(null)}
          onSaved={(table) => {
            onTableSaved?.(table);
            setSaving(null);
            toast("ok", `Saved “${table.name}”`, "Every product's stages are offered it now, under “+ Add one of the lab's tables…”.");
          }} />
      )}
      {newKindFor && (
        <KindModal
          onSaved={(kind) => {
            onPresetAdded(kind);
            const step = steps.find((st) => st.key === newKindFor.step);
            if (step) editPoint(step, newKindFor.point, fromPreset(kind));
            setNewKindFor(null);
          }}
          onClose={() => setNewKindFor(null)}
        />
      )}
    </div>
  );
}
