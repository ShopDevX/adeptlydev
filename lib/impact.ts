import fs from "node:fs/promises";
import path from "node:path";
import { capture } from "./exec";

/**
 * Local import graph — "if I change this file, what else is affected?"
 *
 * A deliberately lightweight, regex-based reader for the import statements of
 * TypeScript/JavaScript, Python, PHP (PSR-4 + require), Go and Ruby. It never
 * leaves the machine, needs no language server, and is good enough to answer
 * the questions Adeptly asks: how wide is the impact of a change, which
 * files import the ones the plan touches, and which files Claude should read
 * first. Unresolvable imports (packages, stdlib) are simply ignored.
 */

export interface ImportGraph {
  root: string;
  files: string[];
  /** file → files it imports */
  deps: Map<string, Set<string>>;
  /** file → files that import it */
  rdeps: Map<string, Set<string>>;
  builtAt: number;
  truncated: boolean;
}

const CODE_EXT = /\.(tsx?|jsx?|mjs|cjs|vue|svelte|py|php|go|rb)$/i;
const SKIP_DIR = /(^|\/)(node_modules|vendor|\.git|\.next|dist|build|out|coverage|__pycache__|\.venv|venv|target|\.turbo|\.cache)\//;
const MAX_FILES = 8000;
const MAX_BYTES = 300_000;
const TTL_MS = 15_000;

const cache = new Map<string, Promise<ImportGraph>>();
const cacheAt = new Map<string, number>();

export function getImportGraph(projectRoot: string): Promise<ImportGraph> {
  const at = cacheAt.get(projectRoot) ?? 0;
  const hit = cache.get(projectRoot);
  if (hit && Date.now() - at < TTL_MS) return hit;
  const p = buildGraph(projectRoot).catch((e) => {
    cache.delete(projectRoot);
    throw e;
  });
  cache.set(projectRoot, p);
  cacheAt.set(projectRoot, Date.now());
  return p;
}

// ---------- file listing ----------

async function listFiles(root: string): Promise<{ files: string[]; truncated: boolean }> {
  const r = await capture("git", ["-c", "core.quotepath=off", "ls-files", "-co", "--exclude-standard"], {
    cwd: root,
    timeoutMs: 20_000,
  });
  let all: string[];
  if (r.code === 0 && r.stdout.trim()) {
    all = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } else {
    all = await walk(root);
  }
  const code = all.filter((f) => CODE_EXT.test(f) && !SKIP_DIR.test("/" + f) && !/\.d\.ts$/.test(f) && !/\.min\.js$/.test(f));
  return { files: code.slice(0, MAX_FILES), truncated: code.length > MAX_FILES };
}

async function walk(root: string): Promise<string[]> {
  const out: string[] = [];
  async function go(rel: string, depth: number) {
    if (depth > 12 || out.length > MAX_FILES * 2) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIR.test("/" + p + "/") && !e.name.startsWith(".")) await go(p, depth + 1);
      } else if (e.isFile()) out.push(p);
    }
  }
  await go("", 0);
  return out;
}

// ---------- config readers ----------

function looseJson(raw: string): any {
  try {
    return JSON.parse(raw);
  } catch {}
  try {
    // tsconfig allows comments + trailing commas
    const stripped = raw
      .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => (str ? str : ""))
      .replace(/,(\s*[}\]])/g, "$1");
    return JSON.parse(stripped);
  } catch {
    return null;
  }
}

async function readText(abs: string): Promise<string | null> {
  try {
    const st = await fs.stat(abs);
    if (st.size > MAX_BYTES) return null;
    return await fs.readFile(abs, "utf-8");
  } catch {
    return null;
  }
}

interface Aliases {
  baseUrl: string | null; // project-relative
  paths: Array<{ prefix: string; wildcard: boolean; targets: string[] }>;
}

