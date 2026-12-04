import fs from "node:fs/promises";
import path from "node:path";
import { capture } from "./exec";
import { getImportGraph, impactOf } from "./impact";
import { checkStatuses, type CheckStatus } from "./checks";

/**
 * Verify — "did Claude actually do what the plan said?"
 *
 * Compares the plan's `Files to change` list with what git says changed, and
 * scans the diff for the things Reddit keeps complaining about: drive-by edits
 * outside the plan, steps silently skipped, tests weakened to go green, lint/
 * type suppressions sprinkled in, and diffs too big to review. Works on any
 * change in the repo — a Crew run, a plain `claude` session, or hand edits.
 *
 * Pure local git, no `claude` call, no tokens spent.
 */

export type ChangeStatus = "A" | "M" | "D";

export interface ChangedFile {
  path: string;
  status: ChangeStatus;
  added: number;
  removed: number;
  /** matched a `Files to change` entry */
  planned: boolean;
  /** lockfiles, plan docs — expected noise, not scope creep */
  incidental: boolean;
  risk: string[];
}

export interface DeclaredFile {
  kind: "create" | "modify" | "delete";
  path: string;
  /** what git shows for it, or null if untouched */
  actual: ChangeStatus | null;
  state: "done" | "missing" | "kind-mismatch";
}

export interface Finding {
  severity: "high" | "medium" | "low";
  file: string;
  message: string;
}

export interface VerifyReport {
  base: string;
  baseLabel: string;
  branch: string;
  declared: DeclaredFile[];
  changed: ChangedFile[];
  outOfScope: ChangedFile[];
  testFindings: Finding[];
  suppressions: Finding[];
  secrets: Finding[];
  /** changed files ordered for review: riskiest first */
  reviewOrder: Array<{ path: string; risk: string[]; lines: number }>;
  totals: { files: number; added: number; removed: number };
  sizeWarning: string | null;
  /** 0–100, or null when the plan lists no files */
  score: number | null;
  /** knock-on effect of the change, from the local import graph */
  impact: {
    /** changed files with the most dependents */
    items: Array<{ path: string; direct: number; transitive: number }>;
    /** files the diff didn't touch that import a changed file — check they still work */
    untouched: Array<{ path: string; via: string }>;
    graphFiles: number;
  } | null;
  /** the plan's declared checks and their latest evidence */
  checks: CheckStatus[];
  fixPrompt: string;
  error?: string;
}

// ---------- plan parsing ----------

const KIND_WORDS: Record<string, DeclaredFile["kind"]> = {
  create: "create",
  add: "create",
  new: "create",
  modify: "modify",
  update: "modify",
  edit: "modify",
  change: "modify",
  delete: "delete",
  remove: "delete",
};

/**
 * Pull declared files out of the plan. Accepts the template's
 * `- create path/to/file.ts` lines anywhere, plus backticked paths at the start
 * of bullets inside a "Files to change" section. Only the part before the
 * description separator (— : " - ") is read, so `deps` or `types` mentioned in
 * the explanation aren't mistaken for files. "`a` (or `b`)" → alternatives.
 */
