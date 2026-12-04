import fs from "node:fs/promises";
import path from "node:path";
import matter from "gray-matter";
import type { Plan, Approval, PlanStatus } from "./types";
import { planHash, actorName } from "./plan-meta";

/**
 * Adeptly reads plans from <projectRoot>/docs/plans/*.md and approvals from
 * <projectRoot>/docs/plans/approvals/<slug>.json. The project root defaults to
 * the current working directory (we eat our own dog food by default).
 */

export function getProjectRoot(): string {
  return process.env.ADEPTLY_PROJECT_ROOT || process.cwd();
}

export function getPlansDir(projectRoot = getProjectRoot()): string {
  return path.join(projectRoot, "docs", "plans");
}

export function getApprovalsDir(projectRoot = getProjectRoot()): string {
  return path.join(getPlansDir(projectRoot), "approvals");
}

function deriveTitle(content: string, fallback: string): string {
  const headingMatch = content.match(/^#\s+(.+?)\s*$/m);
  if (headingMatch) return headingMatch[1].trim();
  return fallback;
}

async function ensureApprovalsDir(projectRoot = getProjectRoot()): Promise<void> {
  const dir = getApprovalsDir(projectRoot);
  await fs.mkdir(dir, { recursive: true });
}

export async function listPlans(projectRoot = getProjectRoot()): Promise<Plan[]> {
  const dir = getPlansDir(projectRoot);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (err: any) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const mdFiles = entries.filter((f) => f.endsWith(".md"));
  const plans: Plan[] = [];
  for (const filename of mdFiles) {
    const slug = filename.replace(/\.md$/, "");
    const plan = await readPlan(slug, projectRoot);
    if (plan) plans.push(plan);
  }
  // Sort by approval updatedAt desc, with no-approval plans last
  plans.sort((a, b) => {
    const aT = a.approval?.updatedAt ?? "";
    const bT = b.approval?.updatedAt ?? "";
    if (aT === bT) return a.slug.localeCompare(b.slug);
    return bT.localeCompare(aT);
  });
  return plans;
}

export async function readPlan(slug: string, projectRoot = getProjectRoot()): Promise<Plan | null> {
  const filename = `${slug}.md`;
  const filePath = path.join(getPlansDir(projectRoot), filename);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf-8");
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  const parsed = matter(raw);
  const content = parsed.content || raw;
  const title = (parsed.data?.title as string | undefined) || deriveTitle(content, slug);
  const approval = await readApproval(slug, projectRoot);
  const drift = !!(approval?.status === "approved" && approval.planHash && approval.planHash !== planHash(raw));
  return {
    slug,
    filename,
    title,
    content: raw, // store the full file so saves preserve front-matter
    approval,
    drift,
  };
}

/** Thrown when something tries to change an approved plan's text. */
export class PlanLockedError extends Error {
  code = "PLAN_LOCKED";
  constructor() {
    super("This plan is approved and locked. Move it back to in-review to edit it.");
  }
}

export async function writePlan(slug: string, content: string, projectRoot = getProjectRoot()): Promise<void> {
  const filePath = path.join(getPlansDir(projectRoot), `${slug}.md`);
  // An approved plan is a contract: the text that was approved is the text
  // Verify, Plan Guard and checks enforce. Changing it means re-approving.
  const approval = await readApproval(slug, projectRoot);
  if (approval?.status === "approved") throw new PlanLockedError();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf-8");
  // Bump approval updatedAt if approval exists
  if (approval) {
    approval.updatedAt = new Date().toISOString().slice(0, 10);
    await writeApproval(slug, approval, projectRoot);
  }
}

export async function readApproval(slug: string, projectRoot = getProjectRoot()): Promise<Approval | null> {
  const filePath = path.join(getApprovalsDir(projectRoot), `${slug}.json`);
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    return JSON.parse(raw) as Approval;
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

export async function writeApproval(slug: string, approval: Approval, projectRoot = getProjectRoot()): Promise<void> {
  await ensureApprovalsDir(projectRoot);
  const filePath = path.join(getApprovalsDir(projectRoot), `${slug}.json`);
  approval.updatedAt = new Date().toISOString().slice(0, 10);
  await fs.writeFile(filePath, JSON.stringify(approval, null, 2) + "\n", "utf-8");
}

const HISTORY_CAP = 100;

/** Append an audit event to the approval record (does not write). */
export function pushEvent(approval: Approval, by: string, action: string, detail?: string): void {
  const h = approval.history ?? [];
  h.push({ at: new Date().toISOString(), by, action, ...(detail ? { detail } : {}) });
  approval.history = h.slice(-HISTORY_CAP);
}

/**
 * Record exactly what was approved: who, when, and a fingerprint of the plan
 * text, so a later edit (by a person or by Claude) shows up as drift.
 */
async function stampApproved(slug: string, approval: Approval, approvers: string[], projectRoot: string) {
  const plan = await readPlanRaw(slug, projectRoot);
  approval.approvedAt = new Date().toISOString();
  approval.approvedBy = approvers;
  if (plan !== null) approval.planHash = planHash(plan);
}

function clearStamp(approval: Approval) {
  delete approval.approvedAt;
  delete approval.approvedBy;
  delete approval.planHash;
}

async function readPlanRaw(slug: string, projectRoot: string): Promise<string | null> {
  try {
    return await fs.readFile(path.join(getPlansDir(projectRoot), `${slug}.md`), "utf-8");
  } catch {
    return null;
  }
}

export async function setPlanStatus(slug: string, status: PlanStatus, projectRoot = getProjectRoot()): Promise<Approval | null> {
  const approval = await readApproval(slug, projectRoot);
  if (!approval) return null;
  const actor = await actorName(projectRoot);
  const was = approval.status;
  approval.status = status;
  if (status === "approved" && was !== "approved") await stampApproved(slug, approval, [actor], projectRoot);
  if (status !== "approved" && was === "approved") clearStamp(approval);
  if (was !== status) pushEvent(approval, actor, `status: ${status}`);
  await writeApproval(slug, approval, projectRoot);
  return approval;
}

const NEW_PLAN_TEMPLATE = (title: string) => `# ${title}

**Status:** DRAFT — awaiting review
**Author:** you
**Created:** ${new Date().toISOString().slice(0, 10)}

> Write the plan before you write the code. Approve it. Then ship.

## 1. Problem

What problem does this plan solve? One paragraph.

## 2. Approach

How are you going to solve it? Constraints, assumptions, trade-offs.

## 3. Files to change

- create path/to/new-file.ts
- modify path/to/existing-file.ts
- delete path/to/old-file.ts

Adeptly checks each path against the codebase and warns on mismatches.

## 4. Flow

\`\`\`mermaid
flowchart LR
  A[Start] --> B[Step 1]
  B --> C[Step 2]
  C --> D[Done]
\`\`\`

## 5. Risks

- Risk 1 — mitigation.

## 6. Approval

Approve in the panel below when ready.
`;

function slugify(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 64);
}

export async function createPlan(
  title: string,
  projectRoot = getProjectRoot(),
  customSlug?: string,
  contentOverride?: string
): Promise<{ slug: string; filename: string }> {
  let slug = (customSlug && slugify(customSlug)) || slugify(title) || "untitled-plan";
  const dir = getPlansDir(projectRoot);
  await fs.mkdir(dir, { recursive: true });

  // If the slug is taken, suffix -2, -3, … instead of erroring (better UX for
  // chat-generated plans where the user didn't pick the title).
  const baseSlug = slug;
  let n = 1;
  while (true) {
    const candidate = n === 1 ? baseSlug : `${baseSlug}-${n}`;
    const cPath = path.join(dir, `${candidate}.md`);
    try {
      await fs.access(cPath);
      n += 1;
      if (n > 50) throw new Error("too many name collisions");
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        slug = candidate;
        break;
      }
      throw err;
    }
  }

  const filename = `${slug}.md`;
  const filePath = path.join(dir, filename);

  const body = contentOverride && contentOverride.trim().length > 0
    ? contentOverride
    : NEW_PLAN_TEMPLATE(title);
  await fs.writeFile(filePath, body, "utf-8");

  // Seed an empty approval record so reviewers can be added
  const approval: Approval = {
    plan: filename,
    status: "draft",
    createdAt: new Date().toISOString().slice(0, 10),
    updatedAt: new Date().toISOString().slice(0, 10),
    author: await actorName(projectRoot),
    reviewers: [],
  };
  pushEvent(approval, approval.author, "created");
  await writeApproval(slug, approval, projectRoot);

  return { slug, filename };
}

