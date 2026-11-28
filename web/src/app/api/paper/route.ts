import { NextResponse } from 'next/server';

import { currentUser } from '../../../lib/auth';
import { listSessions, startSession } from '../../../lib/paperServer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* Paper sessions: the Paper room's list (GET), and starting one from a
 * finished test (POST { testId }). The trader process does the trading; this
 * only records what to trade. lib/paperServer.ts is shared with the MCP tools. */

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

export async function GET() {
  const user = await currentUser();
  if (!user) return bad('Unauthorised', 401);
  return NextResponse.json({ sessions: await listSessions(user.id) });
}

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return bad('Unauthorised', 401);
  let body: any;
  try { body = await req.json(); } catch { return bad('Expected a JSON body'); }
  const testId = Number(body?.testId);
  if (!Number.isSafeInteger(testId) || testId < 1) return bad('testId must be a test id');
  const out = await startSession(user.id, testId);
  if (!out.ok) return bad(out.error, out.status);
  return NextResponse.json({ id: out.id }, { status: 201 });
}