export function parseDeclaredFiles(content: string): Array<{ kind: DeclaredFile["kind"]; path: string; alternatives?: string[] }> {
  const out = new Map<string, { kind: DeclaredFile["kind"]; path: string; alternatives?: string[] }>();
  const add = (kind: DeclaredFile["kind"], paths: string[], alternatives: boolean) => {
    const ps = paths.map(norm).filter((p) => looksLikePath(p) && !out.has(p));
    if (!ps.length) return;
    if (alternatives && ps.length > 1) out.set(ps[0], { kind, path: ps[0], alternatives: ps.slice(1) });
    else ps.forEach((p) => out.set(p, { kind, path: p }));
  };
  let inFilesSection = false;
  let inFence = false;
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      inFilesSection =
        /files?\s+(to\s+)?(change|touch|modify|edit)|files\s+changed|file\s+changes/i.test(h[1]) ||
        /^(\d+\.\s*)?(affected\s+)?files\s*$/i.test(h[1].trim());
      continue;
    }
    const bullet = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (!bullet) continue;
    const body = bullet[1];

    // `- create path/to/file.ts` (template form) — works in any section
    const m = body.match(/^\**(create|add|new|modify|update|edit|change|delete|remove)\**:?\s+`?([^\s`]+)`?/i);
    if (m) {
      add(KIND_WORDS[m[1].toLowerCase()], [m[2]], false);
      continue;
    }
    if (!inFilesSection) continue;

    const head = body.split(/\s+[—–]\s+|\s+-\s+|:\s/)[0];
    const paths = [...head.matchAll(/`([^`\s]+)`/g)].map((x) => x[1]);
    if (!paths.length) continue;
    const lower = body.toLowerCase();
    const kind: DeclaredFile["kind"] = /\b(delete|remove)\b/.test(head.toLowerCase())
      ? "delete"
      : /\(new\)|\bnew\b|\bcreate[ds]?\b/.test(lower)
      ? "create"
      : "modify";
    add(kind, paths, /\(or\b|\bor\s+`/.test(head));
  }
  return [...out.values()];
}

function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^`+|`+$/g, "");
}

function looksLikePath(p: string): boolean {
  if (p.includes("path/to/")) return false; // untouched template placeholder
  if (/^https?:/.test(p) || /^\d+(\.\d+)*$/.test(p)) return false;
  const hasExt = /\.[\w*]+$/.test(p);
  const isDirOrGlob = p.endsWith("/") || p.includes("*");
  // npm scoped package (`@vitest/coverage-v8`) rather than a file
  if (p.startsWith("@") && !hasExt) return false;
  return hasExt || isDirOrGlob || (p.includes("/") && !/\s/.test(p));
}

/** Does a changed path satisfy a declared entry (exact, directory, or simple glob)? */
export function matchesDeclared(changed: string, declared: string): boolean {
  if (changed === declared) return true;
  if (declared.endsWith("/")) return changed.startsWith(declared);
  if (declared.includes("*")) {
    const re = new RegExp(
      "^" +
        declared
          .split("**")
          .map((s) => s.split("*").map(escapeRe).join("[^/]*"))
          .join(".*") +
        "$"
    );
    // no slash in the pattern → match the file name anywhere (gitignore-style)
    const subject = declared.includes("/") ? changed : changed.split("/").pop() ?? changed;
    return re.test(subject);
  }
  // declared a directory without trailing slash
  return changed.startsWith(declared + "/");
}

function escapeRe(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

// ---------- classification ----------

const INCIDENTAL = [
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|go\.sum|composer\.lock|Gemfile\.lock|uv\.lock)$/,
  /^docs\/plans\//,
  /^\.adeptly\//,
  /^\.claude\/settings\.local\.json$/, // Plan Guard's hook lives here
  /\.snap$/,
];

const RISK_RULES: Array<[string, RegExp]> = [
  ["auth", /(auth|login|logout|session|password|passkey|oauth|jwt|token|credential|sso|saml)/i],
  ["permissions", /(permission|rbac|acl|policy|role|guard|middleware)/i],
  ["migration", /(migrations?\/|schema\.prisma$|\.sql$|alembic|flyway|liquibase)/i],
  ["secrets", /(^|\/)\.env(\.|$)|secret|\.pem$|\.key$/i],
  ["payments", /(payment|billing|stripe|checkout|invoice|subscription)/i],
  ["infra/CI", /(^\.github\/workflows\/|dockerfile|docker-compose|\.tf$|terraform|k8s|helm|vercel\.json|vercel\.ts|netlify\.toml)/i],
  ["dependencies", /(^|\/)(package\.json|requirements\.txt|pyproject\.toml|go\.mod|Cargo\.toml|Gemfile|composer\.json)$/],
];

export function riskFor(p: string): string[] {
  return RISK_RULES.filter(([, re]) => re.test(p)).map(([name]) => name);
}

export function isTestFile(p: string): boolean {
  return /(^|\/)(__tests__|tests?|spec|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rb)$|(^|\/)test_[^/]+\.py$|Test\.(java|kt|cs)$/i.test(p);
}

const ASSERTION = /\b(expect\s*\(|assert\w*\s*[(.]|it\s*\(|test\s*\(|def test_|t\.(Run|Error|Fatal)\w*\(|#\[test\]|@Test\b|should\.)/;
const SKIP_ADDED = /(\b(it|test|describe)\.(skip|only|todo)\s*\(|\bx(it|describe|test)\s*\(|@pytest\.mark\.(skip|xfail)|@(Ignore|Disabled)\b|\bt\.Skip\w*\(|#\[ignore\]|\bpending\s*\()/;
const SUPPRESSION =
  /(@ts-ignore|@ts-nocheck|@ts-expect-error|eslint-disable|# ?noqa|# ?type: ?ignore|\/\/ ?nolint|#\[allow\(|@SuppressWarnings|pylint: ?disable|rubocop:disable|\bas any\b)/;
const SECRET =
  /(AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-(ant-|live_|proj-)?[A-Za-z0-9_-]{20,}|\bghp_[A-Za-z0-9]{30,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})/;

// ---------- git ----------

// No ^ { } @ — capture() runs through a shell and cmd.exe treats ^ as an escape.
const SAFE_REF = /^[\w./~-]{1,200}$/;

async function git(args: string[], cwd: string, timeoutMs = 15_000) {
  return capture("git", ["-c", "core.quotepath=off", ...args], { cwd, timeoutMs });
}

async function resolveBase(projectRoot: string, requested?: string | null) {
  const branchR = await git(["rev-parse", "--abbrev-ref", "HEAD"], projectRoot);
  const branch = branchR.stdout.trim() || "HEAD";

  if (requested) {
    if (!SAFE_REF.test(requested)) throw new Error("Invalid base ref");
    const ok = await git(["rev-parse", "--verify", "--quiet", requested], projectRoot);
    if (ok.code !== 0) throw new Error(`Unknown base ref: ${requested}`);
    return { base: ok.stdout.trim(), baseLabel: requested, branch };
  }

  // Default branch: origin/HEAD, else main, else master.
  let def: string | null = null;
  const sym = await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], projectRoot);
  if (sym.code === 0 && sym.stdout.trim()) def = sym.stdout.trim();
  for (const cand of ["main", "master", "origin/main", "origin/master"]) {
    if (def) break;
    const r = await git(["rev-parse", "--verify", "--quiet", cand], projectRoot);
    if (r.code === 0) def = cand;
  }
  const defShort = def?.replace(/^origin\//, "");

  if (def && branch !== defShort && branch !== "HEAD") {
    const mb = await git(["merge-base", "HEAD", def], projectRoot);
    if (mb.code === 0 && mb.stdout.trim()) {
      return { base: mb.stdout.trim(), baseLabel: `${def} (branch point)`, branch };
    }
  }
  // On the default branch: verify uncommitted work against the last commit.
  const head = await git(["rev-parse", "HEAD"], projectRoot);
  return { base: head.stdout.trim() || "HEAD", baseLabel: "last commit (uncommitted changes)", branch };
}

async function countLines(abs: string): Promise<number> {
  try {
    const st = await fs.stat(abs);
    if (st.size > 2_000_000) return 0;
    const raw = await fs.readFile(abs, "utf-8");
    return raw.split(/\r?\n/).length;
  } catch {
    return 0;
  }
}

// ---------- main ----------

export async function verifyPlan(
  planContent: string,
  projectRoot: string,
  requestedBase?: string | null,
  slug?: string
): Promise<VerifyReport> {
  const empty = (error: string): VerifyReport => ({
    base: "",
    baseLabel: "",
    branch: "",
    declared: [],
    changed: [],
    outOfScope: [],
    testFindings: [],
    suppressions: [],
    secrets: [],
    reviewOrder: [],
    totals: { files: 0, added: 0, removed: 0 },
    sizeWarning: null,
    score: null,
    impact: null,
    checks: [],
    fixPrompt: "",
    error,
  });

  const inside = await git(["rev-parse", "--is-inside-work-tree"], projectRoot, 4000);
  if (inside.stdout.trim() !== "true") return empty("This project isn't a git repository, so there's nothing to compare against.");

  let base: string, baseLabel: string, branch: string;
  try {
    ({ base, baseLabel, branch } = await resolveBase(projectRoot, requestedBase));
  } catch (e: any) {
    return empty(e?.message ?? String(e));
  }

  // Tracked changes: base → working tree (committed + staged + unstaged).
  const ns = await git(["diff", "--no-renames", "--name-status", base], projectRoot);
  const num = await git(["diff", "--no-renames", "--numstat", base], projectRoot);
  const untracked = await git(["ls-files", "--others", "--exclude-standard"], projectRoot);
  if (ns.code !== 0) return empty(ns.stderr.trim() || "git diff failed");

  const files = new Map<string, ChangedFile>();
  for (const line of ns.stdout.split(/\r?\n/)) {
    const [st, p] = line.split("\t");
    if (!st || !p) continue;
    const status = (st[0] === "A" || st[0] === "D" ? st[0] : "M") as ChangeStatus;
    files.set(p, { path: p, status, added: 0, removed: 0, planned: false, incidental: false, risk: [] });
  }
  for (const line of num.stdout.split(/\r?\n/)) {
    const [a, r, p] = line.split("\t");
    const f = p && files.get(p);
    if (!f) continue;
    f.added = a === "-" ? 0 : Number(a) || 0;
    f.removed = r === "-" ? 0 : Number(r) || 0;
  }
  for (const p of untracked.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    if (files.has(p)) continue;
    files.set(p, {
      path: p,
      status: "A",
      added: await countLines(path.join(projectRoot, p)),
      removed: 0,
      planned: false,
      incidental: false,
      risk: [],
    });
  }

  // Plan vs reality.
  const declaredRaw = parseDeclaredFiles(planContent);
  const declared: DeclaredFile[] = declaredRaw.map((d) => {
    const patterns = [d.path, ...(d.alternatives ?? [])];
    const hitsFor = [...files.values()].filter((f) => patterns.some((p) => matchesDeclared(f.path, p)));
    hitsFor.forEach((f) => (f.planned = true));
    const exact = patterns.map((p) => files.get(p)).find(Boolean);
    const actual: ChangeStatus | null = exact ? exact.status : hitsFor.length ? "M" : null;
    let state: DeclaredFile["state"] = actual ? "done" : "missing";
    if (exact && d.kind === "delete" && exact.status !== "D") state = "kind-mismatch";
    if (exact && d.kind === "create" && exact.status === "D") state = "kind-mismatch";
    const label = d.alternatives?.length ? `${d.path} (or ${d.alternatives.join(", ")})` : d.path;
    return { kind: d.kind, path: label, actual, state };
  });

  const changed = [...files.values()];
  for (const f of changed) {
    f.incidental = INCIDENTAL.some((re) => re.test(f.path));
    f.risk = riskFor(f.path);
  }
  const outOfScope = declared.length ? changed.filter((f) => !f.planned && !f.incidental) : [];

  // Content scan — one unified diff for tracked files, raw read for untracked.
  const testFindings: Finding[] = [];
  const suppressions: Finding[] = [];
  const secrets: Finding[] = [];
  const diff = await git(["diff", "--no-renames", "-U0", base], projectRoot, 30_000);
  const perFile = new Map<string, { plus: string[]; minus: string[] }>();
  let cur: { plus: string[]; minus: string[] } | null = null;
  for (const line of diff.stdout.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/ b\/(.+)$/);
      cur = { plus: [], minus: [] };
      if (m) perFile.set(m[1], cur);
      continue;
    }
    if (!cur || line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) cur.plus.push(line.slice(1));
    else if (line.startsWith("-")) cur.minus.push(line.slice(1));
  }
  for (const f of changed) {
    if (f.status === "A" && !perFile.has(f.path)) {
      try {
        const abs = path.join(projectRoot, f.path);
        if ((await fs.stat(abs)).size < 500_000) {
          perFile.set(f.path, { plus: (await fs.readFile(abs, "utf-8")).split(/\r?\n/), minus: [] });
        }
      } catch {}
    }
  }

  for (const f of changed) {
    const d = perFile.get(f.path);
    const test = isTestFile(f.path);
    if (test && f.status === "D") {
      testFindings.push({ severity: "high", file: f.path, message: "Test file deleted" });
    }
    if (!d) continue;
    if (test) {
      const removedAsserts = d.minus.filter((l) => ASSERTION.test(l)).length;
      const addedAsserts = d.plus.filter((l) => ASSERTION.test(l)).length;
      if (f.status !== "D" && removedAsserts > addedAsserts) {
        testFindings.push({
          severity: removedAsserts - addedAsserts >= 3 ? "high" : "medium",
          file: f.path,
          message: `${removedAsserts - addedAsserts} more test/assertion line${removedAsserts - addedAsserts === 1 ? "" : "s"} removed than added`,
        });
      }
      const skips = d.plus.filter((l) => SKIP_ADDED.test(l));
      if (skips.length) {
        testFindings.push({
          severity: "high",
          file: f.path,
          message: `Skipped/focused test added: ${skips[0].trim().slice(0, 80)}`,
        });
      }
    }
    const sup = d.plus.filter((l) => SUPPRESSION.test(l));
    if (sup.length) {
      suppressions.push({
        severity: sup.length >= 3 ? "medium" : "low",
        file: f.path,
        message: `${sup.length} lint/type suppression${sup.length === 1 ? "" : "s"} added (e.g. ${sup[0].trim().slice(0, 60)})`,
      });
    }
    const sec = d.plus.find((l) => SECRET.test(l));
    if (sec) {
      secrets.push({ severity: "high", file: f.path, message: "Looks like a hard-coded secret or private key" });
    }
  }

  const totals = changed.reduce(
    (t, f) => ({ files: t.files + 1, added: t.added + f.added, removed: t.removed + f.removed }),
    { files: 0, added: 0, removed: 0 }
  );
  const reviewLines = changed.filter((f) => !f.incidental).reduce((s, f) => s + f.added + f.removed, 0);
  const sizeWarning =
    reviewLines > 1000
      ? `${reviewLines} changed lines — too big to review well. Split it using the Delegate tab.`
      : reviewLines > 400
      ? `${reviewLines} changed lines — on the large side for one review.`
      : null;

  // Knock-on effect: who imports the files that changed?
  let impact: VerifyReport["impact"] = null;
  const wide = new Map<string, number>();
  try {
    const g = await getImportGraph(projectRoot);
    const reviewable = changed.filter((f) => !f.incidental && f.status !== "A");
    const changedSet = new Set(changed.map((f) => f.path.toLowerCase()));
    const items = reviewable
      .map((f) => {
        const imp = impactOf(g, f.path);
        return { path: f.path, direct: imp.direct.length, transitive: imp.transitive, dependents: imp.direct };
      })
      .filter((x) => x.direct > 0)
      .sort((a, b) => b.transitive - a.transitive || b.direct - a.direct);
    const untouched: Array<{ path: string; via: string }> = [];
    const seen = new Set<string>();
    for (const it of items) {
      for (const d of it.dependents) {
        if (changedSet.has(d.toLowerCase()) || seen.has(d)) continue;
        seen.add(d);
        untouched.push({ path: d, via: it.path });
      }
    }
    items.forEach((x) => x.transitive >= 10 && wide.set(x.path, x.transitive));
    impact = {
      items: items.slice(0, 10).map(({ path, direct, transitive }) => ({ path, direct, transitive })),
      untouched: untouched.slice(0, 15),
      graphFiles: g.files.length,
    };
  } catch {
    impact = null;
  }

  const flagged = new Set([...testFindings, ...suppressions, ...secrets].map((x) => x.file));
  const reviewOrder = changed
    .filter((f) => !f.incidental)
    .map((f) => ({
      path: f.path,
      risk: [
        ...f.risk,
        ...(wide.has(f.path) ? [`wide impact (${wide.get(f.path)})`] : []),
        ...(flagged.has(f.path) ? ["flagged"] : []),
        ...(declared.length && !f.planned ? ["unplanned"] : []),
      ],
      lines: f.added + f.removed,
    }))
    .sort((a, b) => b.risk.length - a.risk.length || b.lines - a.lines);

  const checks = slug ? (await checkStatuses(slug, planContent, projectRoot).catch(() => ({ checks: [] as CheckStatus[] }))).checks : [];

  let score: number | null = null;
  if (declared.length) {
    const done = declared.filter((d) => d.state === "done").length;
    const raw = done / (declared.length + outOfScope.length);
    const penalty =
      testFindings.filter((t) => t.severity === "high").length * 0.1 +
      secrets.length * 0.2 +
      checks.filter((c) => c.state === "failed").length * 0.1;
    score = Math.max(0, Math.round((raw - penalty) * 100));
  }

  const report: VerifyReport = {
    base,
    baseLabel,
    branch,
    declared,
    changed,
    outOfScope,
    testFindings,
    suppressions,
    secrets,
    reviewOrder,
    totals,
    sizeWarning,
    score,
    impact,
    checks,
    fixPrompt: "",
  };
  report.fixPrompt = buildFixPrompt(report);
  return report;
}

export function buildFixPrompt(r: VerifyReport): string {
  const parts: string[] = [];
  const missing = r.declared.filter((d) => d.state !== "done");
  if (missing.length) {
    parts.push(
      "These plan steps aren't done yet:\n" +
        missing.map((d) => `- ${d.kind} ${d.path}${d.state === "kind-mismatch" ? ` (git shows ${d.actual})` : ""}`).join("\n")
    );
  }
  if (r.outOfScope.length) {
    parts.push(
      "These files changed but aren't in the plan. Revert each one, or explain in one line why it was needed:\n" +
        r.outOfScope.map((f) => `- ${f.path}`).join("\n")
    );
  }
  if (r.secrets.length) {
    parts.push(
      "Remove these hard-coded secrets and load them from environment variables instead:\n" +
        r.secrets.map((t) => `- ${t.file}`).join("\n")
    );
  }
  const tests = r.testFindings;
  if (tests.length) {
    parts.push(
      "Fix these without weakening tests (don't delete or skip tests, don't loosen assertions):\n" +
        tests.map((t) => `- ${t.file}: ${t.message}`).join("\n")
    );
  }
  const failing = r.checks.filter((c) => c.state === "failed");
  if (failing.length) {
    parts.push(
      "These checks from the plan fail. Make them pass without weakening them:\n" +
        failing
          .map((c) => {
            const tail = (c.last?.outputTail ?? "").trim().split("\n").slice(-12).join("\n");
            const fence = "```";
            return `- \`${c.command}\` (exit ${c.last?.exitCode ?? "?"})` + (tail ? `\n\n${fence}\n${tail}\n${fence}` : "");
          })
          .join("\n")
    );
  }
  if (r.suppressions.length) {
    parts.push(
      "Remove these suppressions by fixing the underlying error, or justify each one:\n" +
        r.suppressions.map((t) => `- ${t.file}: ${t.message}`).join("\n")
    );
  }
  if (!parts.length) return "";
  return (
    "I checked your changes against the approved plan. Please fix the following, keeping the diff as small as possible:\n\n" +
    parts.join("\n\n") +
    "\n\nWhen you're done, list what you changed for each item."
  );
}
