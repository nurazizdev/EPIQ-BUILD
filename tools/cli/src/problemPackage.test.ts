import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ExpectedOutcome } from "@epiq/contracts";
import {
  lintPackage,
  loadPackage,
  materialize,
  packageFiles,
  packageVersion,
  sdkVersion,
  snapshot,
  uncommittedFiles,
  type ProblemPackage,
  type Reference,
} from "./problemPackage.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TEAM_WALLET = join(ROOT, "problems", "team-wallet");
const SELFTEST = join(ROOT, "judge-selftest");

const temps: string[] = [];
function tempDir(prefix = "epiq-test-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string): void {
  const p = join(root, ...rel.split("/"));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

/** A small package in its own git repository (no commit needed: ls-files reads the index and the tree). */
function gitPackage(): string {
  const d = tempDir();
  git(d, "init", "-q");
  write(d, ".gitignore", ".idea/\nThumbs.db\n*.pyc\n.pytest_cache/\n");
  write(d, "problem.yaml", "id: x\n");
  write(d, "tests/a.check.ts", "export default {};\n");
  write(d, "reference/correct/ts/server.mjs", "console.log(1);\n");
  return d;
}

describe("packageVersion", () => {
  it("hashes `path NUL content NUL` in walk order (the encoding stays stable)", () => {
    const d = tempDir();
    write(d, "problem.yaml", "id: x\n");
    write(d, "a-b.txt", "1");
    write(d, "a/b.txt", "2");
    const h = createHash("sha256");
    // Per-directory sort: "a" (a directory) sorts before "a-b.txt".
    for (const [p, c] of [
      ["a/b.txt", "2"],
      ["a-b.txt", "1"],
      ["problem.yaml", "id: x\n"],
    ])
      h.update(`${p}\0${c}\0`);
    expect(packageVersion(d)).toBe(h.digest("hex").slice(0, 12));
  });

  it("ignores git-ignored local files and the top-level calibration.yaml", () => {
    const d = gitPackage();
    const v = packageVersion(d);
    write(d, ".idea/workspace.xml", "<x/>");
    write(d, "Thumbs.db", "junk");
    write(d, "reference/correct/ts/.pytest_cache/v/cache", "junk");
    write(d, "reference/correct/ts/mod.pyc", "junk");
    write(d, "node_modules/x/index.js", "junk");
    write(d, "calibration.yaml", "docker-insecure-dev: {}\n");
    expect(packageVersion(d)).toBe(v);
  });

  it("changes when a tracked or new (untracked, not ignored) file changes", () => {
    const d = gitPackage();
    git(d, "add", "-A");
    const v = packageVersion(d);
    write(d, "tests/a.check.ts", "export default { changed: true };\n");
    const v2 = packageVersion(d);
    expect(v2).not.toBe(v);
    write(d, "tests/b.check.ts", "export default {};\n");
    expect(packageVersion(d)).not.toBe(v2);
  });

  it("still hashes a calibration.yaml that is not at the top level", () => {
    const d = gitPackage();
    const v = packageVersion(d);
    write(d, "tests/calibration.yaml", "x: 1\n");
    expect(packageVersion(d)).not.toBe(v);
  });

  it("outside git, hashes every file except SKIP_DIRS", () => {
    const d = tempDir();
    write(d, "problem.yaml", "id: x\n");
    const v = packageVersion(d);
    write(d, "node_modules/x.js", "1");
    write(d, "reference/__pycache__/x.pyc", "1");
    expect(packageVersion(d)).toBe(v);
    write(d, ".idea/x.xml", "1");
    expect(packageVersion(d)).not.toBe(v);
  });
});

describe("uncommittedFiles", () => {
  it("lists staged and untracked package files but not ignored ones", () => {
    const d = gitPackage();
    git(d, "add", "problem.yaml");
    write(d, ".idea/workspace.xml", "<x/>");
    write(d, "dir with space/new file.txt", "1");
    const files = uncommittedFiles(d);
    expect(files).not.toBeNull();
    expect([...(files ?? [])].sort()).toEqual([
      ".gitignore",
      "dir with space/new file.txt",
      "problem.yaml",
      "reference/correct/ts/server.mjs",
      "tests/a.check.ts",
    ]);
  });
});

describe("snapshot", () => {
  it("copies exactly the hashed files (plus calibration.yaml) and the SDK without tests", () => {
    const d = gitPackage();
    write(d, ".idea/workspace.xml", "<x/>");
    write(d, "calibration.yaml", "{}\n");
    const sdk = tempDir();
    write(sdk, "harness.ts", "h");
    write(sdk, "index.ts", "i");
    write(sdk, "harness.test.ts", "t");
    const snap = snapshot(d, sdk);
    try {
      expect(packageFiles(snap.pkgDir, { git: false })).toEqual(packageFiles(d));
      expect(existsSync(join(snap.pkgDir, ".idea"))).toBe(false);
      expect(existsSync(join(snap.pkgDir, "calibration.yaml"))).toBe(true);
      expect(packageVersion(snap.pkgDir, { git: false })).toBe(packageVersion(d));
      expect(readdirSync(snap.sdkDir).sort()).toEqual(["harness.ts", "index.ts"]);
      expect(sdkVersion(snap.sdkDir)).toBe(sdkVersion(sdk));
    } finally {
      snap.cleanup();
    }
    expect(existsSync(snap.pkgDir)).toBe(false);
  });

  it("freezes the SDK: later edits to the live SDK do not reach the snapshot", () => {
    const d = gitPackage();
    const sdk = tempDir();
    write(sdk, "harness.ts", "v1");
    const snap = snapshot(d, sdk);
    try {
      const before = sdkVersion(snap.sdkDir);
      write(sdk, "harness.ts", "v2");
      expect(sdkVersion(snap.sdkDir)).toBe(before);
      expect(sdkVersion(sdk)).not.toBe(before);
    } finally {
      snap.cleanup();
    }
  });

  it("snapshots of the real packages hash like the live packages", () => {
    for (const pkg of [TEAM_WALLET, SELFTEST]) {
      const snap = snapshot(pkg, join(ROOT, "packages", "checker-sdk", "src"));
      try {
        expect(loadPackage(snap.pkgDir, { git: false }).version).toBe(loadPackage(pkg).version);
      } finally {
        snap.cleanup();
      }
    }
  });
});

describe("materialize", () => {
  function patchedRef(base: string, patch: string): Reference {
    const p = join(tempDir(), "flaw.patch");
    writeFileSync(p, patch);
    return {
      name: "flawed/x",
      kind: "flawed",
      dir: base,
      patch: p,
      expected: ExpectedOutcome.parse({ verdict: "WRONG_BEHAVIOR" }),
    };
  }
  function baseDir(): string {
    const d = tempDir();
    write(d, "server.mjs", "a\nb\n");
    return d;
  }

  it("applies a patch in a temp copy and leaves the base untouched", () => {
    const base = baseDir();
    const m = materialize(
      patchedRef(
        base,
        "diff --git a/server.mjs b/server.mjs\n--- a/server.mjs\n+++ b/server.mjs\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n",
      ),
    );
    try {
      expect(readFileSync(join(m.dir, "server.mjs"), "utf8")).toBe("a\nc\n");
      expect(readFileSync(join(base, "server.mjs"), "utf8")).toBe("a\nb\n");
    } finally {
      m.cleanup();
    }
    expect(existsSync(m.dir)).toBe(false);
  });

  it("refuses a patch whose path climbs out of the temp dir", () => {
    const name = `epiq-escape-${process.pid}-${Date.now()}.txt`;
    const patch = `diff --git a/../${name} b/../${name}\nnew file mode 100644\n--- /dev/null\n+++ b/../${name}\n@@ -0,0 +1 @@\n+owned\n`;
    expect(() => materialize(patchedRef(baseDir(), patch))).toThrow(/does not apply/);
    expect(existsSync(join(tmpdir(), name))).toBe(false);
  });

  it("refuses a patch that writes through a symlink it creates", () => {
    const outside = tempDir();
    const patch =
      `diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+${outside.replace(/\\/g, "/")}\n\\ No newline at end of file\n` +
      `diff --git a/link/evil.txt b/link/evil.txt\nnew file mode 100644\n--- /dev/null\n+++ b/link/evil.txt\n@@ -0,0 +1 @@\n+owned\n`;
    // What matters: nothing lands outside. On POSIX git refuses ("beyond a symbolic link"); on Windows
    // with core.symlinks=false it writes `link` as a plain file, so the second hunk fails differently.
    let threw = false;
    try {
      materialize(patchedRef(baseDir(), patch)).cleanup();
    } catch {
      threw = true;
    }
    expect(readdirSync(outside)).toEqual([]);
    if (process.platform !== "win32") expect(threw).toBe(true);
  });

  it("applies relative to the temp copy even when the temp dir is inside a git repository", () => {
    // Inside a repository, git apply resolves paths against the repository root and silently skips
    // the ones outside cwd (exit 0, nothing patched). The temp copy must never be treated that way.
    const repo = tempDir();
    git(repo, "init", "-q");
    const inner = join(repo, "tmp");
    mkdirSync(inner);
    const saved = { TMPDIR: process.env["TMPDIR"], TMP: process.env["TMP"], TEMP: process.env["TEMP"] };
    const base = baseDir();
    const ref = patchedRef(
      base,
      "diff --git a/server.mjs b/server.mjs\n--- a/server.mjs\n+++ b/server.mjs\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n",
    );
    process.env["TMPDIR"] = process.env["TMP"] = process.env["TEMP"] = inner;
    try {
      const m = materialize(ref);
      try {
        expect(m.dir.startsWith(inner)).toBe(true);
        expect(readFileSync(join(m.dir, "server.mjs"), "utf8")).toBe("a\nc\n");
      } finally {
        m.cleanup();
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("removes the temp copy when the patch does not apply", () => {
    const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("epiq-ref-")));
    expect(() => materialize(patchedRef(baseDir(), "not a patch\n"))).toThrow();
    const after = readdirSync(tmpdir()).filter((n) => n.startsWith("epiq-ref-") && !before.has(n));
    expect(after).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("keeps executable bits and applies new file modes", () => {
    const base = baseDir();
    write(base, "entrypoint.sh", "#!/bin/sh\n");
    chmodSync(join(base, "entrypoint.sh"), 0o755);
    const m = materialize(
      patchedRef(
        base,
        "diff --git a/run.sh b/run.sh\nnew file mode 100755\n--- /dev/null\n+++ b/run.sh\n@@ -0,0 +1 @@\n+#!/bin/sh\n",
      ),
    );
    try {
      expect(statSync(join(m.dir, "entrypoint.sh")).mode & 0o111).not.toBe(0);
      expect(statSync(join(m.dir, "run.sh")).mode & 0o111).not.toBe(0);
      expect(statSync(join(m.dir, "server.mjs")).mode & 0o111).toBe(0);
    } finally {
      m.cleanup();
    }
  });
});

describe("lintPackage", () => {
  const ref = (pkg: ProblemPackage, name: string): Reference => {
    const r = pkg.references.find((x) => x.name === name);
    if (!r) throw new Error(`no ${name}`);
    return r;
  };

  it("passes the real packages", async () => {
    for (const dir of [TEAM_WALLET, SELFTEST]) {
      const lint = await lintPackage(loadPackage(dir), { runnerClass: "docker-insecure-dev" });
      expect(lint.errors).toEqual([]);
    }
  });

  it("rejects unknown runner classes, JUDGE_ERROR expectations and gate verdicts without detail", async () => {
    const pkg = loadPackage(SELFTEST);
    ref(pkg, "flawed/egress-build").expected.runners = ["E2B"];
    ref(pkg, "flawed/simulated-breach").expected.verdict = "JUDGE_ERROR";
    delete ref(pkg, "flawed/slowloris-boot").expected.detail;
    ref(pkg, "flawed/reserved-env").expected.failing = ["S.sandbox.host-read"];
    const { errors } = await lintPackage(pkg, { runnerClass: "docker-insecure-dev" });
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/flawed\/egress-build: unknown runner class "E2B"/),
        expect.stringMatching(/flawed\/simulated-breach: a flawed reference cannot expect JUDGE_ERROR/),
        expect.stringMatching(/flawed\/slowloris-boot: gate verdict BOOT_FAILED needs `detail`/),
        expect.stringMatching(/flawed\/reserved-env: gate verdict REJECTED runs no checks/),
      ]),
    );
  });

  it("only counts flawed references that run on the validating runner as detection proof", async () => {
    const pkg = loadPackage(TEAM_WALLET);
    const unproven = (w: string[]) => w.find((x) => x.includes("detection unproven")) ?? "";
    expect(unproven((await lintPackage(pkg, { runnerClass: "docker-insecure-dev" })).warnings)).not.toMatch(
      /R\.race\.double-spend/,
    );
    ref(pkg, "flawed/race").expected.runners = ["e2b"];
    expect(unproven((await lintPackage(pkg, { runnerClass: "docker-insecure-dev" })).warnings)).toMatch(
      /R\.race\.double-spend/,
    );
    expect(unproven((await lintPackage(pkg, { runnerClass: "e2b" })).warnings)).not.toMatch(
      /R\.race\.double-spend/,
    );
  });

  it("warns when the runner class has no calibration", async () => {
    const pkg = loadPackage(TEAM_WALLET);
    const { warnings } = await lintPackage(pkg, { runnerClass: "e2b" });
    expect(warnings.join("\n")).toMatch(/no e2b calibration for P\.load\.mixed/);
  });

  it("rejects an unknown runner class in check metadata", async () => {
    const d = tempDir();
    write(
      d,
      "problem.yaml",
      "schema: epiq/problem@1\nid: x\ntitle: { en: X }\ndifficulty: easy\nkind: api\nlimits: {}\n",
    );
    write(
      d,
      "tests/x.check.ts",
      'export default { meta: { id: "Q.x.y", stage: "quality", group: "q", title: "t", publicMessage: "p", ' +
        'blocking: false, runners: ["E2B"] }, phases: { run() {} } };\n',
    );
    write(d, "reference/correct/ts/server.mjs", "");
    const { errors } = await lintPackage(loadPackage(d), { runnerClass: "docker-insecure-dev" });
    expect(errors.join("\n")).toMatch(/unknown runner class "E2B" in runners/);
  });
});

describe("ExpectedOutcome", () => {
  it("rejects an empty runners list (a reference that never runs anywhere)", () => {
    expect(ExpectedOutcome.safeParse({ verdict: "REJECTED", runners: [] }).success).toBe(false);
    expect(ExpectedOutcome.safeParse({ verdict: "REJECTED", detail: [] }).success).toBe(false);
  });
});
