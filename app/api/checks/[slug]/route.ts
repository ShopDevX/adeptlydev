import { NextRequest, NextResponse } from "next/server";
import { readPlan } from "@/lib/plans";
import { resolveProjectRoot } from "@/lib/projects";
import { checkStatuses, runCheck, suggestChecks } from "@/lib/checks";

export const dynamic = "force-dynamic";
export const maxDuration = 900;

// GET /api/checks/[slug]?projectRoot=… → declared checks + latest evidence
export async function GET(req: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const projectRoot = resolveProjectRoot(req.nextUrl.searchParams.get("projectRoot"));
    const plan = await readPlan(params.slug, projectRoot);
    if (!plan) return NextResponse.json({ error: "plan not found" }, { status: 404 });
    const { checks, fingerprint } = await checkStatuses(params.slug, plan.content, projectRoot);
    const suggestions = checks.length ? [] : await suggestChecks(projectRoot);
    return NextResponse.json({ checks, fingerprint, suggestions, approved: plan.approval?.status === "approved" });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: 500 });
  }
}

// POST { index } → run that check (approved plans only) and record evidence
export async function POST(req: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const projectRoot = resolveProjectRoot(req.nextUrl.searchParams.get("projectRoot"));
    const plan = await readPlan(params.slug, projectRoot);
    if (!plan) return NextResponse.json({ error: "plan not found" }, { status: 404 });
    if (plan.approval?.status !== "approved") {
      return NextResponse.json({ error: "Checks run only for an approved plan, so a person has read the exact commands first." }, { status: 403 });
    }
    const body = await req.json().catch(() => ({}));
    const index = Number(body?.index);
    if (!Number.isInteger(index) || index < 0) return NextResponse.json({ error: "index required" }, { status: 400 });
    const evidence = await runCheck(params.slug, plan.content, index, projectRoot);
    return NextResponse.json({ evidence });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: 500 });
  }
}
