import data from "@/data/reports.json";
import type { Outcome, Stage, Verdict, ViewReport } from "./types";

export const reports = data as ViewReport[];

export function getReport(slug: string): ViewReport | undefined {
  return reports.find((r) => r.slug === slug);
}

/** Status tone, used with an icon and a label, never colour alone. */
export type Tone = "good" | "critical" | "serious" | "warning" | "neutral";

export const VERDICTS: Record<Verdict, { label: string; tone: Tone }> = {
  ACCEPTED: { label: "Accepted", tone: "good" },
  SECURITY_BREACH: { label: "Security breach", tone: "critical" },
  RELIABILITY_FAILURE: { label: "Reliability failure", tone: "critical" },
  REGRESSION: { label: "Regression", tone: "serious" },
  WRONG_BEHAVIOR: { label: "Wrong behaviour", tone: "serious" },
  CONTRACT_VIOLATION: { label: "Contract violation", tone: "warning" },
  PERFORMANCE_LIMIT_EXCEEDED: { label: "Performance limit exceeded", tone: "warning" },
  BUILD_FAILED: { label: "Build failed", tone: "serious" },
  BOOT_FAILED: { label: "Boot failed", tone: "serious" },
  REJECTED: { label: "Rejected", tone: "serious" },
  JUDGE_ERROR: { label: "Judge error", tone: "neutral" },
};

export const OUTCOMES: Record<Outcome, { label: string; tone: Tone }> = {
  PASS: { label: "Passed", tone: "good" },
  FAIL: { label: "Failed", tone: "critical" },
  INCONCLUSIVE: { label: "Inconclusive", tone: "warning" },
  ERROR: { label: "Judge error", tone: "neutral" },
  SKIPPED: { label: "Skipped", tone: "neutral" },
};

export const STAGES: { id: Stage; label: string; blurb: string }[] = [
  {
    id: "contract",
    label: "Contract",
    blurb: "Thousands of generated requests against the published OpenAPI spec.",
  },
  { id: "functional", label: "Functional", blurb: "Hidden tests of what the statement asks for." },
  { id: "security", label: "Security", blurb: "Real exploits: each one either works or it doesn't." },
  {
    id: "performance",
    label: "Performance",
    blurb: "A steady 100 requests per second against a calibrated SLO.",
  },
  { id: "reliability", label: "Reliability", blurb: "Crashes, a stalled database, retries and races." },
];

export const SCORE_BUCKETS = [
  { key: "functional", label: "Functional", max: 40 },
  { key: "security", label: "Security", max: 30 },
  { key: "reliability", label: "Reliability", max: 15 },
  { key: "performance", label: "Performance", max: 5 },
  { key: "quality", label: "Quality", max: 10 },
] as const;

export const GATE_LABELS: Record<string, string> = {
  intake: "Intake",
  build: "Build",
  boot: "Boot",
};

export function formatPoints(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

export function formatDate(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}
