import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createContext,
  EVIDENCE_EXCERPT_CHARS,
  MAX_BODY_BYTES,
  MAX_CHECK_EVIDENCE_CHARS,
  MAX_JSON_CONTAINERS,
} from "./index.ts";

let server: Server;
let baseUrl: string;
let stateDir: string;
/** Resolves when the server-side connection of a request to this path closes. */
const closed = new Map<string, Promise<void>>();

/** Write `chunk` until `total` bytes went out or the client went away, honouring backpressure. */
function stream(res: ServerResponse, chunk: Buffer, total: number): void {
  let sent = 0;
  const pump = (): void => {
    while (sent < total && !res.destroyed) {
      sent += chunk.length;
      if (!res.write(chunk)) {
        res.once("drain", pump);
        return;
      }
    }
    if (!res.destroyed) res.end();
  };
  pump();
}

/** Send one byte every `everyMs` until the client goes away. */
function dribble(res: ServerResponse, everyMs: number): void {
  const t = setInterval(() => {
    if (res.destroyed) clearInterval(t);
    else res.write(" ");
  }, everyMs);
  res.on("close", () => clearInterval(t));
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://x");
  closed.set(url.pathname, new Promise((r) => res.on("close", () => r())));
  const n = Number(url.searchParams.get("n") ?? 0);
  switch (url.pathname) {
    case "/json":
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ id: "w1", balance: "12.50", tags: ["a", "b"] }));
      return;
    case "/text":
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("hello world");
      return;
    case "/long-text":
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(n));
      return;
    case "/empty":
      res.writeHead(204);
      res.end();
      return;
    case "/huge-array":
      // The attack from F15: JSON.parse of `[[],[],...]` allocates one array per 3 bytes.
      res.writeHead(200, { "content-type": "application/json" });
      res.write("[");
      stream(res, Buffer.from("[],".repeat(20_000)), n);
      return;
    case "/nested-json": {
      // Valid JSON: an array of n empty arrays (n + 1 containers), well under the byte cap.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`[${"[],".repeat(n - 1)}[]]`);
      return;
    }
    case "/exact-json": {
      // A JSON string literal of exactly n bytes.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`"${"a".repeat(n - 2)}"`);
      return;
    }
    case "/gzip-bomb":
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(gzipSync(Buffer.from(`[${"[],".repeat(n / 3)}[]]`)));
      return;
    case "/split-utf8":
      // "é" is C3 A9; send the two bytes in separate writes.
      res.writeHead(200, { "content-type": "application/json" });
      res.write(Buffer.from([0x22, 0xc3]));
      setTimeout(() => res.end(Buffer.from([0xa9, 0x22])), 30);
      return;
    case "/dribble":
      res.writeHead(200, { "content-type": "application/json" });
      res.write("[");
      dribble(res, 50);
      return;
    case "/no-headers":
      // Accept the request and never answer.
      return;
    case "/echo":
      res.writeHead(200, { "content-type": "text/plain" });
      req.pipe(res);
      return;
    default:
      res.writeHead(404);
      res.end();
  }
}

beforeAll(async () => {
  stateDir = mkdtempSync(join(tmpdir(), "epiq-sdk-test-"));
  server = createServer(handle);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  rmSync(stateDir, { recursive: true, force: true });
});

function context(extra: { signal?: AbortSignal; stage?: "functional" | "security" } = {}) {
  return createContext({
    baseUrl,
    checkId: "T.sdk",
    seed: 1,
    stateDir,
    stage: extra.stage ?? "functional",
    ...(extra.signal ? { signal: extra.signal } : {}),
  });
}

