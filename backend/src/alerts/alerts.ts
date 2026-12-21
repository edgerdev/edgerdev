/**
 * Error and risk alerts to the Telegram alert group (playbook 06b, SPEC_NOTES N-056).
 *
 * - Two kinds: a one-off event (a failed top-up, a screening hit) and a condition that opens and later clears
 *   (Redis down, reconcile stuck). A condition posts once when it opens and once when it clears; an open red
 *   condition repeats every 30 minutes. Open conditions are kept in the store, so a restart does not post twice.
 * - Every alarm type is rate-limited: the same event name posts at most once per `eventWindowMs` (15 min by
 *   default); the next post says how many more happened in between.
 * - Quiet periods: while Redis or Postgres is down, alarms that follow from it are held (posted as a count when
 *   the outage clears) so one outage is one alert. Emergencies are never held.
 * - Posts are plain text with short labelled lines. Text goes through `redact` first: no keys, tokens, full
 *   addresses or URLs with secrets can leave the server.
 * - Delivery: 15 s timeout; on 429 wait `retry_after` (+1 s, at least 1 s, 5 s if missing), up to 4 tries;
 *   network errors back off 2, 4, 6 s. At most 18 posts a minute per group. A post that still fails stays in the
 *   queue and is retried on the next drain; it is never dropped silently.
 * - Only the alert group is used. The staff group slot (STAFF_CHAT_ID) exists and stays empty for now.
 */
import type { FetchLike } from "../lib/fetcher.js";
import type { Store } from "../lib/store.js";

export const PROJECT_NAME = "EDGER ONE";
export type Level = "red" | "yellow";
export type AlertInfo = { what: string; where: string; action: string };

export interface AlertSink {
  /** A one-off alarm. Rate-limited per name. */
  event(name: string, info: AlertInfo, level?: Level): void;
  /** A condition starts (posts once). */
  open(name: string, info: AlertInfo, level?: Level): void;
  /** A condition ends (posts once, if it was open). */
  clear(name: string, reason: string): void;
}

/** A sink that posts nothing (alerts not configured, and most tests). */
export const NO_ALERTS: AlertSink = { event: () => undefined, open: () => undefined, clear: () => undefined };

