// Reads the owner's calendar and contacts through the script in google/, which runs in the owner's Google account.
import { store } from './store.js';

export async function askGoogle(env, request) {
  if (!env.GOOGLE_SCRIPT_URL) throw new Error('Google is not connected.');
  const contacts = request.action === 'contacts';
  const response = await fetch((contacts && env.GOOGLE_CONTACTS_URL) || env.GOOGLE_SCRIPT_URL, {
    method: 'POST',
    body: JSON.stringify({ key: env.GOOGLE_KEY, ...request }),
    // Nobody waits on the phone for the contacts, and more than a thousand take over ten seconds.
    signal: AbortSignal.timeout(contacts ? 25_000 : 15_000),
  });
  const answer = await response.json().catch(() => ({ error: `it answered ${response.status} without data` }));
  if (answer.error) throw new Error(`Google script: ${answer.error}`);
  return answer;
}

/** Events from the start of day `from` (YYYY-MM-DD), for `days` days, in the owner's time zone. */
export async function readCalendar(env, from, days) {
  const until = new Date(Date.parse(from) + days * 86_400_000).toISOString().slice(0, 10);
  const { events } = await askGoogle(env, { action: 'calendar', from, until, timeZone: env.TIMEZONE });
  // An event shared between two people comes once from each calendar.
  return [...new Map(events.map((event) => [JSON.stringify([event.title, event.start, event.end]), event])).values()];
}

export async function refreshContacts(env) {
  const { contacts } = await askGoogle(env, { action: 'contacts' });
  await store(env, 'saveContacts', contacts);
  return contacts;
}

// The same number can be saved as +40 745 000 000 or 0745 000 000, so compare the end.
export const tail = (number) => String(number).replace(/\D/g, '').slice(-9);

/** Who a number belongs to: { name, first } or undefined. Never throws, because a call must not fail over a name. */
export async function whoIs(env, number) {
  if (tail(number).length < 9) return undefined;
  if (env.OWNER_PHONE && tail(env.OWNER_PHONE) === tail(number)) return { name: env.OWNER_NAME, first: env.OWNER_NAME };
  const contacts = await store(env, 'contacts').catch(() => null);
  return contacts?.find((contact) => contact.numbers.some((saved) => tail(saved) === tail(number)));
}

const words = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The contacts that match most of the spoken words, at most five. "Annát" finds "Anna". */
export function findContacts(contacts, spoken) {
  const wanted = words(spoken);
  const scored = contacts.map((contact) => {
    const parts = words(contact.name);
    const matches = (word) => parts.some((part) => part.startsWith(word) || (part.length > 2 && word.startsWith(part)));
    return { contact, score: wanted.filter(matches).length };
  });
  const best = Math.max(1, ...scored.map(({ score }) => score));
  return scored.filter(({ score }) => score === best).slice(0, 5).map(({ contact }) => ({ name: contact.name, numbers: contact.numbers }));
}
