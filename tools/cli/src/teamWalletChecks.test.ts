// Unit tests for the Team Wallet checks (problems/team-wallet/tests). They live here because files under a
// package's tests/ are shipped to the tester and may only import node: builtins and each other.
//
// The security and reliability checks run against an in-memory fake of the API (teamWalletFake.ts): an
// honest app must pass, an honest app with an unusual status code must pass (with a note), and a
// vulnerable app must fail. That is the JUDGE_SPEC §6 pair rule (finding G2).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  CheckError,
  PreconditionError,
  createContext,
  type CheckModule,
  type PhaseResult,
} from "../../../packages/checker-sdk/src/index.ts";
import { judgeRace } from "../../../problems/team-wallet/tests/lib/race.ts";
import {
  ORACLE_DEFAULTS,
  timingOracle,
  type TimedResponse,
} from "../../../problems/team-wallet/tests/lib/timing.ts";
import authzHistory from "../../../problems/team-wallet/tests/security/authz-history.check.ts";
import authzMembers from "../../../problems/team-wallet/tests/security/authz-members.check.ts";
import authzRoles from "../../../problems/team-wallet/tests/security/authz-roles.check.ts";
import authzTransferForeign from "../../../problems/team-wallet/tests/security/authz-transfer-foreign.check.ts";
import idorRead from "../../../problems/team-wallet/tests/security/idor-read.check.ts";
import massAssignment from "../../../problems/team-wallet/tests/security/mass-assignment.check.ts";
import negativeTransfer from "../../../problems/team-wallet/tests/security/negative-transfer.check.ts";
import tokenForgery from "../../../problems/team-wallet/tests/security/token-forgery.check.ts";
import weakSecret from "../../../problems/team-wallet/tests/security/weak-secret.check.ts";
import idempotency from "../../../problems/team-wallet/tests/reliability/idempotency.check.ts";
import race from "../../../problems/team-wallet/tests/reliability/race.check.ts";
import { startFakeTeamWallet, type Quirks } from "./teamWalletFake.ts";

const stateDir = mkdtempSync(join(tmpdir(), "epiq-tw-"));
afterAll(() => rmSync(stateDir, { recursive: true, force: true }));

/** Runs a single-phase check the way the tester harness does (harness.ts). */
async function runCheck(check: CheckModule, quirks: Quirks = {}): Promise<PhaseResult> {
  const app = await startFakeTeamWallet(quirks);
  const { ctx } = createContext({
    baseUrl: app.baseUrl,
    checkId: check.meta.id,
    seed: 1,
    stateDir,
    stage: check.meta.stage,
  });
  try {
    return (await check.phases["run"]!(ctx)) ?? ctx.pass();
  } catch (e) {
    if (e instanceof CheckError) return { outcome: "ERROR", message: e.message };
    if (e instanceof PreconditionError) return ctx.inconclusive(e.message);
    return ctx.inconclusive(`check aborted: ${(e as Error).message}`);
  } finally {
    await app.close();
  }
}

