"use client";

import { useCallback, useEffect, useState } from "react";
import { ShieldCheck, RefreshCw, Loader2, Copy, Check, AlertTriangle, CircleDot, CircleCheck, CircleX } from "lucide-react";
import type { VerifyReport, Finding } from "@/lib/verify";
import { ChecksSection } from "./ChecksSection";

interface Props {
  projectRoot: string | null;
  planSlug: string | null;
  /** bumps when the plan is saved, so the check re-runs against the new list */
  planContent: string;
  approved?: boolean;
  onScore?: (score: number | null) => void;
  onPlanChanged?: () => void;
}

export function VerifyPanel({ projectRoot, planSlug, planContent, approved = false, onScore, onPlanChanged }: Props) {
  const [report, setReport] = useState<VerifyReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [base, setBase] = useState("");
  const [copied, setCopied] = useState(false);

  const run = useCallback(async () => {
    if (!projectRoot || !planSlug) return;
    setLoading(true);
    setError(null);
    try {
      const q = new URLSearchParams({ projectRoot });
      if (base.trim()) q.set("base", base.trim());
      const res = await fetch(`/api/verify/${planSlug}?${q}`);
      const data = await res.json();
      if (data?.error) throw new Error(data.error);
      setReport(data.report);
      onScore?.(data.report?.error ? null : data.report?.score ?? null);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setLoading(false);
    }
    // planContent: re-run when the saved plan changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectRoot, planSlug, base, planContent]);

  useEffect(() => {
    run();
    // run once per plan / plan edit; base changes run on Enter or the button
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectRoot, planSlug, planContent]);

  async function copyFix() {
    if (!report?.fixPrompt) return;
    try {
      await navigator.clipboard.writeText(report.fixPrompt);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  }

  if (!planSlug) return <div className="text-xs text-fg-secondary italic">Select a plan to verify it against your changes.</div>;

  const r = report;
  const score = r?.score ?? null;
  const color =
    score === null ? "var(--fg-tertiary)" : score >= 80 ? "var(--status-approved)" : score >= 50 ? "var(--status-review)" : "var(--accent-1)";
  const allFindings: Finding[] = r ? [...r.secrets, ...r.testFindings, ...r.suppressions] : [];

  return (
    <div className="space-y-4 text-xs">
      {/* header */}
      <div className="flex items-center gap-2">
        <ShieldCheck size={15} className="text-accent-1 shrink-0" strokeWidth={1.5} />
        <span className="text-sm font-medium text-fg">Did the changes follow the plan?</span>
        {score !== null && (
          <span className="ml-auto text-sm font-semibold" style={{ color }}>
            {score}%
          </span>
        )}
      </div>

      <div className="flex items-center gap-2">
        <span className="text-fg-tertiary shrink-0">Compare against</span>
        <input
          value={base}
          onChange={(e) => setBase(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && run()}
          placeholder={r?.baseLabel || "auto (branch point, or last commit)"}
          className="flex-1 min-w-0 bg-elevated border border-border-subtle rounded px-2 py-1 font-mono text-[11px] text-fg placeholder:text-fg-tertiary focus:outline-none focus:border-accent-1"
        />
        <button
          onClick={run}
          disabled={loading}
          className="flex items-center gap-1 px-2 py-1 rounded border border-border-subtle hover:border-accent-1 text-fg-secondary hover:text-fg transition-colors"
        >
          {loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} strokeWidth={1.5} />}
          Check
        </button>
      </div>

      {error && <div className="text-status-changes">{error}</div>}
      {r?.error && <div className="text-fg-secondary italic">{r.error}</div>}

      {r && !r.error && (
        <>
          <div className="text-[11px] text-fg-secondary leading-relaxed">
            On <span className="font-mono text-fg">{r.branch}</span> vs <span className="font-mono">{r.baseLabel}</span>:{" "}
            {r.totals.files} file{r.totals.files === 1 ? "" : "s"},{" "}
            <span className="text-status-approved">+{r.totals.added}</span>{" "}
            <span className="text-status-changes">−{r.totals.removed}</span>. Local git only, no tokens used.
          </div>

          {r.totals.files === 0 && (
            <div className="border border-dashed border-border-strong rounded-md p-3 text-center text-fg-secondary">
              No changes yet. Run the plan (Crew, Delegate, or your own <span className="font-mono">claude</span> session), then
              check again.
            </div>
          )}

          {r.sizeWarning && (
            <Callout tone="warn">
              <AlertTriangle size={12} className="shrink-0 mt-0.5" /> {r.sizeWarning}
            </Callout>
          )}

          {/* plan steps */}
          <Section title={`Plan steps (${r.declared.filter((d) => d.state === "done").length}/${r.declared.length} done)`}>
            {r.declared.length === 0 ? (
              <div className="text-fg-secondary italic">
                This plan has no <span className="font-mono">Files to change</span> list, so scope can't be checked. Add lines
                like <span className="font-mono">- modify src/auth.ts</span>.
              </div>
            ) : (
              <ul className="space-y-0.5">
                {r.declared.map((d) => (
                  <li key={d.kind + d.path} className="flex items-center gap-2">
                    {d.state === "done" ? (
                      <CircleCheck size={12} className="text-status-approved shrink-0" />
                    ) : d.state === "missing" ? (
                      <CircleDot size={12} className="text-status-review shrink-0" />
                    ) : (
                      <CircleX size={12} className="text-status-changes shrink-0" />
                    )}
                    <span className="text-fg-tertiary w-12 shrink-0">{d.kind}</span>
                    <span className="font-mono truncate text-fg">{d.path}</span>
                    <span className="ml-auto text-fg-tertiary shrink-0">
                      {d.state === "done" ? "done" : d.state === "missing" ? "not done" : `git: ${d.actual}`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          {projectRoot && (
            <ChecksSection
              projectRoot={projectRoot}
              planSlug={planSlug}
              planContent={planContent}
              approved={approved}
              onRan={run}
              onPlanChanged={onPlanChanged}
            />
          )}

          {r.outOfScope.length > 0 && (
            <Section title={`Outside the plan (${r.outOfScope.length})`}>
              <ul className="space-y-0.5">
                {r.outOfScope.map((f) => (
                  <li key={f.path} className="flex items-center gap-2">
                    <span className="font-mono text-fg-tertiary w-3 shrink-0">{f.status}</span>
                    <span className="font-mono truncate text-fg">{f.path}</span>
                    <span className="ml-auto text-fg-tertiary shrink-0 tabular-nums">
                      +{f.added} −{f.removed}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          )}

          {allFindings.length > 0 && (
            <Section title={`Red flags (${allFindings.length})`}>
              <ul className="space-y-1">
                {allFindings.map((f, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span
                      className={`text-[10px] uppercase font-semibold w-12 shrink-0 ${
                        f.severity === "high" ? "text-status-changes" : f.severity === "medium" ? "text-status-review" : "text-fg-tertiary"
                      }`}
                    >
                      {f.severity}
                    </span>
                    <span className="min-w-0">
                      <span className="font-mono text-fg break-all">{f.file}</span>
                      <span className="text-fg-secondary"> — {f.message}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          )}

          {r.reviewOrder.length > 0 && (
            <Section title="Review in this order">
              <ol className="space-y-0.5">
                {r.reviewOrder.slice(0, 15).map((f, i) => (
                  <li key={f.path} className="flex items-center gap-2">
                    <span className="text-fg-tertiary w-4 shrink-0 tabular-nums">{i + 1}.</span>
                    <span className="font-mono truncate text-fg">{f.path}</span>
                    <span className="ml-auto flex gap-1 shrink-0">
                      {f.risk.map((k) => (
                        <span key={k} className="text-[10px] px-1 rounded border border-border-subtle text-fg-secondary">
                          {k}
                        </span>
                      ))}
                    </span>
                  </li>
                ))}
                {r.reviewOrder.length > 15 && (
                  <li className="text-fg-tertiary italic">…and {r.reviewOrder.length - 15} more low-risk files</li>
                )}
              </ol>
            </Section>
          )}

          {r.impact && r.impact.items.length > 0 && (
            <Section title="Knock-on effect">
              <ul className="space-y-0.5">
                {r.impact.items.slice(0, 6).map((it) => (
                  <li key={it.path} className="flex items-center gap-2">
                    <span className="font-mono truncate text-fg">{it.path}</span>
                    <span
                      className={`ml-auto shrink-0 tabular-nums ${
                        it.transitive >= 10 ? "text-status-changes" : it.transitive >= 3 ? "text-status-review" : "text-fg-tertiary"
                      }`}
                    >
                      used by {it.direct} · {it.transitive} total
                    </span>
                  </li>
                ))}
              </ul>
              {r.impact.untouched.length > 0 && (
                <div className="text-[11px] text-fg-secondary leading-relaxed">
                  Not in the diff, but they import changed code, so check they still work:{" "}
                  {r.impact.untouched.slice(0, 8).map((u, i) => (
                    <span key={u.path}>
                      {i > 0 && ", "}
                      <span className="font-mono text-fg" title={`imports ${u.via}`}>
                        {u.path}
                      </span>
                    </span>
                  ))}
                  {r.impact.untouched.length > 8 && ` +${r.impact.untouched.length - 8} more`}
                </div>
              )}
            </Section>
          )}

          {r.fixPrompt ? (
            <button
              onClick={copyFix}
              className="w-full flex items-center justify-center gap-1.5 px-3 py-2 rounded bg-accent-gradient text-white font-medium"
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? "Copied, paste it into Claude Code" : "Copy fix-up prompt for Claude"}
            </button>
          ) : (
            r.totals.files > 0 &&
            r.declared.length > 0 && (
              <Callout tone="ok">
                <CircleCheck size={12} className="shrink-0 mt-0.5" /> Changes match the plan. No red flags found.
              </Callout>
            )
          )}
        </>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className="text-[11px] uppercase tracking-wide text-fg-tertiary font-medium">{title}</div>
      {children}
    </div>
  );
}

function Callout({ tone, children }: { tone: "warn" | "ok"; children: React.ReactNode }) {
  return (
    <div
      className="flex items-start gap-1.5 rounded-md border px-2 py-1.5"
      style={{
        borderColor: tone === "warn" ? "var(--status-review)" : "var(--status-approved)",
        color: tone === "warn" ? "var(--status-review)" : "var(--status-approved)",
      }}
    >
      {children}
    </div>
  );
}
