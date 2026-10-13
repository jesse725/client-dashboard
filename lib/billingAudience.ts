// Who is told about a client's Meta billing problem in their own portal: the
// media buyer (their ads stop) and the CSM (they have to get the client to fix
// the card). Pure so the employee page can use it without pulling in the server.
//
// `employees.role` is free text ("Media Buyer", "CSM", …) and is the only thing
// the app knows about someone's job, so it is matched loosely.
const AUDIENCE = /media\s*buy|\bcsm\b|customer\s*success/i;

export function isBillingAudience(jobTitle: string | null | undefined): boolean {
  return !!jobTitle && AUDIENCE.test(jobTitle);
}
