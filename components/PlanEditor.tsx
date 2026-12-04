"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Copy as CopyIcon, Check as CheckIcon } from "lucide-react";
import { MarkdownPreview } from "./MarkdownPreview";
import { SuggestedFeatures } from "./SuggestedFeatures";
import { GitHubReviewers } from "./GitHubReviewers";
import { PlanRecipe } from "./PlanRecipe";
import { CrewPanel } from "./CrewPanel";
import { CoveragePanel } from "./CoveragePanel";
import { SavingsPanel } from "./SavingsPanel";
import { DelegatePanel } from "./DelegatePanel";
import { VerifyPanel } from "./VerifyPanel";
import { GuardCard } from "./GuardCard";
import { ImpactPanel } from "./ImpactPanel";
import type { GuardStatus } from "@/lib/guard";
import { formatRelative } from "@/lib/format-time";
import { computeCoverage } from "@/lib/feature-coverage";
import { computeHygiene } from "@/lib/token-hygiene";
import type { Approval, FeatureSuggestion, Plan, PlanStatus } from "@/lib/types";

interface FileChange {
  kind: "create" | "modify" | "delete";
  path: string;
  exists: boolean;
}

const STATUS_LABELS: Record<PlanStatus, string> = {
  draft: "Draft",
  "in-review": "In Review",
  approved: "Approved",
  "changes-requested": "Changes Requested",
};

const STATUS_CHIP: Record<PlanStatus, string> = {
  draft: "chip chip-draft",
  "in-review": "chip chip-review",
  approved: "chip chip-approved",
  "changes-requested": "chip chip-changes",
};

const STATUS_UNDERLINE: Record<PlanStatus, string> = {
  draft: "status-underline-draft",
  "in-review": "status-underline-review",
  approved: "status-underline-approved",
  "changes-requested": "status-underline-changes",
};

function StatusChip({ status }: { status: PlanStatus }) {
  return <span className={STATUS_CHIP[status]}>{STATUS_LABELS[status]}</span>;
}

function ChangeIcon({ change }: { change: FileChange }) {
  const map = {
    create: { icon: "+", colour: "text-status-approved" },
    modify: { icon: "~", colour: "text-status-review" },
    delete: { icon: "−", colour: "text-status-changes" },
  } as const;
  const m = map[change.kind];
  const existsHint = change.exists ? "exists" : "missing";
  const warn =
    (change.kind === "create" && change.exists) || (change.kind !== "create" && !change.exists);
  return (
    <li className="flex items-center gap-2 text-sm py-0.5">
      <span className={`font-mono font-bold ${m.colour}`}>{m.icon}</span>
      <span className="font-mono text-fg">{change.path}</span>
      <span className={`text-xs ${warn ? "text-status-changes" : "text-fg-secondary"}`}>
        ({existsHint}
        {warn ? " — plan/codebase mismatch" : ""})
      </span>
    </li>
  );
}

