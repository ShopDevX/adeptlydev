import crypto from "node:crypto";
import { capture } from "./exec";

/** Stable fingerprint of a plan's text (line endings normalised). */
export function planHash(content: string): string {
  return crypto.createHash("sha256").update(content.replace(/\r\n/g, "\n").trimEnd()).digest("hex").slice(0, 16);
}

const userCache = new Map<string, { name: string; at: number }>();

/** Who is acting: `git config user.name` for the project, else the OS user. */
export async function actorName(projectRoot: string): Promise<string> {
  const hit = userCache.get(projectRoot);
  if (hit && Date.now() - hit.at < 60_000) return hit.name;
  let name = "";
  try {
    const r = await capture("git", ["config", "user.name"], { cwd: projectRoot, timeoutMs: 4000 });
    name = r.stdout.trim();
  } catch {}
  if (!name) name = process.env.USER || process.env.USERNAME || "you";
  userCache.set(projectRoot, { name, at: Date.now() });
  return name;
}
