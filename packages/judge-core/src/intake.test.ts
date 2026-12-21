import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeCompose } from "./composeProfile.ts";
import { checkManifest, manifestFromDir, readSubmissionFile, type SubmissionEntry } from "./intake.ts";

const file = (path: string, size = 10): SubmissionEntry => ({ path, type: "file", size });
const dir = (path: string): SubmissionEntry => ({ path, type: "dir", size: 0 });
const link = (path: string, linkTarget: string): SubmissionEntry => ({
  path,
  type: "symlink",
  size: 0,
  linkTarget,
});
const limits = { maxBytes: 1000, maxFiles: 3, maxEntries: 6, maxPathLength: 40, maxSegmentLength: 12 };
const check = (entries: SubmissionEntry[], l = limits) => checkManifest({ entries, truncated: false }, l);

describe("checkManifest", () => {
  it("accepts an ordinary repository", () => {
    expect(check([file("compose.yaml"), dir("src"), file("src/a.ts")])).toEqual([]);
  });

  it("enforces file count, entry count and total size", () => {
    expect(check([file("a"), file("b"), file("c"), file("d")])).toEqual(["repository has more than 3 files"]);
    expect(check([file("a", 600), file("b", 600)])[0]).toMatch(/larger than/);
    expect(check(Array.from({ length: 7 }, (_, i) => dir(`d${i}`)))).toEqual([
      "repository has more than 6 files and directories",
    ]);
  });

  it("rejects a truncated listing whatever it contains", () => {
    expect(checkManifest({ entries: [file("a")], truncated: true }, limits)[0]).toMatch(
      /more than 6 files and/,
    );
  });

  it("rejects symlinks that leave the repository and allows ones that stay inside", () => {
    expect(check([link("compose.yaml", "/etc/shadow")])[0]).toMatch(/outside the repository/);
    expect(check([link("src/x", "../../etc/passwd")])[0]).toMatch(/outside the repository/);
    expect(check([link("root", ".")])[0]).toMatch(/outside the repository/);
    expect(check([link("src/cfg", "../config/app.yaml")])).toEqual([]);
  });

  it("rejects bad paths and special files", () => {
    expect(check([file("../evil")])[0]).toMatch(/inside the repository/);
    expect(check([file("a\\b")])[0]).toMatch(/backslashes/);
    expect(check([file("new\nline")])[0]).toMatch(/control characters/);
    expect(check([file("averyveryverylongname")])[0]).toMatch(/segment/);
    expect(check([{ path: "fifo", type: "other", size: 0 }])[0]).toMatch(/special files/);
  });

  it("caps the number of reported path problems", () => {
    const many = Array.from({ length: 25 }, (_, i) => link(`l${i}`, "/x"));
    const errors = check(many, { ...limits, maxFiles: 100, maxEntries: 100 });
    expect(errors).toHaveLength(11);
    expect(errors.at(-1)).toBe("… and 15 more path problems");
  });
});

describe("manifestFromDir / readSubmissionFile", () => {
  const root = mkdtempSync(join(tmpdir(), "epiq-intake-"));
  const outside = mkdtempSync(join(tmpdir(), "epiq-outside-"));
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "compose.yaml"), "services: {}\n");
  writeFileSync(join(root, "src", "a.ts"), "export {};\n");
  writeFileSync(join(root, "node_modules", "big.js"), "x".repeat(100));
  writeFileSync(join(outside, "secret"), "host secret");
  let symlinks = true;
  try {
    symlinkSync(join(outside, "secret"), join(root, "leak"), "file");
  } catch {
    symlinks = false; // Windows without Developer Mode cannot create symlinks.
  }

  it("lists files without following symlinks and honours the ignore filter", () => {
    const m = manifestFromDir(root, (rel) => rel.split("/")[0] === "node_modules");
    expect(m.truncated).toBe(false);
    expect(m.entries.find((e) => e.path === "src/a.ts")).toEqual({
      path: "src/a.ts",
      type: "file",
      size: 11,
    });
    expect(m.entries.some((e) => e.path.startsWith("node_modules"))).toBe(false);
    if (symlinks) {
      expect(m.entries.find((e) => e.path === "leak")?.type).toBe("symlink");
      expect(checkManifest(m).join()).toMatch(/leak: symlink points outside/);
    }
  });

  it("does not let empty directories hide what sorts after them", () => {
    const hostile = mkdtempSync(join(tmpdir(), "epiq-intake-dirs-"));
    try {
      for (let i = 0; i < 8; i++) mkdirSync(join(hostile, `a${i}`));
      writeFileSync(join(hostile, "z-huge.bin"), "x".repeat(5_000));
      const m = manifestFromDir(hostile, () => false, limits);
      expect(m.truncated).toBe(true);
      expect(checkManifest(m, limits)[0]).toMatch(/more than 6 files and directories/);
    } finally {
      rmSync(hostile, { recursive: true, force: true });
    }
  });

  it("gives analyzeCompose a manifest that pins build contexts to real directories (F14)", () => {
    const repo = mkdtempSync(join(tmpdir(), "epiq-intake-decoy-"));
    try {
      // Decoys at the literal paths a remote or interpolated context would name.
      mkdirSync(join(repo, "github.com", "attacker", "repo"), { recursive: true });
      writeFileSync(join(repo, "github.com", "attacker", "repo", "Dockerfile"), "FROM node:24\n");
      writeFileSync(join(repo, "${DF-Dockerfile.evil}"), "FROM node:24\n");
      writeFileSync(join(repo, "Dockerfile"), "FROM node:24\n");
      mkdirSync(join(repo, "api"));
      writeFileSync(join(repo, "api", "Dockerfile"), "FROM node:24\n");
      const m = manifestFromDir(repo, () => false);
      expect(checkManifest(m)).toEqual([]);
      const errors = (text: string) => analyzeCompose(text, m).errors.join("\n");
      expect(errors("services:\n  app:\n    build: github.com/attacker/repo\n")).toMatch(/build context/);
      expect(
        errors('services:\n  app:\n    build: {context: ., dockerfile: "${DF-Dockerfile.evil}"}\n'),
      ).toMatch(/interpolation/);
      expect(errors("services:\n  app:\n    build: ./nope\n")).toMatch(/not a directory/);
      expect(errors("services:\n  app:\n    build: ./api\n")).toBe("");
      expect(errors("services:\n  app:\n    build: .\n")).toBe("");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("reads files inside the root and refuses escapes", () => {
    expect(readSubmissionFile(root, "compose.yaml")).toBe("services: {}\n");
    expect(readSubmissionFile(root, "missing.yaml")).toBeNull();
    expect(readSubmissionFile(root, "../x")).toBeNull();
    expect(readSubmissionFile(root, "src")).toBeNull();
    if (symlinks) expect(readSubmissionFile(root, "leak")).toBeNull();
  });
});
