import { agentDocs } from '@/lib/agent/docs';

// Public on purpose: it describes the API (no data, no secrets), so an agent can learn it from a link.
export function GET() {
  return new Response(agentDocs(), { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } });
}
