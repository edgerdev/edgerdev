/**
 * Operation status advancement (spec §5, lifted from Spindle):
 * - `completed` is sticky;
 * - `failed` only moves to `processing`, and only on authoritative progress (a provider webhook or poll);
 * - `processing` and `review` never go back to `created`, `submitting`, `awaiting_payment` or `expired`.
 * Everything else is allowed. `canAdvance` is the single gate every status write goes through.
 */
import type { OpStatus } from "./db.js";

const EARLY: ReadonlySet<OpStatus> = new Set(["created", "submitting", "awaiting_payment", "expired"]);

/** True when an operation may move from `from` to `to`. Moving to the same status is a no-op, not a move. */
export function canAdvance(from: OpStatus, to: OpStatus, authoritative: boolean): boolean {
  if (from === to) return false;
  if (from === "completed") return false;
  if (from === "failed") return to === "processing" && authoritative;
  if ((from === "processing" || from === "review") && EARLY.has(to)) return false;
  return true;
}

/** Final statuses: the reconcile loop stops looking at these. */
export const TERMINAL: ReadonlySet<OpStatus> = new Set(["completed", "failed", "expired"]);
