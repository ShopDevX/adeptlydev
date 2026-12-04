"use client";

import { useEffect, useState } from "react";
import { Loader2, Copy, Check, Plus, Network } from "lucide-react";

interface ImpactData {
  files: Array<{ kind: string; path: string; direct: number; dependents: string[]; transitive: number }>;
  context: Array<{ path: string; why: string }>;
  contextMarkdown: string;
  graph: { files: number; edges: number; truncated: boolean };
}

interface Props {
  projectRoot: string;
  planSlug: string;
  planContent: string;
  approved: boolean;
  onPlanChanged?: () => void;
}

/**
 * Before anything runs: how far does this plan reach (who imports the files it
 * changes), and which files should Claude read first.
 */
export function ImpactPanel({ projectRoot, planSlug, planContent, approved, onPlanChanged }: Props) {
  const [data, setData] = useState<ImpactData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    setError(null);
    fetch(`/api/impact/${planSlug}?projectRoot=${encodeURIComponent(projectRoot)}`)
      .then((r) => r.json())
      .then((d) => {
        if (!alive) return;
        if (d?.error) setError(d.error);
        else setData(d);
      })
      .catch((e) => alive && setError(String(e)));
    return () => {
      alive = false;
    };
  }, [projectRoot, planSlug, planContent]);

  async function copy() {
    if (!data?.contextMarkdown) return;
    try {
      await navigator.clipboard.writeText(data.contextMarkdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  }

  async function addToPlan() {
    if (!data?.context.length) return;
    try {
      const r = await fetch(`/api/plans/${planSlug}/section?projectRoot=${encodeURIComponent(projectRoot)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          heading: "Relevant code",
          body:
            "Read these first (picked by Adeptly from the import graph):\n\n" +
            data.context.map((c) => `- \`${c.path}\` (${c.why})`).join("\n"),
        }),
      });
      const d = await r.json();
      if (d?.error) throw new Error(d.error);
      onPlanChanged?.();
    } catch (e: any) {
      setError(e?.message ?? String(e));
    }
  }

  if (error) return <div className="text-xs text-status-changes">{error}</div>;
  if (!data)
    return (
      <div className="text-xs text-fg-tertiary italic flex items-center gap-1.5">
        <Loader2 size={12} className="animate-spin" /> reading imports…
      </div>
    );

  const touched = data.files.filter((f) => f.kind !== "create");
  const reach = touched.reduce((s, f) => s + f.transitive, 0);

  return (
    <div className="space-y-3 text-xs">
      <div className="flex items-center gap-2">
        <Network size={14} className="text-accent-1 shrink-0" strokeWidth={1.5} />
        <span className="font-medium text-fg">Impact</span>
        <span className="text-fg-tertiary">
          {touched.length ? `${reach} file${reach === 1 ? "" : "s"} depend on what this plan changes` : "no existing files changed"}
        </span>
      </div>

      {touched.length > 0 && (
        <ul className="space-y-1">
          {touched
            .slice()
            .sort((a, b) => b.transitive - a.transitive)
            .map((f) => (
              <li key={f.path}>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-fg truncate">{f.path}</span>
                  <span
                    className={`ml-auto shrink-0 tabular-nums ${
                      f.transitive >= 10 ? "text-status-changes" : f.transitive >= 3 ? "text-status-review" : "text-fg-tertiary"
                    }`}
                  >
                    {f.direct} direct · {f.transitive} total
                  </span>
                </div>
                {f.dependents.length > 0 && (
                  <div className="ml-3 text-[11px] text-fg-tertiary truncate">
                    used by {f.dependents.slice(0, 4).join(", ")}
                    {f.direct > 4 && ` +${f.direct - 4} more`}
                  </div>
                )}
              </li>
            ))}
        </ul>
      )}

      <div className="space-y-1.5">
        <div className="text-[11px] uppercase tracking-wide text-fg-tertiary font-medium">
          Context pack ({data.context.length} files)
        </div>
        {data.context.length === 0 ? (
          <div className="text-fg-secondary italic">No files to suggest yet. List files under Files to change.</div>
        ) : (
          <>
            <ul className="space-y-0.5">
              {data.context.map((c) => (
                <li key={c.path} className="flex items-center gap-2">
                  <span className="font-mono text-fg truncate">{c.path}</span>
                  <span className="ml-auto text-fg-tertiary shrink-0 text-[11px] truncate max-w-[45%]">{c.why}</span>
                </li>
              ))}
            </ul>
            <div className="text-[11px] text-fg-secondary">
              Handing Claude these files up front saves it searching the codebase. "Copy as Claude Code prompt" includes them
              automatically.
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={copy}
                className="flex items-center gap-1 px-2 py-0.5 rounded border border-border-subtle hover:border-accent-1 text-fg-secondary"
              >
                {copied ? <Check size={11} /> : <Copy size={11} />} {copied ? "Copied" : "Copy list"}
              </button>
              {!approved && (
                <button
                  onClick={addToPlan}
                  className="flex items-center gap-1 px-2 py-0.5 rounded border border-border-subtle hover:border-accent-1 text-fg-secondary"
                >
                  <Plus size={11} /> Add as "Relevant code" section
                </button>
              )}
            </div>
          </>
        )}
      </div>

      <div className="text-[10px] text-fg-tertiary">
        From a local import graph of {data.graph.files} files ({data.graph.edges} imports)
        {data.graph.truncated && ", capped for size"}. TS/JS, Python, PHP, Go and Ruby. Nothing leaves your machine.
      </div>
    </div>
  );
}