/** Removes anything secret-looking from alert text (playbook 06b redact step). */
export function redact(text: string): string {
  return (
    text
      // Telegram bot tokens, bearer tokens, long hex or base64 secrets
      .replace(/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, "[removed]")
      .replace(/bearer\s+\S+/gi, "bearer [removed]")
      .replace(/\b0x[0-9a-fA-F]{64,}\b/g, "[removed]")
      // EVM and TRON addresses shortened to 0x1234…abcd
      .replace(/\b(0x[0-9a-fA-F]{4})[0-9a-fA-F]{32}([0-9a-fA-F]{4})\b/g, "$1…$2")
      .replace(/\b(T[1-9A-HJ-NP-Za-km-z]{3})[1-9A-HJ-NP-Za-km-z]{26}([1-9A-HJ-NP-Za-km-z]{4})\b/g, "$1…$2")
      // URLs keep scheme and host only (no paths, keys or query strings)
      .replace(/\b(https?:\/\/[^/\s?#]+)[^\s]*/g, "$1")
      .replace(/\b(izpk|sk|pk)_(live|test)_[A-Za-z0-9]+/g, "[removed]")
      .slice(0, 1500)
  );
}

/** The post text: first line, then short labelled lines (project, what happened, where, what to do). */
export function formatAlert(kind: "alert" | "still" | "cleared", name: string, info: AlertInfo | null, level: Level, extra = ""): string {
  if (kind === "cleared") return redact(`🟢 CLEARED · ${name}\nProject: ${PROJECT_NAME}\n(${extra})`);
  const icon = level === "red" ? "🔴" : "🟡";
  const head = kind === "still" ? `${icon} STILL OPEN · ${name}` : `${icon} ALERT · ${name}`;
  const lines = [head, `Project: ${PROJECT_NAME}`, "", `What happened: ${info?.what ?? ""}${extra ? ` ${extra}` : ""}`, `Where: ${info?.where ?? ""}`, `What to do: ${info?.action ?? ""}`];
  return redact(lines.join("\n"));
}

/** Per-type quiet windows shorter than the default: a BIN flip and its flip back must both be seen. */
const EVENT_WINDOW_MS: Record<string, number> = { "bin-switch": 60_000 };

/** Alarms that follow from a store outage and are held while it lasts (quiet periods). */
const DEPENDS_ON: Record<string, readonly string[]> = {
  "reconcile-stuck": ["postgres-down", "redis-down"],
  "topup-failed": ["postgres-down"],
  "issuance-failed": ["postgres-down"],
  "webhook-signature-failures": [],
};

export type TelegramOptions = {
  token: string;
  chatId: string;
  /** Unused for now: the staff group gets nothing until it is set up (SPEC_NOTES N-056). */
  staffChatId?: string;
  fetch: FetchLike;
  store: Store;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: { warn(m: string): void };
  eventWindowMs?: number;
  repeatRedMs?: number;
  perMinute?: number;
};

type OpenState = { level: Level; since: number; lastPost: number; info: AlertInfo };

export function createAlerts(o: TelegramOptions) {
  const eventWindowMs = o.eventWindowMs ?? 15 * 60_000;
  const repeatRedMs = o.repeatRedMs ?? 30 * 60_000;
  const perMinute = o.perMinute ?? 18;
  const queue: string[] = [];
  const lastEvent = new Map<string, { at: number; skipped: number }>();
  const held = new Map<string, number>();
  const openNow = new Map<string, OpenState>();
  const sent: number[] = [];
  let draining: Promise<void> | null = null;
  const enabled = o.token !== "" && o.chatId !== "";
  const openKey = (name: string) => `alerts:open:${name}`;

  async function post(text: string): Promise<boolean> {
    const url = `https://api.telegram.org/bot${o.token}/sendMessage`;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await o.fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: o.chatId, text, disable_web_page_preview: true }),
          signal: AbortSignal.timeout(15_000),
        });
        if (res.ok) return true;
        if (res.status === 429) {
          const body = (await res.json().catch(() => ({}))) as { parameters?: { retry_after?: number } };
          const wait = body.parameters?.retry_after;
          await o.sleep(Math.max(1, typeof wait === "number" ? wait + 1 : 5) * 1000);
          continue;
        }
        // a 4xx other than 429 will not get better by retrying (bad chat id, bot removed)
        o.log.warn(`alert not delivered: Telegram answered ${String(res.status)}`);
        return res.status < 500 ? true : false;
      } catch {
        await o.sleep((attempt + 1) * 2000);
      }
    }
    return false;
  }

  function drain(): Promise<void> {
    if (!enabled) {
      queue.length = 0;
      return Promise.resolve();
    }
    draining ??= (async () => {
      while (queue.length) {
        const now = o.now();
        while (sent.length && now - (sent[0] ?? 0) > 60_000) sent.shift();
        if (sent.length >= perMinute) {
          await o.sleep(60_000 - (now - (sent[0] ?? now)) + 10);
          continue;
        }
        const text = queue[0] ?? "";
        const ok = await post(text);
        if (!ok) {
          o.log.warn("alert not delivered yet; kept in the queue for the next try");
          return;
        }
        queue.shift();
        sent.push(o.now());
      }
    })().finally(() => {
      draining = null;
    });
    return draining;
  }

  const send = (text: string) => {
    queue.push(text);
    void drain();
  };

  const heldBy = (name: string) => (DEPENDS_ON[name] ?? []).find((d) => openNow.has(d));

  const sink: AlertSink = {
    event(name, info, level = "yellow") {
      if (level === "yellow" && heldBy(name)) {
        held.set(name, (held.get(name) ?? 0) + 1);
        return;
      }
      const now = o.now();
      const last = lastEvent.get(name);
      if (last && now - last.at < (EVENT_WINDOW_MS[name] ?? eventWindowMs)) {
        last.skipped++;
        return;
      }
      const extra = last?.skipped ? `(${String(last.skipped)} more since the last post.)` : "";
      lastEvent.set(name, { at: now, skipped: 0 });
      send(formatAlert("alert", name, info, level, extra));
    },
    open(name, info, level = "red") {
      if (openNow.has(name)) return;
      if (level === "yellow" && heldBy(name)) {
        held.set(name, (held.get(name) ?? 0) + 1);
        return;
      }
      const now = o.now();
      openNow.set(name, { level, since: now, lastPost: now, info });
      void (async () => {
        // a condition already open before a restart is not posted again
        const first = await o.store.setIfAbsent(openKey(name), String(now), 7 * 86_400).catch(() => true);
        if (first) send(formatAlert("alert", name, info, level));
      })();
    },
    clear(name, reason) {
      const st = openNow.get(name);
      if (!st) {
        // open before a restart: clear the stored mark and post the end
        void o.store
          .take(openKey(name))
          .then((was) => {
            if (was) send(formatAlert("cleared", name, null, "yellow", reason));
          })
          .catch(() => undefined);
        return;
      }
      openNow.delete(name);
      void o.store.del(openKey(name)).catch(() => undefined);
      const mins = Math.max(1, Math.round((o.now() - st.since) / 60_000));
      send(formatAlert("cleared", name, null, st.level, `${reason}, after ${String(mins)}m`));
      // alarms held during this outage are reported as one count
      for (const [h, n] of held) {
        if (!heldBy(h)) {
          held.delete(h);
          send(formatAlert("alert", h, { what: `${String(n)} ${h} alarm(s) were held while ${name} was open.`, where: "backend", action: "Dev checks they have settled." }, "yellow"));
        }
      }
    },
  };

  return {
    sink,
    enabled,
    /** Repeats open red conditions every 30 minutes; called by the monitor. */
    repeat(): void {
      const now = o.now();
      for (const [name, st] of openNow) {
        if (st.level !== "red" || now - st.lastPost < repeatRedMs) continue;
        st.lastPost = now;
        send(formatAlert("still", name, st.info, "red", `Still open after ${String(Math.round((now - st.since) / 60_000))}m.`));
      }
    },
    /** Posts one message now and waits for delivery (the owner's one test alert). */
    async test(text: string): Promise<boolean> {
      if (!enabled) return false;
      return post(redact(text));
    },
    flush: drain,
    pending: () => queue.length,
  };
}
export type Alerts = ReturnType<typeof createAlerts>;
