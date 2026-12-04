import fs from "node:fs/promises";
import path from "node:path";
import { GUARD_SCRIPT } from "./guard-script";
import { parseDeclaredFiles } from "./verify";
import { readPlan, readApproval, writeApproval, pushEvent } from "./plans";
import { planHash, actorName } from "./plan-meta";

/**
 * Plan Guard — enforce the approved plan while Claude works, not just after.
 *
 * Installs a Claude Code PreToolUse hook (in .claude/settings.local.json, which
 * stays on this machine) that runs `.adeptly/guard.cjs` before every Edit,
 * Write and Bash call. The hook reads `.adeptly/guard.json`, a policy compiled
 * from the approved plan, and refuses or asks about anything outside it: files
 * not in "Files to change", edits to the plan itself, `.git` and `.env`, and
 * pushes, history rewrites, publishes and deploys the plan didn't declare.
 * It applies to every `claude` session in the project, Crew included.
 */

export type UnplannedMode = "ask" | "deny";

export interface GuardPolicy {
  version: 1;
  enabled: boolean;
  plan: string;
  planTitle: string;
  planHash: string;
  installedAt: string;
  installedBy: string;
  files: string[];
  lockedFiles: string[];
  allowedCommands: string[];
  unplanned: UnplannedMode;
}

export interface GuardLogEntry {
  at: string;
  tool: string;
  plan?: string;
  target?: string;
  decision?: "deny" | "ask" | "allow";
  reason?: string;
  error?: string;
}

export interface GuardStatus {
  active: boolean;
  /** the slug the guard is enforcing, if any */
  plan: string | null;
  planTitle: string | null;
  unplanned: UnplannedMode;
  files: string[];
  allowedCommands: string[];
  /** the enforced plan text no longer matches the plan file */
  stale: boolean;
  /** guard.json says on, but the hook was removed from settings */
  hookMissing: boolean;
  installedAt: string | null;
  installedBy: string | null;
  recent: GuardLogEntry[];
  counts: { deny: number; ask: number };
}

const MARKER = ".adeptly/guard.cjs";
const MATCHER = "Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell";

function paths(projectRoot: string) {
  return {
    dir: path.join(projectRoot, ".adeptly"),
    script: path.join(projectRoot, ".adeptly", "guard.cjs"),
    policy: path.join(projectRoot, ".adeptly", "guard.json"),
    log: path.join(projectRoot, ".adeptly", "guard-log.jsonl"),
    settings: path.join(projectRoot, ".claude", "settings.local.json"),
  };
}

