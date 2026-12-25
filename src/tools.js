// What the inbound agent can do during a call once the PIN is verified. ElevenLabs calls these with a shared secret.
import { findContacts, readCalendar, refreshContacts } from './google.js';
import { store } from './store.js';

const E164 = /^\+[1-9]\d{7,14}$/;
const YEAR = 366 * 86_400_000;

const TOOLS = {
  async find_contact({ name }, env) {
    const contacts = (await store(env, 'contacts')) ?? (await refreshContacts(env));
    return { contacts: findContacts(contacts, String(name ?? '')) };
  },

  async read_calendar({ from, days }, env) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || Number.isNaN(Date.parse(from))) throw new Error('"from" must be a date like 2026-12-31.');
    return { time_zone: env.TIMEZONE, events: await readCalendar(env, from, Math.min(Math.max(Math.trunc(days) || 1, 1), 31)) };
  },

  async plan_phone_call(input, env) {
    const to = input.to_number === 'owner' ? env.OWNER_PHONE : input.to_number;
    if (!to) throw new Error("The owner's own number is not set up. Ask for the number.");
    if (!E164.test(to) || to === env.PHONE_NUMBER) throw new Error('This number cannot be called. It must be in the form +14155550100.');
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(input.at)) throw new Error('"at" must look like 2026-12-31T08:00.');
    const at = localToUtc(input.at, env.TIMEZONE);
    if (!(at > Date.now() && at < Date.now() + YEAR)) throw new Error('The time must be in the future, at most a year from now.');
    const { opening_line, callback_line, task, context, call_language, retry } = input;
    const id = await store(env, 'plan', { at, to, opening_line, callback_line, task, context, call_language, retry, agenda: input.include_agenda === true });
    if (!id) throw new Error('Too many calls are planned already. Cancel one first.');
    return { planned: true, id, at: input.at, to };
  },

  async planned_calls(_, env) {
    const calls = await store(env, 'planned');
    return { calls: calls.map(({ id, at, to, task }) => ({ id, at: new Date(at).toLocaleString('sv-SE', { timeZone: env.TIMEZONE }), to, task })) };
  },

  async cancel_planned_call({ id }, env) {
    return { cancelled: await store(env, 'cancel', String(id)) };
  },

  // For the setup only. The agent does not know about it.
  async refresh_contacts(_, env) {
    return { count: (await refreshContacts(env)).length };
  },
};

export async function runTool(name, request, env) {
  if (!env.TOOLS_SECRET || (await sha256(request.headers.get('x-kit-secret') ?? '')) !== (await sha256(env.TOOLS_SECRET))) {
    return new Response('Forbidden', { status: 403 });
  }
  if (!Object.hasOwn(TOOLS, name)) return new Response('Not found', { status: 404 });
  try {
    return Response.json(await TOOLS[name](await request.json(), env));
  } catch (error) {
    // As a normal answer, so that the agent can tell the caller what went wrong.
    console.error(`${name}: ${error.message}`);
    return Response.json({ error: error.message });
  }
}

const sha256 = async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).join();

/** "2026-12-31T08:00" on a clock in `timeZone`, as a timestamp. */
export function localToUtc(local, timeZone) {
  const wanted = Date.parse(`${local}:00Z`);
  if (Number.isNaN(wanted)) return NaN;
  const clock = (time) => Date.parse(`${new Date(time).toLocaleString('sv-SE', { timeZone }).replace(' ', 'T')}Z`);
  const guess = wanted - (clock(wanted) - wanted);
  return wanted - (clock(guess) - guess); // The second step corrects guesses across a daylight saving change.
}
