// Short-lived, single-use tickets for opening the SSE stream. EventSource can't
// send headers, so the browser trades its JWT (in an Authorization header) for a
// ticket and puts only the ticket in the URL — the long-lived JWT never lands in
// proxy/CDN access logs or browser history.
// shortcut: in-memory store, single process only; move to a shared store if the API is ever scaled out.
import { randomBytes } from 'node:crypto';

export const TICKET_TTL_MS = 30_000;
const tickets = new Map(); // ticket -> { user, exp }

export function issueTicket(user, now = Date.now()) {
  for (const [t, v] of tickets) if (v.exp <= now) tickets.delete(t); // sweep expired
  const ticket = randomBytes(32).toString('base64url');
  tickets.set(ticket, { user, exp: now + TICKET_TTL_MS });
  return ticket;
}

// Returns the bound user, or null if unknown/expired. Always consumes.
export function consumeTicket(ticket, now = Date.now()) {
  const entry = tickets.get(ticket);
  tickets.delete(ticket);
  return entry && entry.exp > now ? entry.user : null;
}