async function readTsAliases(root: string): Promise<Aliases> {
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    const raw = await readText(path.join(root, name));
    if (!raw) continue;
    const cfg = looseJson(raw);
    const co = cfg?.compilerOptions ?? {};
    const baseUrl = typeof co.baseUrl === "string" ? norm(path.posix.normalize(co.baseUrl)) : null;
    const base = baseUrl ?? ".";
    const paths: Aliases["paths"] = [];
    for (const [k, v] of Object.entries<any>(co.paths ?? {})) {
      if (!Array.isArray(v)) continue;
      const wildcard = k.endsWith("*");
      paths.push({
        prefix: wildcard ? k.slice(0, -1) : k,
        wildcard,
        targets: v.map((t: string) => norm(path.posix.join(base, wildcard ? t.replace(/\*$/, "") : t))),
      });
    }
    paths.sort((a, b) => b.prefix.length - a.prefix.length);
    return { baseUrl, paths };
  }
  return { baseUrl: null, paths: [] };
}

async function readPsr4(root: string): Promise<Array<{ ns: string; dirs: string[] }>> {
  const raw = await readText(path.join(root, "composer.json"));
  const cfg = raw ? looseJson(raw) : null;
  const out: Array<{ ns: string; dirs: string[] }> = [];
  for (const section of [cfg?.autoload, cfg?.["autoload-dev"]]) {
    for (const [ns, d] of Object.entries<any>(section?.["psr-4"] ?? {})) {
      const dirs = (Array.isArray(d) ? d : [d]).map((x: string) => norm(x).replace(/\/?$/, "/"));
      out.push({ ns: ns.replace(/\\+$/, ""), dirs });
    }
  }
  return out.sort((a, b) => b.ns.length - a.ns.length);
}

async function readGoModule(root: string): Promise<string | null> {
  const raw = await readText(path.join(root, "go.mod"));
  return raw?.match(/^module\s+(\S+)/m)?.[1] ?? null;
}

function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
}

// ---------- import extraction ----------

const JS_IMPORT = [
  /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?[^'"`;]*?\sfrom\s*['"]([^'"\n]+)['"]/g,
  /(?:^|[\s;])import\s*['"]([^'"\n]+)['"]/g,
  /\b(?:require|import)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
];

function matchAll(src: string, res: RegExp[]): string[] {
  const out: string[] = [];
  for (const re of res) for (const m of src.matchAll(re)) out.push(m[1]);
  return out;
}

const JS_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"];

// ---------- build ----------

