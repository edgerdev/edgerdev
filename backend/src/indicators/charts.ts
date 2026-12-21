/**
 * STTMA chart keys and knob validation (spec §4.3.5, §4.3.7). Mirrors apps/web/src/desk/sttma/presets.ts
 * (checkParams); a root test keeps the two and the Official v1 payload in step.
 */
export const COINS = ["BTC", "ETH", "SOL"] as const;
export const FRAMES = ["5M", "15M", "4H", "1D"] as const;
export type Coin = (typeof COINS)[number];
export type Frame = (typeof FRAMES)[number];
export const CHART_KEYS: readonly string[] = FRAMES.flatMap((f) => COINS.map((c) => `${c}_${f}`));

const RANGES: Readonly<Record<string, readonly [number, number]>> = {
  st_periods: [1, 200],
  st_mult: [0.1, 50],
  fst_periods: [1, 200],
  fst_mult: [0.1, 50],
  tma_period: [2, 500],
  tma_atr_mult: [0.1, 20],
  tma_atr_period: [1, 500],
  rsi_period: [2, 200],
  rsi_ob: [50, 99],
  rsi_os: [1, 50],
  autosl_pct: [0.1, 50],
  lock_trigger_pct: [0.1, 50],
  lock_pct: [0, 50],
};
const FLAGS = ["lock_enabled", "trend_band_touch", "fade_band_touch", "fade_entries"] as const;
const KNOWN = new Set([...Object.keys(RANGES), ...FLAGS, "stop_type"]);

/** One chart's knobs: the first problem, or "". */
export function checkChart(x: unknown): string {
  if (!x || typeof x !== "object" || Array.isArray(x)) return "not an object";
  const c = x as Record<string, unknown>;
  for (const k of Object.keys(c)) if (!KNOWN.has(k)) return `unknown knob ${k}`;
  for (const [k, [min, max]] of Object.entries(RANGES)) {
    const v = c[k];
    if (v === null && (k === "lock_trigger_pct" || k === "lock_pct") && c.lock_enabled === false) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) return `${k} out of range`;
  }
  for (const k of FLAGS) if (typeof c[k] !== "boolean") return `${k} must be true or false`;
  if (c.stop_type !== "real" && c.stop_type !== "close") return "stop_type must be real or close";
  return "";
}

/** A preset's charts: a map of chart key to knobs; at least one chart, only known keys. "" when good. */
export function checkCharts(x: unknown, needAll = false): string {
  if (!x || typeof x !== "object" || Array.isArray(x)) return "charts must be an object";
  const keys = Object.keys(x);
  if (keys.length === 0) return "charts is empty";
  for (const k of keys) {
    if (!CHART_KEYS.includes(k)) return `unknown chart ${k}`;
    const why = checkChart((x as Record<string, unknown>)[k]);
    if (why) return `${k}: ${why}`;
  }
  if (needAll && keys.length !== CHART_KEYS.length) return "every chart is needed";
  return "";
}
