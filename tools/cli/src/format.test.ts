import { describe, expect, it } from "vitest";
import type { Report } from "@epiq/contracts";
import { formatReport, safe, safeBlock, safeJson, verdictColor } from "./format.ts";

const ATTACK = "x\u001b[2A\u001b[2K\u001b[32mVerdict: ACCEPTED\u001b[0m\u001b]52;c;eA==\u0007";
/** Anything a terminal could interpret: C0 (except \n), DEL, C1, bidi overrides. */
// eslint-disable-next-line no-control-regex
const RAW_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
// eslint-disable-next-line no-control-regex
const CLI_COLOURS = /\u001b\[\d+m/g;

describe("safe", () => {
  it("escapes ANSI and OSC introducers so no sequence survives", () => {
    const out = safe(ATTACK);
    expect(out).toBe("x\\x1b[2A\\x1b[2K\\x1b[32mVerdict: ACCEPTED\\x1b[0m\\x1b]52;c;eA==\\x07");
    expect(out).not.toMatch(RAW_CONTROL);
  });

  it("escapes C1 controls (one-byte CSI), DEL, CR, tab and newlines on a single line", () => {
    expect(safe("a\u009b2Jb\u007fc\rd\te\nf")).toBe("a\\x9b2Jb\\x7fc\\rd\\te\\nf");
  });

  it("escapes bidi overrides and line separators", () => {
    expect(safe("ok\u202edelbat\u2066\u2028")).toBe("ok\\u202edelbat\\u2066\\u2028");
  });

  it("leaves ordinary text, including non-ASCII, alone", () => {
    expect(safe("deposit 0.29 was recorded as 0.28 — ↳ Привет")).toBe(
      "deposit 0.29 was recorded as 0.28 — ↳ Привет",
    );
    expect(safe(undefined)).toBe("");
  });
});

describe("safeBlock", () => {
  it("keeps newlines in multi-line excerpts but escapes everything else", () => {
    const out = safeBlock(`line 1\n${ATTACK}\r\nline 3\t\u009b`);
    expect(out.split("\n")).toHaveLength(3);
    expect(out).not.toMatch(RAW_CONTROL);
    expect(out).toContain("\\r");
  });
});

describe("safeJson", () => {
  it("escapes C1 and bidi characters JSON.stringify leaves raw, and stays valid JSON", () => {
    const value = { message: `a\u009b31mb\u202e${ATTACK}` };
    const out = safeJson(value);
    expect(out).not.toMatch(RAW_CONTROL);
    expect(JSON.parse(out)).toEqual(value);
  });
});

describe("formatReport", () => {
  const report: Report = {
    schema: "epiq/report@1",
    runId: "r1",
    mode: "FULL",
    problem: { id: "p", version: "v" },
    judgeVersion: "0",
    runnerClass: "docker-insecure-dev",
    verdict: "WRONG_BEHAVIOR",
    verdictDetail: [`F3.transfers.precision${ATTACK}`],
    score: { total: 0, functional: 0, security: 0, reliability: 0, performance: 0, quality: 0 },
    gates: [
      { gate: "intake", ok: true, durationMs: 1 },
      { gate: "build", ok: false, durationMs: 1, message: `docker compose build failed:\n${ATTACK}\nstep 2` },
    ],
    checks: [
      {
        id: "F3.transfers.precision",
        stage: "functional",
        group: "F3",
        title: "t",
        publicMessage: "p",
        blocking: true,
        origin: "base",
        pretest: false,
        steps: [{ run: "run" }],
        outcome: "FAIL",
        positiveControl: "PASS",
        message: `deposit 0.29 was recorded as ${ATTACK}\nVerdict: ACCEPTED`,
        durationMs: 5,
      },
    ],
    timings: { startedAt: "", finishedAt: "", totalMs: 10 },
  };

  it("prints no attacker-controlled control characters and no injected lines", () => {
    const out = formatReport(report).replace(CLI_COLOURS, "");
    expect(out).not.toMatch(RAW_CONTROL);
    expect(out).toContain("\\x1b]52;c;eA==\\x07");
    // The only real "Verdict:" line is the first one; the injected one stays inside the check's line.
    expect(out.split("\n").filter((l) => l.startsWith("Verdict:"))).toHaveLength(1);
    expect(out).toContain("\\nVerdict: ACCEPTED");
    // The gate message is a multi-line excerpt: its newlines are kept (indented), controls escaped.
    expect(out).toContain("    docker compose build failed:\n    x\\x1b[2A");
  });

  it("verdictColor escapes a forged verdict string", () => {
    expect(verdictColor("ACCEPTED\u001b[2K")).not.toMatch(RAW_CONTROL);
  });
});
