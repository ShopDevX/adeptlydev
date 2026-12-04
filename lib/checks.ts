import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { capture } from "./exec";
import { actorName } from "./plan-meta";

/**
 * Checks with evidence — "done" means a command ran and passed on this code.
 *
 * A plan declares its checks in a `## Verification` (or Checks / Test plan)
 * section: bullets with a backticked command, or lines in a shell code block.
 * Adeptly runs them only for an approved plan (a person has read the exact
 * commands) and records each run, with its exit code, an output excerpt and a
 * fingerprint of the working tree, to docs/plans/runs/<slug>/evidence.jsonl.
 * If the code changes afterwards the evidence is shown as stale.
 */

export interface Evidence {
  at: string;
  command: string;
  exitCode: number | null;
  ok: boolean;
  durationMs: number;
  fingerprint: string;
  head: string;
  by: string;
  timedOut?: boolean;
  outputTail: string;
}

export interface CheckStatus {
  index: number;
  command: string;
  last: Evidence | null;
  /** last run was on exactly the current code */
  fresh: boolean;
  state: "passed" | "failed" | "stale" | "not-run";
}

const SECTION = /^(\d+\.\s*)?(verification|verify|checks?|test(ing)?\s+plan|how\s+to\s+(test|verify)|acceptance(\s+checks?)?|validation)\b/i;

const RUNNERS =
  /^(npm|npx|pnpm|yarn|bun|bunx|node|deno|tsc|eslint|prettier|jest|vitest|playwright|cypress|pytest|python3?|py|uv|poetry|ruff|mypy|black|flake8|tox|go|golangci-lint|cargo|make|composer|php|phpunit|phpstan|pest|bundle|rake|rspec|rubocop|mvn|gradle|dotnet|swift|xcodebuild|git|docker|turbo|nx|biome)$/i;

