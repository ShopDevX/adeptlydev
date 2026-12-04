import { NextRequest, NextResponse } from "next/server";
import { resolveProjectRoot } from "@/lib/projects";
import { guardStatus, enableGuard, disableGuard } from "@/lib/guard";

export const dynamic = "force-dynamic";

// GET /api/guard?projectRoot=… → Plan Guard status + recent decisions
export async function GET(req: NextRequest) {
  try {
    const projectRoot = resolveProjectRoot(req.nextUrl.searchParams.get("projectRoot"));
    return NextResponse.json({ guard: await guardStatus(projectRoot) });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: 500 });
  }
}

// POST { slug, unplanned: "ask" | "deny" } → enforce that approved plan
export async function POST(req: NextRequest) {
  try {
    const projectRoot = resolveProjectRoot(req.nextUrl.searchParams.get("projectRoot"));
    const body = await req.json().catch(() => ({}));
    const slug = typeof body?.slug === "string" ? body.slug : "";
    if (!/^[\w.-]{1,120}$/.test(slug)) return NextResponse.json({ error: "valid slug required" }, { status: 400 });
    const unplanned = body?.unplanned === "deny" ? "deny" : "ask";
    return NextResponse.json({ guard: await enableGuard(slug, projectRoot, unplanned) });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: 400 });
  }
}

// DELETE → switch the guard off (removes the hook, keeps the log)
export async function DELETE(req: NextRequest) {
  try {
    const projectRoot = resolveProjectRoot(req.nextUrl.searchParams.get("projectRoot"));
    return NextResponse.json({ guard: await disableGuard(projectRoot, "turned off in Adeptly") });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: 500 });
  }
}
