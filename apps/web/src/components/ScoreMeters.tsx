import { SCORE_BUCKETS, formatPoints } from "@/lib/reports";
import type { ViewReport } from "@/lib/types";

/** A meter list: one row per score bucket, each against its own maximum. */
export function ScoreMeters({ score }: { score: ViewReport["score"] }) {
  return (
    <ul className="meters">
      {SCORE_BUCKETS.map((b) => {
        const value = score[b.key];
        const pct = Math.max(0, Math.min(100, (value / b.max) * 100));
        const state = value >= b.max ? "meter-full" : value <= 0 ? "meter-zero" : "meter-partial";
        return (
          <li key={b.key} className={`meter-row ${state}`}>
            <span className="meter-name">{b.label}</span>
            <span
              className="meter-track"
              role="meter"
              aria-label={`${b.label} points`}
              aria-valuemin={0}
              aria-valuemax={b.max}
              aria-valuenow={value}
              aria-valuetext={`${formatPoints(value)} of ${b.max}`}
            >
              <span className="meter-fill" style={{ width: `${pct}%`, display: "block" }} />
            </span>
            <span className="meter-figure">
              {formatPoints(value)}
              <span> / {b.max}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
