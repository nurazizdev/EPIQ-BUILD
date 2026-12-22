// Builds src/data/reports.json, the report viewer's data, from real judge runs in .epiq/runs/.
//
//   pnpm --filter @epiq/web export-reports
//
// .epiq/ is gitignored, so the site cannot read runs directly; the curated output is committed instead.
// The output is a whitelist (src/lib/types.ts), not a copy: provenance, timings internals, check steps
// and host details are dropped, strings are scrubbed, and evidence is kept only for failing checks so the
// public site does not publish a problem's whole hidden exploit suite.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import type { Evidence, HttpExchange, Stage, ViewCheck, ViewReport } from "../src/lib/types.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const RUNS = join(ROOT, ".epiq/runs");
const OUT = resolve(import.meta.dirname, "../src/data/reports.json");

interface Pick {
  slug: string;
  problemDir: string;
  problemTitle: string;
  version: string;
  label: string;
  name: string;
}

// One report per verdict type, from the final full validation of the hardened judge (2026-12-21 UTC).
const PICKS: Pick[] = [
  ["accepted-typescript", "correct/ts", "Reference solution in TypeScript"],
  ["idor", "flawed/idor", "Missing ownership check on wallets"],
  ["race-condition", "flawed/race", "Race condition on transfers"],
  ["float-money", "flawed/float-money", "Money stored as floating point"],
  ["crash-on-odd-input", "flawed/nul-in-strings", "Crashes on unusual input"],
  ["slow-under-load", "flawed/sync-password-hashing", "Blocking password hashing"],
].map(([slug, label, name]) => ({
  slug: slug!,
  label: label!,
  name: name!,
  problemDir: "problems/team-wallet",
  problemTitle: "Team Wallet",
  version: "633621cb8ad2",
}));
PICKS.push({
  slug: "sandbox-attack",
  label: "correct/hostile",
  name: "A hostile app attacking the judge's sandbox",
  problemDir: "judge-selftest",
  problemTitle: "Judge self-test",
  version: "382d5a4874f2",
});

const VERDICT_STAGE: Record<string, Stage> = {
  SECURITY_BREACH: "security",
  RELIABILITY_FAILURE: "reliability",
  WRONG_BEHAVIOR: "functional",
  CONTRACT_VIOLATION: "contract",
  PERFORMANCE_LIMIT_EXCEEDED: "performance",
};

const MAX_EXCHANGES = 8;
const MAX_BODY = 600;
const MAX_REPRO_LINES = 40;

