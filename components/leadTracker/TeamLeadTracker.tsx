'use client';
// Standalone page chrome for the Lead Tracker, for people who don't have the
// Client Success page (team members). Same nav styling as the rest of the app.

import Link from 'next/link';
import { signOut } from 'next-auth/react';
import { ArrowLeft, Inbox, LogOut } from 'lucide-react';
import LeadTrackerSection from './LeadTrackerSection';

export default function TeamLeadTracker({ backHref, backLabel }: { backHref: string; backLabel: string }) {
  return (
    <div className="min-h-screen" style={{ background: 'var(--background)' }}>
      <nav className="border-b px-4 md:px-6 py-4 flex items-center justify-between sticky top-0 z-10"
        style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}>
        <div className="flex items-center gap-4 min-w-0">
          <Link href={backHref} className="text-sm hover:opacity-70 flex items-center gap-1 shrink-0" style={{ color: 'var(--text-muted)' }}>
            <ArrowLeft size={14} /> {backLabel}
          </Link>
          <span style={{ color: 'var(--border)' }}>|</span>
          <span className="font-semibold flex items-center gap-2 truncate">
            <Inbox size={15} style={{ color: 'var(--accent)' }} /> Lead Tracker
          </span>
        </div>
        <button onClick={() => signOut({ callbackUrl: '/login' })} className="btn-ghost text-xs flex items-center gap-1.5 shrink-0">
          <LogOut size={13} /> Sign Out
        </button>
      </nav>
      <div className="px-4 md:px-6 py-6 max-w-[1500px] mx-auto">
        <LeadTrackerSection />
      </div>
    </div>
  );
}
