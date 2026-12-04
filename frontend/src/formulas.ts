/**
 * Calculated check points, read and worked out on the screen as they are on the server
 * (backend/batches/formulas.py): to check a formula while it is typed, and to show what a
 * value will work out at before it is saved. The server works every value out again and
 * keeps its own; this is only the preview.
 *
 *   gross - tare        SUM(net)        AVG(w1:w20)        ROUND(after / before * 100, 2)
 */
import type { CheckpointKind } from "./types";

export type Node =
  | ["num", number]
  | ["name", string]
  | ["neg", Node]
  | ["bin", string, Node, Node]
  | ["call", string, Node[]];

const AGGREGATES = new Set(["SUM", "AVG", "AVERAGE", "MEAN", "MIN", "MAX", "COUNT"]);
const FUNCTIONS = new Set([...AGGREGATES, "ROUND", "ABS"]);
const CODE = /^[A-Za-z][A-Za-z0-9_]{0,29}$/;
const MAX_RANGE = 100;
const TOO_BIG = 1e12;

export class FormulaError extends Error {}

/** A short name, checked as the server checks it; returns the reason it is refused, or "". */
export function codeProblem(code: string): string {
  const c = code.trim();
  if (!c) return "";
  if (!CODE.test(c)) return "A short name starts with a letter and uses only letters, digits and _, such as gross or w1.";
  if (FUNCTIONS.has(c.toUpperCase())) return `${c} is the name of a function; choose another.`;
  return "";
}

/** A short name made from a check point's name: “Gross weight” → gross_weight. */
export function suggestCode(label: string): string {
  const words = label.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  let code = words.join("_").slice(0, 30).replace(/_+$/, "");
  if (!code || !/^[a-z]/.test(code)) code = `v_${code}`.slice(0, 30);
  return FUNCTIONS.has(code.toUpperCase()) ? `${code}_1` : code;
}

type Token = { kind: "num" | "name" | "op"; value: string };

function tokens(text: string): Token[] {
  const out: Token[] = [];
  const re = /\s*(?:(\d+(?:\.\d+)?|\.\d+)|([A-Za-z_][A-Za-z0-9_]*)|([-+*/(),:×÷]))/y;
  const src = text.trimEnd();
  let at = 0;
  while (at < src.length) {
    re.lastIndex = at;
    const m = re.exec(src);
    if (!m || re.lastIndex === at) {
      throw new FormulaError(`“${src.slice(at, at + 10).trim()}” is not something a formula can use.`);
    }
    if (m[1] !== undefined) out.push({ kind: "num", value: m[1] });
    else if (m[2] !== undefined) out.push({ kind: "name", value: m[2] });
    else out.push({ kind: "op", value: m[3] === "×" ? "*" : m[3] === "÷" ? "/" : m[3] });
    at = re.lastIndex;
  }
  return out;
}

function expandRange(first: string, last: string): string[] {
  const a = /^([A-Za-z_][A-Za-z_]*?)(\d+)$/.exec(first);
  const b = /^([A-Za-z_][A-Za-z_]*?)(\d+)$/.exec(last);
  if (!a || !b || a[1].toLowerCase() !== b[1].toLowerCase()) {
    throw new FormulaError(`${first}:${last} must run between two numbered names, such as w1:w20.`);
  }
  const lo = Number(a[2]);
  const hi = Number(b[2]);
  if (hi < lo || hi - lo + 1 > MAX_RANGE) {
    throw new FormulaError(`${first}:${last} must count up, and cover at most ${MAX_RANGE} names.`);
  }
  return Array.from({ length: hi - lo + 1 }, (_, i) => `${a[1]}${lo + i}`);
}

class Parser {
  at = 0;
  constructor(private toks: Token[]) {}

  peek(): Token | null { return this.toks[this.at] ?? null; }

  take(value?: string): Token {
    const t = this.peek();
    if (!t || (value !== undefined && t.value !== value)) {
      const wanted = value ? `“${value}”` : "more";
      throw new FormulaError(!t ? `The formula ends early: ${wanted} was expected.`
        : `“${t.value}” is in the wrong place: ${wanted} was expected.`);
    }
    this.at += 1;
    return t;
  }