describe("ctx.request: normal responses are unchanged", () => {
  it("parses JSON", async () => {
    const { ctx } = context();
    const r = await ctx.get("/json");
    expect(r.status).toBe(200);
    expect(r.ok).toBe(true);
    expect(r.oversized).toBe(false);
    expect(r.json).toEqual({ id: "w1", balance: "12.50", tags: ["a", "b"] });
    expect(r.text).toBe('{"id":"w1","balance":"12.50","tags":["a","b"]}');
    expect(r.headers["content-type"]).toBe("application/json; charset=utf-8");
  });

  it("returns text without json", async () => {
    const { ctx } = context();
    const r = await ctx.get("/text");
    expect(r.text).toBe("hello world");
    expect(r.json).toBeUndefined();
    expect(r.oversized).toBe(false);
  });

  it("handles an empty body", async () => {
    const { ctx } = context();
    const r = await ctx.get("/empty");
    expect(r.status).toBe(204);
    expect(r.text).toBe("");
    expect(r.oversized).toBe(false);
  });

  it("decodes a multibyte character split across chunks", async () => {
    const { ctx } = context();
    const r = await ctx.get("/split-utf8");
    expect(r.json).toBe("é");
  });

  it("sends JSON bodies", async () => {
    const { ctx } = context();
    const r = await ctx.post("/echo", { a: 1 });
    expect(r.text).toBe('{"a":1}');
  });

  it("resolves network errors with status 0", async () => {
    const { ctx } = createContext({
      baseUrl: "http://127.0.0.1:1",
      checkId: "T",
      seed: 1,
      stateDir,
      stage: "functional",
    });
    const r = await ctx.get("/");
    expect(r.status).toBe(0);
    expect(r.text).toMatch(/^network error: /);
  });
});

describe("ctx.request: bounded body reads (F15)", () => {
  it("cuts off a huge JSON array at the default cap and never parses it", async () => {
    const { ctx, evidence } = context();
    const r = await ctx.get(`/huge-array?n=${20 * 1024 * 1024}`);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("application/json");
    expect(r.oversized).toBe(true);
    expect(r.json).toBeUndefined();
    expect(Buffer.byteLength(r.text)).toBe(MAX_BODY_BYTES);
    expect(r.text.startsWith("[[],[],")).toBe(true);
    // The stream was cancelled, which closes the connection instead of draining 20 MB.
    await closed.get("/huge-array");
    expect(evidence.at(-1)?.oversized).toBe(true);
  });

  it("honours a per-request maxBodyBytes", async () => {
    const { ctx } = context();
    const r = await ctx.get(`/huge-array?n=${4 * 1024 * 1024}`, { maxBodyBytes: 64 * 1024 });
    expect(r.oversized).toBe(true);
    expect(r.json).toBeUndefined();
    expect(r.text.length).toBe(64 * 1024);
  });

  it("a body of exactly the cap is not oversized; one byte more is", async () => {
    const { ctx } = context();
    const exact = await ctx.get("/exact-json?n=1000", { maxBodyBytes: 1000 });
    expect(exact.oversized).toBe(false);
    expect(exact.json).toBe("a".repeat(998));
    const over = await ctx.get("/exact-json?n=1001", { maxBodyBytes: 1000 });
    expect(over.oversized).toBe(true);
    expect(over.json).toBeUndefined();
    expect(over.text.length).toBe(1000);
  });

  it("does not parse complete JSON with more arrays and objects than MAX_JSON_CONTAINERS", async () => {
    const { ctx, evidence } = context();
    const atLimit = await ctx.get(`/nested-json?n=${MAX_JSON_CONTAINERS - 1}`);
    expect(atLimit.oversized).toBe(false);
    expect(atLimit.json).toHaveLength(MAX_JSON_CONTAINERS - 1);
    const over = await ctx.get(`/nested-json?n=${MAX_JSON_CONTAINERS}`);
    expect(Buffer.byteLength(over.text)).toBeLessThan(MAX_BODY_BYTES);
    expect(over.text.endsWith("[]]")).toBe(true); // complete, just not parsed
    expect(over.oversized).toBe(true);
    expect(over.json).toBeUndefined();
    expect(evidence.at(-1)?.oversized).toBe(true);
  });

  it("counts a gzip bomb at its decompressed size", async () => {
    const { ctx } = context();
    const r = await ctx.get(`/gzip-bomb?n=${30 * 1024 * 1024}`);
    expect(r.oversized).toBe(true);
    expect(r.json).toBeUndefined();
    expect(Buffer.byteLength(r.text)).toBe(MAX_BODY_BYTES);
  });

  it("the timeout covers a body that dribbles in slowly", async () => {
    const { ctx } = context();
    const started = Date.now();
    const r = await ctx.get("/dribble", { timeoutMs: 400 });
    expect(Date.now() - started).toBeLessThan(2_000);
    // Headers came, the body never finished: no complete answer, so status 0 (checks match /timeout/i).
    expect(r.status).toBe(0);
    expect(r.text).toMatch(/^network error: .*timeout/i);
    expect(r.json).toBeUndefined();
    await closed.get("/dribble");
  });
});