function looksLikeCommand(c: string): boolean {
  const first = c.trim().split(/\s+/)[0] ?? "";
  if (!first || c.length > 300) return false;
  if (/^\.\/|^vendor\/bin\/|^bin\/|^scripts\//.test(first)) return true;
  return RUNNERS.test(first);
}

/** Commands declared in the plan's verification section, in order. */
export function parseChecks(content: string): string[] {
  const out: string[] = [];
  const add = (c: string) => {
    const cmd = c.trim().replace(/^\$\s+/, "");
    if (cmd && looksLikeCommand(cmd) && !out.includes(cmd)) out.push(cmd);
  };
  let inSection = false;
  let fence: string | null = null;
  for (const line of content.split(/\r?\n/)) {
    const f = line.match(/^\s*```\s*([\w-]*)/);
    if (f) {
      if (fence === null) fence = f[1].toLowerCase();
      else fence = null;
      continue;
    }
    if (fence !== null) {
      if (inSection && ["", "bash", "sh", "shell", "console", "zsh", "powershell", "ps1", "cmd"].includes(fence)) {
        const t = line.trim();
        if (t && !t.startsWith("#")) add(t);
      }
      continue;
    }
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      inSection = SECTION.test(h[1].trim());
      continue;
    }
    if (!inSection) continue;
    const bullet = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/);
    if (!bullet) continue;
    const tick = bullet[1].match(/`([^`]+)`/);
    if (tick) add(tick[1]);
  }
  return out;
}

// ---------- suggestions (from the stack) ----------

async function readJson(abs: string): Promise<any> {
  try {
    return JSON.parse(await fs.readFile(abs, "utf-8"));
  } catch {
    return null;
  }
}

async function exists(abs: string): Promise<boolean> {
  try {
    await fs.access(abs);
    return true;
  } catch {
    return false;
  }
}

/** Sensible checks for this project, for plans that don't declare any. */
export async function suggestChecks(projectRoot: string): Promise<string[]> {
  const out: string[] = [];
  const pkg = await readJson(path.join(projectRoot, "package.json"));
  if (pkg?.scripts) {
    const pm = (await exists(path.join(projectRoot, "pnpm-lock.yaml")))
      ? "pnpm"
      : (await exists(path.join(projectRoot, "yarn.lock")))
      ? "yarn"
      : (await exists(path.join(projectRoot, "bun.lockb"))) || (await exists(path.join(projectRoot, "bun.lock")))
      ? "bun"
      : "npm";
    const run = (s: string) => (pm === "npm" ? (s === "test" ? "npm test" : `npm run ${s}`) : `${pm} ${s}`);
    for (const s of ["typecheck", "type-check", "lint", "test", "build"]) {
      if (pkg.scripts[s] && !/no test specified/.test(pkg.scripts[s])) out.push(run(s));
    }
    if (!pkg.scripts.typecheck && !pkg.scripts["type-check"] && (await exists(path.join(projectRoot, "tsconfig.json")))) {
      out.unshift("npx tsc --noEmit");
    }
  }
  if ((await exists(path.join(projectRoot, "pyproject.toml"))) || (await exists(path.join(projectRoot, "pytest.ini")))) {
    out.push("pytest -q");
  }
  if (await exists(path.join(projectRoot, "go.mod"))) out.push("go build ./...", "go test ./...");
  if (await exists(path.join(projectRoot, "Cargo.toml"))) out.push("cargo test");
  if (await exists(path.join(projectRoot, "composer.json"))) {
    if (await exists(path.join(projectRoot, "vendor", "bin", "phpunit"))) out.push("vendor/bin/phpunit");
  }
  return out.slice(0, 5);
}

export function checksMarkdown(cmds: string[]): string {
  return "## Verification\n\n" + cmds.map((c) => `- \`${c}\``).join("\n");
}

// ---------- fingerprint ----------

const OWN_FILES = /^(docs\/plans\/|\.adeptly\/|\.claude\/)/;

/**
 * Fingerprint of the code as it is right now: HEAD plus every uncommitted
 * change and untracked file. Evidence recorded under one fingerprint is stale
 * once anything changes.
 */
export async function treeFingerprint(projectRoot: string): Promise<{ fingerprint: string; head: string }> {
  const [head, diff, untracked] = await Promise.all([
    capture("git", ["rev-parse", "HEAD"], { cwd: projectRoot, timeoutMs: 8000 }),
    capture("git", ["-c", "core.quotepath=off", "diff", "HEAD", "--no-ext-diff", "--binary"], { cwd: projectRoot, timeoutMs: 30_000 }),
    capture("git", ["-c", "core.quotepath=off", "ls-files", "--others", "--exclude-standard"], { cwd: projectRoot, timeoutMs: 15_000 }),
  ]);
  const h = crypto.createHash("sha256");
  h.update(head.stdout.trim());
  h.update("\0");
  // Adeptly's own bookkeeping (plans, approvals, evidence, guard log, Claude
  // settings) changes as you work; it isn't "the code" the checks ran on.
  let keep = true;
  for (const line of diff.stdout.split("\n")) {
    if (line.startsWith("diff --git ")) keep = !OWN_FILES.test(line.slice(11).replace(/^"?a\//, ""));
    if (keep) h.update(line + "\n");
  }
  for (const f of untracked.stdout.split(/\r?\n/).map((s) => s.trim()).filter((f) => f && !OWN_FILES.test(f)).sort()) {
    try {
      const st = await fs.stat(path.join(projectRoot, f));
      h.update(`\0${f}:${st.size}:${Math.floor(st.mtimeMs)}`);
    } catch {}
  }
  return { fingerprint: h.digest("hex").slice(0, 16), head: head.stdout.trim().slice(0, 12) };
}

// ---------- evidence store ----------

function evidencePath(slug: string, projectRoot: string): string {
  return path.join(projectRoot, "docs", "plans", "runs", slug, "evidence.jsonl");
}

export async function readEvidence(slug: string, projectRoot: string): Promise<Evidence[]> {
  try {
    const raw = await fs.readFile(evidencePath(slug, projectRoot), "utf-8");
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l) as Evidence;
        } catch {
          return null;
        }
      })
      .filter((x): x is Evidence => !!x);
  } catch {
    return [];
  }
}

export async function checkStatuses(slug: string, content: string, projectRoot: string): Promise<{ checks: CheckStatus[]; fingerprint: string }> {
  const cmds = parseChecks(content);
  if (!cmds.length) return { checks: [], fingerprint: "" };
  const [{ fingerprint }, ev] = await Promise.all([treeFingerprint(projectRoot), readEvidence(slug, projectRoot)]);
  const checks = cmds.map((command, index) => {
    const last = [...ev].reverse().find((e) => e.command === command) ?? null;
    const fresh = !!last && last.fingerprint === fingerprint;
    const state: CheckStatus["state"] = !last ? "not-run" : !fresh ? "stale" : last.ok ? "passed" : "failed";
    return { index, command, last, fresh, state };
  });
  return { checks, fingerprint };
}

// ---------- running ----------

const running = new Set<string>();
const MAX_OUTPUT = 64_000;

function runShell(cmd: string, cwd: string, timeoutMs: number): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    let done = false;
    const child = spawn(cmd, [], {
      cwd,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      // CI=1 keeps test runners (vitest, jest, CRA) out of interactive watch mode.
      env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" },
      windowsHide: true,
    });
    const onData = (d: Buffer) => {
      output += d.toString("utf-8");
      if (output.length > MAX_OUTPUT * 2) output = output.slice(-MAX_OUTPUT);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, output, timedOut });
    };
    child.on("error", (e) => {
      output += `\n${e.message}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
    const timer = setTimeout(() => {
      timedOut = true;
      // With shell: true the real process is a grandchild; kill the whole tree.
      if (process.platform === "win32" && child.pid) {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      } else {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      finish(null);
    }, timeoutMs);
  });
}

/**
 * Run check #index of the plan. The command is looked up server-side from the
 * plan text, never taken from the request, and only for an approved plan.
 */
export async function runCheck(
  slug: string,
  content: string,
  index: number,
  projectRoot: string,
  timeoutMs = 15 * 60_000
): Promise<Evidence> {
  const cmds = parseChecks(content);
  const command = cmds[index];
  if (!command) throw new Error("No such check in the plan");
  const key = `${projectRoot}::${slug}`;
  if (running.has(key)) throw new Error("A check is already running for this plan");
  running.add(key);
  try {
    const started = Date.now();
    const r = await runShell(command, projectRoot, timeoutMs);
    // Fingerprint after the run: a check that rewrites files (formatters,
    // snapshot updates) is judged against the code it leaves behind.
    const { fingerprint, head } = await treeFingerprint(projectRoot);
    const ev: Evidence = {
      at: new Date().toISOString(),
      command,
      exitCode: r.code,
      ok: r.code === 0 && !r.timedOut,
      durationMs: Date.now() - started,
      fingerprint,
      head,
      by: await actorName(projectRoot),
      ...(r.timedOut ? { timedOut: true } : {}),
      outputTail: r.output.replace(/\x1b\[[0-9;]*m/g, "").slice(-4000),
    };
    const file = evidencePath(slug, projectRoot);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, JSON.stringify(ev) + "\n", "utf-8");
    return ev;
  } finally {
    running.delete(key);
  }
}
