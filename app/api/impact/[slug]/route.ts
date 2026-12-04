import { NextRequest, NextResponse } from "next/server";
import { readPlan } from "@/lib/plans";
import { resolveProjectRoot } from "@/lib/projects";
import { parseDeclaredFiles } from "@/lib/verify";
import { getImportGraph, impactOf, contextPack, contextMarkdown } from "@/lib/impact";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// GET /api/impact/[slug]?projectRoot=… → impact of the plan's files + context pack
export async function GET(req: NextRequest, { params }: { params: { slug: string } }) {
  try {
    const projectRoot = resolveProjectRoot(req.nextUrl.searchParams.get("projectRoot"));
    const plan = await readPlan(params.slug, projectRoot);
    if (!plan) return NextResponse.json({ error: "plan not found" }, { status: 404 });
    const declared = parseDeclaredFiles(plan.content).filter((d) => !d.path.includes("*") && !d.path.endsWith("/"));
    const g = await getImportGraph(projectRoot);
    const files = declared.map((d) => {
      const imp = impactOf(g, d.path);
      return { kind: d.kind, path: d.path, direct: imp.direct.length, dependents: imp.direct.slice(0, 8), transitive: imp.transitive };
    });
    const context = contextPack(g, declared.map((d) => d.path));
    return NextResponse.json({
      files,
      context,
      contextMarkdown: contextMarkdown(context),
      graph: { files: g.files.length, edges: [...g.deps.values()].reduce((s, x) => s + x.size, 0), truncated: g.truncated },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: 500 });
  }
}
