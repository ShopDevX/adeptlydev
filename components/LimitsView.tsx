"use client";

import { useEffect, useState } from "react";
import { Loader2, Timer, CalendarDays, Flame } from "lucide-react";
import type { LimitsSummary, WindowStatus } from "@/lib/limits";

const CAP_KEY = "adeptly:manualCaps";

interface ManualCaps {
  fiveHour?: number;
  weekly?: number;
}

function loadCaps(): ManualCaps {
  try {
    return JSON.parse(window.localStorage.getItem(CAP_KEY) || "{}") ?? {};
  } catch {
    return {};
  }
}

function saveCaps(c: ManualCaps) {
  try {
    window.localStorage.setItem(CAP_KEY, JSON.stringify(c));
  } catch {}
}

function usd(n: number): string {
  if (!n) return "$0";
  return "$" + (n < 10 ? n.toFixed(2) : Math.round(n).toLocaleString());
}

function clock(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function inHours(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso) - Date.now();
  if (ms <= 0) return "now";
  const h = Math.floor(ms / 3_600_000);
  const m = Math.round((ms % 3_600_000) / 60_000);
  return h ? `${h}h ${m}m` : `${m}m`;
}

export function LimitsView({
  planSlug,
  projectRoot,
  reloadKey,
}: {
  planSlug: string | null;
  projectRoot: string | null;
  reloadKey: number;
}) {
  const [limits, setLimits] = useState<LimitsSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [manual, setManual] = useState<ManualCaps>({});
  const [planCost, setPlanCost] = useState<number | null>(null);

  useEffect(() => setManual(loadCaps()), []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    fetch("/api/limits")
      .then((r) => r.json())
      .then((d) => {
        if (!alive) return;
        if (d?.error) setError(d.error);
        else setLimits(d.limits);
      })
      .catch((e) => alive && setError(String(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [reloadKey]);

  // The selected plan's recipe carries a cost estimate — use it for "will it fit?"
  useEffect(() => {
    setPlanCost(null);
    if (!planSlug || !projectRoot) return;
    let alive = true;
    fetch(`/api/recipe/${planSlug}?projectRoot=${encodeURIComponent(projectRoot)}`)
      .then((r) => r.json())
      .then((d) => {
        const c = d?.record?.recipe?.estimated_cost_usd;
        if (alive && typeof c === "number" && c > 0) setPlanCost(c);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [planSlug, projectRoot]);

  function setCap(which: keyof ManualCaps, v: string) {
    const n = Number(v);
    const next = { ...manual, [which]: n > 0 ? n : undefined };
    setManual(next);
    saveCaps(next);
  }

  if (error) return <div className="text-xs text-status-changes">{error}</div>;
  if (!limits) return <div className="text-xs text-fg-tertiary italic flex items-center gap-1.5">{loading && <Loader2 size={12} className="animate-spin" />}reading transcripts…</div>;
  if (limits.messages === 0) {
    return (
      <div className="text-xs text-fg-secondary border border-dashed border-border-strong rounded-md p-4 text-center">
        No Claude Code transcripts found under <span className="font-mono">~/.claude/projects</span> yet.
      </div>
    );
  }

  const f = limits.fiveHour;
  const cap5 = manual.fiveHour ?? f.observedCap;
  const capW = manual.weekly ?? limits.weekly.observedCap;
  const left5 = cap5 ? Math.max(cap5 - f.used, 0) : null;
  const leftW = capW ? Math.max(capW - limits.weekly.used, 0) : null;

  let fit: { tone: "ok" | "warn" | "bad"; text: string } | null = null;
  if (planCost !== null) {
    const room = [left5, leftW].filter((x): x is number => x !== null);
    if (!room.length) {
      fit = { tone: "warn", text: `This plan's recipe estimates ~${usd(planCost)}. Set a cap below to see whether it fits.` };
    } else {
      const min = Math.min(...room);
      fit =
        planCost <= min * 0.7
          ? { tone: "ok", text: `This plan (~${usd(planCost)}) should fit in what you have left.` }
          : planCost <= min
          ? { tone: "warn", text: `This plan (~${usd(planCost)}) only just fits. Use Haiku for mechanical steps, or start after the reset.` }
          : {
              tone: "bad",
              text: `This plan (~${usd(planCost)}) probably won't fit in what's left (${usd(min)}). Split it in Delegate, or wait for the reset.`,
            };
    }
  }

  return (
    <div className="space-y-4 text-xs">
      {fit && (
        <div
          className="rounded-md border px-2 py-1.5"
          style={{
            borderColor: fit.tone === "ok" ? "var(--status-approved)" : fit.tone === "warn" ? "var(--status-review)" : "var(--status-changes)",
            color: fit.tone === "ok" ? "var(--status-approved)" : fit.tone === "warn" ? "var(--status-review)" : "var(--status-changes)",
          }}
        >
          {fit.text}
        </div>
      )}

      <Meter
        icon={<Timer size={13} />}
        title="5-hour window"
        w={f}
        cap={cap5}
        manualCap={manual.fiveHour}
        onCap={(v) => setCap("fiveHour", v)}
        detail={
          f.active ? (
            <>
              Resets {clock(f.resetsAt)} (in {inHours(f.resetsAt)}) · pace {usd(f.burnPerHour)}/h · on track for{" "}
              {usd(f.projectedAtReset)}
              {f.projectedCapAt && (
                <span className="text-status-changes font-medium"> · hits the cap around {clock(f.projectedCapAt)}</span>
              )}
            </>
          ) : (
            <>No window open. The next one starts with your next message.</>
          )
        }
      />

      <Meter
        icon={<CalendarDays size={13} />}
        title="Last 7 days"
        w={limits.weekly}
        cap={capW}
        manualCap={manual.weekly}
        onCap={(v) => setCap("weekly", v)}
        detail={<>Rolling 7 days. Anthropic's exact weekly reset time isn't stored locally.</>}
      />

      {limits.hits.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] uppercase tracking-wide text-fg-tertiary font-medium flex items-center gap-1">
            <Flame size={12} /> Limits you've hit
          </div>
          <ul className="space-y-1">
            {limits.hits.map((h) => (
              <li key={h.at + h.kind} className="flex gap-2 border border-border-subtle rounded bg-base/40 px-2 py-1">
                <span className="text-accent-1 font-medium w-12 shrink-0">{h.kind === "5h" ? "5-hour" : "weekly"}</span>
                <span className="text-fg-secondary truncate flex-1" title={h.text}>
                  {new Date(h.at).toLocaleDateString([], { month: "short", day: "numeric" })} at {usd(h.usageAtHit)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="text-[10px] text-fg-tertiary leading-relaxed">{limits.note}</div>
    </div>
  );
}

function Meter({
  icon,
  title,
  w,
  cap,
  manualCap,
  onCap,
  detail,
}: {
  icon: React.ReactNode;
  title: string;
  w: WindowStatus;
  cap: number | null;
  manualCap?: number;
  onCap: (v: string) => void;
  detail: React.ReactNode;
}) {
  // Without a known cap the bar is only relative to your busiest window, so we
  // show dollars rather than a % that would look like "100% used".
  const ref = cap ?? (w.peak > 0 ? w.peak : null);
  const pct = ref ? Math.min(Math.round((w.used / ref) * 100), 999) : 0;
  const color = !cap ? "var(--accent-1)" : pct >= 90 ? "var(--status-changes)" : pct >= 70 ? "var(--status-review)" : "var(--status-approved)";
  const capSource = manualCap ? "your cap" : `learned from ${w.capSamples} limit hit${w.capSamples === 1 ? "" : "s"}`;

  return (
    <div className="border border-border-subtle rounded-md bg-base/40 p-2 space-y-1.5">
      <div className="flex items-center gap-1.5">
        <span className="text-fg-tertiary">{icon}</span>
        <span className="font-medium text-fg">{title}</span>
        <span className="ml-auto font-semibold tabular-nums" style={{ color }}>
          {cap ? `${pct}%` : usd(w.used)}
        </span>
      </div>
      <div className="h-2 rounded-full bg-border-subtle overflow-hidden">
        <div className="h-full rounded-full transition-all" style={{ width: `${Math.max(Math.min(pct, 100), 2)}%`, backgroundColor: color }} />
      </div>
      <div className="text-[11px] text-fg-secondary">
        {cap ? (
          <>
            {usd(w.used)} of {usd(cap)} <span className="text-fg-tertiary">({capSource})</span>
          </>
        ) : (
          <>
            Cap unknown until you hit a limit once.{" "}
            <span className="text-fg-tertiary">
              {w.used >= w.peak ? "This is your busiest window so far." : `Your busiest so far: ${usd(w.peak)}.`}
            </span>
          </>
        )}
      </div>
      <div className="text-[11px] text-fg-tertiary leading-relaxed">{detail}</div>
      <label className="flex items-center gap-1.5 text-[10px] text-fg-tertiary">
        Set cap $
        <input
          type="number"
          min={0}
          defaultValue={manualCap ?? ""}
          onBlur={(e) => onCap(e.target.value)}
          placeholder={w.observedCap ? String(Math.round(w.observedCap)) : "auto"}
          className="w-16 bg-elevated border border-border-subtle rounded px-1 py-0.5 font-mono text-fg focus:outline-none focus:border-accent-1"
        />
      </label>
    </div>
  );
}