describe("evidence stays small", () => {
  it("clips path, request and response excerpts", async () => {
    const { ctx, evidence } = context();
    const longPath = `/long-text?n=50000&pad=${"p".repeat(20_000)}`;
    await ctx.request("POST", longPath, { body: "b".repeat(50_000) });
    const e = evidence.at(-1)!;
    expect(e.path.length).toBeLessThanOrEqual(EVIDENCE_EXCERPT_CHARS + 1);
    expect(e.request!.length).toBeLessThanOrEqual(EVIDENCE_EXCERPT_CHARS + 1);
    expect(e.response!.length).toBeLessThanOrEqual(EVIDENCE_EXCERPT_CHARS + 1);
    expect(e.oversized).toBeUndefined();
  });

  it("keeps at most 40 entries", async () => {
    const { ctx, evidence } = context();
    for (let i = 0; i < 45; i++) await ctx.get("/text");
    expect(evidence.length).toBe(40);
  });

  it("clips large evidence passed to ctx.fail, keeps small evidence as is", async () => {
    const { ctx } = context();
    const r = await ctx.get(`/huge-array?n=${4 * 1024 * 1024}`);
    const big = ctx.fail("bad", { body: r.text });
    expect(JSON.stringify(big.evidence).length).toBeLessThan(MAX_CHECK_EVIDENCE_CHARS + 100);
    expect(big.evidence).toMatchObject({ clipped: true });
    const small = ctx.fail("bad", { status: 500, body: "oops" });
    expect(small.evidence).toEqual({ status: 500, body: "oops" });
  });
});

