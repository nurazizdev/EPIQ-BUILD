import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { analyzeCompose } from "./composeProfile.ts";
import type { SubmissionManifest } from "./intake.ts";
import { appRoleCommand, appRoleSql, buildOverlay, dumpCommand } from "./overlay.ts";

// Both services build from the repository root, which has a Dockerfile.
const ROOT: SubmissionManifest = {
  entries: [
    { path: "compose.yaml", type: "file", size: 10 },
    { path: "Dockerfile", type: "file", size: 10 },
  ],
  truncated: false,
};
const analysis = analyzeCompose("services:\n  app:\n    build: .\n  ledger:\n    build: .\n", ROOT);
if (analysis.errors.length > 0) throw new Error(analysis.errors.join("; "));
type Doc = { services: Record<string, Record<string, unknown>> };

describe("buildOverlay: the database belongs to the judge", () => {
  const o = buildOverlay({
    analysis,
    services: ["postgres"],
    publicBaseUrl: "http://target:8080",
    secrets: { appSecret: "s", dbPassword: "apppw", dbSuperPassword: "superpw" },
  });
  const doc = parse(o.yaml) as Doc;
  const pg = doc.services["epiq-postgres"] ?? {};

  it("gives the app its own role, never the superuser", () => {
    expect(o.env["DATABASE_URL"]).toBe("postgres://epiq:apppw@epiq-postgres:5432/epiq");
    expect(o.db).toMatchObject({ superuser: "postgres", user: "epiq", database: "epiq" });
    expect(pg["environment"]).toEqual({ POSTGRES_USER: "postgres", POSTGRES_PASSWORD: "superpw" });
  });

  it("never shows the superuser password to any contestant service", () => {
    for (const name of ["app", "ledger"]) {
      expect(JSON.stringify(doc.services[name])).not.toContain("superpw");
    }
    expect(JSON.stringify(o.env)).not.toContain("superpw");
  });

  it("bounds the database's PIDs and memory", () => {
    expect(pg["pids_limit"]).toBe(256);
    expect(pg["mem_limit"]).toBe("512m");
  });

  it("checks health over TCP, so the init-time socket-only server does not count", () => {
    expect(JSON.stringify(pg["healthcheck"])).toContain("pg_isready -h 127.0.0.1 -U postgres");
  });

  it("generates random secrets that differ between the app and the superuser", () => {
    const r = buildOverlay({ analysis, services: ["postgres"], publicBaseUrl: "http://t:8080" });
    expect(r.db?.password).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(r.db?.superPassword).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(r.db?.password).not.toBe(r.db?.superPassword);
  });
});

describe("app role and dump commands", () => {
  const db = {
    service: "epiq-postgres",
    superuser: "postgres",
    superPassword: "superpw",
    user: "epiq",
    password: "apppw",
    database: "epiq",
  };

  it("creates an unprivileged login role that owns its database", () => {
    const sql = appRoleSql(db);
    expect(sql[0]).toBe(
      "CREATE ROLE epiq LOGIN PASSWORD 'apppw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
    );
    expect(sql[1]).toBe("CREATE DATABASE epiq OWNER epiq");
  });

  it("runs each statement separately as the superuser, bounded inside the container", () => {
    const cmd = appRoleCommand(db);
    expect(cmd.slice(0, 4)).toEqual(["timeout", "-s", "KILL", "45"]);
    expect(cmd).toContain("ON_ERROR_STOP=1");
    expect(cmd.filter((a) => a === "-c")).toHaveLength(appRoleSql(db).length);
    expect(cmd.join(" ")).not.toContain("superpw");
  });

  it("refuses values that could inject SQL", () => {
    expect(() => appRoleSql({ ...db, password: "x' SUPERUSER --" })).toThrow(/unsafe/);
  });

  it("dumps with a lock wait timeout and a hard kill", () => {
    expect(dumpCommand(db, 90)).toEqual([
      "timeout",
      "-s",
      "KILL",
      "90",
      "pg_dump",
      "-U",
      "postgres",
      "--no-password",
      "--data-only",
      "--lock-wait-timeout=10000",
      "epiq",
    ]);
  });
});
