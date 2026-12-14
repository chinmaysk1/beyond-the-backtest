import { NextResponse } from 'next/server';

import { currentUser } from '../../../../lib/auth';
import { control, listSessions, type Action } from '../../../../lib/paperServer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* One paper session (GET), and its controls (PATCH { action }): pause, resume,
 * stop (the trader sells any position at the newest close) or remove a stopped one. */

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });
const ACTIONS: Action[] = ['pause', 'resume', 'stop', 'remove'];

async function idOf(ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return /^\d{1,18}$/.test(id) ? Number(id) : null;
}

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const user = await currentUser();
  if (!user) return bad('Unauthorised', 401);
  const id = await idOf(ctx);
  const [s] = id == null ? [] : await listSessions(user.id, id);
  return s ? NextResponse.json({ session: s }) : bad('Not found', 404);
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const user = await currentUser();
  if (!user) return bad('Unauthorised', 401);
  const id = await idOf(ctx);
  if (id == null) return bad('Not found', 404);
  let body: any;
  try { body = await req.json(); } catch { return bad('Expected a JSON body'); }
  if (!ACTIONS.includes(body?.action)) return bad(`action must be one of ${ACTIONS.join(', ')}`);
  const out = await control(user.id, id, body.action);
  return out.ok ? NextResponse.json({ ok: true }) : bad(out.error, out.status);
}