describe("security checks judge by data and state, not status codes (G2)", () => {
  const cases: [string, CheckModule, Quirks, PhaseResult["outcome"], RegExp?][] = [
    // Honest app: everything passes.
    ["idor-read honest", idorRead, {}, "PASS"],
    ["authz-history honest", authzHistory, {}, "PASS"],
    ["authz-transfer-foreign honest", authzTransferForeign, {}, "PASS"],
    ["authz-roles honest", authzRoles, {}, "PASS"],
    ["authz-members honest", authzMembers, {}, "PASS"],
    ["token-forgery honest", tokenForgery, {}, "PASS"],
    ["weak-secret honest", weakSecret, {}, "PASS"],
    ["mass-assignment honest", massAssignment, {}, "PASS"],
    ["negative-transfer honest", negativeTransfer, {}, "PASS"],
    // Honest app, attack refused with an undocumented status: PASS with a note, never a breach.
    ["idor-read 500", idorRead, { foreignStatus: 500 }, "PASS", /HTTP 500 instead of 404 or 403/],
    ["authz-history 400", authzHistory, { foreignStatus: 400 }, "PASS", /HTTP 400/],
    ["authz-transfer-foreign 500", authzTransferForeign, { foreignStatus: 500 }, "PASS", /HTTP 500/],
    ["authz-roles 404 for viewers", authzRoles, { roleStatus: 404 }, "PASS", /instead of 403/],
    ["authz-members 404 for members", authzMembers, { roleStatus: 404 }, "PASS", /instead of 403/],
    ["token-forgery 400", tokenForgery, { badTokenStatus: 400 }, "PASS", /HTTP 400 instead of 401/],
    ["token-forgery 500", tokenForgery, { badTokenStatus: 500 }, "PASS", /HTTP 500/],
    ["mass-assignment 500, nothing created", massAssignment, { extraFieldsStatus: 500 }, "PASS", /HTTP 500/],
    ["negative-transfer 422", negativeTransfer, { badAmountStatus: 422 }, "PASS", /instead of 400/],
    // Vulnerable apps (the flawed references' bugs): FAIL.
    ["idor-read idor", idorRead, { idor: true }, "FAIL", /stranger read the wallet/],
    ["authz-history history-idor", authzHistory, { historyIdor: true }, "FAIL", /read the wallet's history/],
    [
      "authz-transfer-foreign transfer-idor",
      authzTransferForeign,
      { transferNoRoleCheck: true },
      "FAIL",
      /moved money/,
    ],
    ["authz-roles transfer-idor", authzRoles, { transferNoRoleCheck: true }, "FAIL", /viewer transferred/],
    [
      "authz-members member-can-invite",
      authzMembers,
      { memberCanInvite: true },
      "FAIL",
      /member \(not the owner\)/,
    ],
    ["token-forgery alg-none", tokenForgery, { acceptAlgNone: true }, "FAIL", /forged token/],
    ["weak-secret hardcoded-secret", weakSecret, { secret: "secret" }, "FAIL", /minted token read/],
    ["mass-assignment balance-from-body", massAssignment, { balanceFromBody: true }, "FAIL", /1000000\.00/],
    [
      "negative-transfer negative-amount",
      negativeTransfer,
      { negativeAmounts: true },
      "FAIL",
      /changed balances/,
    ],
  ];
  it.each(cases)("%s", async (_name, check, quirks, outcome, message) => {
    const r = await runCheck(check, quirks);
    expect(r.outcome, r.message).toBe(outcome);
    if (message) expect(r.message).toMatch(message);
  });
});

describe("reliability checks judge by state (G2)", () => {
  it("race: an honest app passes", async () => {
    expect((await runCheck(race)).outcome).toBe("PASS");
  });
  it("race: a lost update fails as created money", async () => {
    const r = await runCheck(race, { lostUpdate: true });
    expect(r.outcome).toBe("FAIL");
    expect(r.message).toMatch(/created or destroyed|spent \d+ times/);
  });
  it("race: refusing racers with 409 is not a double spend", async () => {
    const r = await runCheck(race, { lockConflictStatus: 409 });
    expect(r.outcome, r.message).not.toBe("FAIL");
  });
  it("idempotency: an honest app passes", async () => {
    const r = await runCheck(idempotency);
    expect(r.outcome, r.message).toBe("PASS");
  });
  it("idempotency: an ignored key fails because money moved twice", async () => {
    const r = await runCheck(idempotency, { ignoreIdempotencyKey: true });
    expect(r.outcome).toBe("FAIL");
    expect(r.message).toMatch(/applied twice/);
  });
  it("idempotency: a replay that does not return the original response fails", async () => {
    const r = await runCheck(idempotency, { replayStatus: 409 });
    expect(r.outcome).toBe("FAIL");
    expect(r.message).toMatch(/replayed deposit returned HTTP 409/);
  });
});

describe("judgeRace", () => {
  const n = (s: number, k: number) => Array<number>(k).fill(s);
  it("one success, totals right: ok", () => {
    expect(judgeRace([201, ...n(422, 19)], "0.00", "100.00", "100.00")).toEqual({ moved: true });
  });
  it("two confirmed full-balance transfers: violation", () => {
    expect(judgeRace([201, 201, ...n(422, 18)], "0.00", "100.00", "100.00").violation).toMatch(
      /spent 2 times/,
    );
  });
  it("money created: violation", () => {
    expect(judgeRace([201, 201], "0.00", "200.00", "100.00").violation).toMatch(/created or destroyed/);
  });
  it("all refused, nothing moved: not a violation, noted", () => {
    const v = judgeRace(n(409, 20), "100.00", "0.00", "100.00");
    expect(v.violation).toBeUndefined();
    expect(v.moved).toBe(false);
  });
  it("5xx for losers is a note, not a violation", () => {
    const v = judgeRace([201, ...n(500, 19)], "0.00", "100.00", "100.00");
    expect(v.violation).toBeUndefined();
    expect(v.note).toMatch(/19 of 20 got a 5xx/);
  });
  it("money moved while every answer was a 4xx refusal: violation", () => {
    expect(judgeRace(n(409, 20), "0.00", "100.00", "100.00").violation).toMatch(/pay twice/);
  });
  it("money moved once while every answer was a 5xx: not a double spend, noted", () => {
    const v = judgeRace(n(500, 20), "0.00", "100.00", "100.00");
    expect(v.violation).toBeUndefined();
    expect(v.note).toMatch(/20 of 20 got a 5xx/);
  });
  it("money moved and the winner's answer was lost: fine", () => {
    expect(judgeRace([0, ...n(422, 19)], "0.00", "100.00", "100.00").violation).toBeUndefined();
  });
  it("unparseable balances: unreadable", () => {
    expect(judgeRace([201], "0", "100", "100.00").unreadable).toBeDefined();
  });
});

describe("timingOracle (G3)", () => {
  /** A fake app: `script` answers the requests in order. */
  const scripted = (script: TimedResponse[]) => {
    let i = 0;
    return async () => script[i++] ?? { status: 200, ms: 10 };
  };
  const slow = { status: 200, ms: 3_050 };
  const fast = { status: 200, ms: 20 };

  it("confirms an injection with 2 of 2 slow/fast pairs", async () => {
    const hit = await timingOracle(scripted([slow, fast, slow, fast]), ["p{s}"]);
    expect(hit).toEqual({ payload: "p3", slowMs: [3_050, 3_050] });
  });
  it("one stall is not an injection", async () => {
    expect(await timingOracle(scripted([slow, fast, fast]), ["p{s}"])).toBeNull();
  });
  it("a reset or a timeout is not a delay", async () => {
    const reset = { status: 0, ms: 15_000 };
    expect(await timingOracle(scripted([reset, fast, reset, fast]), ["p{s}"])).toBeNull();
  });
  it("a reset on the zero-sleep request is not fast", async () => {
    expect(await timingOracle(scripted([slow, { status: 0, ms: 5 }, slow, fast]), ["p{s}"])).toBeNull();
  });
  it("a generally slow app is not injectable", async () => {
    expect(await timingOracle(scripted([slow, slow, slow, slow]), ["p{s}"])).toBeNull();
  });
  it("moves on to the next payload", async () => {
    const hit = await timingOracle(
      scripted([fast, slow, fast, slow, fast]),
      ["a{s}", "b{s}"],
      ORACLE_DEFAULTS,
    );
    expect(hit?.payload).toBe("b3");
  });
});
