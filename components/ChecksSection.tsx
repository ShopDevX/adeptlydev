"use client";

import { useCallback, useEffect, useState } from "react";
import { Play, Loader2, CircleCheck, CircleX, CircleDot, Clock, Plus } from "lucide-react";
import type { CheckStatus } from "@/lib/checks";

interface Props {
  projectRoot: string;
  planSlug: string;
  planContent: string;
  approved: boolean;
  /** called after a run so the parent can re-verify (score, fix prompt) */
  onRan?: () => void;
  /** called after Adeptly adds a Verification section to the plan */
  onPlanChanged?: () => void;
}

function dur(ms: number) {
  return ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 60_000)}m`;
}

/** The plan's declared checks, run with one click and recorded as evidence. */
export function ChecksSection({ projectRoot, planSlug, planContent, approved, onRan, onPlanChanged }: Props) {
  const [checks, setChecks] = useState<CheckStatus[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [running, setRunning] = useState<number | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/checks/${planSlug}?projectRoot=${encodeURIComponent(projectRoot)}`);
      const d = await r.json();
      if (d?.error) throw new Error(d.error);
      setChecks(d.checks ?? []);
      setSuggestions(d.suggestions ?? []);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setLoaded(true);
    }
  }, [projectRoot, planSlug]);

  useEffect(() => {
    load();
  }, [load, planContent]);

  async function run(indexes: number[]) {
    setError(null);
    for (const index of indexes) {
      setRunning(index);
      try {
        const r = await fetch(`/api/checks/${planSlug}?projectRoot=${encodeURIComponent(projectRoot)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ index }),
        });
        const d = await r.json();
        if (d?.error) throw new Error(d.error);
        if (!d.evidence?.ok) setOpen(index);
      } catch (e: any) {
        setError(e?.message ?? String(e));
        break;
      }
    }
    setRunning(null);
    await load();
    onRan?.();
  }

  async function addSection() {
    setError(null);
    try {
      const body = suggestions.map((c) => `- \`${c}\``).join("\n");
      const r = await fetch(`/api/plans/${planSlug}/section?projectRoot=${encodeURIComponent(projectRoot)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ heading: "Verification", body }),
      });
      const d = await r.json();
      if (d?.error) throw new Error(d.error);
      onPlanChanged?.();
    } catch (e: any) {
      setError(e?.message ?? String(e));
    }
  }

  if (!loaded) return null;

  const passed = checks.filter((c) => c.state === "passed").length;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <span className="text-[11px] uppercase tracking-wide text-fg-tertiary font-medium">
          Checks {checks.length > 0 && `(${passed}/${checks.length} passing on this code)`}
        </span>
        {checks.length > 0 && (
          <button
            onClick={() => run(checks.map((c) => c.index))}
            disabled={running !== null || !approved}
            title={approved ? "Run every check in order" : "Approve the plan first, so a person has read the commands"}
            className="ml-auto flex items-center gap-1 px-2 py-0.5 rounded border border-border-subtle hover:border-accent-1 text-fg-secondary hover:text-fg disabled:opacity-40"
          >
            {running !== null ? <Loader2 size={11} className="animate-spin" /> : <Play size={11} />} Run all
          </button>
        )}
      </div>

      {checks.length === 0 ? (
        <div className="text-fg-secondary space-y-1.5">
          <div className="italic">
            The plan declares no checks, so "done" can't be proven. Add a <span className="font-mono">## Verification</span>{" "}
            section with commands such as <span className="font-mono">- `npm test`</span>.
          </div>
          {suggestions.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-fg-tertiary">Suggested for this project:</span>
              {suggestions.map((s) => (
                <span key={s} className="font-mono text-[11px] px-1 rounded border border-border-subtle text-fg">
                  {s}
                </span>
              ))}
              {!approved && (
                <button onClick={addSection} className="flex items-center gap-1 text-accent-1 hover:underline">
                  <Plus size={11} /> Add to plan
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <ul className="space-y-1">
          {checks.map((c) => (
            <li key={c.index} className="space-y-1">
              <div className="flex items-center gap-2">
                {running === c.index ? (
                  <Loader2 size={12} className="animate-spin text-accent-1 shrink-0" />
                ) : c.state === "passed" ? (
                  <CircleCheck size={12} className="text-status-approved shrink-0" />
                ) : c.state === "failed" ? (
                  <CircleX size={12} className="text-status-changes shrink-0" />
                ) : c.state === "stale" ? (
                  <Clock size={12} className="text-status-review shrink-0" />
                ) : (
                  <CircleDot size={12} className="text-fg-tertiary shrink-0" />
                )}
                <button
                  className="font-mono text-fg truncate text-left hover:underline"
                  onClick={() => setOpen(open === c.index ? null : c.index)}
                  title="Show the recorded output"
                >
                  {c.command}
                </button>
                <span className="ml-auto text-fg-tertiary shrink-0 text-[11px]">
                  {c.state === "not-run"
                    ? "not run"
                    : c.state === "stale"
                    ? `${c.last?.ok ? "passed" : "failed"} on older code`
                    : `${c.state} · ${dur(c.last?.durationMs ?? 0)}`}
                </span>
                <button
                  onClick={() => run([c.index])}
                  disabled={running !== null || !approved}
                  className="text-fg-tertiary hover:text-accent-1 disabled:opacity-40"
                  title="Run"
                >
                  <Play size={11} />
                </button>
              </div>
              {open === c.index && c.last && (
                <div className="ml-5 space-y-0.5">
                  <div className="text-[10px] text-fg-tertiary">
                    exit {c.last.exitCode ?? "none"}
                    {c.last.timedOut && " (timed out)"} · {new Date(c.last.at).toLocaleString()} · by {c.last.by} · commit{" "}
                    <span className="font-mono">{c.last.head}</span>
                  </div>
                  <pre className="text-[10px] font-mono bg-elevated border border-border-subtle rounded p-1.5 max-h-40 overflow-auto whitespace-pre-wrap text-fg-secondary">
                    {c.last.outputTail.trim() || "(no output)"}
                  </pre>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {!approved && checks.length > 0 && (
        <div className="text-[11px] text-fg-tertiary">Checks run once the plan is approved, so a person has read the exact commands.</div>
      )}
      {checks.length > 0 && (
        <div className="text-[10px] text-fg-tertiary">
          Each run is saved with its exit code and output to <span className="font-mono">docs/plans/runs/{planSlug}/evidence.jsonl</span>.
          A result goes stale as soon as the code changes.
        </div>
      )}
      {error && <div className="text-status-changes">{error}</div>}
    </div>
  );
}
