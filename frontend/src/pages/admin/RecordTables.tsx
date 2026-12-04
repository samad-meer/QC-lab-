import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPatch, apiPost } from "../../api";
import { EmptyState, Message, TableSkeleton } from "../../components/Feedback";
import StageTemplateEditor, { blankStep, stepToTable, tableToStep } from "../../components/StageTemplateEditor";
import type { DraftStep } from "../../components/StageTemplateEditor";
import { useToast } from "../../components/Toast";
import type { CheckpointPreset, RecordTableDef } from "../../types";

interface Library {
  tables: RecordTableDef[];
  roles: { id: number; name: string }[];
  checkpoint_presets: CheckpointPreset[];
}

/** The table being set up: a new one, or one of the lab's being changed. */
interface Editing {
  id: number | null;
  step: DraftStep;
  description: string;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The lab's tables of rows, set up once and added to any product's stages: the in-process
 * sheet written every 30 minutes, the drum list, the line-clearance round with its own
 * Production and QA signatures. Each keeps its columns, their limits and formulas, the
 * rows it needs and who signs every row. A stage takes a copy when it is saved, so
 * changing or retiring a table here changes no stage already in use.
 */
export default function RecordTables() {
  const toast = useToast();
  const [data, setData] = useState<Library | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<Editing | null>(null);
  const [saveError, setSaveError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await apiGet<Library>("/api/record-tables/?all=1"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the tables.");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const start = (table: RecordTableDef | null) => {
    setSaveError("");
    setEditing(table
      ? { id: table.id, step: tableToStep(table), description: table.description }
      : { id: null, step: { ...blankStep(), repeats: true }, description: "" });
    requestAnimationFrame(() => document.getElementById("tlib-editor")?.scrollIntoView({ block: "start", behavior: "smooth" }));
  };

  const save = async () => {
    if (!editing) return;
    setBusy(true);
    setSaveError("");
    try {
      const body = stepToTable(editing.step, editing.step.title, editing.description);
      const saved = editing.id === null
        ? await apiPost<RecordTableDef>("/api/record-tables/", body)
        : await apiPatch<RecordTableDef>(`/api/record-tables/${editing.id}/`, body);
      toast("ok", `Saved “${saved.name}”`, editing.id === null
        ? "Every product's stages are offered it now, under “+ Add one of the lab's tables…”."
        : "Stages given it before keep their copy; stages given it from now on get this one.");
      setEditing(null);
      await load();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "Could not save the table.");
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (t: RecordTableDef) => {
    try {
      await apiPatch(`/api/record-tables/${t.id}/`, { is_active: !t.is_active });
      toast("ok", t.is_active ? `Retired “${t.name}”` : `Offered “${t.name}” again`,
        t.is_active ? "No longer offered to stages; stages that have it keep their copy." : "Offered to every product's stages.");
      await load();
    } catch (e) {
      toast("error", "Not changed", e instanceof Error ? e.message : "Could not change the table.");
    }
  };

  const rows = data?.tables ?? null;
  return (
    <>
      <div className="page-head">
        <h1>Batch record tables</h1>
        <p className="sub">
          Tables of rows the lab sets up once and gives to any product's stages: an in-process sheet written every
          30 minutes, a drum list, a line-clearance round. Each column has its kind of value, limits and, if wanted, a
          formula the system works out (net = gross − tare, the average of 20 weights). A table can ask for signatures on
          every row, such as Done by and Checked by. A product's stage takes a copy when it is saved, so changing or
          retiring a table here changes no stage already in use.
        </p>
      </div>
      {error && <Message kind="error">{error}</Message>}

      {editing && data && (
        <div className="card tlib-edit" id="tlib-editor">
          <div className="card-head">
            <h2>{editing.id === null ? "A new table" : `Change “${data.tables.find((t) => t.id === editing.id)?.name ?? ""}”`}</h2>
            <span className="hint">The columns, the rows it needs and who signs every row</span>
          </div>
          <div className="card-body tlib-edit-body">
            <label className="field">
              <span>Description <span className="note">(optional)</span></span>
              <input value={editing.description} maxLength={500}
                onChange={(e) => setEditing({ ...editing, description: e.target.value })}
                placeholder="e.g. Compression in-process sheet: ten tablet weights, their average and hardness, every 30 minutes" />
            </label>
            <StageTemplateEditor single stageNo={1} steps={[editing.step]} signoffs={[]} signEachStep={false}
              presets={data.checkpoint_presets} roles={data.roles}
              onSteps={(steps) => steps[0] && setEditing({ ...editing, step: { ...steps[0], repeats: true } })}
              onSignoffs={() => undefined} onSignEachStep={() => undefined}
              onPresetAdded={(kind) => setData({ ...data, checkpoint_presets: [...data.checkpoint_presets, kind] })} />
            {saveError && <Message kind="error">{saveError}</Message>}
            <div className="actions-bar">
              <div className="spacer" />
              <button className="subtle" disabled={busy} onClick={() => setEditing(null)}>Cancel</button>
              <button className="primary" disabled={busy || !editing.step.title.trim()} onClick={() => void save()}>
                {busy ? "Saving…" : editing.id === null ? "Save the table" : "Save the changes"}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-head">
          <h2>The lab's tables</h2>
          <span className="hint">{rows ? `${rows.filter((t) => t.is_active).length} offered to stages` : ""}</span>
          <div className="spacer" />
          {!editing && <button className="primary small" onClick={() => start(null)}>+ New table</button>}
        </div>
        <div className="card-body flush">
          {!rows ? <TableSkeleton /> : rows.length === 0 ? (
            <EmptyState title="No tables yet"
              sub="Make one here, or build a table step in a product's QC stages and choose “Save to the lab's tables…”." />
          ) : (
            <div className="table-wrap">
              <table className="grid tlib-table">
                <thead>
                  <tr><th>Table</th><th>Columns</th><th>Rows</th><th>Every row signed by</th><th>Status</th><th /></tr>
                </thead>
                <tbody>
                  {rows.map((t) => {
                    const formulas = t.columns.filter((c) => c.kind === "CALCULATED");
                    return (
                      <tr key={t.id}>
                        <td>
                          <div className="cell-title">{t.name}</div>
                          {t.description && <div className="cell-sub">{t.description}</div>}
                          <div className="cell-sub">By {t.created_by}</div>
                        </td>
                        <td>
                          <div className="tlib-cols">
                            {t.columns.map((c) => (
                              <span key={c.label} className={c.kind === "CALCULATED" ? "calc" : undefined}
                                title={c.formula ? `= ${c.formula}` : c.limit_text || undefined}>{c.label}</span>
                            ))}
                          </div>
                          <div className="cell-sub">
                            {plural(t.columns.length, "column")}
                            {formulas.length > 0 && ` · ${plural(formulas.length, "worked out")}: ${formulas.map((c) => `${c.label} = ${c.formula}`).join("; ")}`}
                          </div>
                        </td>
                        <td>{t.min_rows} needed{t.max_rows ? `, at most ${t.max_rows}` : ""}</td>
                        <td>{t.row_signoffs.length ? t.row_signoffs.map((s) => `${s.title}${s.holder ? ` (${s.holder})` : ""}`).join(" → ") : <span className="cell-sub">No row signatures</span>}</td>
                        <td><span className={`badge ${t.is_active ? "pass" : "muted"}`}>{t.is_active ? "Offered" : "Retired"}</span></td>
                        <td>
                          <div className="actions-bar row-icons">
                            <button className="ghost small" onClick={() => start(t)}>Edit</button>
                            <button className="subtle small" onClick={() => void toggle(t)}>{t.is_active ? "Retire" : "Offer again"}</button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