  expression(): Node {
    let node = this.term();
    while (this.peek()?.value === "+" || this.peek()?.value === "-") {
      const op = this.take().value;
      node = ["bin", op, node, this.term()];
    }
    return node;
  }

  term(): Node {
    let node = this.factor();
    while (this.peek()?.kind === "op" && (this.peek()?.value === "*" || this.peek()?.value === "/")) {
      const op = this.take().value;
      node = ["bin", op, node, this.factor()];
    }
    return node;
  }

  factor(): Node {
    const t = this.peek();
    if (!t) throw new FormulaError("The formula ends early.");
    if (t.kind === "op" && t.value === "-") { this.take(); return ["neg", this.factor()]; }
    if (t.kind === "op" && t.value === "+") { this.take(); return this.factor(); }
    if (t.kind === "op" && t.value === "(") {
      this.take();
      const node = this.expression();
      this.take(")");
      return node;
    }
    if (t.kind === "num") { this.take(); return ["num", Number(t.value)]; }
    if (t.kind === "name") {
      this.take();
      if (this.peek()?.value === "(") {
        const fn = t.value.toUpperCase();
        if (!FUNCTIONS.has(fn)) {
          throw new FormulaError(`${t.value} is not a function a formula can use. Use SUM, AVG, MIN, MAX, COUNT, ROUND or ABS.`);
        }
        this.take("(");
        const args = this.args();
        this.take(")");
        return ["call", fn, args];
      }
      return ["name", t.value.toLowerCase()];
    }
    throw new FormulaError(`“${t.value}” is in the wrong place.`);
  }

  args(): Node[] {
    const out: Node[] = [];
    for (;;) {
      const t = this.peek();
      const next = this.toks[this.at + 1];
      if (t?.kind === "name" && next?.value === ":") {
        this.take();
        this.take(":");
        const last = this.take().value;
        out.push(...expandRange(t.value, last).map((n): Node => ["name", n.toLowerCase()]));
      } else {
        out.push(this.expression());
      }
      if (this.peek()?.value !== ",") return out;
      this.take(",");
    }
  }
}

function checkCalls(node: Node): void {
  if (node[0] === "call") {
    const [, fn, args] = node;
    if (!args.length) throw new FormulaError(`${fn} needs something to work on.`);
    if (fn === "ROUND" && args.length > 2) throw new FormulaError("ROUND takes a value and, if wanted, the number of decimals: ROUND(x, 2).");
    if (fn === "ABS" && args.length !== 1) throw new FormulaError("ABS takes one value.");
    args.forEach(checkCalls);
  } else if (node[0] === "bin") {
    checkCalls(node[2]);
    checkCalls(node[3]);
  } else if (node[0] === "neg") {
    checkCalls(node[1]);
  }
}

/** The formula as a tree; throws FormulaError, in words, when it cannot be read. */
export function parse(text: string): Node {
  const src = (text ?? "").trim();
  if (!src) throw new FormulaError("Write the formula, such as gross - tare.");
  if (src.length > 500) throw new FormulaError("Keep a formula to 500 characters.");
  const p = new Parser(tokens(src));
  const node = p.expression();
  const left = p.peek();
  if (left) throw new FormulaError(`“${left.value}” is in the wrong place.`);
  checkCalls(node);
  return node;
}

/** Every name a formula reads, with whether it stands directly inside SUM, AVG, MIN, MAX or COUNT. */
export function names(node: Node): [string, boolean][] {
  const out: [string, boolean][] = [];
  const walk = (n: Node, direct = false) => {
    if (n[0] === "name") out.push([n[1], direct]);
    else if (n[0] === "neg") walk(n[1]);
    else if (n[0] === "bin") { walk(n[2]); walk(n[3]); }
    else if (n[0] === "call") n[2].forEach((a) => walk(a, AGGREGATES.has(n[1])));
  };
  walk(node);
  return out;
}