/** Commands the plan explicitly allows, from an "Allowed commands" section. */
export function parseAllowedCommands(content: string): string[] {
  const out: string[] = [];
  let inSection = false;
  let inFence = false;
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h && !inFence) {
      inSection = /^(\d+\.\s*)?(allowed|permitted|approved)\s+(commands|actions|operations)\b/i.test(h[1].trim());
      continue;
    }
    if (!inSection) continue;
    const t = inFence ? line.trim() : line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/)?.[1]?.trim();
    if (!t) continue;
    const cmd = t.match(/`([^`]+)`/)?.[1] ?? t;
    if (cmd && !out.includes(cmd)) out.push(cmd);
  }
  return out;
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf-8")) as T;
  } catch {
    return null;
  }
}

function hookCommand(projectRoot: string): string {
  // Absolute, forward-slashed and quoted: works from cmd, PowerShell and bash,
  // and from any cwd Claude Code happens to run the hook in.
  return `node "${path.join(projectRoot, ".adeptly", "guard.cjs").replace(/\\/g, "/")}"`;
}

async function writeHook(projectRoot: string, on: boolean): Promise<void> {
  const p = paths(projectRoot);
  let settings: any = {};
  try {
    settings = JSON.parse(await fs.readFile(p.settings, "utf-8"));
  } catch (e: any) {
    if (e?.code !== "ENOENT") {
      throw new Error(".claude/settings.local.json isn't valid JSON, so Plan Guard won't overwrite it. Fix the file and try again.");
    }
  }
  if (!settings || typeof settings !== "object") settings = {};
  const hooks = (settings.hooks ??= {});
  const pre: any[] = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  // Drop any previous Adeptly entry (keeps the user's own hooks untouched).
  const cleaned = pre
    .map((m) => ({ ...m, hooks: (m?.hooks ?? []).filter((h: any) => !String(h?.command ?? "").includes(MARKER)) }))
    .filter((m) => m.hooks.length > 0);
  if (on) {
    cleaned.push({ matcher: MATCHER, hooks: [{ type: "command", command: hookCommand(projectRoot), timeout: 10 }] });
  }
  if (cleaned.length) hooks.PreToolUse = cleaned;
  else delete hooks.PreToolUse;
  if (!Object.keys(hooks).length) delete settings.hooks;
  await fs.mkdir(path.dirname(p.settings), { recursive: true });
  await fs.writeFile(p.settings, JSON.stringify(settings, null, 2) + "\n", "utf-8");
}

async function hookPresent(projectRoot: string): Promise<boolean> {
  const s = await readJson<any>(paths(projectRoot).settings);
  const pre: any[] = s?.hooks?.PreToolUse ?? [];
  return pre.some((m) => (m?.hooks ?? []).some((h: any) => String(h?.command ?? "").includes(MARKER)));
}

/** Compile the approved plan into a policy and switch the hook on. */
export async function enableGuard(slug: string, projectRoot: string, unplanned: UnplannedMode = "ask"): Promise<GuardStatus> {
  const plan = await readPlan(slug, projectRoot);
  if (!plan) throw new Error("Plan not found");
  if (plan.approval?.status !== "approved") throw new Error("Plan Guard enforces an approved plan. Approve the plan first.");
  const declared = parseDeclaredFiles(plan.content);
  const actor = await actorName(projectRoot);
  const policy: GuardPolicy = {
    version: 1,
    enabled: true,
    plan: slug,
    planTitle: plan.title,
    planHash: planHash(plan.content),
    installedAt: new Date().toISOString(),
    installedBy: actor,
    files: declared.flatMap((d) => [d.path, ...(d.alternatives ?? [])]),
    lockedFiles: [`docs/plans/${slug}.md`, `docs/plans/approvals/${slug}.json`],
    allowedCommands: parseAllowedCommands(plan.content),
    unplanned,
  };
  const p = paths(projectRoot);
  const previous = await readJson<GuardPolicy>(p.policy);
  await fs.mkdir(p.dir, { recursive: true });
  await fs.writeFile(p.script, GUARD_SCRIPT, "utf-8");
  await fs.writeFile(p.policy, JSON.stringify(policy, null, 2) + "\n", "utf-8");
  await writeHook(projectRoot, true);
  if (!previous?.enabled || previous.plan !== slug) {
    await audit(slug, projectRoot, actor, "plan guard: on", unplanned === "deny" ? "refuse unplanned files" : "ask about unplanned files");
  }
  return guardStatus(projectRoot);
}

export async function disableGuard(projectRoot: string, reason?: string): Promise<GuardStatus> {
  const p = paths(projectRoot);
  const policy = await readJson<GuardPolicy>(p.policy);
  await writeHook(projectRoot, false);
  if (policy) {
    policy.enabled = false;
    await fs.writeFile(p.policy, JSON.stringify(policy, null, 2) + "\n", "utf-8");
    if (policy.plan) await audit(policy.plan, projectRoot, await actorName(projectRoot), "plan guard: off", reason);
  }
  return guardStatus(projectRoot);
}

async function audit(slug: string, projectRoot: string, by: string, action: string, detail?: string) {
  const approval = await readApproval(slug, projectRoot);
  if (!approval) return;
  pushEvent(approval, by, action, detail);
  await writeApproval(slug, approval, projectRoot);
}

/**
 * Keep the guard in step with the plan's approval: refresh it when the plan
 * it enforces is re-approved, and switch it off when the plan is reopened
 * (an unapproved plan isn't a contract any more).
 */
export async function syncGuardWithApproval(slug: string, projectRoot: string): Promise<void> {
  const policy = await readJson<GuardPolicy>(paths(projectRoot).policy);
  if (!policy?.enabled || policy.plan !== slug) return;
  const approval = await readApproval(slug, projectRoot);
  if (approval?.status === "approved") await enableGuard(slug, projectRoot, policy.unplanned);
  else await disableGuard(projectRoot, "plan reopened");
}

export async function readGuardLog(projectRoot: string, limit = 30): Promise<GuardLogEntry[]> {
  try {
    const raw = await fs.readFile(paths(projectRoot).log, "utf-8");
    const lines = raw.split(/\r?\n/).filter(Boolean).slice(-limit * 4);
    return lines
      .map((l) => {
        try {
          return JSON.parse(l) as GuardLogEntry;
        } catch {
          return null;
        }
      })
      .filter((x): x is GuardLogEntry => !!x)
      .slice(-limit)
      .reverse();
  } catch {
    return [];
  }
}

export async function guardStatus(projectRoot: string): Promise<GuardStatus> {
  const p = paths(projectRoot);
  const policy = await readJson<GuardPolicy>(p.policy);
  const present = await hookPresent(projectRoot);
  const active = !!policy?.enabled && present;
  let stale = false;
  if (policy?.enabled && policy.plan) {
    const plan = await readPlan(policy.plan, projectRoot);
    stale = !plan || planHash(plan.content) !== policy.planHash;
  }
  const log = policy?.plan ? (await readGuardLog(projectRoot, 200)).filter((e) => !e.plan || e.plan === policy.plan) : [];
  const since = policy?.installedAt ?? "";
  const current = log.filter((e) => e.at >= since);
  return {
    active,
    plan: policy?.enabled ? policy.plan : null,
    planTitle: policy?.enabled ? policy.planTitle : null,
    unplanned: policy?.unplanned ?? "ask",
    files: policy?.enabled ? policy.files : [],
    allowedCommands: policy?.enabled ? policy.allowedCommands : [],
    stale,
    hookMissing: !!policy?.enabled && !present,
    installedAt: policy?.enabled ? policy.installedAt : null,
    installedBy: policy?.enabled ? policy.installedBy : null,
    recent: current.filter((e) => e.decision).slice(0, 20),
    counts: {
      deny: current.filter((e) => e.decision === "deny").length,
      ask: current.filter((e) => e.decision === "ask").length,
    },
  };
}
