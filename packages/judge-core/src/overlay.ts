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

export interface OverlayInput {
  analysis: ComposeAnalysis;
  services: readonly BackingService[];
  /** URL the tester uses to reach the app, e.g. http://target:8080. */
  publicBaseUrl: string;
  /** Per-run secrets; generated when omitted. */
  secrets?: { appSecret?: string; dbPassword?: string };
}

export interface Overlay {
  yaml: string;
  env: Record<string, string>;
  db?: { service: string; user: string; password: string; database: string };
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
  let db: Overlay["db"];

  if (input.services.includes("postgres")) {
    const password = input.secrets?.dbPassword ?? randomBytes(18).toString("base64url");
    db = { service: POSTGRES_SERVICE, user: "epiq", password, database: "epiq" };
    env["DATABASE_URL"] = `postgres://${db.user}:${password}@${POSTGRES_SERVICE}:5432/${db.database}`;
    overlay.services[POSTGRES_SERVICE] = {
      image: "postgres:16-alpine",
      environment: { POSTGRES_USER: db.user, POSTGRES_PASSWORD: password, POSTGRES_DB: db.database },
      healthcheck: {
        test: ["CMD-SHELL", "pg_isready -U epiq -d epiq"],
        interval: "1s",
        timeout: "3s",
        retries: 60,
      },
      restart: "no",
    };
  }

  const runtimeCount = Math.max(1, input.analysis.runtimeServices.length);
  for (const name of input.analysis.runtimeServices) {
    overlay.services[name] = {
      environment: env,
      restart: "no",
      // Share the target's budget between contestant services; backing services are outside this budget.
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
