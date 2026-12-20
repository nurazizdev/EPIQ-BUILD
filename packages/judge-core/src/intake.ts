/**
 * Stage 0 repository sanity (JUDGE_SPEC §5, THREAT_MODEL §6): size and file-count limits, path rules,
 * and symlinks. Runs on a manifest, before the judge reads a single file of the submission, so a hostile
 * repository can't make the control plane read its own files (e.g. `compose.yaml -> /etc/shadow`).
 */
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { isSafeRelativePath } from "./composeProfile.ts";

export interface SubmissionEntry {
  /** POSIX path relative to the repository root. */
  path: string;
  type: "file" | "dir" | "symlink" | "other";
  /** Bytes, for files. */
  size: number;
  /** Raw link text, for symlinks. */
  linkTarget?: string;
}

export interface SubmissionManifest {
  entries: SubmissionEntry[];
  /** The listing stopped early because the repository has more than `maxEntries` entries. */
  truncated: boolean;
}

export const INTAKE_LIMITS = {
  maxBytes: 50 * 1024 * 1024,
  maxFiles: 5_000,
  /** Files, symlinks and directories together; bounds the cost of listing a hostile repository. */
  maxEntries: 10_000,
  maxPathLength: 1_024,
  maxSegmentLength: 255,
} as const;

export type IntakeLimits = { [K in keyof typeof INTAKE_LIMITS]: number };

const MAX_REPORTED = 10;
// Control characters, backslashes (Windows separators smuggled into names) and other characters that
// break shells and tar on the way into the sandbox.
const hasBadChars = (s: string) =>
  [...s].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f || ch === "\\");

/** Problems with the repository as a whole. Empty means the manifest is acceptable. */
export function checkManifest(manifest: SubmissionManifest, limits: IntakeLimits = INTAKE_LIMITS): string[] {
  const { entries } = manifest;
  const errors: string[] = [];
  // A truncated listing proves nothing about the rest of the tree (a huge file or an escaping symlink
  // can sort after thousands of empty directories): reject it outright.
  if (manifest.truncated || entries.length > limits.maxEntries)
    errors.push(`repository has more than ${limits.maxEntries} files and directories`);
  const perEntry: string[] = [];
  let files = 0;
  let bytes = 0;

  for (const e of entries) {
    const p = e.path;
    if (hasBadChars(p))
      perEntry.push(`${JSON.stringify(p)}: path contains control characters or backslashes`);
    else if (!isSafeRelativePath(p) || p.split("/").includes(".."))
      perEntry.push(`${JSON.stringify(p)}: path must be relative and stay inside the repository`);
    else if (p.length > limits.maxPathLength)
      perEntry.push(`${p.slice(0, 80)}…: path is longer than ${limits.maxPathLength}`);
    else if (p.split("/").some((s) => s.length > limits.maxSegmentLength))
      perEntry.push(`${p.slice(0, 80)}…: a path segment is longer than ${limits.maxSegmentLength}`);

    switch (e.type) {
      case "file":
        files += 1;
        bytes += e.size;
        break;
      case "symlink": {
        files += 1;
        const t = e.linkTarget ?? "";
        const resolved = posix.normalize(posix.join(posix.dirname(p), t));
        if (
          t === "" ||
          t.startsWith("/") ||
          hasBadChars(t) ||
          !isSafeRelativePath(resolved) ||
          resolved === "."
        )
          perEntry.push(`${p}: symlink points outside the repository (${JSON.stringify(t)})`);
        break;
      }
      case "other":
        perEntry.push(`${p}: special files (devices, sockets, FIFOs) are not allowed`);
        break;
      case "dir":
        break;
    }
  }

  if (files > limits.maxFiles) errors.push(`repository has more than ${limits.maxFiles} files`);
  if (bytes > limits.maxBytes)
    errors.push(
      `repository is larger than ${Math.round(limits.maxBytes / 1024 / 1024)} MB (${(bytes / 1024 / 1024).toFixed(1)} MB)`,
    );
  errors.push(...perEntry.slice(0, MAX_REPORTED));
  if (perEntry.length > MAX_REPORTED)
    errors.push(`… and ${perEntry.length - MAX_REPORTED} more path problems`);
  return errors;
}

/**
 * Manifest of a local directory, without following symlinks. Stops (truncated) once it has seen more than
 * `maxEntries` entries, so a repository with a million files costs no more than one with ten thousand.
 */
export function manifestFromDir(
  root: string,
  ignore: (rel: string) => boolean,
  limits: IntakeLimits = INTAKE_LIMITS,
): SubmissionManifest {
  const out: SubmissionEntry[] = [];
  let truncated = false;
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (out.length > limits.maxEntries) {
        truncated = true;
        return;
      }
      const abs = join(dir, name);
      const rel = relative(root, abs).split(sep).join("/");
      if (ignore(rel)) continue;
      const st = lstatSync(abs);
      if (st.isSymbolicLink())
        out.push({ path: rel, type: "symlink", size: 0, linkTarget: readlinkSync(abs) });
      else if (st.isDirectory()) {
        out.push({ path: rel, type: "dir", size: 0 });
        walk(abs);
      } else if (st.isFile()) out.push({ path: rel, type: "file", size: st.size });
      else out.push({ path: rel, type: "other", size: 0 });
    }
  };
  walk(root);
  return { entries: out, truncated };
}

/**
 * Read a file of a local submission, refusing anything that resolves outside the root (defence in depth:
 * checkManifest already rejects escaping symlinks). Returns null if missing or not a regular file.
 */
export function readSubmissionFile(root: string, rel: string): string | null {
  if (!isSafeRelativePath(rel)) return null;
  let real: string;
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
    real = realpathSync(join(root, ...rel.split("/")));
  } catch {
    return null;
  }
  const inside = relative(realRoot, real);
  if (inside === "" || inside.startsWith("..") || inside.split(sep)[0] === "..") return null;
  if (!lstatSync(real).isFile()) return null;
  return readFileSync(real, "utf8");
}
