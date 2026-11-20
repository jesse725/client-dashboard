import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions, canManageBilling, clientRowForViewer } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { cleanMetaToken, normalizeAdAccountId } from '@/lib/meta';
import { isSide } from '@/lib/side';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getServerSession(authOptions);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const db = getDb();
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(id) as any;
  if (!client) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const user = session.user as any;
  if (user.role !== 'admin' && String(user.clientId) !== id) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  // Clients see their own retainer as normal — an admin gets it only with billing access
  // (the owner, or an admin the owner switched it on for); everyone else gets it blanked.
  return NextResponse.json(clientRowForViewer(client, user));
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getServerSession(authOptions);
  const user = session?.user as any;
  if (!session) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const body = await req.json();
  const db = getDb();

  // Clients can only update their own rebilling_date
  if (user.role !== 'admin') {
    if (String(user.clientId) !== id) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    if (!('rebilling_date' in body)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    db.prepare('UPDATE clients SET rebilling_date = ? WHERE id = ?').run(body.rebilling_date, id);
    const updated = db.prepare('SELECT * FROM clients WHERE id = ?').get(id);
    return NextResponse.json(updated);
  }

  const fields = [
    'name', 'logo_url', 'ghl_api_key', 'ghl_location_id', 'ghl_pipeline_id',
    'stage_leads', 'stage_contacted', 'stage_unqualified', 'stage_phone', 'stage_inhome',
    'retainer_price', 'ad_spend', 'daily_ad_spend', 'contract_url', 'slack_url',
    'start_date', 'meta_access_token', 'meta_ad_account_id', 'next_checkin',
    'date_launched', 'date_billed', 'rebilling_date', 'ad_account_url',
    'contact_name', 'contact_email', 'contact_phone', 'address', 'ein', 'target_locations', 'website_url',
    'vertical',
  ];

  // Which side of Client Success the client is on: AV or ALF, nothing else.
  if ('vertical' in body && !isSide(body.vertical)) {
    return NextResponse.json({ error: 'vertical must be "av" or "alf".' }, { status: 400 });
  }

  // An admin who can't see the retainer shouldn't be able to blind-edit it either. Everything else
  // here — the billing dates and the ad spend included — is open to every admin.
  const editableFields = canManageBilling(user.email) ? fields : fields.filter(f => f !== 'retainer_price');
  const updates = editableFields.filter((f) => f in body);
  if (updates.length === 0) return NextResponse.json({ error: 'Nothing to update' }, { status: 400 });

  const set = updates.map((f) => `${f} = ?`).join(', ');
  // Pasted by hand: a stray space/line break in either one makes Meta answer "invalid token"
  const values = updates.map((f) =>
    f === 'meta_access_token' && body[f] ? cleanMetaToken(body[f])
    : f === 'meta_ad_account_id' && body[f] ? normalizeAdAccountId(body[f])
    : body[f]
  );

  db.prepare(`UPDATE clients SET ${set} WHERE id = ?`).run(...values, id);
  const updated = db.prepare('SELECT * FROM clients WHERE id = ?').get(id) as Record<string, unknown>;
  // The saved row comes back to the person who saved it — with the retainer blanked for an admin
  // who isn't allowed to see it (this used to echo it to anyone who could edit the client).
  return NextResponse.json(clientRowForViewer(updated as { retainer_price?: number | null }, user));
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getServerSession(authOptions);
  const user = session?.user as any;
  if (!session || user.role !== 'admin') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const db = getDb();
  db.prepare('DELETE FROM clients WHERE id = ?').run(id);
  // Saved Meta answers / health check for this client (no foreign key ties them to the row)
  db.prepare("DELETE FROM meta_cache WHERE key LIKE ? OR key LIKE ? OR key = ?").run(`stats:${Number(id)}:%`, `ads:${Number(id)}:%`, `check:${Number(id)}`);
  return NextResponse.json({ ok: true });
}
