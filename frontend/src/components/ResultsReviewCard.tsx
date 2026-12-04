import { useState } from "react";
import { apiPost } from "../api";
import type { Execution, ResultMarkKind, ResultMarkView, ResultsReview } from "../types";
import CommentModal from "./CommentModal";
import Stamp from "./Stamp";
import { useToast } from "./Toast";

/** What the reviewer is about to do to one result, waiting for a remark or a reason. */
interface Pending {
  line: number;
  name: string;
  mark: ResultMarkKind;
  /** The mark it replaces, if any: a change needs a reason. */
  replaces: ResultMarkView | null;
}

const OUTCOME: Record<string, [string, string]> = {
  PASS: ["Pass", "pass"],
  FAIL: ["Fail", "fail"],
  REPORTED: ["Reported", "muted"],
};

/**
 * Each result of the certificate, as every review stage has marked it: checked, or queried with a
 * remark, by whom and when. The stage waiting on this person shows its buttons; a stage set to need
 * every result checked cannot be signed until each one is, and a query holds its signature either way.
 * Earlier marks stay on the record: a change shows what it replaced and why.
 */
export default function ResultsReviewCard({ sampleId, review, onChange }: {
  sampleId: number;
  review: ResultsReview;
  onChange: (e: Execution) => void;
}) {
  const toast = useToast();
  const [pending, setPending] = useState<Pending | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);

  const current = new Map<string, ResultMarkView>();
  const earlier = new Map<string, ResultMarkView[]>();
  for (const m of review.marks) {
    const key = `${m.stage}:${m.line}`;
    if (m.current) current.set(key, m);
    else earlier.set(key, [...(earlier.get(key) ?? []), m]);
  }
  const active = review.stages.find((s) => s.key === review.can_mark) ?? null;
  const unmarked = active ? review.lines.filter((l) => !current.has(`${active.key}:${l.line}`)).length : 0;
  const queries = review.marks.filter((m) => m.current && m.mark === "QUERY").length;

  const send = async (body: Record<string, unknown>, ok: string) => {
    if (!active) return;
    setBusy(true);
    try {
      onChange(await apiPost<Execution>(`/api/samples/${sampleId}/result-reviews/`, { stage: active.key, ...body }));
      toast(body.mark === "QUERY" ? "info" : "ok", ok, body.mark === "QUERY" ? "The analyst has been told." : undefined);
    } finally {
      setBusy(false);
    }
  };

  const act = (line: number, name: string, mark: ResultMarkKind) => {
    const replaces = active ? current.get(`${active.key}:${line}`) ?? null : null;
    if (mark === "CHECKED" && !replaces) {
      void send({ line, mark }, `“${name}” checked`).catch((e) =>
        toast("error", "Not marked", e instanceof Error ? e.message : undefined));
      return;
    }
    setReason("");
    setPending({ line, name, mark, replaces });
  };

  return (
    <section className="card rrv" aria-label="Each result at each review level">
      <div className="card-head">
        <h2>Each result at each review level</h2>
        <span className="hint">
          {review.sent_back
            ? `Certificate v${review.certificate_version}, sent back: its marks and queries, kept for the analyst`
            : "Each review level marks every result checked, or queries it with a remark"}
          {queries > 0 && ` · ${queries} quer${queries === 1 ? "y" : "ies"} open`}
        </span>
        <div className="spacer" />
        {active && unmarked > 0 && (
          <button className="ghost small" disabled={busy}
            onClick={() => void send({ line: "rest", mark: "CHECKED" }, `${unmarked} result${unmarked === 1 ? "" : "s"} checked`)
              .catch((e) => toast("error", "Not marked", e instanceof Error ? e.message : undefined))}>
            ✓ Mark the other {unmarked} checked
          </button>
        )}
      </div>
      <div className="card-body flush">
        <div className="table-wrap">
          <table className="grid rrv-table">
            <thead>
              <tr>
                <th>Test</th>
                <th>Result</th>
                {review.stages.map((s) => (
                  <th key={s.key} className={s.key === active?.key ? "rrv-mine" : undefined}>
                    {s.title}
                    {s.check_each_result && <span className="rrv-need">every result</span>}
                    {s.key === active?.key && <span className="rrv-need hot">yours now</span>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {review.lines.map((l) => {
                const [outcome, tone] = OUTCOME[l.outcome] ?? [l.outcome, "muted"];
                return (
                  <tr key={l.line}>
                    <td>
                      <div className="cell-title">{l.name}</div>
                      {l.method && <div className="cell-sub">{l.method}</div>}
                    </td>
                    <td>
                      <span className="rrv-value">{l.value}{l.unit ? ` ${l.unit}` : ""}</span>{" "}
                      <span className={`badge ${tone}`}>{outcome}</span>
                      {l.limit_text && <div className="cell-sub">Limit {l.limit_text}</div>}
                    </td>
                    {review.stages.map((s) => {
                      const key = `${s.key}:${l.line}`;
                      const mark = current.get(key);
                      const before = earlier.get(key) ?? [];
                      const mine = s.key === active?.key;
                      return (
                        <td key={s.key} className={`rrv-cell ${mine ? "rrv-mine" : ""}`}>
                          {mark ? (
                            <div className={`rrv-mark ${mark.mark === "QUERY" ? "query" : "ok"}`}>
                              <span className={`badge ${mark.mark === "QUERY" ? "warn" : "pass"}`}>
                                {mark.mark === "QUERY" ? "? Queried" : "✓ Checked"}
                              </span>
                              <Stamp at={mark.at} by={mark.by} />
                              {mark.remark && <q className="rrv-remark">{mark.remark}</q>}
                            </div>
                          ) : (
                            <span className="cell-sub">{mine ? "Not marked yet" : "—"}</span>
                          )}
                          {before.length > 0 && (
                            <button type="button" className="link-btn rrv-hist" aria-expanded={opened === key}
                              onClick={() => setOpened(opened === key ? null : key)}>
                              {opened === key ? "Hide" : "Show"} {before.length} earlier mark{before.length === 1 ? "" : "s"}
                            </button>
                          )}
                          {opened === key && (
                            <ul className="rrv-earlier">
                              {before.map((m) => (
                                <li key={m.id}>
                                  <span className="struck">{m.label}</span>{m.remark && <> “{m.remark}”</>}{" "}
                                  <span className="cell-sub">
                                    <Stamp at={m.at} by={m.by} /> · <Stamp at={m.replaced_at} by={m.replaced_by} verb="changed by" />
                                    {m.change_reason && <> — “{m.change_reason}”</>}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          )}
                          {mine && (
                            <div className="rrv-actions">
                              {mark?.mark !== "CHECKED" && (
                                <button type="button" className="primary small" disabled={busy}
                                  onClick={() => act(l.line, l.name, "CHECKED")}>✓ Checked</button>
                              )}
                              <button type="button" className="ghost small" disabled={busy}
                                onClick={() => act(l.line, l.name, "QUERY")}>
                                {mark?.mark === "QUERY" ? "Change the query…" : "? Query…"}
                              </button>
                            </div>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {pending && pending.mark === "QUERY" && (
        <CommentModal
          title={`Query “${pending.name}”`}
          hint="The analyst is told, and every reviewer after you reads it. This review level cannot be signed while the query is open: mark the result checked once it is answered, or send the work back."
          label="What is the query?"
          confirmText="Raise the query"
          tone="primary"
          placeholder="e.g. Recalculate against the second standard weighing; the first is outside the system suitability."
          onConfirm={async (remark) => {
            await send({ line: pending.line, mark: "QUERY", remark, reason }, `“${pending.name}” queried`);
            setPending(null);
          }}
          onClose={() => setPending(null)}
        >
          {pending.replaces && (
            <label className="field">
              Why is the mark changing? <span className="note">(kept with the earlier mark)</span>
              <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
            </label>
          )}
        </CommentModal>
      )}
      {pending && pending.mark === "CHECKED" && (
        <CommentModal
          title={`Mark “${pending.name}” checked`}
          hint={pending.replaces?.remark ? `It was queried: “${pending.replaces.remark}”. The query stays on the record with your reason.` : undefined}
          label="Why is the mark changing?"
          confirmText="Mark it checked"
          tone="primary"
          placeholder="e.g. The analyst showed the second weighing; the result stands."
          onConfirm={async (why) => {
            await send({ line: pending.line, mark: "CHECKED", reason: why }, `“${pending.name}” checked`);
            setPending(null);
          }}
          onClose={() => setPending(null)}
        />
      )}
    </section>
  );
}