export function PlanEditor({
  projectRoot,
  slug,
  onJumpToFeature,
  refreshKey,
}: {
  projectRoot: string | null;
  slug: string | null;
  onJumpToFeature?: (featureId: string) => void;
  /** Bumping this number from a parent refetches the plan (e.g. after chat injection). */
  refreshKey?: number;
}) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [changes, setChanges] = useState<FileChange[]>([]);
  const [suggestions, setSuggestions] = useState<FeatureSuggestion[]>([]);
  const [editContent, setEditContent] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<"edit" | "preview">("edit");
  const [error, setError] = useState<string | null>(null);
  const [bottomTab, setBottomTab] = useState<
    "changes" | "suggestions" | "approval" | "reviewers" | "recipe" | "coverage" | "savings" | "crew" | "delegate" | "verify" | "history"
  >("approval");
  const [verifyScore, setVerifyScore] = useState<number | null>(null);
  const [guard, setGuard] = useState<GuardStatus | null>(null);
  const [history, setHistory] = useState<
    Array<{ hash: string; fullHash: string; author: string; email: string; date: string; subject: string }>
  >([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  // Suppress the "N suggestions" top-of-editor banner once the user has
  // clicked through to the Suggestions tab. Resets per-plan so a new plan
  // with new suggestions shows it again.
  const [suggestionsViewed, setSuggestionsViewed] = useState(false);
  useEffect(() => {
    setSuggestionsViewed(false);
  }, [slug]);
  useEffect(() => {
    if (bottomTab === "suggestions") setSuggestionsViewed(true);
  }, [bottomTab]);

  // Lazy-load history when the tab is opened (skip refetch if already loaded
  // for this slug; resetting on slug change is below).
  useEffect(() => {
    if (bottomTab !== "history") return;
    if (historyLoaded) return;
    if (!slug || !projectRoot) return;
    fetch(`/api/plans/${slug}/history?projectRoot=${encodeURIComponent(projectRoot)}`)
      .then((r) => r.json())
      .then((data) => {
        if (data?.error) throw new Error(data.error);
        setHistory(data.history ?? []);
        setHistoryLoaded(true);
      })
      .catch(() => {
        setHistory([]);
        setHistoryLoaded(true);
      });
  }, [bottomTab, historyLoaded, slug, projectRoot]);

  // Reset cached history when switching plans.
  useEffect(() => {
    setHistory([]);
    setHistoryLoaded(false);
    setVerifyScore(null);
  }, [slug]);
  const [pathCopied, setPathCopied] = useState(false);
  const [celebrate, setCelebrate] = useState(false);
  const prevStatusRef = useRef<PlanStatus | null>(null);

  useEffect(() => {
    if (!slug || !projectRoot) {
      setPlan(null);
      setChanges([]);
      setSuggestions([]);
      setEditContent("");
      setDirty(false);
      return;
    }
    setError(null);
    fetch(`/api/plans/${slug}?projectRoot=${encodeURIComponent(projectRoot)}`)
      .then((r) => r.json())
      .then((data) => {
        if (data?.error) throw new Error(data.error);
        setPlan(data.plan);
        setChanges(data.changes ?? []);
        setSuggestions(data.suggestions ?? []);
        setEditContent(data.plan?.content ?? "");
        setDirty(false);
      })
      .catch((e) => setError(e.message ?? String(e)));
  }, [slug, projectRoot, refreshKey]);

  const approval = plan?.approval ?? null;
  const guarded = !!(guard?.active && guard.plan === slug);

  // Read the guard state for the header chip (the Approval tab keeps it fresh).
  useEffect(() => {
    if (!projectRoot) return;
    fetch(`/api/guard?projectRoot=${encodeURIComponent(projectRoot)}`)
      .then((r) => r.json())
      .then((d) => !d?.error && setGuard(d.guard))
      .catch(() => {});
  }, [projectRoot, slug, approval?.status]);

  /** Refetch the plan after a server-side change (sections added, etc.). */
  function reloadPlan() {
    if (!slug || !projectRoot) return;
    fetch(`/api/plans/${slug}?projectRoot=${encodeURIComponent(projectRoot)}`)
      .then((r) => r.json())
      .then((data) => {
        if (data?.error) return;
        setPlan(data.plan);
        setChanges(data.changes ?? []);
        setSuggestions(data.suggestions ?? []);
        setEditContent(data.plan?.content ?? "");
        setDirty(false);
      })
      .catch(() => {});
  }

  // Celebration: when the approval status transitions to "approved" (from
  // anything else), briefly pulse a green glow on the editor header.
  useEffect(() => {
    const current = approval?.status ?? null;
    const prev = prevStatusRef.current;
    if (current === "approved" && prev !== null && prev !== "approved") {
      setCelebrate(true);
      const t = setTimeout(() => setCelebrate(false), 1500);
      prevStatusRef.current = current;
      return () => clearTimeout(t);
    }
    prevStatusRef.current = current;
  }, [approval?.status]);

  async function save() {
    if (!slug || !projectRoot) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/plans/${slug}?projectRoot=${encodeURIComponent(projectRoot)}`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: editContent }),
        }
      );
      const data = await res.json();
      if (data?.error) throw new Error(data.error);
      setPlan(data.plan);
      setChanges(data.changes ?? []);
      setSuggestions(data.suggestions ?? []);
      setDirty(false);
    } catch (e: any) {
      setError(e.message ?? String(e));
    } finally {
      setSaving(false);
    }
  }

  async function patchApproval(body: Record<string, unknown>) {
    if (!slug || !projectRoot) return;
    setError(null);
    try {
      const res = await fetch(
        `/api/approvals/${slug}?projectRoot=${encodeURIComponent(projectRoot)}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      );
      const data = await res.json();
      if (data?.error) throw new Error(data.error);
      setPlan((p) => (p ? { ...p, approval: data.approval } : p));
    } catch (e: any) {
      setError(e.message ?? String(e));
    }
  }

  async function copyAsPrompt() {
    if (!plan) return;
    let agreementBlock = "";
    if (projectRoot) {
      try {
        const res = await fetch(`/api/agreement?projectRoot=${encodeURIComponent(projectRoot)}`);
        const data = await res.json();
        if (data?.text) agreementBlock = `\n\n---\n\n${data.text.trim()}\n`;
      } catch {
        /* agreement is best-effort */
      }
    }
    // Context pack: the files to read first, from the local import graph.
    let contextBlock = "";
    if (projectRoot && slug) {
      try {
        const res = await fetch(`/api/impact/${slug}?projectRoot=${encodeURIComponent(projectRoot)}`);
        const data = await res.json();
        if (data?.contextMarkdown && !/^##\s+Relevant code/im.test(plan.content)) contextBlock = `\n\n${data.contextMarkdown}`;
      } catch {
        /* best-effort */
      }
    }
    const guardNote = guarded
      ? "\n\nAdeptly Plan Guard is on: edits outside the plan's Files to change, and undeclared push/reset/publish/deploy commands, will be refused or put to me. If you need one, stop and say why."
      : "";
    const promptText =
      `# Approved plan: ${plan.title}\n\n` +
      `Status: ${approval?.status ?? "(no approval record)"}\n\n` +
      `---\n\n${plan.content}\n\n---\n\n` +
      `Please execute this plan exactly as described. If anything is unclear, ask before changing code. Use plan mode if the change is larger than a single edit. When you finish, run the commands in the plan's Verification section and show their results.` +
      contextBlock +
      guardNote +
      agreementBlock;
    try {
      await navigator.clipboard.writeText(promptText);
      alert("Plan + Working Agreement copied to clipboard as a Claude Code prompt.");
    } catch (e: any) {
      setError("Could not copy: " + (e.message ?? String(e)));
    }
  }

  const sendDisabled = !approval || approval.status !== "approved";

  const mismatchCount = useMemo(
    () =>
      changes.filter(
        (c) => (c.kind === "create" && c.exists) || (c.kind !== "create" && !c.exists)
      ).length,
    [changes]
  );

  // Text-only coverage for the tab badge (the panel folds in the recipe too).
  const coverageGapCount = useMemo(
    () => (editContent ? computeCoverage(editContent).gaps.length : 0),
    [editContent]
  );

  // Text-only hygiene score for the Savings tab badge.
  const savingsScore = useMemo(
    () => (editContent ? computeHygiene(editContent).score : null),
    [editContent]
  );

  if (!projectRoot) {
    return (
      <div className="flex-1 flex items-center justify-center text-fg-secondary text-sm">
        Select or create a project to begin.
      </div>
    );
  }

  if (!slug) {
    return (
      <div className="flex-1 flex items-center justify-center p-6 bg-elevated">
        <div className="text-center space-y-4 max-w-sm">
          <div className="text-base text-fg font-medium tracking-tight">
            No plan selected
          </div>
          <div className="text-xs text-fg-secondary leading-relaxed">
            Pick a plan from the left — or open <kbd>⌘I</kbd> chat and describe
            what you want to build. Claude will draft the plan for you.
          </div>
          <div className="text-[10px] text-fg-tertiary font-mono">
            Plans live in <span className="text-fg-secondary">docs/plans/</span>
          </div>
        </div>
      </div>
    );
  }

  if (!plan && !error) {
    return (
      <div className="flex-1 bg-elevated p-6 space-y-3" aria-busy="true" aria-label="Loading plan">
        <div className="skeleton h-6 w-1/2" />
        <div className="skeleton h-3 w-1/3" />
        <div className="mt-6 space-y-2.5">
          <div className="skeleton h-3 w-full" />
          <div className="skeleton h-3 w-11/12" />
          <div className="skeleton h-3 w-10/12" />
          <div className="skeleton h-3 w-9/12" />
          <div className="skeleton h-3 w-full" />
        </div>
      </div>
    );
  }

  const statusUnderline = approval ? STATUS_UNDERLINE[approval.status] : "";

  // Build a display path. Server hands us only the filename; we know plans live
  // under <projectRoot>/docs/plans/. Show both the project-relative path AND
  // the absolute path on hover/click — the absolute path is what the user
  // needs if they want to open the file in their editor outside Adeptly.
  const isWindows = projectRoot?.includes("\\");
  const sep = isWindows ? "\\" : "/";
  const relativePath = plan?.filename ? `docs${sep}plans${sep}${plan.filename}` : "";
  const absolutePath =
    projectRoot && plan?.filename ? `${projectRoot}${sep}${relativePath}` : "";

  async function copyAbsolutePath() {
    if (!absolutePath) return;
    try {
      await navigator.clipboard.writeText(absolutePath);
      setPathCopied(true);
      setTimeout(() => setPathCopied(false), 1500);
    } catch {}
  }

  return (
    <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-elevated">
      <div
        className={`p-3 flex items-center gap-3 ${statusUnderline || "border-b border-border-subtle"} ${
          celebrate ? "approve-celebrating" : ""
        }`}
      >
        <div className="flex-1 min-w-0">
          <div className="text-lg font-semibold truncate text-fg tracking-tight">{plan?.title ?? slug}</div>
          <div className="text-xs text-fg-tertiary font-mono flex items-center gap-1.5 flex-wrap">
            <span className="truncate" title={absolutePath}>{relativePath || plan?.filename}</span>
            {absolutePath && (
              <button
                onClick={copyAbsolutePath}
                title={`Copy absolute path: ${absolutePath}`}
                aria-label="Copy file path"
                className="p-0.5 rounded hover:bg-base text-fg-tertiary hover:text-accent-1 transition-colors shrink-0"
              >
                {pathCopied ? (
                  <CheckIcon size={11} strokeWidth={2} className="text-status-approved" />
                ) : (
                  <CopyIcon size={11} strokeWidth={1.5} />
                )}
              </button>
            )}
            {/* Git status hidden in v0.5 per user feedback — coming back as a toggle in v0.6 */}
          </div>
        </div>
        {guarded && (
          <span className="chip chip-approved" title="Plan Guard is enforcing this plan in Claude Code">
            🛡 Guarded
          </span>
        )}
        {approval && <StatusChip status={approval.status} />}
      </div>

      {plan?.drift && (
        <div className="chip-changes border-b border-border-subtle text-xs px-3 py-2">
          <strong>Changed after approval.</strong> The plan file no longer matches the version that was approved (someone, or
          Claude, edited it outside Adeptly). Review the change, then reopen and re-approve, or revert the file.
        </div>
      )}

      {error && (
        <div className="chip-changes border-b border-border-subtle text-sm px-3 py-2">{error}</div>
      )}

      {suggestions.length > 0 && !suggestionsViewed && (
        <button
          onClick={() => setBottomTab("suggestions")}
          className="border-b border-border-subtle px-3 py-2 text-xs flex items-center gap-2 text-left w-full transition-colors hover:opacity-90"
          style={{
            background: "color-mix(in srgb, var(--accent-1) 12%, var(--bg-elevated))",
            borderBottomColor:
              "color-mix(in srgb, var(--accent-1) 35%, var(--border-subtle))",
          }}
        >
          <span className="inline-flex items-center justify-center w-5 h-5 rounded-full text-[10px] font-bold text-white bg-accent-gradient shrink-0">
            {suggestions.length}
          </span>
          <span className="text-fg">
            Claude has{" "}
            <strong>
              {suggestions.length} suggestion{suggestions.length === 1 ? "" : "s"}
            </strong>{" "}
            for this plan.
          </span>
          <span className="text-accent-1 ml-auto font-medium">View →</span>
        </button>
      )}

      {approval?.status === "approved" && (
        <div
          className="border-b border-border-subtle px-3 py-2 flex items-center gap-2 text-xs"
          style={{
            background:
              "color-mix(in srgb, var(--status-approved) 10%, var(--bg-elevated))",
            borderBottomColor:
              "color-mix(in srgb, var(--status-approved) 35%, var(--border-subtle))",
          }}
        >
          <span aria-hidden>🔒</span>
          <span className="text-fg flex-1">
            <strong>Locked</strong> — this plan is approved. Edits are disabled until status changes.
          </span>
          <button
            onClick={() => patchApproval({ status: "in-review" })}
            className="text-accent-1 hover:underline font-medium"
            title="Move status back to in-review to allow edits"
          >
            Reopen for edits
          </button>
        </div>
      )}

      <div className="border-b border-border-subtle px-3 pt-2 flex items-center gap-2 bg-elevated">
        <button
          onClick={() => setTab("edit")}
          className={`text-sm px-3 py-1 rounded-t transition-colors ${
            tab === "edit"
              ? "bg-base border border-border-subtle border-b-base -mb-px font-medium text-fg"
              : "text-fg-secondary hover:text-fg"
          }`}
        >
          Edit
        </button>
        <button
          onClick={() => setTab("preview")}
          className={`text-sm px-3 py-1 rounded-t transition-colors ${
            tab === "preview"
              ? "bg-base border border-border-subtle border-b-base -mb-px font-medium text-fg"
              : "text-fg-secondary hover:text-fg"
          }`}
        >
          Preview
        </button>
        <div className="flex-1" />
        <button
          onClick={save}
          disabled={!dirty || saving || approval?.status === "approved"}
          title={
            approval?.status === "approved"
              ? "Plan is locked. Reopen for edits to save."
              : undefined
          }
          className="text-sm px-3 py-1 rounded bg-accent-gradient text-white disabled:opacity-40 disabled:bg-none disabled:bg-border-subtle"
        >
          {saving ? "Saving…" : dirty ? "Save" : "Saved"}
        </button>
      </div>

      <div className="flex-1 overflow-auto bg-base">
        {tab === "edit" ? (
          <textarea
            value={editContent}
            onChange={(e) => {
              setEditContent(e.target.value);
              setDirty(true);
            }}
            spellCheck={false}
            readOnly={approval?.status === "approved"}
            className="plan-content block w-full min-h-full p-4 text-base resize-none focus:outline-none text-fg bg-base read-only:cursor-default"
            placeholder="# Plan title…"
          />
        ) : (
          <div className="p-4 min-h-full">
            <MarkdownPreview content={editContent} suggestions={suggestions} />
          </div>
        )}
      </div>

      <div className="border-t border-border-subtle bg-elevated">
        <div className="flex items-center gap-0.5 px-2 pt-2 overflow-x-auto">
          {(
            [
              ["approval", "Approval", approval ? null : null],
              ["reviewers", "Reviewers", approval?.reviewers.length ? approval.reviewers.length : null],
              ["recipe", "Claude recipe", null],
              ["coverage", "Coverage", coverageGapCount > 0 ? coverageGapCount : null],
              ["savings", "Savings", savingsScore !== null ? `${savingsScore}%` : null],
              ["crew", "Crew", null],
              ["delegate", "Delegate", null],
              ["verify", "Verify", verifyScore !== null ? `${verifyScore}%` : null],
              ["changes", "Changes", mismatchCount > 0 ? mismatchCount : null],
              ["suggestions", "Suggestions", suggestions.length > 0 ? suggestions.length : null],
              ["history", "History", null],
            ] as const
          ).map(([key, label, badge]) => (
            <button
              key={key}
              onClick={() => setBottomTab(key)}
              className={`text-xs px-2.5 py-1 rounded-t transition-colors whitespace-nowrap flex items-center gap-1.5 ${
                bottomTab === key
                  ? "bg-base border border-border-subtle border-b-base -mb-px font-medium text-fg"
                  : "text-fg-secondary hover:text-fg hover:bg-base/40"
              }`}
            >
              <span>{label}</span>
              {badge !== null && (
                <span
                  className={`text-[10px] font-mono px-1 rounded ${
                    key === "changes" && mismatchCount > 0
                      ? "chip-changes"
                      : bottomTab === key
                      ? "text-accent-1"
                      : "text-fg-tertiary"
                  }`}
                >
                  {badge}
                </span>
              )}
            </button>
          ))}
        </div>
        <div className="max-h-96 overflow-auto bg-base border-t border-border-subtle p-3">
          {bottomTab === "approval" &&
            (!approval ? (
              <div className="text-xs text-fg-secondary italic">
                No approval record yet. The file will be created when you submit for review or add a reviewer.
              </div>
            ) : (
              <div className="space-y-2">
                <div className="text-xs text-fg-secondary flex items-center gap-2 flex-wrap">
                  Status: <StatusChip status={approval.status} />
                  <span>Author: <span className="font-mono text-fg">{approval.author}</span></span>
                  {approval.status === "approved" && approval.approvedAt && (
                    <span>
                      Approved by <span className="font-mono text-fg">{(approval.approvedBy ?? []).join(", ") || "?"}</span>{" "}
                      on {new Date(approval.approvedAt).toLocaleString()}
                      {approval.planHash && (
                        <>
                          {" "}
                          · version <span className="font-mono" title="Fingerprint of the approved plan text">{approval.planHash.slice(0, 8)}</span>
                          {plan?.drift ? (
                            <span className="text-status-changes font-medium"> · changed since</span>
                          ) : (
                            <span className="text-status-approved"> · unchanged</span>
                          )}
                        </>
                      )}
                    </span>
                  )}
                </div>
                {approval.reviewers.length === 0 ? (
                  <div className="text-xs text-fg-secondary italic">
                    No reviewers yet. Add one from the GitHub reviewers tab.
                  </div>
                ) : (
                  <ul className="text-xs space-y-1">
                    {approval.reviewers.map((r) => (
                      <li key={r.name} className="flex items-center gap-2">
                        {r.avatarUrl && (
                          <img src={r.avatarUrl} alt="" className="w-4 h-4 rounded-full" />
                        )}
                        <span className="font-mono text-fg">{r.name}</span>
                        <span
                          className={`chip ${
                            r.status === "approved"
                              ? "chip-approved"
                              : r.status === "changes-requested"
                              ? "chip-changes"
                              : "chip-draft"
                          } !text-[10px] !px-1.5`}
                        >
                          {r.status}
                        </span>
                        {r.status === "pending" && (
                          <>
                            <button
                              onClick={() =>
                                patchApproval({ reviewer: r.name, reviewerStatus: "approved" })
                              }
                              className="text-status-approved hover:underline"
                            >
                              approve
                            </button>
                            <button
                              onClick={() =>
                                patchApproval({ reviewer: r.name, reviewerStatus: "changes-requested" })
                              }
                              className="text-status-changes hover:underline"
                            >
                              request changes
                            </button>
                          </>
                        )}
                        <button
                          onClick={() => patchApproval({ removeReviewer: r.name })}
                          className="text-fg-tertiary hover:text-status-changes hover:underline ml-auto"
                        >
                          remove
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="flex items-center gap-2 pt-1">
                  {approval.status === "draft" && (
                    <button
                      onClick={() => patchApproval({ status: "in-review" })}
                      className="text-xs px-2 py-1 rounded bg-accent-gradient text-white"
                    >
                      Submit for review
                    </button>
                  )}
                  <button
                    onClick={copyAsPrompt}
                    disabled={sendDisabled}
                    title={sendDisabled ? "Plan must be approved before sending to Claude Code" : ""}
                    className="text-xs px-2 py-1 rounded bg-accent-gradient text-white disabled:opacity-40 disabled:bg-none disabled:bg-border-subtle"
                  >
                    Copy as Claude Code prompt
                  </button>
                </div>
              </div>
            ))}

          {bottomTab === "approval" && approval && projectRoot && slug && (
            <div className="mt-3 space-y-3">
              <GuardCard
                projectRoot={projectRoot}
                planSlug={slug}
                approved={approval.status === "approved"}
                reloadKey={approval.status}
                onChange={setGuard}
              />
              {(approval.history?.length ?? 0) > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] uppercase tracking-wide text-fg-tertiary font-medium">Audit trail</div>
                  <ul className="space-y-0.5 text-[11px]">
                    {[...(approval.history ?? [])].reverse().slice(0, 12).map((h, i) => (
                      <li key={i} className="flex gap-2">
                        <span className="text-fg-tertiary w-28 shrink-0 tabular-nums">
                          {new Date(h.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                        </span>
                        <span className="font-mono text-fg shrink-0">{h.by}</span>
                        <span className="text-fg-secondary truncate">
                          {h.action}
                          {h.detail ? ` (${h.detail})` : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {bottomTab === "reviewers" && (
            <GitHubReviewers
              projectRoot={projectRoot}
              planSlug={slug}
              existingReviewers={approval?.reviewers ?? []}
              onAdded={() => {
                // refetch plan to update the reviewer list
                if (slug && projectRoot) {
                  fetch(`/api/plans/${slug}?projectRoot=${encodeURIComponent(projectRoot)}`)
                    .then((r) => r.json())
                    .then((data) => {
                      if (!data?.error) setPlan(data.plan);
                    });
                }
              }}
            />
          )}

          {bottomTab === "changes" &&
            (changes.length === 0 ? (
              <div className="text-xs text-fg-secondary italic">
                No "create X / modify Y / delete Z" lines detected in the plan yet.
              </div>
            ) : (
              <ul>{changes.map((c) => <ChangeIcon key={`${c.kind}-${c.path}`} change={c} />)}</ul>
            ))}
          {bottomTab === "changes" && projectRoot && slug && (
            <div className="mt-3 pt-3 border-t border-border-subtle">
              <ImpactPanel
                projectRoot={projectRoot}
                planSlug={slug}
                planContent={plan?.content ?? ""}
                approved={approval?.status === "approved"}
                onPlanChanged={reloadPlan}
              />
            </div>
          )}

          {bottomTab === "suggestions" && (
            <SuggestedFeatures suggestions={suggestions} onJumpToFeature={onJumpToFeature} />
          )}

          {bottomTab === "recipe" && (
            <PlanRecipe
              projectRoot={projectRoot}
              planSlug={slug}
              planContent={editContent}
              planTitle={plan?.title ?? slug ?? ""}
            />
          )}

          {bottomTab === "coverage" && (
            <CoveragePanel
              projectRoot={projectRoot}
              planSlug={slug}
              planContent={editContent}
              onPlanChanged={() => {
                if (slug && projectRoot) {
                  fetch(`/api/plans/${slug}?projectRoot=${encodeURIComponent(projectRoot)}`)
                    .then((r) => r.json())
                    .then((data) => {
                      if (data?.error) return;
                      setPlan(data.plan);
                      setChanges(data.changes ?? []);
                      setSuggestions(data.suggestions ?? []);
                      setEditContent(data.plan?.content ?? "");
                      setDirty(false);
                    })
                    .catch(() => {});
                }
              }}
            />
          )}

          {bottomTab === "savings" && (
            <SavingsPanel
              projectRoot={projectRoot}
              planSlug={slug}
              planContent={editContent}
              onPlanChanged={() => {
                if (slug && projectRoot) {
                  fetch(`/api/plans/${slug}?projectRoot=${encodeURIComponent(projectRoot)}`)
                    .then((r) => r.json())
                    .then((data) => {
                      if (data?.error) return;
                      setPlan(data.plan);
                      setChanges(data.changes ?? []);
                      setSuggestions(data.suggestions ?? []);
                      setEditContent(data.plan?.content ?? "");
                      setDirty(false);
                    })
                    .catch(() => {});
                }
              }}
            />
          )}

          {bottomTab === "crew" && (
            <CrewPanel
              projectRoot={projectRoot}
              planSlug={slug}
              planTitle={plan?.title ?? slug ?? ""}
              approvalStatus={approval?.status ?? null}
            />
          )}

          {bottomTab === "delegate" && (
            <DelegatePanel projectRoot={projectRoot} planSlug={slug} approvalStatus={approval?.status ?? null} />
          )}

          {bottomTab === "verify" && (
            <VerifyPanel
              projectRoot={projectRoot}
              planSlug={slug}
              planContent={plan?.content ?? ""}
              approved={approval?.status === "approved"}
              onScore={setVerifyScore}
              onPlanChanged={reloadPlan}
            />
          )}

          {bottomTab === "history" &&
            (!historyLoaded ? (
              <div className="text-xs text-fg-secondary italic">loading history…</div>
            ) : history.length === 0 ? (
              <div className="text-xs text-fg-secondary italic">
                No git history for this plan yet. Commit it to see the audit trail here.
              </div>
            ) : (
              <ul className="space-y-2">
                {history.map((h) => (
                  <li
                    key={h.fullHash}
                    className="text-xs border border-border-subtle rounded p-2 bg-base/40 space-y-1"
                  >
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono text-accent-1 text-[11px]">{h.hash}</span>
                      <span className="text-fg-tertiary">·</span>
                      <span className="font-mono text-fg">{h.author}</span>
                      <span className="text-fg-tertiary">·</span>
                      <span className="text-fg-tertiary" title={new Date(h.date).toLocaleString()}>
                        {formatRelative(h.date)}
                      </span>
                    </div>
                    <div className="text-fg leading-relaxed">{h.subject}</div>
                  </li>
                ))}
              </ul>
            ))}
        </div>
      </div>
    </div>
  );
}
