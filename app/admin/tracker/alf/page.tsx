import ClientSuccess from '@/components/ClientSuccess';

// Client Success — the ALF side: assisted living and memory care facilities, counted in tours
// instead of in-home estimates. The same page as /admin/tracker, for the ALF clients only.
export default function AlfClientSuccessPage() {
  return <ClientSuccess side="alf" />;
}
