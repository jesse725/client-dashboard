import { NextAuthOptions, getServerSession } from 'next-auth';
import CredentialsProvider from 'next-auth/providers/credentials';
import { NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { getDb } from './db';

// The owner's financial access: the Income Statement, Sales Tracker and Payroll, and every
// retainer/MRR figure. Only Jesse has it — every other admin (team members managing GHL sync,
// onboarding, etc.) gets the retainer/MRR numbers stripped server-side, unless the owner has
// switched on their billing access (canManageBilling, below).
export function canViewFinancials(email: string | null | undefined): boolean {
  return (email ?? '').trim().toLowerCase() === 'jesse@merovamedia.com';
}

// Who may see and edit what clients pay: the retainer, and the MRR / lifetime value worked out from it.
// The owner, and any ADMIN the owner has switched "billing access" on for (Admin Settings > Users).
// Deliberately narrower than canViewFinancials — it opens nothing but those client figures (never
// the Income Statement, Sales Tracker or Payroll). The billing dates and ad spend were never
// restricted, so every admin can edit those, as before.
//
// Read from the database on every call: the session is a JWT that is never re-validated, so a
// grant has to be switched off at once, not whenever the person next signs in.
export function canManageBilling(email: string | null | undefined): boolean {
  if (canViewFinancials(email)) return true;
  const e = (email ?? '').trim().toLowerCase();
  if (!e) return false;
  return !!getDb().prepare("SELECT 1 AS ok FROM users WHERE LOWER(email) = ? AND role = 'admin' AND billing_access = 1").get(e);
}

// A client row as the signed-in person may see it. An admin without billing access gets the retainer
// blanked (null — the pages show "🔒 Hidden"); an admin is also told whether they may edit it
// (`can_edit_retainer`). A client's own session sees its own retainer, as always. Never changes `row`.
export function clientRowForViewer<T extends { retainer_price?: number | null }>(
  row: T,
  user: { role?: string | null; email?: string | null } | null | undefined,
): T & { can_edit_retainer?: boolean } {
  if (user?.role !== 'admin') return row;
  const allowed = canManageBilling(user.email);
  return { ...row, ...(allowed ? {} : { retainer_price: null }), can_edit_retainer: allowed };
}

export const authOptions: NextAuthOptions = {
  providers: [
    CredentialsProvider({
      name: 'credentials',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials) {
        if (!credentials?.email) return null;
        const db = getDb();

        // Email-only client login — match contact_email on active clients, or users table
        if (!credentials.password) {
          const client = db.prepare(
            "SELECT * FROM clients WHERE contact_email = ? AND onboard_status = 'active'"
          ).get(credentials.email) as any;
          if (client) {
            return {
              id: `client-${client.id}`,
              email: credentials.email,
              name: client.name,
              role: 'client',
              clientId: String(client.id),
            };
          }
          // Also allow users-table client logins (email-only, no password needed)
          const userRow = db.prepare("SELECT * FROM users WHERE email = ? AND role = 'client'").get(credentials.email) as any;
          if (userRow?.client_id) {
            const clientRecord = db.prepare('SELECT * FROM clients WHERE id = ?').get(userRow.client_id) as any;
            if (clientRecord) {
              return {
                id: String(userRow.id),
                email: userRow.email,
                name: clientRecord.name,
                role: 'client',
                clientId: String(userRow.client_id),
              };
            }
          }
          // Employee login — same email-only pattern, direct match against the
          // employees table (no users-table row needed at all). Deactivating an
          // employee (active = 0) blocks login immediately.
          const employee = db.prepare(
            'SELECT * FROM employees WHERE LOWER(email) = ? AND active = 1'
          ).get(String(credentials.email).trim().toLowerCase()) as any;
          if (employee) {
            return {
              id: `employee-${employee.id}`,
              email: employee.email,
              name: employee.name,
              role: 'employee',
              employeeId: String(employee.id),
            };
          }
          return null;
        }

        // Admin / team password login
        const user = db
          .prepare('SELECT * FROM users WHERE email = ?')
          .get(credentials.email) as any;
        if (!user) return null;
        const valid = await bcrypt.compare(credentials.password, user.password_hash);
        if (!valid) return null;
        // If an employee record is linked to this exact user account, thread
        // that employeeId onto the session too — alongside their normal role,
        // not instead of it, so a linked admin keeps their admin access and
        // additionally can reach their own payroll. Keyed strictly off this
        // authenticated user's own id, same "derive from the session, never
        // from anything the client sends" rule requireEmployeeAccess relies on.
        const linkedEmployee = db.prepare(
          'SELECT id FROM employees WHERE linked_user_id = ? AND active = 1'
        ).get(user.id) as any;
        return {
          id: String(user.id),
          email: user.email,
          name: user.name,
          role: user.role,
          clientId: user.client_id ? String(user.client_id) : null,
          canViewFinancials: canViewFinancials(user.email),
          employeeId: linkedEmployee ? String(linkedEmployee.id) : null,
        };
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.role = (user as any).role;
        token.clientId = (user as any).clientId;
        token.employeeId = (user as any).employeeId ?? null;
        token.canViewFinancials = (user as any).canViewFinancials ?? false;
      }
      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        (session.user as any).role = token.role;
        (session.user as any).clientId = token.clientId;
        (session.user as any).employeeId = token.employeeId ?? null;
        (session.user as any).id = token.sub;
        (session.user as any).canViewFinancials = token.canViewFinancials ?? false;
      }
      return session;
    },
  },
  pages: {
    signIn: '/login',
  },
  session: { strategy: 'jwt' },
  secret: process.env.NEXTAUTH_SECRET ?? 'dev-secret-change-in-production',
};

