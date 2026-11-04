import { NextResponse } from "next/server";
import { readLimits } from "@/lib/limits";

export const dynamic = "force-dynamic";
export const maxDuration = 60; // scanning many transcripts can take a moment

// GET /api/limits — 5-hour + weekly limit budget from local transcripts
export async function GET() {
  try {
    const limits = await readLimits();
    return NextResponse.json({ limits });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: 500 });
  }
}