/** Remove anything that describes the judge's host or network rather than the submission. */
function scrub(s: string): string {
  // Public addresses (1.1.1.1, 8.8.8.8) stay: they are what the egress probes tried to reach.
  const PRIVATE_IP = String.raw`(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}`;
  return s
    .replace(
      /("(?:password|token|access_token|refresh_token|api_key|secret)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
      '$1"[REDACTED]"',
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[REDACTED]")
    .replace(/,?\s*kernel "[^"]*"?/g, "")
    .replace(/https?:\/\/epiq-target-[a-z0-9]+(?::\d+)?/g, "http://app:8080")
    .replace(new RegExp(String.raw`https?://${PRIVATE_IP}(?::\d+)?`, "g"), "http://app:8080")
    .replace(new RegExp(String.raw`\b${PRIVATE_IP}\b`, "g"), "<internal>")
    .replace(/[A-Za-z]:\\[^\s"']+/g, "<path>");
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

// Fail the export, rather than publish, if a scrubbed string still looks like host or secret material.
const FORBIDDEN = [
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+/,
  /EPIQ-(?:LOG)?CANARY/,
  /microsoft-standard/i,
  /\\Users\\/,
  /ungbo/i,
  /@sha256:/,
  /hostStall/,
  /epiq-target-/,
  /epiq-(?:infra|registry)/,
];

type Raw = Record<string, unknown>;

function evidenceOf(raw: unknown): Evidence | undefined {
  if (Array.isArray(raw)) {
    const all = raw as Raw[];
    const kept = all.slice(-MAX_EXCHANGES).map((e): HttpExchange => {
      const x: HttpExchange = {
        method: String(e.method),
        path: scrub(String(e.path)),
        status: Number(e.status),
      };
      if (typeof e.ms === "number") x.ms = e.ms;
      if (typeof e.request === "string") x.request = clip(scrub(e.request), MAX_BODY);
      if (typeof e.response === "string") x.response = clip(scrub(e.response), MAX_BODY);
      return x;
    });
    return { kind: "http", exchanges: kept, omitted: all.length - kept.length };
  }
  if (raw && typeof raw === "object" && Array.isArray((raw as Raw).failures)) {
    const r = raw as { failures: Raw[]; details?: string[] };
    return {
      kind: "contract",
      failures: r.failures.map((f) => ({
        code: String(f.code),
        title: String(f.title),
        operations: (f.operations as string[]).map(scrub),
      })),
      reproduction: (r.details ?? []).slice(0, MAX_REPRO_LINES).map(scrub).join("\n"),
    };
  }
  return undefined;
}

function latestRun(p: Pick): Raw {
  let best: { at: string; run: Raw } | undefined;
  for (const f of readdirSync(RUNS)) {
    if (!f.endsWith(".json")) continue;
    let run: Raw;
    try {
      run = JSON.parse(readFileSync(join(RUNS, f), "utf8")) as Raw;
    } catch {
      continue;
    }
    const rep = run.report as Raw | undefined;
    const problem = rep?.problem as Raw | undefined;
    // The single full validation pass (label without "#N"), so every report comes from the same pass.
    if (run.label !== p.label || problem?.version !== p.version) continue;
    const at = String((rep!.timings as Raw).startedAt);
    if (!best || at > best.at) best = { at, run };
  }
  if (!best) throw new Error(`no run of ${p.label} on package ${p.version} in ${RUNS}`);
  return best.run;
}

function view(p: Pick): ViewReport {
  const rep = latestRun(p).report as Raw;
  const checks = (rep.checks as Raw[]).map((c): ViewCheck => {
    const v: ViewCheck = {
      id: String(c.id),
      stage: c.stage as Stage,
      title: String(c.title),
      outcome: c.outcome as ViewCheck["outcome"],
      blocking: Boolean(c.blocking),
      seconds: Math.round(Number(c.durationMs ?? 0) / 100) / 10,
    };
    if (typeof c.severity === "string") v.severity = c.severity;
    if (typeof c.cwe === "string") v.cwe = c.cwe;
    if (typeof c.asvs === "string") v.asvs = c.asvs;
    if (typeof c.message === "string" && c.message) v.message = clip(scrub(c.message), 400);
    if (c.outcome !== "PASS" && typeof c.publicMessage === "string") v.publicMessage = c.publicMessage;
    if ((c.stage === "performance" || c.stage === "contract") && c.metrics) {
      v.metrics = Object.fromEntries(
        Object.entries(c.metrics as Raw).filter((e): e is [string, number] => typeof e[1] === "number"),
      );
    }
    if (c.outcome === "FAIL") {
      const ev = evidenceOf(c.evidence);
      if (ev) v.evidence = ev;
    }
    return v;
  });

  const verdict = rep.verdict as ViewReport["verdict"];
  const decisive = checks.find(
    (c) => c.outcome === "FAIL" && c.blocking && c.stage === VERDICT_STAGE[verdict],
  );
  const headline =
    verdict === "ACCEPTED"
      ? p.problemDir === "judge-selftest"
        ? "Every attack on the sandbox was contained."
        : "Production-worthy: every functional, security, reliability and performance check passed."
      : (decisive?.publicMessage ?? decisive?.title ?? "The submission failed a blocking check.");

  let flaw: string | undefined;
  if (p.label.startsWith("flawed/")) {
    const expected = parse(
      readFileSync(join(ROOT, p.problemDir, "reference", p.label, "expected.yaml"), "utf8"),
    ) as { note?: string };
    flaw = expected.note?.trim().replace(/\s+/g, " ");
  }

  const timings = rep.timings as Raw;
  const out: ViewReport = {
    slug: p.slug,
    problem: { id: String((rep.problem as Raw).id), title: p.problemTitle },
    solution: {
      label: p.label,
      name: p.name,
      kind: p.label.startsWith("flawed/") ? "flawed" : "correct",
      ...(flaw ? { flaw } : {}),
    },
    verdict,
    verdictDetail: (rep.verdictDetail as string[]) ?? [],
    headline,
    score: rep.score as ViewReport["score"],
    totalSeconds: Math.round(Number(timings.totalMs) / 1000),
    judgedAt: String(timings.startedAt).slice(0, 10),
    runner: String(rep.runnerClass),
    gates: (rep.gates as Raw[]).map((g) => ({
      gate: String(g.gate),
      ok: Boolean(g.ok),
      seconds: Math.round(Number(g.durationMs) / 100) / 10,
    })),
    checks,
  };
  return out;
}

const reports = PICKS.map(view);
const json = `${JSON.stringify(reports, null, 2)}\n`;
for (const re of FORBIDDEN) {
  if (re.test(json)) throw new Error(`refusing to write: output matches ${re}`);
}
writeFileSync(OUT, json);
console.log(`wrote ${reports.length} reports (${(json.length / 1024).toFixed(0)} KB) to ${OUT}`);
for (const r of reports)
  console.log(`  ${r.slug.padEnd(22)} ${r.verdict.padEnd(28)} ${r.headline.slice(0, 70)}`);