// Shared route guard for pages fully restricted to Jesse (Income Statement,
// Sales Tracker) — unlike canViewFinancials() alone, this blocks the whole
// response rather than masking individual fields.
export async function requireFinancialAccess(): Promise<{ ok: true } | { ok: false; response: NextResponse }> {
  const session = await getServerSession(authOptions);
  const user = session?.user as any;
  if (!session || user?.role !== 'admin' || !canViewFinancials(user.email)) {
    return { ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) };
  }
  return { ok: true };
}

// Guard for an employee's OWN payroll routes. Deliberately returns only the
// employeeId derived from the session — callers must use this id for every
// query and must never accept an employeeId from the request (body/query/
// params) for a "my own data" route, or a signed-in employee could read
// someone else's pay by just changing an id in the request.
// Keyed on employeeId presence alone, not role === 'employee' — a Team/Admin
// user linked to an employee record (see lib/db.ts's linked_user_id) carries
// role: 'admin' plus this employeeId, and needs this guard to pass too.
// employeeId only ever gets set server-side (authorize(), keyed off the
// authenticated user's own id or a direct employees-table email match), so
// this can't be spoofed by anything the client sends.
export async function requireEmployeeAccess(): Promise<
  { ok: true; employeeId: number } | { ok: false; response: NextResponse }
> {
  const session = await getServerSession(authOptions);
  const user = session?.user as any;
  if (!session || !user?.employeeId) {
    return { ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) };
  }
  return { ok: true, employeeId: Number(user.employeeId) };
}

// Guard for the Activity Log's buyer-facing routes. Broader than
// requireEmployeeAccess: any admin may create/edit a log too (covering for
// the buyer, or Jesse adjusting a draft), not just the one linked employee —
// this isn't "my own payroll," there's no data to leak between admins here.
export async function requireActivityLogAccess(): Promise<
  { ok: true; employeeId: number | null; name: string } | { ok: false; response: NextResponse }
> {
  const session = await getServerSession(authOptions);
  const user = session?.user as any;
  if (!session || (!user?.employeeId && user?.role !== 'admin')) {
    return { ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) };
  }
  return { ok: true, employeeId: user.employeeId ? Number(user.employeeId) : null, name: user.name ?? user.email };
}
