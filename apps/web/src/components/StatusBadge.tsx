import { OUTCOMES, VERDICTS } from "@/lib/reports";
import type { Outcome, Verdict } from "@/lib/types";
import { ToneIcon } from "./icons";

export function VerdictBadge({ verdict, large = false }: { verdict: Verdict; large?: boolean }) {
  const v = VERDICTS[verdict];
  return (
    <span className={`status tone-${v.tone}${large ? " status-lg" : ""}`}>
      <ToneIcon tone={v.tone} size={large ? 18 : 16} />
      {v.label}
    </span>
  );
}

export function OutcomeIcon({ outcome }: { outcome: Outcome }) {
  const o = OUTCOMES[outcome];
  return (
    <span className={`icon-tone tone-${o.tone}`} role="img" aria-label={o.label} title={o.label}>
      <ToneIcon tone={o.tone} size={18} />
    </span>
  );
}
