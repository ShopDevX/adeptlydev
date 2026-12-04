import { NextRequest, NextResponse } from "next/server";
import { upsertSection, readPlan, detectDeclaredChanges } from "@/lib/plans";
import { resolveProjectRoot } from "@/lib/projects";
import { suggestFeatures } from "@/lib/feature-suggestions";

export const dynamic = "force-dynamic";

// POST { heading, body } → replace the section with that heading, or add it
export async function POST(req: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const projectRoot = resolveProjectRoot(req.nextUrl.searchParams.get("projectRoot"));
    const b = await req.json().catch(() => ({}));
    const heading = typeof b?.heading === "string" ? b.heading.trim() : "";
    const body = typeof b?.body === "string" ? b.body.trim() : "";
    if (!heading || !body || heading.length > 80) return NextResponse.json({ error: "heading and body are required" }, { status: 400 });
    await upsertSection(params.slug, heading, body, projectRoot);
    const plan = await readPlan(params.slug, projectRoot);
    const changes = plan ? await detectDeclaredChanges(plan.content, projectRoot) : [];
    const suggestions = plan ? suggestFeatures(plan.content) : [];
    return NextResponse.json({ plan, changes, suggestions });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: err?.code === "PLAN_LOCKED" ? 409 : 500 });
  }
}
