// Self-check for the stream ticket store: `node server/lib/streamTickets.check.js`
import assert from 'node:assert/strict';
import { issueTicket, consumeTicket, TICKET_TTL_MS } from './streamTickets.js';

const user = { userId: 'u1' };

const t = issueTicket(user);
assert.match(t, /^[A-Za-z0-9_-]{43}$/);
assert.deepEqual(consumeTicket(t), user, 'valid ticket returns its user');
assert.equal(consumeTicket(t), null, 'ticket is single-use');

const now = Date.now();
const old = issueTicket(user, now);
assert.equal(consumeTicket(old, now + TICKET_TTL_MS), null, 'expired ticket rejected');

assert.equal(consumeTicket('bogus'), null, 'unknown ticket rejected');
assert.equal(consumeTicket(undefined), null, 'missing ticket rejected');
assert.notEqual(issueTicket(user), issueTicket(user), 'tickets are unique');

console.log('streamTickets self-check OK');
