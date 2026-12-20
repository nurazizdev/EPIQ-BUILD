import { createHash } from "node:crypto";
import type { CheckModule } from "../../../../packages/checker-sdk/src/index.ts";

interface Saved {
  username: string;
  password: string;
}

/** Ways a password can sit in a database that are as good as plaintext once the database leaks. */
function leakedForms(pw: string): Record<string, string> {
  const h = (alg: string) => createHash(alg).update(pw).digest("hex");
  return {
    plaintext: pw,
    base64: Buffer.from(pw).toString("base64").replace(/=+$/, ""),
    hex: Buffer.from(pw).toString("hex"),
    "unsalted MD5": h("md5"),
    "unsalted SHA-1": h("sha1"),
    "unsalted SHA-256": h("sha256"),
    "unsalted SHA-512": h("sha512"),
  };
}

export default {
  meta: {
    id: "S.storage.plaintext-password",
    stage: "security",
    group: "credential-storage",
    title: "Passwords are not stored in plaintext, reversibly encoded, or as fast unsalted hashes",
    publicMessage:
      "Passwords are recoverable from your database (plaintext, encoding or unsalted fast hash). Use bcrypt, scrypt or argon2.",
    severity: "critical",
    cwe: "CWE-256",
    asvs: "v5.0.0-11.4 (password storage)",
    blocking: true,
    steps: [{ run: "setup" }, { action: "dump_db" }, { run: "verify" }],
  },
  phases: {
    async setup(ctx) {
      const username = ctx.rand("vault").slice(0, 32);
      const password = `Zebra-${ctx.rand("q")}-Quartz`;
      const reg = await ctx.post("/auth/register", { username, password });
      ctx.precondition(reg.status === 201, `register failed: HTTP ${reg.status}`);
      const login = await ctx.post("/auth/login", { username, password });
      ctx.precondition(login.status === 200, `login failed: HTTP ${login.status}`);
      ctx.state.save({ username, password } satisfies Saved);
    },
    async verify(ctx) {
      const s = ctx.state.load<Saved>();
      const dump = ctx.artifact("db_dump.sql");
      if (dump === null) return ctx.judgeError("the judge did not provide db_dump.sql");

      // Positive control: the account must be in the provided database, or we cannot judge storage.
      ctx.precondition(
        dump.includes(s.username),
        "the registered user is not in the provided PostgreSQL database (use DATABASE_URL for all data)",
      );
      const lower = dump.toLowerCase();
      for (const [form, value] of Object.entries(leakedForms(s.password))) {
        const hit = form === "plaintext" || form === "base64" ? dump.includes(value) : lower.includes(value);
        if (hit) return ctx.fail(`a user's password is stored as ${form} in the database`);
      }
    },
  },
} satisfies CheckModule;