export async function addReviewer(
  slug: string,
  name: string,
  projectRoot = getProjectRoot(),
  opts?: { githubUrl?: string; avatarUrl?: string }
): Promise<Approval | null> {
  let approval = await readApproval(slug, projectRoot);
  if (!approval) {
    // Bootstrap an approval record if one doesn't exist yet
    approval = {
      plan: `${slug}.md`,
      status: "draft",
      createdAt: new Date().toISOString().slice(0, 10),
      updatedAt: new Date().toISOString().slice(0, 10),
      author: "you",
      reviewers: [],
    };
  }
  if (!approval.reviewers.find((r) => r.name === name)) {
    approval.reviewers.push({
      name,
      status: "pending",
      comments: [],
      ...(opts?.githubUrl ? { githubUrl: opts.githubUrl } : {}),
      ...(opts?.avatarUrl ? { avatarUrl: opts.avatarUrl } : {}),
    });
    pushEvent(approval, await actorName(projectRoot), "reviewer added", name);
    await writeApproval(slug, approval, projectRoot);
  }
  return approval;
}

export async function removeReviewer(
  slug: string,
  name: string,
  projectRoot = getProjectRoot()
): Promise<Approval | null> {
  const approval = await readApproval(slug, projectRoot);
  if (!approval) return null;
  approval.reviewers = approval.reviewers.filter((r) => r.name !== name);
  pushEvent(approval, await actorName(projectRoot), "reviewer removed", name);
  await writeApproval(slug, approval, projectRoot);
  return approval;
}