async function buildGraph(root: string): Promise<ImportGraph> {
  const { files, truncated } = await listFiles(root);
  const set = new Set(files);
  const lowerMap = new Map(files.map((f) => [f.toLowerCase(), f]));
  const has = (p: string): string | null => (set.has(p) ? p : lowerMap.get(p.toLowerCase()) ?? null);

  const [aliases, psr4, goMod] = await Promise.all([readTsAliases(root), readPsr4(root), readGoModule(root)]);

  // Go: package dir → files in it
  const goDirs = new Map<string, string[]>();
  for (const f of files) {
    if (!f.endsWith(".go") || f.endsWith("_test.go")) continue;
    const d = path.posix.dirname(f);
    (goDirs.get(d) ?? goDirs.set(d, []).get(d)!).push(f);
  }

  const resolveJs = (spec: string, from: string): string[] => {
    let bases: string[] = [];
    if (spec.startsWith(".")) bases = [norm(path.posix.join(path.posix.dirname(from), spec))];
    else {
      for (const a of aliases.paths) {
        if (a.wildcard ? spec.startsWith(a.prefix) : spec === a.prefix) {
          const rest = a.wildcard ? spec.slice(a.prefix.length) : "";
          bases = a.targets.map((t) => norm(path.posix.join(t, rest)));
          break;
        }
      }
      if (!bases.length && aliases.baseUrl !== null) bases = [norm(path.posix.join(aliases.baseUrl, spec))];
      if (!bases.length) return [];
    }
    for (const b of bases) {
      const stem = b.replace(/\.(m|c)?jsx?$/, "");
      const cands = [b, ...JS_EXTS.map((e) => b + e), ...JS_EXTS.map((e) => stem + e), ...JS_EXTS.map((e) => `${b}/index${e}`)];
      for (const c of cands) {
        const hit = has(c);
        if (hit) return [hit];
      }
    }
    return [];
  };

  const resolvePy = (mod: string, from: string): string[] => {
    let rel: string;
    if (mod.startsWith(".")) {
      const dots = mod.match(/^\.+/)![0].length;
      let dir = path.posix.dirname(from);
      for (let i = 1; i < dots; i++) dir = path.posix.dirname(dir);
      rel = norm(path.posix.join(dir, mod.slice(dots).replace(/\./g, "/")));
    } else rel = mod.replace(/\./g, "/");
    for (const prefix of ["", "src/", "app/"]) {
      for (const c of [`${prefix}${rel}.py`, `${prefix}${rel}/__init__.py`]) {
        const hit = has(norm(c));
        if (hit) return [hit];
      }
    }
    return [];
  };

  const resolvePhpClass = (fqcn: string): string[] => {
    const cls = fqcn.replace(/^\\/, "");
    for (const { ns, dirs } of psr4) {
      if (cls === ns || cls.startsWith(ns + "\\")) {
        const rest = cls.slice(ns.length).replace(/^\\/, "").replace(/\\/g, "/");
        for (const d of dirs) {
          const hit = has(norm(`${d}${rest}.php`));
          if (hit) return [hit];
        }
      }
    }
    return [];
  };

  const deps = new Map<string, Set<string>>();
  const rdeps = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (a === b) return;
    (deps.get(a) ?? deps.set(a, new Set()).get(a)!).add(b);
    (rdeps.get(b) ?? rdeps.set(b, new Set()).get(b)!).add(a);
  };

  // Read in small batches so huge repos don't open thousands of handles at once.
  const BATCH = 64;
  for (let i = 0; i < files.length; i += BATCH) {
    await Promise.all(
      files.slice(i, i + BATCH).map(async (f) => {
        const src = await readText(path.join(root, f));
        if (!src) return;
        const ext = path.posix.extname(f).toLowerCase();
        let targets: string[] = [];
        if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"].includes(ext)) {
          for (const spec of matchAll(src, JS_IMPORT)) targets.push(...resolveJs(spec, f));
        } else if (ext === ".py") {
          for (const m of src.matchAll(/^\s*from\s+([.\w]+)\s+import\s+([\w*, ()]+)/gm)) {
            const r = resolvePy(m[1], f);
            if (r.length) targets.push(...r);
            // `from pkg import module` — the names may be submodules
            for (const name of m[2].replace(/[()]/g, "").split(",").map((s) => s.trim().split(/\s+/)[0])) {
              if (name && name !== "*") targets.push(...resolvePy(`${m[1]}${m[1].endsWith(".") ? "" : "."}${name}`, f));
            }
          }
          for (const m of src.matchAll(/^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/gm)) {
            for (const mod of m[1].split(",")) targets.push(...resolvePy(mod.trim(), f));
          }
        } else if (ext === ".php") {
          for (const m of src.matchAll(/^\s*use\s+([\w\\]+)(?:\s+as\s+\w+)?\s*;/gm)) targets.push(...resolvePhpClass(m[1]));
          for (const m of src.matchAll(/\b(?:require|include)(?:_once)?\s*\(?\s*(?:__DIR__\s*\.\s*)?['"]([^'"]+\.php)['"]/g)) {
            const spec = m[1];
            const c1 = norm(path.posix.join(path.posix.dirname(f), spec));
            const hit = has(c1) ?? has(norm(spec));
            if (hit) targets.push(hit);
          }
        } else if (ext === ".go" && goMod) {
          for (const m of src.matchAll(/"([^"\n]+)"/g)) {
            const imp = m[1];
            if (imp === goMod || imp.startsWith(goMod + "/")) {
              const dir = imp === goMod ? "." : imp.slice(goMod.length + 1);
              targets.push(...(goDirs.get(dir) ?? []));
            }
          }
        } else if (ext === ".rb") {
          for (const m of src.matchAll(/\brequire_relative\s*\(?\s*['"]([^'"]+)['"]/g)) {
            const c = norm(path.posix.join(path.posix.dirname(f), m[1]));
            const hit = has(c.endsWith(".rb") ? c : c + ".rb");
            if (hit) targets.push(hit);
          }
        }
        for (const t of targets) link(f, t);
      })
    );
  }

  return { root, files, deps, rdeps, builtAt: Date.now(), truncated };
}

// ---------- queries ----------

export interface FileImpact {
  path: string;
  /** files that import this one directly */
  direct: string[];
  /** count of files affected through any chain of imports (depth ≤ 4) */
  transitive: number;
}

