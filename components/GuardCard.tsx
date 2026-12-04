"use client";

import { useCallback, useEffect, useState } from "react";
import { Shield, ShieldCheck, ShieldOff, Loader2, AlertTriangle } from "lucide-react";
import type { GuardStatus } from "@/lib/guard";

interface Props {
  projectRoot: string;
  planSlug: string;
  approved: boolean;
  /** bumps when the approval changes so the card re-reads the guard */
  reloadKey?: unknown;
  onChange?: (g: GuardStatus) => void;
}

/** Plan Guard switch + recent decisions, shown on the Approval tab. */
export function GuardCard({ projectRoot, planSlug, approved, reloadKey, onChange }: Props) {
  const [g, setG] = useState<GuardStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<"ask" | "deny">("ask");

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/guard?projectRoot=${encodeURIComponent(projectRoot)}`);
      const d = await r.json();
      if (d?.error) throw new Error(d.error);
      setG(d.guard);
      setMode(d.guard?.unplanned ?? "ask");
      onChange?.(d.guard);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectRoot]);

  useEffect(() => {
    load();
  }, [load, planSlug, reloadKey]);

  async function act(on: boolean, unplanned = mode) {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/guard?projectRoot=${encodeURIComponent(projectRoot)}`, {
        method: on ? "POST" : "DELETE",
        headers: { "content-type": "application/json" },
        body: on ? JSON.stringify({ slug: planSlug, unplanned }) : undefined,
      });
      const d = await r.json();
      if (d?.error) throw new Error(d.error);
      setG(d.guard);
      onChange?.(d.guard);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  const mine = g?.active && g.plan === planSlug;
  const other = g?.active && g.plan && g.plan !== planSlug;

  return (
    <div className="border border-border-subtle rounded-md bg-elevated/60 p-2.5 space-y-2 text-xs">
      <div className="flex items-center gap-2">
        {mine ? (
          <ShieldCheck size={14} className="text-status-approved shrink-0" />
        ) : (
          <Shield size={14} className="text-fg-tertiary shrink-0" />
        )}
        <span className="font-medium text-fg">Plan Guard</span>
        <span className="text-fg-tertiary">
          {mine ? "on: Claude Code is held to this plan" : "off"}
        </span>
        <span className="ml-auto flex items-center gap-1.5">
          {busy && <Loader2 size={12} className="animate-spin text-fg-tertiary" />}
          {mine ? (
            <button
              onClick={() => act(false)}
              disabled={busy}
              className="flex items-center gap-1 px-2 py-0.5 rounded border border-border-subtle hover:border-status-changes text-fg-secondary"
            >
              <ShieldOff size={11} /> Turn off
            </button>
          ) : (
            <button
              onClick={() => act(true)}
              disabled={busy || !approved}
              title={approved ? "" : "Approve the plan first. Plan Guard enforces an approved plan."}
              className="px-2 py-0.5 rounded bg-accent-gradient text-white disabled:opacity-40"
            >
              {other ? "Guard this plan instead" : "Enforce this plan"}
            </button>
          )}
        </span>
      </div>

      <div className="text-[11px] text-fg-secondary leading-relaxed">
        Adds a Claude Code hook (in <span className="font-mono">.claude/settings.local.json</span>, which stays on this
        machine) that checks every edit and command <em>before</em> it runs, in any <span className="font-mono">claude</span>{" "}
        session in this project, Crew included. Files outside <span className="font-mono">Files to change</span>, the plan
        itself, <span className="font-mono">.git</span> and <span className="font-mono">.env</span>, and push / reset --hard /
        rebase / publish / deploy are refused or put to you, unless the plan lists them under{" "}
        <span className="font-mono">## Allowed commands</span>.
      </div>

      <div className="flex items-center gap-2 text-[11px]">
        <span className="text-fg-tertiary">Files outside the plan:</span>
        {(["ask", "deny"] as const).map((m) => (
          <label key={m} className="flex items-center gap-1 cursor-pointer text-fg-secondary">
            <input
              type="radio"
              name={`guard-mode-${planSlug}`}
              checked={mode === m}
              onChange={() => {
                setMode(m);
                if (mine) act(true, m);
              }}
            />
            {m === "ask" ? "ask me" : "refuse (best for Crew and unattended runs)"}
          </label>
        ))}
      </div>

      {other && (
        <div className="text-[11px] text-status-review">
          Currently enforcing another plan: <span className="font-mono">{g?.planTitle ?? g?.plan}</span>. One plan is guarded
          per project at a time.
        </div>
      )}
      {mine && g?.hookMissing && (
        <div className="flex gap-1 text-[11px] text-status-changes">
          <AlertTriangle size={12} className="shrink-0 mt-0.5" /> The hook was removed from .claude/settings.local.json.
          Turn the guard off and on again to restore it.
        </div>
      )}
      {mine && g?.stale && (
        <div className="flex gap-1 text-[11px] text-status-changes">
          <AlertTriangle size={12} className="shrink-0 mt-0.5" /> The plan file changed after the guard was turned on. The
          guard is still enforcing the approved version.
        </div>
      )}

      {mine && g && (
        <div className="space-y-1">
          <div className="text-[11px] text-fg-tertiary">
            Since {new Date(g.installedAt ?? "").toLocaleString()}: {g.counts.deny} refused · {g.counts.ask} asked
            {g.files.length === 0 && " · the plan lists no files, so only commands are guarded"}
          </div>
          {g.recent.length > 0 && (
            <ul className="space-y-0.5 max-h-32 overflow-auto">
              {g.recent.map((e, i) => (
                <li key={i} className="flex items-start gap-2 text-[11px]">
                  <span
                    className={`uppercase text-[10px] font-semibold w-14 shrink-0 ${
                      e.decision === "deny" ? "text-status-changes" : "text-status-review"
                    }`}
                  >
                    {e.decision === "deny" ? "refused" : "asked"}
                  </span>
                  <span className="font-mono text-fg truncate" title={e.reason}>
                    {e.tool}: {e.target}
                  </span>
                  <span className="ml-auto text-fg-tertiary shrink-0">
                    {new Date(e.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {error && <div className="text-[11px] text-status-changes">{error}</div>}
    </div>
  );
}
