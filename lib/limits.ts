import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { estimateCost } from "./account-usage";

/**
 * Limit budget — "how much of my Claude plan's limits have I burned, and will
 * this plan fit?"
 *
 * Anthropic doesn't publish exact caps, and the transcripts don't record a
 * "% used" figure. So we measure usage in one consistent unit (API-equivalent
 * dollars, which tracks how limits weigh Opus vs Sonnet vs Haiku) and learn the
 * cap from YOUR OWN history: every time Claude Code tells you "You've hit your
 * 5-hour / weekly limit", it writes a synthetic `rate_limit` record into the
 * transcript. The usage just before each hit is a real sample of your cap.
 *
 * No hits yet → no invented numbers. We show your busiest past window as a
 * reference, and the user can type a cap in by hand.
 *
 * 100% local: reads ~/.claude/projects only.
 */

const BLOCK_MS = 5 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export type LimitKind = "5h" | "weekly";

export interface LimitHit {
  at: string;
  kind: LimitKind;
  text: string;
  /** usage in the matching window at the moment of the hit (API-equiv USD) */
  usageAtHit: number;
}

export interface WindowStatus {
  /** API-equivalent USD used in this window */
  used: number;
  /** cap learned from past hits (median), or null when never hit */
  observedCap: number | null;
  /** number of past hits the cap is learned from */
  capSamples: number;
  /** busiest comparable window in your history (reference when no cap) */
  peak: number;
  startsAt: string | null;
  resetsAt: string | null;
}

export interface FiveHourStatus extends WindowStatus {
  active: boolean;
  /** USD per hour since the window opened */
  burnPerHour: number;
  /** expected usage at window end if the current pace holds */
  projectedAtReset: number;
  /** when the cap is hit at the current pace (only if before reset) */
  projectedCapAt: string | null;
}

export interface LimitsSummary {
  fiveHour: FiveHourStatus;
  weekly: WindowStatus;
  hits: LimitHit[];
  messages: number;
  note: string;
}

interface Msg {
  ts: number;
  cost: number;
}

function median(xs: number[]): number | null {
  const s = xs.filter((x) => x > 0).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Classify a synthetic rate-limit message. Returns null for anything else. */
export function classifyLimitText(text: string): LimitKind | null {
  const t = text.toLowerCase();
  if (!/limit/.test(t)) return null;
  if (/week/.test(t)) return "weekly";
  if (/5-hour|five-hour|session limit|usage limit|limit reached|hit your limit/.test(t)) return "5h";
  return null;
}

async function listTranscripts(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, depth: number) {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) await walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
    }
  }
  await walk(root, 0);
  return out;
}

/**
 * Split messages into Claude-style 5-hour windows: a window opens at the first
 * message (floored to the hour) after the previous window expired.
 */
export function toBlocks(msgs: Msg[]): Array<{ start: number; end: number; used: number; msgs: Msg[] }> {
  const blocks: Array<{ start: number; end: number; used: number; msgs: Msg[] }> = [];
  for (const m of msgs) {
    const cur = blocks[blocks.length - 1];
    if (cur && m.ts < cur.end) {
      cur.used += m.cost;
      cur.msgs.push(m);
    } else {
      const start = Math.floor(m.ts / 3_600_000) * 3_600_000;
      blocks.push({ start, end: start + BLOCK_MS, used: m.cost, msgs: [m] });
    }
  }
  return blocks;
}

export async function readLimits(now = Date.now(), root = path.join(os.homedir(), ".claude", "projects")): Promise<LimitsSummary> {
  const files = await listTranscripts(root);
  const seen = new Set<string>();
  const msgs: Msg[] = [];
  const rawHits: Array<{ ts: number; kind: LimitKind; text: string }> = [];

  for (const f of files) {
    let raw: string;
    try {
      raw = await fs.readFile(f, "utf-8");
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.indexOf('"assistant"') === -1) continue;
      let o: any;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (o?.type !== "assistant") continue;
      const ts = o.timestamp ? Date.parse(o.timestamp) : NaN;
      if (isNaN(ts)) continue;
      const model: string = o.message?.model ?? "";

      // Limit-hit records: synthetic assistant message flagged rate_limit.
      if (model === "<synthetic>" || o.isApiErrorMessage) {
        if (o.error !== "rate_limit" && !o.isApiErrorMessage) continue;
        const content = o.message?.content;
        const text = Array.isArray(content)
          ? content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join(" ")
          : String(content ?? "");
        const kind = classifyLimitText(text);
        if (!kind) continue;
        const key = `hit:${kind}:${Math.floor(ts / 60_000)}`; // same hit can repeat in resumed files
        if (seen.has(key)) continue;
        seen.add(key);
        rawHits.push({ ts, kind, text: text.replace(/Â/g, "").trim().slice(0, 160) });
        continue;
      }

      const u = o.message?.usage;
      if (!u || !model) continue;
      // Resumed/forked sessions copy earlier lines into new files — count once.
      const id = `${o.message?.id ?? ""}:${o.requestId ?? ""}`;
      if (id !== ":") {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      const cost = estimateCost(model, {
        input: Number(u.input_tokens ?? 0),
        output: Number(u.output_tokens ?? 0),
        cacheRead: Number(u.cache_read_input_tokens ?? 0),
        cacheWrite: Number(u.cache_creation_input_tokens ?? 0),
      });
      if (cost > 0) msgs.push({ ts, cost });
    }
  }

  msgs.sort((a, b) => a.ts - b.ts);
  rawHits.sort((a, b) => a.ts - b.ts);
  return summarize(msgs, rawHits, now);
}