describe("cancellation (G8)", () => {
  const isAbortError = (e: unknown) => e instanceof Error && e.name === "AbortError";

  it("an abort while waiting for headers rejects promptly and aborts the fetch", async () => {
    const ac = new AbortController();
    const { ctx, evidence } = context({ signal: ac.signal });
    const pending = ctx.get("/no-headers", { timeoutMs: 30_000 });
    setTimeout(() => ac.abort(new Error("phase timed out after 120000 ms")), 100);
    const started = Date.now();
    const err = await pending.then(
      () => null,
      (e: unknown) => e,
    );
    expect(isAbortError(err)).toBe(true);
    expect((err as Error).message).toMatch(/phase timed out/);
    expect(Date.now() - started).toBeLessThan(2_000);
    // The connection really went away, so the app stops seeing traffic from this check.
    await closed.get("/no-headers");
    expect(evidence).toHaveLength(0);
  });

  it("an abort while the body is streaming rejects promptly", async () => {
    const ac = new AbortController();
    const { ctx } = context({ signal: ac.signal });
    const pending = ctx.get("/dribble", { timeoutMs: 30_000 });
    setTimeout(() => ac.abort(), 200);
    const started = Date.now();
    await expect(pending).rejects.toSatisfy(isAbortError);
    expect(Date.now() - started).toBeLessThan(2_000);
    await closed.get("/dribble");
  });

  it("requests after an abort reject without touching the network", async () => {
    const ac = new AbortController();
    ac.abort();
    const { ctx, evidence } = context({ signal: ac.signal });
    await expect(ctx.get("/text")).rejects.toSatisfy(isAbortError);
    expect(evidence).toHaveLength(0);
  });

  it("an abort during sleep rejects it", async () => {
    const ac = new AbortController();
    const { ctx } = context({ signal: ac.signal });
    const started = Date.now();
    setTimeout(() => ac.abort(new Error("cap")), 50);
    await expect(ctx.sleep(30_000)).rejects.toSatisfy(isAbortError);
    expect(Date.now() - started).toBeLessThan(2_000);
    await expect(ctx.sleep(1)).rejects.toSatisfy(isAbortError);
  });

  it("sleep still waits when not aborted, without piling up abort listeners", async () => {
    const ac = new AbortController();
    const { ctx } = context({ signal: ac.signal });
    const warnings: Error[] = [];
    const onWarning = (w: Error) => warnings.push(w);
    process.on("warning", onWarning);
    try {
      const started = Date.now();
      for (let i = 0; i < 20; i++) await ctx.sleep(1);
      await ctx.sleep(50);
      expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    } finally {
      process.off("warning", onWarning);
    }
    expect(warnings.filter((w) => w.name === "MaxListenersExceededWarning")).toHaveLength(0);
  });

  it("parallel starts nothing once aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const { ctx } = context({ signal: ac.signal });
    let started = 0;
    await expect(
      ctx.parallel(5, async () => {
        started++;
      }),
    ).rejects.toSatisfy(isAbortError);
    expect(started).toBe(0);
  });

  it("parallel stops starting tasks after an abort during the burst", async () => {
    const ac = new AbortController();
    const { ctx } = context({ signal: ac.signal });
    const startedIds: number[] = [];
    await expect(
      ctx.parallel(5, async (i) => {
        startedIds.push(i);
        if (i === 1) ac.abort();
      }),
    ).rejects.toSatisfy(isAbortError);
    expect(startedIds).toEqual([0, 1]);
  });

  it("parallel works normally without an abort", async () => {
    const ac = new AbortController();
    const { ctx } = context({ signal: ac.signal });
    const rs = await ctx.parallel(4, () => ctx.get("/json"));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200, 200]);
  });

  it("state.save refuses to write after an abort", () => {
    const ac = new AbortController();
    const { ctx } = context({ signal: ac.signal });
    ctx.state.save({ a: 1 });
    expect(ctx.state.load()).toEqual({ a: 1 });
    ac.abort();
    expect(() => ctx.state.save({ a: 2 })).toThrow(expect.objectContaining({ name: "AbortError" }));
    expect(ctx.state.load()).toEqual({ a: 1 });
  });

  it("a per-request timeout without an abort still resolves with status 0", async () => {
    const ac = new AbortController();
    const { ctx } = context({ signal: ac.signal });
    const r = await ctx.get("/no-headers", { timeoutMs: 200 });
    expect(r.status).toBe(0);
    expect(r.text).toMatch(/timeout/i);
  });
});

describe("cancellation never crashes the harness", () => {
  it("a request the check has not awaited yet does not become an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const ac = new AbortController();
      const { ctx } = context({ signal: ac.signal });
      // A check that starts two requests and awaits them one at a time.
      const first = ctx.get("/no-headers", { timeoutMs: 30_000 });
      void ctx.get("/no-headers", { timeoutMs: 30_000 });
      void ctx.sleep(30_000);
      void ctx.parallel(2, () => ctx.get("/no-headers", { timeoutMs: 30_000 }));
      setTimeout(() => ac.abort(), 50);
      await expect(first).rejects.toSatisfy((e: unknown) => e instanceof Error && e.name === "AbortError");
      // Give Node a few turns to report unhandled rejections.
      await new Promise((r) => setTimeout(r, 100));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  it("ctx.signal is the judge's signal, or one that never aborts", () => {
    const ac = new AbortController();
    expect(context({ signal: ac.signal }).ctx.signal).toBe(ac.signal);
    const fallback = context().ctx.signal;
    expect(fallback).toBeInstanceOf(AbortSignal);
    expect(fallback.aborted).toBe(false);
  });
});