function roundHalfUp(x: number, places: number): number {
  const f = 10 ** places;
  return (Math.sign(x) * Math.round(Math.abs(x) * f + 1e-9)) / f;
}

/** The formula worked out, or null when it cannot be yet (a value missing, a division by zero). */
export function evaluate(
  node: Node,
  scalar: (name: string) => number | null,
  column: (name: string) => (number | null)[] | null,
): number | null {
  const ev = (n: Node): number | null => {
    switch (n[0]) {
      case "num": return n[1];
      case "name": return scalar(n[1]);
      case "neg": { const v = ev(n[1]); return v === null ? null : -v; }
      case "bin": {
        const a = ev(n[2]);
        const b = ev(n[3]);
        if (a === null || b === null) return null;
        if (n[1] === "+") return a + b;
        if (n[1] === "-") return a - b;
        if (n[1] === "*") return a * b;
        return b === 0 ? null : a / b;
      }
      case "call": {
        const [, fn, args] = n;
        if (AGGREGATES.has(fn)) {
          const values: number[] = [];
          for (const a of args) {
            const listed = a[0] === "name" ? column(a[1]) : null;
            if (listed) { values.push(...listed.filter((v): v is number => v !== null)); continue; }
            const v = ev(a);
            if (v === null) return null;
            values.push(v);
          }
          if (fn === "COUNT") return values.length;
          if (!values.length) return null;
          const sum = values.reduce((s, v) => s + v, 0);
          if (fn === "SUM") return sum;
          if (fn === "MIN") return Math.min(...values);
          if (fn === "MAX") return Math.max(...values);
          return sum / values.length;
        }
        const v = ev(args[0]);
        if (v === null) return null;
        if (fn === "ABS") return Math.abs(v);
        let places = 0;
        if (args.length === 2) {
          const p = ev(args[1]);
          if (p === null) return null;
          places = Math.max(0, Math.min(Math.trunc(p), 6));
        }
        return roundHalfUp(v, places);
      }
    }
  };
  const out = ev(node);
  return out === null || !Number.isFinite(out) ? null : out;
}

/** What working out a stage needs to know of a step and its check points. */
export interface CalcStep {
  id: number;
  repeats: boolean;
  checkpoints: { id: number; kind: CheckpointKind; code: string; formula: string; decimals: number }[];
}

/** The key of a value: its check point and, on a table, its row. */
export const valueKey = (cpId: number, row: number | null) => `${cpId}:${row ?? ""}`;

/**
 * Every calculated value of a stage worked out from `values` (valueKey → number) and the rows
 * each table has, as the server does it: rounded to each one's decimals, a value used by
 * another worked out first. Returns the values with the calculated ones in them.
 */
