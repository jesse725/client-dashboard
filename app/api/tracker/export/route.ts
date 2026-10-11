import { NextResponse } from 'next/server';
import { trackerRoute } from '@/lib/leadTracker/access';
import { exportLeadsCsv, parseLeadsParams } from '@/lib/leadTracker/store';

// CSV of the whole filtered view. Admin only (team can view but not export).
export const GET = trackerRoute('admin', async (req, actor) => {
  const params = parseLeadsParams(new URL(req.url).searchParams);
  const csv = exportLeadsCsv(actor, params);
  const stamp = new Date().toISOString().slice(0, 10);
  return new NextResponse(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="lead-tracker-${stamp}.csv"`,
      'Cache-Control': 'no-store',
    },
  });
});