export async function setReviewerStatus(
  slug: string,
  reviewerName: string,
  status: "approved" | "changes-requested",
  projectRoot = getProjectRoot()
): Promise<Approval | null> {
  const approval = await readApproval(slug, projectRoot);
  if (!approval) return null;
  const reviewer = approval.reviewers.find((r) => r.name === reviewerName);
  if (!reviewer) return null;
  reviewer.status = status;
  reviewer.decidedAt = new Date().toISOString().slice(0, 10);
  const was = approval.status;
  pushEvent(approval, reviewerName, `review: ${status}`);
  // Plan status: approved if every reviewer approved, else changes-requested if any rejected, else in-review
  const anyRejected = approval.reviewers.some((r) => r.status === "changes-requested");
  const allApproved = approval.reviewers.every((r) => r.status === "approved");
  if (anyRejected) approval.status = "changes-requested";
  else if (allApproved) approval.status = "approved";
  else approval.status = "in-review";
  if (approval.status === "approved" && was !== "approved") {
    await stampApproved(slug, approval, approval.reviewers.map((r) => r.name), projectRoot);
  }
  if (approval.status !== "approved" && was === "approved") clearStamp(approval);
  if (approval.status !== was) pushEvent(approval, reviewerName, `status: ${approval.status}`);
  await writeApproval(slug, approval, projectRoot);
  return approval;
}

/**
 * Inject markdown content under the heading that best matches `sectionHint`.
 * Returns the updated plan content. If no heading matches, appends to the
 * very end of the document under a new "## Notes" heading.
 */
