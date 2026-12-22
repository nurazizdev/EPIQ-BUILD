/* global process, console */
// Summarise a validation evidence run from .epiq/runs/*.json (per-reference verdicts, phase timings).
// usage: node docs/evidence/run-stats.mjs .epiq/runs <startedAtCutoffISO> [packageVersion]
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [dir, cutoff, version = "eb746680009e"] = process.argv.slice(2);
const runs = [];
for (const f of readdirSync(dir)) {
  if (!f.endsWith(".json")) continue;
  let r;
  try {
    r = JSON.parse(readFileSync(join(dir, f), "utf8"));
  } catch {
    continue;
  }
  const rep = r.report;
  if (!rep?.timings?.startedAt || rep.timings.startedAt < cutoff) continue;
  if (rep.problem?.version !== version) continue;
  if (!r.label || /^(calibrate|judge)(#\d+)?$/.test(r.label)) continue; // validate runs only (skips calibrate and plain judge)
  runs.push({ file: f, label: r.label, rep });
}
runs.sort((a, b) => a.rep.timings.startedAt.localeCompare(b.rep.timings.startedAt));

const q = (xs, p) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
};
const fmt = (ms) => (Number.isFinite(ms) ? (ms / 1000).toFixed(1) : "-");
const gate = (rep, g) => rep.gates.find((x) => x.gate === g)?.durationMs;
const check = (rep, id) => rep.checks.find((c) => c.id === id);

const byRef = new Map();
for (const r of runs) {
  const ref = r.label.replace(/#\d+$/, "");
  if (!byRef.has(ref)) byRef.set(ref, []);
  byRef.get(ref).push(r);
}

console.log(`runs: ${runs.length} (package ${version}, startedAt >= ${cutoff})`);
console.log(`first ${runs[0]?.rep.timings.startedAt}  last ${runs.at(-1)?.rep.timings.finishedAt}`);
console.log("");
console.log("reference".padEnd(32), "n", "verdicts".padEnd(44), "total min/med/max s");
for (const [ref, rs] of [...byRef].sort()) {
  const hist = {};
  for (const r of rs) hist[r.rep.verdict] = (hist[r.rep.verdict] ?? 0) + 1;
  const tot = rs.map((r) => r.rep.timings.totalMs);
  console.log(
    ref.padEnd(32),
    String(rs.length).padEnd(2),
    JSON.stringify(hist).padEnd(44),
    `${fmt(q(tot, 0))} / ${fmt(q(tot, 0.5))} / ${fmt(q(tot, 1))}`,
  );
}

const ok = runs.filter((r) => r.rep.verdict !== "JUDGE_ERROR");
const groups = {
  correct: ok.filter((r) => r.label.startsWith("correct/")),
  flawed: ok.filter((r) => r.label.startsWith("flawed/")),
};
const parts = {
  build: (rep) => gate(rep, "build"),
  boot: (rep) => gate(rep, "boot"),
  contract: (rep) => check(rep, "C.contract.openapi")?.durationMs,
  load: (rep) => check(rep, "P.load.mixed")?.durationMs,
  "after boot": (rep) =>
    rep.timings.totalMs - (gate(rep, "intake") ?? 0) - (gate(rep, "build") ?? 0) - (gate(rep, "boot") ?? 0),
  total: (rep) => rep.timings.totalMs,
};
for (const [name, rs] of Object.entries(groups)) {
  console.log(`\n${name} (${rs.length} runs, JUDGE_ERROR excluded)`);
  console.log("part".padEnd(12), "p50".padStart(7), "p95".padStart(7), "max".padStart(7), "min".padStart(7));
  for (const [p, f] of Object.entries(parts)) {
    const xs = rs.map((r) => f(r.rep)).filter((x) => Number.isFinite(x));
    console.log(
      p.padEnd(12),
      fmt(q(xs, 0.5)).padStart(7),
      fmt(q(xs, 0.95)).padStart(7),
      fmt(q(xs, 1)).padStart(7),
      fmt(q(xs, 0)).padStart(7),
    );
  }
}

// Load-test and contract metrics for the correct references.
for (const ref of ["correct/ts", "correct/python"]) {
  const rs = (byRef.get(ref) ?? []).filter((r) => r.rep.verdict !== "JUDGE_ERROR");
  const p95 = rs.map((r) => check(r.rep, "P.load.mixed")?.metrics?.p95Ms).filter(Number.isFinite);
  const tc = rs.map((r) => check(r.rep, "C.contract.openapi")?.metrics?.testCases).filter(Number.isFinite);
  const score = rs.map((r) => r.rep.score?.total).filter(Number.isFinite);
  console.log(
    `\n${ref}: load p95 ms [${p95.join(", ")}]; contract test cases [${tc.join(", ")}]; score [${[...new Set(score)].join(", ")}]`,
  );
}

const errs = runs.filter((r) => r.rep.verdict === "JUDGE_ERROR");
if (errs.length) {
  console.log("\nJUDGE_ERROR runs:");
  for (const r of errs)
    console.log(
      `  ${r.label} ${r.rep.timings.startedAt} -> ${r.rep.timings.finishedAt} (${fmt(r.rep.timings.totalMs)} s) ${r.file}`,
    );
}
