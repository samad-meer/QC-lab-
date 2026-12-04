import { useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { DonutChart, PieChart, WorkloadBars } from "./Charts";
import type { DonutSlice } from "./Charts";
import { Ageing, DueOutlook, EquipmentHealth, Failures, ResultsByPeriod, TurnaroundSpread } from "./InsightCharts";
import {
  Gauge, Intake, Limits, PerformanceTable, ProductMix, ResultsByProduct, SectionRates, TurnaroundRanking, productColor,
} from "./Scorecard";
import KpiStrip from "./KpiStrip";
import { TimelineChart } from "./reports/LineCharts";
import type { ReportDashboard } from "../types";

/** The stretches of time the dashboard can be asked about. The server knows the same keys. */
export type GlancePeriod = "week" | "lastweek" | "month" | "lastmonth" | "quarter";
export const GLANCE_PERIODS: { key: GlancePeriod; label: string }[] = [
  { key: "week", label: "This week" },
  { key: "lastweek", label: "Last week" },
  { key: "month", label: "This month" },
  { key: "lastmonth", label: "Last month" },
  { key: "quarter", label: "Last 90 days" },
];

/** What each part means keeps its colour on every chart: red is late or failed, amber is near or waiting, green is done. */
const DUE_COLORS: Record<string, string> = { overdue: "var(--fail)", soon: "var(--warn)", later: "var(--chart-1)" };
const CASE_COLORS: Record<string, string> = { OPEN: "var(--chart-2)", PENDING_CLOSURE: "var(--chart-4)", CLOSED: "var(--pass)" };
const BATCH_COLORS: Record<string, string> = {
  RELEASED: "var(--pass)", QUARANTINED: "var(--chart-2)", REJECTED: "var(--fail)", WAITING: "var(--chart-6)",
};
/** The pies' colours. Where a part means something, its colour says so; otherwise it is simply that part's own. */
const POSITION_COLORS = ["var(--chart-2)", "var(--chart-4)", "var(--chart-3)", "var(--chart-5)", "var(--pass)", "var(--fail)", "var(--chart-6)"];
const TYPE_COLORS: Record<string, string> = {
  RAW_MATERIAL: "var(--chart-4)", PACKAGING: "var(--chart-3)", IN_PROCESS: "var(--chart-2)",
  FINISHED_PRODUCT: "var(--chart-1)", STABILITY: "var(--chart-5)", "": "var(--chart-6)",
};
const KIND_COLORS: Record<string, string> = { OOS: "var(--fail)", OOT: "var(--chart-2)", DEVIATION: "var(--chart-4)" };
const STATE_COLORS: Record<string, string> = {
  ok: "var(--pass)", soon: "var(--chart-2)", late: "var(--fail)", out: "var(--chart-6)", held: "var(--chart-6)",
};
/** Parts with no meaning of their own, such as sections, take these in turn. */
const SERIES = ["var(--chart-1)", "var(--chart-3)", "var(--chart-2)", "var(--chart-4)", "var(--chart-5)", "var(--chart-6)"];

const sum = (rows: { value: number }[]) => rows.reduce((n, r) => n + r.value, 0);

type Size = "third" | "two" | "half" | "full";

function Card({ title, hint, size = "third", band = false, children }: {
  title: string;
  hint?: string;
  size?: Size;
  /** The heading as a coloured band across the top of the card. */
  band?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={`glance-card ${size}${band ? " band" : ""}`} aria-label={title}>
      <div className="glance-head">
        <h3>{title}</h3>
        {hint && <small>{hint}</small>}
      </div>
      {children}
    </section>
  );
}

type TabKey = "scorecard" | "pies" | "trends" | "workload" | "quality" | "equipment";

function readTab(): TabKey {
  try {
    const saved = window.sessionStorage.getItem("qclab-glance-tab");
    if (saved === "pies" || saved === "trends" || saved === "workload" || saved === "quality" || saved === "equipment") return saved;
  } catch { /* blocked storage: the first tab is fine */ }
  return "scorecard";
}

/**
 * The lab in pictures. The headline figures stay on top, each beside the period before and with a trend
 * of its own; below them, what the person is asking about: how the period went, what is waiting, what
 * failed, whether the equipment is in date. Each figure opens the records it counts, and a chart with
 * nothing to show to this person is left out rather than drawn empty.
 */
export default function LabGlance({ data, period, busy = false, refreshing = false, note, onPeriod }: {
  data: ReportDashboard;
  /** Where the period is chosen here. A page with a date filter of its own leaves both out. */
  period?: GlancePeriod;
  /** The period was just changed and the new figures are on the way: the old ones stay, dimmed. */
  busy?: boolean;
  /** Last visit's figures are on screen and the fresh ones are on the way. */
  refreshing?: boolean;
  /** Said above the figures, such as why they cover a wider stretch than was asked for. */
  note?: string;
  onPeriod?: (next: GlancePeriod) => void;
}) {
  const c = data.charts;
  const ins = data.insights;
  const [chosen, setChosen] = useState<TabKey>(readTab);
  const passed = c.results.passed;
  const failed = c.results.failed;
  const rate = passed + failed > 0 ? Math.round((passed / (passed + failed)) * 100) : null;
  const sections = c.sections.filter((s) => s.value > 0);
  const batches = c.batches ?? [];
  const hasEquipment = Boolean(ins.equipment);

  const due: DonutSlice[] = c.due.map((d) => ({ label: d.label, value: d.value, color: DUE_COLORS[d.key] ?? SERIES[0], to: d.to }));
  const cases: DonutSlice[] = c.investigations.map((d) => ({ label: d.label, value: d.value, color: CASE_COLORS[d.key] ?? SERIES[0], to: d.to }));
  const decisions: DonutSlice[] = batches.map((d) => ({ label: d.label, value: d.value, color: BATCH_COLORS[d.key] ?? SERIES[0] }));
  const bySection: DonutSlice[] = sections.map((s, i) => ({ label: s.label, value: s.value, color: SERIES[i % SERIES.length], to: s.to }));

  // What needs someone's attention, shown on the tab that holds it.
  const equipmentLate = Object.values(ins.equipment ?? {}).reduce(
    (n, g) => n + (g?.rows.find((r) => r.key === "late")?.value ?? 0), 0);
  const openCases = c.investigations.filter((d) => d.key !== "CLOSED").reduce((n, d) => n + d.value, 0);
  const tabs: { key: TabKey; label: string; attention: number; what: string }[] = [
    { key: "scorecard", label: "Scorecard", attention: 0, what: "" },
    { key: "pies", label: "Pie charts", attention: 0, what: "" },
    // Trends, Workload and Equipment come only to whom the administrator gives them: the server sends no figures otherwise.
    ...(c.flow ? [{ key: "trends" as TabKey, label: "Trends", attention: 0, what: "" }] : []),
    ...(ins.outlook ? [{ key: "workload" as TabKey, label: "Workload", attention: ins.outlook.overdue.value, what: "samples are overdue" }] : []),
    { key: "quality", label: "Quality", attention: openCases, what: "investigations are open" },
    ...(hasEquipment ? [{ key: "equipment" as TabKey, label: "Equipment", attention: equipmentLate, what: "are past their date" }] : []),
  ];
  const tab = tabs.some((t) => t.key === chosen) ? chosen : "scorecard";

  // The pies, in the order a person reads the lab: where the samples are, how their results came out,
  // what came in, what went wrong, what was decided, and whether the equipment is fit to use.
  const stretch = data.label.toLowerCase();
  const card = ins.scorecard;
  const pies: { title: string; hint: string; slices: DonutSlice[]; empty: string }[] = [
    {
      title: "Where samples stand", hint: "every sample you can see, right now", empty: "No samples yet.",
      slices: c.status.map((s, i) => ({ label: s.label, value: s.value, color: POSITION_COLORS[i] ?? SERIES[0], to: s.to })),
    },
    {
      title: "Test results", hint: `entered ${stretch}`, empty: "No results were entered in this period.",
      slices: [
        { label: "Passed", value: passed, color: "var(--pass)", to: c.results.to_passed },
        { label: "Failed", value: failed, color: "var(--fail)", to: c.results.to_failed },
        ...(c.results.reported ? [{ label: "Reported, no limit", value: c.results.reported, color: "var(--chart-6)", to: c.results.to_reported }] : []),
      ],
    },
    {
      title: "Samples by kind of material", hint: `received ${stretch}`, empty: "Nothing was received in this period.",
      slices: (c.sample_types ?? []).map((s) => ({ label: s.label, value: s.value, color: TYPE_COLORS[s.key] ?? SERIES[0], to: s.to })),
    },
    {
      title: "Samples by product", hint: `received ${stretch}`, empty: "Nothing was received in this period.",
      slices: card.products.filter((r) => r.received > 0).sort((a, b) => b.received - a.received)
        .map((r) => ({ label: r.label, value: r.received, color: productColor(r.id), to: r.to_received })),
    },
    {
      title: "Investigations by kind", hint: `opened ${stretch}`, empty: "None were opened in this period.",
      slices: (c.investigation_kinds ?? []).map((k) => ({ label: k.label, value: k.value, color: KIND_COLORS[k.key] ?? SERIES[0], to: k.to })),
    },
    {
      title: "Where investigations stand", hint: "open now, and closed in the period", empty: "No investigations or deviations.",
      slices: cases,
    },
    ...(batches.length ? [{
      title: "Batch decisions", hint: `batches registered ${stretch}`, empty: "No batches were registered in this period.",
      slices: decisions,
    }] : []),
    {
      title: "Failed results by test", hint: `the tests that failed most, ${stretch}`, empty: "No results failed in this period.",
      slices: ins.failures.tests.map((r, i) => ({ label: r.label, value: r.failed, color: SERIES[i % SERIES.length], to: r.to })),
    },
    ...(ins.equipment?.instruments ? [{
      title: "Instruments", hint: "by when their calibration runs out, right now", empty: "No instruments are recorded.",
      slices: ins.equipment.instruments.rows.map((r) => ({ label: r.label, value: r.value, color: STATE_COLORS[r.key] ?? SERIES[0] })),
    }] : []),
  ];

  const choose = (next: TabKey) => {
    setChosen(next);
    try { window.sessionStorage.setItem("qclab-glance-tab", next); } catch { /* not remembered, still shown */ }
  };
  const keys = (e: KeyboardEvent) => {
    const at = tabs.findIndex((t) => t.key === tab);
    const to = e.key === "ArrowRight" ? at + 1 : e.key === "ArrowLeft" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length].key;
    choose(next);
    window.requestAnimationFrame(() => document.getElementById(`glance-tab-${next}`)?.focus());
  };

  return (
    <section className="card" aria-label="Lab at a glance">
      <div className="card-head">
        <h2>Lab at a glance</h2>
        {(refreshing || busy) && (
          <span className="glance-refresh" role="status"><i className="spin" aria-hidden="true" />Updating…</span>
        )}
        <span className="hint">{data.label} · {data.scope}{ins.compare ? ` · changes are against ${ins.compare}` : ""}</span>
        <div className="spacer" />
        {onPeriod && period && (
          <label className="glance-period">
            <span className="sr-only">Period</span>
            <select value={period} onChange={(e) => onPeriod(e.target.value as GlancePeriod)}>
              {GLANCE_PERIODS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
            </select>
          </label>
        )}
      </div>
      <div className="card-body glance-body">
        {note && <p className="glance-note" role="status">{note}</p>}
        <div className={`glance-stack${busy ? " busy" : ""}`} aria-busy={busy}>
          <KpiStrip tiles={ins.tiles} compare={ins.compare} />

          <div className="glance-tabs" role="tablist" aria-label="Views of the lab" onKeyDown={keys}>
            {tabs.map((t) => (
              <button key={t.key} id={`glance-tab-${t.key}`} type="button" role="tab" aria-selected={tab === t.key}
                aria-controls={`glance-panel-${t.key}`} tabIndex={tab === t.key ? 0 : -1} onClick={() => choose(t.key)}>
                {t.label}
                {t.attention > 0 && (
                  <span className="glance-badge">{t.attention}<span className="sr-only"> {t.what}</span></span>
                )}
              </button>
            ))}
          </div>

          <div className="glance" role="tabpanel" id={`glance-panel-${tab}`} aria-labelledby={`glance-tab-${tab}`}>
            {tab === "scorecard" && (
              <>
                <Card size="two" title="Performance" hint={`${data.label.toLowerCase()}: a light and a trend on every row`}>
                  <PerformanceTable card={card} />
                </Card>
                <Card title="Failure rate by section" hint={`${data.label.toLowerCase()}: results that failed`}>
                  <SectionRates rows={card.sections} />
                </Card>
                <Card title="How the period went" hint="the dial moves with the figure; green begins at the tick">
                  <div className="dials">{card.gauges.map((g) => <Gauge key={g.key} gauge={g} />)}</div>
                </Card>
                <Card title="Slowest to release" hint={`average days from receipt to release, ${data.label.toLowerCase()}`}>
                  <TurnaroundRanking rows={card.products} />
                </Card>
                <Card band title="Limits the lab stays within" hint="the share inside each limit, right now">
                  <Limits rows={card.limits} />
                </Card>
                <Card title="Samples received by product" hint={`${data.label.toLowerCase()}: a slice opens its samples`}>
                  <ProductMix rows={card.products} />
                </Card>
                <Card title="Results by product" hint="passed and failed, with the share that passed">
                  <ResultsByProduct rows={card.products} />
                </Card>
                {c.flow && (
                  <Card title={`Samples received per ${c.flow.unit}`} hint={data.label.toLowerCase()}>
                    <Intake flow={c.flow} />
                  </Card>
                )}
              </>
            )}

            {tab === "pies" && pies.map((pie, i) => (
              <Card key={pie.title} title={`${i + 1}. ${pie.title}`} hint={pie.hint}>
                <PieChart name={pie.title} slices={pie.slices} emptyText={pie.empty} />
              </Card>
            ))}

            {tab === "trends" && c.flow && c.outcomes && (
              <>
                <Card size="half" title="Samples received and completed" hint={`per ${c.flow.unit}`}>
                  <TimelineChart data={c.flow} emptyText="No samples were received or completed in this period." />
                </Card>
                <Card size="half" title="Results entered" hint="passed and failed, per period">
                  <ResultsByPeriod data={c.outcomes} />
                </Card>
                <Card title="Samples still in the lab" hint="by due date, right now">
                  <DonutChart name="Samples still in the lab, by due date" slices={due} centerLabel="in the lab"
                    emptyText="No samples are waiting in the lab." />
                </Card>
                <Card title="Test results" hint={`entered ${data.label.toLowerCase()}`}>
                  <DonutChart
                    name="Test results entered"
                    slices={[
                      { label: "Passed", value: passed, color: "var(--pass)", to: c.results.to_passed },
                      { label: "Failed", value: failed, color: "var(--fail)", to: c.results.to_failed },
                    ]}
                    centerValue={rate === null ? "–" : `${rate}%`}
                    centerLabel="passed"
                    emptyText="No results were entered in this period."
                  />
                </Card>
                {sections.length > 1 && (
                  <Card title="Samples received by section" hint={data.label.toLowerCase()}>
                    <DonutChart name="Samples received, by section" slices={bySection} centerLabel="received" />
                  </Card>
                )}
              </>
            )}

            {tab === "workload" && ins.outlook && ins.ageing && ins.turnaround && (
              <>
                <Card size="full" title="Due over the next two weeks" hint="open samples, by the day they are due: click a day to open them">
                  <DueOutlook outlook={ins.outlook} />
                </Card>
                <Card size="half" title="How long samples have waited" hint="open samples, by where they are and for how long">
                  <Ageing data={ins.ageing} />
                </Card>
                <Card size="half" title="Release time" hint={`samples released ${data.label.toLowerCase()}`}>
                  <TurnaroundSpread data={ins.turnaround} />
                </Card>
                {c.analysts && c.analysts.length > 0 && (
                  <Card size="full" title="Open work by analyst" hint="samples each holds, with the part already late: for planning, not for ranking people">
                    <WorkloadBars rows={c.analysts} />
                  </Card>
                )}
              </>
            )}

            {tab === "quality" && (
              <>
                <Card size="half" title="Failures by test" hint={`failed results ${data.label.toLowerCase()}, against all entered`}>
                  <Failures rows={ins.failures.tests} empty="No results failed in this period." />
                </Card>
                <Card size="half" title="Failures by product" hint={`failed results ${data.label.toLowerCase()}, against all entered`}>
                  <Failures rows={ins.failures.products} empty="No results failed in this period." />
                </Card>
                <Card size="half" title="Investigations and deviations" hint="where they stand now">
                  <DonutChart name="Investigations and deviations" slices={cases} centerLabel="cases" emptyText="No investigations or deviations." />
                </Card>
                {sum(decisions) > 0 && (
                  <Card size="half" title="Batches registered" hint={`${data.label.toLowerCase()}, by the quality unit's decision`}>
                    <DonutChart name="Batches registered, by decision" slices={decisions} centerLabel="batches" />
                  </Card>
                )}
              </>
            )}

            {tab === "equipment" && ins.equipment && (
              <>
                {ins.equipment.instruments && (
                  <Card size="half" title="Instruments" hint="by when their calibration runs out, right now">
                    <EquipmentHealth group={ins.equipment.instruments} />
                  </Card>
                )}
                {ins.equipment.materials && (
                  <Card size="half" title="Standards and reagents" hint="by expiry date, right now">
                    <EquipmentHealth group={ins.equipment.materials} />
                  </Card>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

/** What shows while the figures are on their way: the shape of the glance, so nothing jumps when they come. */
export function GlanceSkeleton() {
  return (
    <section className="card glance-loading" aria-label="Lab at a glance" aria-busy="true">
      <div className="card-head">
        <h2>Lab at a glance</h2>
        <span className="glance-refresh" role="status"><i className="spin" aria-hidden="true" />Loading the lab&apos;s figures…</span>
      </div>
      <div className="card-body glance-body">
        <div className="kpi-strip">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="kpi kpi-sk" aria-hidden="true">
              <span className="sk sk-dot" />
              <span className="sk sk-line" />
              <span className="sk sk-big" />
              <span className="sk sk-line" />
            </div>
          ))}
        </div>
        <div className="glance">
          {Array.from({ length: 3 }, (_, i) => (
            <div key={i} className="glance-card third" aria-hidden="true">
              <span className="sk sk-line" />
              <span className="sk sk-chart" />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
