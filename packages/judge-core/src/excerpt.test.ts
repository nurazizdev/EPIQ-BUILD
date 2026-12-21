import { describe, expect, it } from "vitest";
import { LOG_EXCERPT_BYTES, tail } from "./excerpt.ts";

describe("tail", () => {
  it("keeps short output unchanged apart from trailing whitespace", () => {
    expect(tail("a\nb\nc\n\n", 10)).toBe("a\nb\nc");
    expect(tail("a\nb\nc", 2)).toBe("b\nc");
  });

  it("caps a single multi-megabyte line in bytes", () => {
    const out = tail("x".repeat(8_000_000), 25);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(LOG_EXCERPT_BYTES);
    expect(out.startsWith("…[truncated]\n")).toBe(true);
  });

  it("caps many long lines in bytes and keeps the end", () => {
    const text = Array.from({ length: 200 }, (_, i) => `${i}:${"y".repeat(40_000)}`).join("\n") + "\nLAST";
    const out = tail(text, 200);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(LOG_EXCERPT_BYTES);
    expect(out.endsWith("\nLAST")).toBe(true);
  });

  it("honours a smaller byte budget and never splits a multi-byte character", () => {
    const out = tail("ж".repeat(10_000), 5, 1001);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(1001);
    expect(out).not.toContain("�");
  });

  it("is not fooled by a huge run of trailing whitespace", () => {
    expect(tail(`error: boom${" ".repeat(1_000_000)}`, 5)).toBe("error: boom");
  });
});
