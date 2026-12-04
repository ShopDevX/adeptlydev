import { NextRequest, NextResponse } from "next/server";
import { readPlan } from "@/lib/plans";
import { resolveProjectRoot } from "@/lib/projects";
import { verifyPlan } from "@/lib/verify";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// GET /api/verify/[slug]?projectRoot=<path>&base=<ref>
// Compares the plan's "Files to change" with what git says changed.
export async function GET(req: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const projectRoot = resolveProjectRoot(req.nextUrl.searchParams.get("projectRoot"));
    const plan = await readPlan(params.slug, projectRoot);
    if (!plan) return NextResponse.json({ error: "plan not found" }, { status: 404 });
    const base = req.nextUrl.searchParams.get("base")?.trim() || null;
    const report = await verifyPlan(plan.content, projectRoot, base, params.slug);
    return NextResponse.json({ report });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: 500 });
  }
}
