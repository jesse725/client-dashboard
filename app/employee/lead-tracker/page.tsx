import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { authOptions } from '@/lib/auth';
import { actorFromSession } from '@/lib/leadTracker/access';
import TeamLeadTracker from '@/components/leadTracker/TeamLeadTracker';

// The Lead Tracker for team members (the admin copy lives on Client Success).
// Guarded on the server: a client — or anyone who isn't an admin or an active
// employee — is redirected before any of the tracker is rendered, and the API
// behind it enforces the same rule on every request.
export default async function EmployeeLeadTrackerPage() {
  const session = await getServerSession(authOptions);
  if (!session) redirect('/login');
  const actor = actorFromSession(session);
  // `/` sends each kind of user to their own home.
  if (!actor) redirect('/');
  return actor.level === 'admin'
    ? <TeamLeadTracker backHref="/admin/tracker" backLabel="Client Success" />
    : <TeamLeadTracker backHref="/employee" backLabel="My pay" />;
}