export function workOut(steps: CalcStep[], values: Map<string, number>, rowsOf: Map<number, number[]>): Map<string, number> {
  const out = new Map(values);
  const byCode = new Map<string, { cp: CalcStep["checkpoints"][number]; step: CalcStep }>();
  const calcs: { cp: CalcStep["checkpoints"][number]; step: CalcStep; tree: Node | null }[] = [];
  for (const step of steps) {
    for (const cp of step.checkpoints) {
      if (cp.code) byCode.set(cp.code.toLowerCase(), { cp, step });
      if (cp.kind === "CALCULATED") {
        let tree: Node | null = null;
        try { tree = parse(cp.formula); } catch { tree = null; }
        calcs.push({ cp, step, tree });
      }
    }
  }
  if (!calcs.length) return out;
  const reader = (own: CalcStep | null, row: number | null) => ({
    scalar: (name: string) => {
      const hit = byCode.get(name);
      if (!hit) return null;
      if (hit.step.repeats) return own && hit.step.id === own.id ? out.get(valueKey(hit.cp.id, row)) ?? null : null;
      return out.get(valueKey(hit.cp.id, null)) ?? null;
    },
    column: (name: string) => {
      const hit = byCode.get(name);
      if (!hit || !hit.step.repeats || (own && hit.step.id === own.id)) return null;
      return [...(rowsOf.get(hit.step.id) ?? [])].sort((a, b) => a - b).map((n) => out.get(valueKey(hit.cp.id, n)) ?? null);
    },
  });
  for (let pass = 0; pass <= calcs.length; pass++) {
    let moved = false;
    for (const { cp, step, tree } of calcs) {
      if (!tree) continue;
      const rows = step.repeats ? [...(rowsOf.get(step.id) ?? [])] : [null];
      for (const n of rows) {
        const { scalar, column } = reader(step.repeats ? step : null, n);
        let v = evaluate(tree, scalar, column);
        if (v !== null) {
          v = roundHalfUp(v, Math.max(0, Math.min(cp.decimals, 6)));
          if (Math.abs(v) >= TOO_BIG) v = null;
        }
        const key = valueKey(cp.id, n);
        const before = out.has(key) ? out.get(key)! : null;
        if (before !== v) {
          if (v === null) out.delete(key);
          else out.set(key, v);
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
  return out;
}

/** What the editor knows of a step while it is being set up. */
export interface DraftCalcStep {
  title: string;
  repeats: boolean;
  checkpoints: { key: number; label: string; kind: CheckpointKind; code: string; formula: string }[];
}

const NUMBERS: CheckpointKind[] = ["NUMBER", "PERCENT", "CALCULATED"];

/**
 * What is wrong with each check point's short name or formula, by its key, as the server
 * would say it on saving: a name that is not one of the stage's numbers, a table's column
 * read from elsewhere without SUM or AVG, values worked out from each other in a circle.
 */
export function formulaProblems(steps: DraftCalcStep[]): Map<number, string> {
  const problems = new Map<number, string>();
  const owners = new Map<string, { step: number; cp: DraftCalcStep["checkpoints"][number] }>();
  steps.forEach((st, i) => st.checkpoints.forEach((cp) => {
    const code = cp.code.trim();
    if (!code) return;
    const bad = codeProblem(code);
    if (bad) { problems.set(cp.key, bad); return; }
    const key = code.toLowerCase();
    if (owners.has(key)) problems.set(cp.key, `Another check point already has the short name ${code}.`);
    else owners.set(key, { step: i, cp });
  }));
  const uses = new Map<string, string[]>();
  steps.forEach((st, i) => st.checkpoints.forEach((cp) => {
    if (cp.kind !== "CALCULATED") return;
    let tree: Node;
    try {
      tree = parse(cp.formula);
    } catch (e) {
      problems.set(cp.key, e instanceof Error ? e.message : "The formula cannot be read.");
      return;
    }
    const used: string[] = [];
    for (const [name, inAggregate] of names(tree)) {
      const owner = owners.get(name);
      if (!owner) { problems.set(cp.key, `No check point of this stage has the short name ${name}.`); return; }
      if (!NUMBERS.includes(owner.cp.kind)) {
        problems.set(cp.key, `${name} (“${owner.cp.label || "unnamed"}”) is not a number.`);
        return;
      }
      if (steps[owner.step].repeats && owner.step !== i && !inAggregate) {
        problems.set(cp.key, `${name} is a column of the table “${steps[owner.step].title || `step ${owner.step + 1}`}”: read it through SUM, AVG, MIN, MAX or COUNT, such as SUM(${name}).`);
        return;
      }
      used.push(name);
    }
    if (cp.code.trim()) uses.set(cp.code.trim().toLowerCase(), used);
  }));
  // Worked out from itself, however far round.
  const state = new Map<string, number>();
  const visit = (code: string, path: string[]): string | null => {
    if (state.get(code) === 2) return null;
    if (state.get(code) === 1) return [...path.slice(path.indexOf(code)), code].join(" → ");
    state.set(code, 1);
    for (const next of uses.get(code) ?? []) {
      if (!uses.has(next)) continue;
      const loop = visit(next, [...path, code]);
      if (loop) return loop;
    }
    state.set(code, 2);
    return null;
  };
  for (const code of uses.keys()) {
    const loop = visit(code, []);
    if (loop) {
      const first = owners.get(code);
      if (first) problems.set(first.cp.key, `These formulas use each other in a circle: ${loop}.`);
      break;
    }
  }
  return problems;
}