export function summarize(
  msgs: Msg[],
  rawHits: Array<{ ts: number; kind: LimitKind; text: string }>,
  now: number
): LimitsSummary {
  const blocks = toBlocks(msgs);
  const sumRange = (from: number, to: number) =>
    msgs.reduce((s, m) => (m.ts >= from && m.ts <= to ? s + m.cost : s), 0);

  const hits: LimitHit[] = rawHits.map((h) => {
    let usageAtHit = 0;
    if (h.kind === "5h") {
      const b = blocks.find((b) => h.ts >= b.start && h.ts < b.end);
      usageAtHit = b ? b.msgs.reduce((s, m) => (m.ts <= h.ts ? s + m.cost : s), 0) : 0;
    } else {
      usageAtHit = sumRange(h.ts - WEEK_MS, h.ts);
    }
    return { at: new Date(h.ts).toISOString(), kind: h.kind, text: h.text, usageAtHit };
  });

  // ---- 5-hour window ----
  const last = blocks[blocks.length - 1];
  const active = !!last && now < last.end;
  const used5 = active ? last.used : 0;
  const fiveSamples = hits.filter((h) => h.kind === "5h").map((h) => h.usageAtHit);
  const cap5 = median(fiveSamples);
  const elapsedH = active ? Math.max((now - last.start) / 3_600_000, 0.25) : 0;
  const burn = active ? used5 / elapsedH : 0;
  const remainingH = active ? (last.end - now) / 3_600_000 : 0;
  const projected = used5 + burn * remainingH;
  let projectedCapAt: string | null = null;
  if (active && cap5 && burn > 0 && used5 < cap5) {
    const hoursToCap = (cap5 - used5) / burn;
    if (hoursToCap < remainingH) projectedCapAt = new Date(now + hoursToCap * 3_600_000).toISOString();
  }
  const peak5 = blocks.reduce((m, b) => Math.max(m, b.used), 0);

  // ---- weekly (rolling 7 days — Anthropic's reset day isn't in the transcripts) ----
  const usedW = sumRange(now - WEEK_MS, now);
  const weekSamples = hits.filter((h) => h.kind === "weekly").map((h) => h.usageAtHit);
  let peakW = 0;
  if (msgs.length) {
    // busiest 7-day span, sampled daily — cheap and good enough as a reference
    for (let t = msgs[0].ts + WEEK_MS; t <= now + 86_400_000; t += 86_400_000) {
      peakW = Math.max(peakW, sumRange(t - WEEK_MS, t));
    }
  }

  return {
    fiveHour: {
      active,
      used: used5,
      observedCap: cap5,
      capSamples: fiveSamples.filter((x) => x > 0).length,
      peak: peak5,
      startsAt: active ? new Date(last.start).toISOString() : null,
      resetsAt: active ? new Date(last.end).toISOString() : null,
      burnPerHour: burn,
      projectedAtReset: projected,
      projectedCapAt,
    },
    weekly: {
      used: usedW,
      observedCap: median(weekSamples),
      capSamples: weekSamples.filter((x) => x > 0).length,
      peak: peakW,
      startsAt: new Date(now - WEEK_MS).toISOString(),
      resetsAt: null,
    },
    hits: hits.slice(-10).reverse(),
    messages: msgs.length,
    note:
      "Measured in API-equivalent dollars from local transcripts. Caps are learned from the times you actually hit a limit; Anthropic doesn't publish exact numbers.",
  };
}
