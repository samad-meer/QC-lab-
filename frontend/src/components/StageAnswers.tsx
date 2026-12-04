import { Link } from "react-router-dom";
import { useAuth } from "../auth";
import type { Execution, StepView } from "../types";
import Stamp from "./Stamp";
import StepBadge from "./execution/StepBadge";

/** Who finished a step and when, from its decisions in this attempt. */
function finishedBy(exec: Execution, step: StepView) {
  return [...step.decisions].reverse().find((d) =>
    (d.attempt === exec.attempt || step.kind === "receipt")
    && (d.outcome === "PASSED" || d.outcome === "SUBMITTED" || d.outcome === "COMPLETED"));
}

/**
 * Every stage's answers in one place: the receipt checks, the analyst's and each review stage's
 * questions, side by side, so the lab head reads what the AM / DM and QA answered before signing.
 * Each answer carries who gave it and when; an answer that misses its requirement is marked, and a
 * waived one shows why. The questions themselves are set per stage on the Workflows screen.
 */
export default function StageAnswers({ exec }: { exec: Execution }) {
  const { can } = useAuth();
  const asked = exec.steps.filter((s) => s.checklist.length > 0);
  const answered = asked.reduce((n, s) => n + s.checklist.filter((r) => r.response || r.waiver).length, 0);
  const total = asked.reduce((n, s) => n + s.checklist.length, 0);

  return (
    <section className="card" aria-label="All checklist answers">
      <div className="card-head">
        <h2>All checklist answers</h2>
        <span className="hint">
          {asked.length
            ? `${answered} of ${total} answered across ${asked.length} step${asked.length === 1 ? "" : "s"}, with who and when`
            : "The questions each step answers, side by side"}
        </span>
      </div>
      <div className="card-body">
        {asked.length === 0 ? (
          <p className="jd-note">
            No step of this sample's workflow asks any questions, so there are no answers to read; each result's
            marks are in <a href="#each-result">Each result at each review level</a>.{" "}
            {can("workflow.manage")
              ? <>Questions such as “Raw data matches the worksheet?” are set per review level on the <Link to="/admin/workflows">Workflows screen</Link>, for samples registered afterwards.</>
              : "An administrator sets them per review level on the Workflows screen."}
          </p>
        ) : (
          <div className="sa-grid">
            {asked.map((step) => {
              const done = finishedBy(exec, step);
              return (
                <div key={step.key} className={`sa-stage ${step.is_current ? "now" : ""}`}>
                  <div className="sa-head">
                    <b>{step.name}</b>
                    <StepBadge status={step.status} label={step.status_label} />
                  </div>
                  <div className="sa-who">
                    {done ? <Stamp at={done.at} by={done.by} verb={step.kind === "receipt" ? "Completed by" : step.kind === "testing" ? "Submitted by" : "Signed by"} />
                      : step.holder ? <>Held by <b>{step.holder.name}</b></>
                        : <span className="cell-sub">{step.role_name ? `For the ${step.role_name} role` : "Not started"}</span>}
                  </div>
                  <ul className="sa-list">
                    {step.checklist.map((row) => (
                      <li key={row.item.id} className={row.response ? (row.response.conforms ? "ok" : "bad") : row.waiver ? "waived" : "open"}>
                        <span className="sa-q">{row.item.label}{!row.item.required && <span className="cell-sub"> (optional)</span>}</span>
                        {row.response ? (
                          <span className="sa-a">
                            <span className={`badge ${row.response.conforms ? "pass" : "fail"}`}>{row.response.display}</span>
                            {!row.response.conforms && <span className="cell-sub"> does not meet the requirement</span>}
                            <Stamp at={row.response.answered_at} by={row.response.answered_by} />
                            {row.history.length > 0 && <span className="cell-sub"> · changed {row.history.length}×</span>}
                          </span>
                        ) : row.waiver ? (
                          <span className="sa-a">
                            <span className="badge warn">Waived</span> “{row.waiver.reason}” <Stamp at={row.waiver.at} by={row.waiver.by} />
                          </span>
                        ) : (
                          <span className="sa-a cell-sub">Not answered yet</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