export async function injectIntoSection(
  slug: string,
  sectionHint: string,
  contentToInsert: string,
  projectRoot = getProjectRoot()
): Promise<{ updated: string; sectionMatched: string | null }> {
  const plan = await readPlan(slug, projectRoot);
  if (!plan) throw new Error(`plan "${slug}" not found`);

  const raw = plan.content;
  const lines = raw.split(/\r?\n/);

  // Find the first heading whose text contains the hint (case-insensitive).
  const hint = sectionHint.trim().toLowerCase();
  let matchedIdx = -1;
  let matchedHeading: string | null = null;
  let matchedLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s+(.+?)\s*$/);
    if (!m) continue;
    const headingText = m[2].toLowerCase();
    if (headingText.includes(hint)) {
      matchedIdx = i;
      matchedHeading = m[2];
      matchedLevel = m[1].length;
      break;
    }
  }

  let insertAt: number;
  if (matchedIdx === -1) {
    // No match — append a new section at the end
    if (lines.length > 0 && lines[lines.length - 1].trim() !== "") {
      lines.push("");
    }
    lines.push(`## Notes (added from chat)`);
    lines.push("");
    insertAt = lines.length;
  } else {
    // Insert just before the next same-or-higher-level heading, or at EOF
    insertAt = lines.length;
    for (let j = matchedIdx + 1; j < lines.length; j++) {
      const nm = lines[j].match(/^(#{1,6})\s+/);
      if (nm && nm[1].length <= matchedLevel) {
        insertAt = j;
        break;
      }
    }
  }

  // Trim blank lines at the insertion boundary
  while (insertAt > 0 && lines[insertAt - 1].trim() === "") {
    insertAt -= 1;
  }

  const block = contentToInsert.replace(/\r\n/g, "\n").split("\n");
  // Prepend a blank line for breathing room, append one
  const toInsert = ["", ...block, ""];
  lines.splice(insertAt, 0, ...toInsert);

  const updated = lines.join("\n");
  await writePlan(slug, updated, projectRoot);
  return { updated, sectionMatched: matchedHeading };
}

export interface FileChange {
  kind: "create" | "modify" | "delete";
  path: string;
  exists: boolean;
}

/**
 * Crude codebase-diff hint: scans the plan markdown for declarations like
 *   - `create path/to/file.ts`
 *   - `modify path/to/file.ts`
 *   - `delete path/to/file.ts`
 * and reports whether each path currently exists in the project root.
 */
export async function detectDeclaredChanges(content: string, projectRoot = getProjectRoot()): Promise<FileChange[]> {
  const pattern = /^\s*[-*]\s*(create|modify|delete)\s+`?([\w./\\-]+)`?/gim;
  const seen = new Set<string>();
  const changes: FileChange[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    const kind = match[1].toLowerCase() as FileChange["kind"];
    const relPath = match[2].replace(/\\/g, "/");
    const key = `${kind}::${relPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const absPath = path.join(projectRoot, relPath);
    let exists = false;
    try {
      await fs.access(absPath);
      exists = true;
    } catch {
      exists = false;
    }
    changes.push({ kind, path: relPath, exists });
  }
  return changes;
}

/**
 * Replace the body of the `## <heading>` section, or add the section before the
 * plan's Approval/Risks tail (or at the end). Used to add generated sections
 * such as Verification and Relevant code.
 */
export async function upsertSection(
  slug: string,
  heading: string,
  body: string,
  projectRoot = getProjectRoot()
): Promise<string> {
  const plan = await readPlan(slug, projectRoot);
  if (!plan) throw new Error(`plan "${slug}" not found`);
  const lines = plan.content.replace(/\r\n/g, "\n").split("\n");
  const want = heading.toLowerCase().replace(/^\d+\.\s*/, "");
  const block = [`## ${heading}`, "", ...body.replace(/\r\n/g, "\n").split("\n"), ""];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^##\s+(.+?)\s*$/);
    if (m && m[1].toLowerCase().replace(/^\d+\.\s*/, "") === want) {
      start = i;
      break;
    }
  }
  if (start >= 0) {
    let end = lines.length;
    for (let j = start + 1; j < lines.length; j++) if (/^#{1,2}\s+/.test(lines[j])) { end = j; break; }
    lines.splice(start, end - start, ...block);
  } else {
    let at = lines.length;
    for (let i = 0; i < lines.length; i++) {
      if (/^##\s+(\d+\.\s*)?(approval|sign-?off)\b/i.test(lines[i])) { at = i; break; }
    }
    while (at > 0 && lines[at - 1].trim() === "") at--;
    lines.splice(at, 0, "", ...block);
  }
  const updated = lines.join("\n").replace(/\n{3,}/g, "\n\n");
  await writePlan(slug, updated, projectRoot);
  return updated;
}
