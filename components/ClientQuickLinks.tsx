'use client';
// Two links for the places an account gets looked at (the activity log, its history, the
// Media Buyer summary): the client's own dashboard, and their Meta ad account. Both open in
// a new tab — and are real links, so middle-click / Cmd-click work too — so you can go from
// a review to the account and back without leaving the page, or finding the client again
// through Client Success.

import Link from 'next/link';
import { ExternalLink, LayoutDashboard } from 'lucide-react';

export default function ClientQuickLinks({ clientId, clientName, adAccountLink, showDashboard, className = '' }: {
  clientId: number | null; // null once the client has been deleted (the log keeps its name)
  clientName: string;
  adAccountLink: string | null; // from lib/adAccountLink.ts
  // Client dashboards are only open to admins (the media buyer's login is turned away at the
  // door), so for anyone else this link would lead nowhere.
  showDashboard: boolean;
  className?: string;
}) {
  const dashboard = showDashboard && clientId != null;
  if (!dashboard && !adAccountLink) return null;

  const pill = 'btn-ghost text-xs flex items-center gap-1 py-1 px-2 whitespace-nowrap';
  return (
    <div className={`flex items-center gap-1.5 shrink-0 ${className}`}>
      {dashboard && (
        <Link href={`/dashboard/${clientId}`} target="_blank" rel="noopener noreferrer" className={pill}
          title={`Open ${clientName}'s dashboard in a new tab`} aria-label={`${clientName} dashboard (opens in a new tab)`}>
          <LayoutDashboard size={12} /> <span className="hidden sm:inline">Dashboard</span>
        </Link>
      )}
      {adAccountLink && (
        <a href={adAccountLink} target="_blank" rel="noopener noreferrer" className={pill}
          title={`Open ${clientName}'s ad account in a new tab`} aria-label={`${clientName} ad account (opens in a new tab)`}>
          <ExternalLink size={12} /> <span className="hidden sm:inline">Ad account</span>
        </a>
      )}
    </div>
  );
}
