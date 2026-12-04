import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { apiGet } from "../api";
import type { BatchDetail, BatchStageRecord, RecordColumn, RecordFlag } from "../types";
import { Message, TableSkeleton } from "./Feedback";
import Stamp from "./Stamp";
import StageRecord from "./StageRecord";

const TONES: Record<string, string> = {
  PASSED: "pass", FAILED: "fail", IN_PROGRESS: "warn", NOT_STARTED: "muted", NOT_APPLICABLE: "muted",
};

type Stage = NonNullable<BatchDetail["qc_stages"]>["stages"][number];

/** Every sign-off column of a recorded stage, its steps' and its rows' included. */
function columnsOf(record: BatchStageRecord): { where: string; column: RecordColumn }[] {
  const out = record.signoffs.map((column) => ({ where: "", column }));
  for (const step of record.steps) {
    out.push(...step.signoffs.map((column) => ({ where: step.title, column })));
  }
  return out;
}

function flagsOf(record: BatchStageRecord): RecordFlag[] {
  return record.per_step ? record.steps.flatMap((s) => s.out_of_limit) : record.out_of_limit;
}

/** Who signed each column, and which still wait. */
function Signatures({ record }: { record: BatchStageRecord }) {
  const columns = columnsOf(record);
  const rows = record.steps.filter((s) => s.repeats);
  if (!columns.length && !rows.length) return null;
  return (
    <ul className="brp-sigs">
      {columns.map(({ where, column }) => (
        <li key={`${where}-${column.id}`} className={column.signature ? "ok" : "open"}>
          <span className="brp-col">{where && <>{where} · </>}{column.title}{column.holder ? ` (${column.holder})` : ""}</span>
          {column.signature
            ? <><Stamp at={column.signature.at} by={column.signature.by} />{column.signature.comment && <q>{column.signature.comment}</q>}</>
            : <span className="cell-sub">not signed yet</span>}
        </li>
      ))}
      {rows.map((s) => (
        <li key={`rows-${s.id}`} className={s.unsigned_rows.length ? "open" : "ok"}>
          <span className="brp-col">{s.title}</span>
          <span>
            {s.rows.length} row{s.rows.length === 1 ? "" : "s"} written
            {s.row_signoffs.length > 0 && (s.unsigned_rows.length
              ? <span className="cell-sub"> · row{s.unsigned_rows.length === 1 ? "" : "s"} {s.unsigned_rows.join(", ")} not signed by all</span>
              : s.rows.length ? <span className="cell-sub"> · every row signed</span> : null)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The batch record behind a sample, read beside its certificate: each QC stage of the batch with where
 * it stands, who signed its columns and rows, QA's pass or fail with remarks, and every value outside
 * its limits with its reason. A stage's whole record opens in place; nothing is signed from here that
 * could not be signed on the batch's own page, and the server still decides who may.
 */
export default function BatchRecordPanel({ batchId, sampleId }: { batchId: number; sampleId: number }) {
  const [batch, setBatch] = useState<BatchDetail | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      setBatch(await apiGet<BatchDetail>(`/api/batches/${batchId}/`));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the batch record.");
    }
  }, [batchId]);
  useEffect(() => { void load(); }, [load]);

  const qc = batch?.qc_stages ?? null;
  const stages: Stage[] = qc?.stages ?? [];
  return (
    <section className="card brp" aria-label="The batch record">
      <div className="card-head">
        <h2>The batch record{batch ? ` · ${batch.official_batch_no}` : ""}</h2>
        <span className="hint">
          {qc ? `${qc.passed} of ${qc.required} required stage${qc.required === 1 ? "" : "s"} passed` : "Each QC stage of the batch this sample was taken from"}
        </span>
        <div className="spacer" />
        {batch && <Link to={`/batches/${batch.id}`} className="btn-link">Open the batch →</Link>}
      </div>
      <div className="card-body">
        {error ? <Message kind="error">{error}</Message> : !batch ? <TableSkeleton /> : stages.length === 0 ? (
          <p className="jd-note">This batch has no QC stages: nothing was recorded for it beyond its samples.</p>
        ) : (
          <ol className="brp-list">
            {stages.map((s) => {
              const flags = s.record ? flagsOf(s.record) : [];
              const thisOne = s.samples.some((x) => x.id === sampleId);
              return (
                <li key={s.id} className={`brp-stage ${thisOne ? "this" : ""}`}>
                  <div className="brp-head">
                    <span className="brp-n">{s.order}</span>
                    <b>{s.name}</b>
                    <span className="cell-sub">{s.kind_label}</span>
                    <span className={`badge ${TONES[s.status] ?? "muted"}`}>{s.status_label}</span>
                    {thisOne && <span className="tag soft">this sample's stage</span>}
                  </div>
                  {s.record && <Signatures record={s.record} />}
                  {s.records.length > 0 && (
                    <ul className="brp-sigs">
                      {s.records.map((r) => (
                        <li key={r.id} className={r.decision === "PASSED" ? "ok" : "bad"}>
                          <span className="brp-col"><span className={`badge ${r.decision === "PASSED" ? "pass" : "fail"}`}>{r.label}</span></span>
                          <span><Stamp at={r.recorded_at} by={r.recorded_by} />{r.remarks && <q>{r.remarks}</q>}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {s.samples.length > 0 && (
                    <div className="brp-samples cell-sub">
                      Samples: {s.samples.map((x, i) => (
                        <span key={x.id}>{i > 0 && ", "}<Link to={`/samples/${x.id}`}>{x.sample_no}</Link> ({x.status_label.toLowerCase()})</span>
                      ))}
                      {s.hidden_samples > 0 && ` and ${s.hidden_samples} you cannot open`}
                    </div>
                  )}
                  {flags.length > 0 && (
                    <ul className="brp-flags">
                      {flags.map((f, i) => (
                        <li key={i}>
                          <b>{f.label}{f.row ? `, row ${f.row}` : ""}</b>: {f.shown} <span className="cell-sub">(limit {f.limit})</span>
                          {f.reason && <q>{f.reason}</q>}
                        </li>
                      ))}
                    </ul>
                  )}
                  {s.record && (
                    <button type="button" className="link-btn" aria-expanded={open === s.id}
                      onClick={() => setOpen(open === s.id ? null : s.id)}>
                      {open === s.id ? "Hide the record" : "Show every value of this stage"}
                    </button>
                  )}
                  {open === s.id && s.record && (
                    <div className="brp-record">
                      <StageRecord batch={batch} stageId={s.id} record={s.record} onChange={setBatch} />
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </section>
  );
}
