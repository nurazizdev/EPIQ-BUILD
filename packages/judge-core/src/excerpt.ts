/**
 * Log excerpts for gate messages, JudgeError details and debug output (JUDGE_SPEC §9: build logs are
 * truncated to 64 KB). Exec output is captured up to several MiB per stream, and a hostile build can print
 * one multi-megabyte line, so a line count alone does not bound an excerpt: it is capped in bytes too.
 */

export const LOG_EXCERPT_BYTES = 64 * 1024;
const TRUNCATED = "…[truncated]\n";

/** The last `lines` lines of `text`, then at most the last `maxBytes` UTF-8 bytes of those. */
export function tail(text: string, lines: number, maxBytes = LOG_EXCERPT_BYTES): string {
  // Look at no more than a few times the byte budget: lines past that are cut off anyway.
  const trimmed = text.trimEnd();
  const window = trimmed.length > maxBytes * 4 ? trimmed.slice(-maxBytes * 4) : trimmed;
  const out = window.split("\n").slice(-lines).join("\n");
  if (Buffer.byteLength(out, "utf8") <= maxBytes) return out;
  const buf = Buffer.from(out, "utf8");
  let start = buf.length - Math.max(0, maxBytes - Buffer.byteLength(TRUNCATED, "utf8"));
  // Never start in the middle of a multi-byte character.
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return TRUNCATED + buf.subarray(start).toString("utf8");
}
