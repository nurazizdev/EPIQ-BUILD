/** Money is handled as integer cents end to end. Never floats. */

const AMOUNT = /^(0|[1-9]\d{0,8})(\.\d{1,2})?$/;
export const MAX_AMOUNT_CENTS = 100_000_000; // 1,000,000.00

/** Parse a positive decimal string with at most 2 decimals into cents, or null if invalid. */
export function parseAmount(value: unknown): number | null {
  if (typeof value !== "string" || !AMOUNT.test(value)) return null;
  const [whole, frac = ""] = value.split(".");
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  if (cents <= 0 || cents > MAX_AMOUNT_CENTS) return null;
  return cents;
}

export function formatCents(cents: number): string {
  const whole = Math.floor(cents / 100);
  const frac = String(cents % 100).padStart(2, "0");
  return `${whole}.${frac}`;
}
