import ClientSuccess from '@/components/ClientSuccess';

// Client Success — the AV side (every client counted in in-home estimates). The ALF side, for
// assisted living and memory care facilities (counted in tours), is /admin/tracker/alf: the same
// page for a different set of clients.
export default function AvClientSuccessPage() {
  return <ClientSuccess side="av" />;
}