export function impactOf(g: ImportGraph, file: string, maxDepth = 4): FileImpact {
  const p = resolveInGraph(g, file);
  const direct = p ? [...(g.rdeps.get(p) ?? [])].sort() : [];
  const seen = new Set<string>(p ? [p] : []);
  let frontier = p ? [p] : [];
  for (let d = 0; d < maxDepth && frontier.length && seen.size < 2000; d++) {
    const next: string[] = [];
    for (const f of frontier) {
      for (const r of g.rdeps.get(f) ?? []) {
        if (seen.has(r)) continue;
        seen.add(r);
        next.push(r);
      }
    }
    frontier = next;
  }
  return { path: file, direct, transitive: Math.max(0, seen.size - (p ? 1 : 0)) };
}

function resolveInGraph(g: ImportGraph, file: string): string | null {
  const f = norm(file);
  if (g.deps.has(f) || g.rdeps.has(f) || g.files.includes(f)) return f;
  const lower = f.toLowerCase();
  return g.files.find((x) => x.toLowerCase() === lower) ?? null;
}

const TEST_RE = /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rb)$|(^|\/)test_[^/]+\.py$|Test\.php$/i;

/** Test files that look like they cover `file` (same base name). */
export function testsFor(g: ImportGraph, file: string): string[] {
  const base = path.posix.basename(file).replace(/\.[^.]+$/, "").toLowerCase();
  if (!base || base === "index") return [];
  const imported = new Set(g.rdeps.get(norm(file)) ?? []);
  return g.files
    .filter((f) => TEST_RE.test(f))
    .filter((f) => imported.has(f) || path.posix.basename(f).toLowerCase().replace(/^test_/, "").startsWith(base))
    .slice(0, 5);
}

export interface ContextFile {
  path: string;
  why: string;
}

/**
 * The files Claude should read before touching `targets`: the targets that
 * already exist, what they import, what imports them, and their tests.
 * Ordered by usefulness and capped so the pack stays cheap.
 */
export function contextPack(g: ImportGraph, targets: string[], limit = 25): ContextFile[] {
  const out = new Map<string, string>();
  const add = (p: string, why: string) => {
    if (!out.has(p) && out.size < limit) out.set(p, why);
  };
  const existing = targets.map((t) => resolveInGraph(g, t)).filter((x): x is string => !!x);
  existing.forEach((t) => add(t, "in the plan"));
  for (const t of existing) for (const d of [...(g.deps.get(t) ?? [])].slice(0, 6)) add(d, `imported by ${t}`);
  for (const t of existing) for (const t2 of testsFor(g, t)) add(t2, `tests ${t}`);
  for (const t of existing) for (const r of [...(g.rdeps.get(t) ?? [])].slice(0, 5)) add(r, `imports ${t}`);
  // New files: their nearest neighbours in the same folder show the conventions.
  for (const t of targets.filter((t) => !resolveInGraph(g, t))) {
    const dir = path.posix.dirname(norm(t));
    const sib = g.files.find((f) => path.posix.dirname(f) === dir && !TEST_RE.test(f));
    if (sib) add(sib, `same folder as new file ${t}`);
  }
  return [...out].map(([p, why]) => ({ path: p, why }));
}

export function contextMarkdown(files: ContextFile[]): string {
  if (!files.length) return "";
  return (
    "Read these files first. Adeptly picked them from the project's import graph, so you don't need to search for them:\n" +
    files.map((f) => `- \`${f.path}\` (${f.why})`).join("\n")
  );
}

/**
 * Lanes that import each other's files. Disjoint files aren't enough for two
 * parallel sessions: if lane A changes a function lane B calls, they clash.
 */
export function laneCoupling(
  g: ImportGraph,
  lanes: Array<{ id: string; files: string[] }>
): Array<{ from: string; to: string; file: string; imports: string }> {
  const owner = new Map<string, string>();
  for (const l of lanes) for (const f of l.files) {
    const p = resolveInGraph(g, f);
    if (p) owner.set(p, l.id);
  }
  const out: Array<{ from: string; to: string; file: string; imports: string }> = [];
  const seen = new Set<string>();
  for (const [file, lane] of owner) {
    for (const d of g.deps.get(file) ?? []) {
      const other = owner.get(d);
      if (other && other !== lane) {
        const key = `${lane}>${other}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ from: lane, to: other, file, imports: d });
      }
    }
  }
  return out;
}
