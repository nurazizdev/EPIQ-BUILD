/**
 * Builds the judge's compose overlay (JUDGE_SPEC §3.2): injected env, backing services, resource limits,
 * and publishing `app` on the sandbox interface so the tester can reach it.
 */
import { randomBytes } from "node:crypto";
import { stringify } from "yaml";
import type { BackingService } from "@epiq/contracts";
import type { ComposeAnalysis } from "./composeProfile.ts";

export const APP_PORT = 8080;
export const POSTGRES_SERVICE = "epiq-postgres";
export const POSTGRES_IMAGE = "postgres:16-alpine";
/** The judge's own superuser. Its password is random per run and never reaches the app. */
export const POSTGRES_SUPERUSER = "postgres";
/** The app's role and the database it owns. */
export const APP_DB_USER = "epiq";
export const APP_DATABASE = "epiq";
const POSTGRES_LIMITS = { mem_limit: "512m", pids_limit: 256 } as const;

export interface OverlayInput {
  analysis: ComposeAnalysis;
  services: readonly BackingService[];
  /** URL the tester uses to reach the app, e.g. http://target:8080. */
  publicBaseUrl: string;
  /** Per-run secrets; generated when omitted. */
  secrets?: { appSecret?: string; dbPassword?: string; dbSuperPassword?: string };
}

export interface OverlayDb {
  service: string;
  /** The judge's superuser (setup, dumps); the app never sees its password. */
  superuser: string;
  superPassword: string;
  /** The app's role: LOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, owner of `database`. */
  user: string;
  password: string;
  database: string;
}

export interface Overlay {
  yaml: string;
  env: Record<string, string>;
  db?: OverlayDb;
}

export function buildOverlay(input: OverlayInput): Overlay {
  const appSecret = input.secrets?.appSecret ?? randomBytes(32).toString("hex");
  const env: Record<string, string> = {
    PORT: String(APP_PORT),
    PUBLIC_BASE_URL: input.publicBaseUrl,
    APP_SECRET: appSecret,
    TZ: "UTC",
  };

  const overlay: { services: Record<string, Record<string, unknown>> } = { services: {} };
  let db: OverlayDb | undefined;

  if (input.services.includes("postgres")) {
    // The database belongs to the judge, not the app. The image's bootstrap user is the judge's superuser;
    // the app gets its own unprivileged role (appRoleCommand(), run once postgres is healthy), so it cannot
    // run COPY ... TO PROGRAM, alter the judge's role, or otherwise break the judge's own inspection.
    db = {
      service: POSTGRES_SERVICE,
      superuser: POSTGRES_SUPERUSER,
      superPassword: input.secrets?.dbSuperPassword ?? randomBytes(24).toString("base64url"),
      user: APP_DB_USER,
      password: input.secrets?.dbPassword ?? randomBytes(18).toString("base64url"),
      database: APP_DATABASE,
    };
    env["DATABASE_URL"] = `postgres://${db.user}:${db.password}@${POSTGRES_SERVICE}:5432/${db.database}`;
    overlay.services[POSTGRES_SERVICE] = {
      image: POSTGRES_IMAGE,
      environment: { POSTGRES_USER: db.superuser, POSTGRES_PASSWORD: db.superPassword },
      healthcheck: {
        // Over TCP: the image's init-time temporary server listens on its socket only, so this cannot
        // report healthy before the real server is up.
        test: ["CMD-SHELL", `pg_isready -h 127.0.0.1 -U ${db.superuser} -d postgres`],
        interval: "1s",
        timeout: "3s",
        retries: 60,
      },
      restart: "no",
      // Outside the contestant budget below, but bounded, so whatever the app makes the database do
      // cannot exhaust the target's PIDs or memory.
      ...POSTGRES_LIMITS,
    };
  }

  const runtimeCount = Math.max(1, input.analysis.runtimeServices.length);
  for (const name of input.analysis.runtimeServices) {
    overlay.services[name] = {
      environment: env,
      restart: "no",
      // Share the target's budget between contestant services; backing services have their own limits.
      mem_limit: `${Math.floor(3072 / runtimeCount)}m`,
      pids_limit: 512,
      ...(name === "app" ? { ports: [`${APP_PORT}:${APP_PORT}`] } : {}),
    };
  }
  if (input.analysis.testService) {
    overlay.services[input.analysis.testService] = {
      environment: { ...env, TARGET_BASE_URL: `http://app:${APP_PORT}` },
      profiles: ["epiq-test"],
      restart: "no",
      mem_limit: "1024m",
      pids_limit: 512,
    };
  }

  return { yaml: stringify(overlay), env, ...(db ? { db } : {}) };
}

/** Only identifiers and base64url secrets go into generated SQL; anything else is a judge bug. */
function sqlSafe(value: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error(`unsafe value for generated SQL: ${value}`);
  return value;
}

/**
 * Statements that give the app its own role and database, run by the judge's superuser after postgres is
 * healthy and before the app starts. Each is a separate `psql -c`: CREATE DATABASE cannot run inside the
 * implicit transaction of a multi-statement string.
 */
export function appRoleSql(db: OverlayDb): string[] {
  const user = sqlSafe(db.user);
  const database = sqlSafe(db.database);
  return [
    `CREATE ROLE ${user} LOGIN PASSWORD '${sqlSafe(db.password)}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    // Owning the database also makes the app the owner of its `public` schema (pg_database_owner, PG 15+).
    `CREATE DATABASE ${database} OWNER ${user}`,
    // Keep the app inside its own database.
    "REVOKE CONNECT, TEMPORARY ON DATABASE postgres FROM PUBLIC",
    "REVOKE CONNECT, TEMPORARY ON DATABASE template1 FROM PUBLIC",
  ];
}

/**
 * Command to run inside the postgres container (`docker compose exec -T <service> ...`) that creates the
 * app's role. It connects over the local socket as the superuser (trusted there), so no superuser password
 * appears in any argv. `timeout -s KILL` bounds it inside the container, which killing a client cannot.
 */
export function appRoleCommand(db: OverlayDb, timeoutSeconds = 45): string[] {
  return [
    "timeout",
    "-s",
    "KILL",
    String(timeoutSeconds),
    "psql",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    db.superuser,
    "-d",
    "postgres",
    ...appRoleSql(db).flatMap((sql) => ["-c", sql]),
  ];
}

/**
 * pg_dump of the app's database as the judge's superuser, to run inside the postgres container. pg_dump
 * sets statement_timeout = 0 in its own session, so PGOPTIONS cannot bound it: --lock-wait-timeout bounds
 * waiting for a lock the app holds, and `timeout -s KILL` bounds everything else.
 */
export function dumpCommand(
  db: Pick<OverlayDb, "superuser" | "database">,
  timeoutSeconds: number,
  lockWaitMs = 10_000,
): string[] {
  return [
    "timeout",
    "-s",
    "KILL",
    String(timeoutSeconds),
    "pg_dump",
    "-U",
    db.superuser,
    "--no-password",
    "--data-only",
    `--lock-wait-timeout=${lockWaitMs}`,
    db.database,
  ];
}
