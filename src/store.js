// The kit's small memory at Cloudflare: a copy of the contacts, planned calls and calls that reached nobody.
import { escapeHtml, localTime, sendEmail } from './email.js';
import { readCalendar } from './google.js';
import { CALLBACK_DAYS } from './limits.js';

const MAX_PLANNED = 20;
export const AGENDA_TITLE = 'Calendar for today, ';

/** Calls a method of the one Store object, for example store(env, 'cancel', id). */
export async function store(env, method, ...args) {
  const object = env.STORE.get(env.STORE.idFromName('main'));
  return (await object.fetch('https://store/', { method: 'POST', body: JSON.stringify({ method, args }) })).json();
}

/** A Cloudflare Durable Object. Only this worker can reach it. */
export class Store {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.env = env;
  }

  async fetch(request) {
    const { method, args } = await request.json();
    return Response.json((await this[method](...args)) ?? null);
  }

  contacts() { return this.storage.get('contacts'); }
  saveContacts(contacts) { return this.storage.put('contacts', contacts); }

  /** True only the first time it is asked about `key`. */
  async once(key) {
    if (await this.storage.get(`once:${key}`)) return false;
    await this.storage.put(`once:${key}`, true);
    return true;
  }

  async planned() {
    return [...(await this.storage.list({ prefix: 'call:' })).values()].sort((a, b) => a.at - b.at);
  }

  /** Returns the ID, or null if too many calls are planned already. */
  async plan(call) {
    if ((await this.planned()).length >= MAX_PLANNED) return null;
    const id = crypto.randomUUID().slice(0, 8);
    await this.storage.put(`call:${id}`, { ...call, id });
    await this.wakeForNext();
    return id;
  }

  cancel(id) { return this.storage.delete(`call:${id}`); }

  saveMissed(key, call) { return this.storage.put(`missed:${key}`, call); }

  async missed(key) {
    const call = await this.storage.get(`missed:${key}`);
    return call && Date.now() - call.time < CALLBACK_DAYS * 86_400_000 ? call : null;
  }

  /** Somebody at this number was reached: forget the missed call and its next try. */
  async settle(key) {
    await this.storage.delete(`missed:${key}`);
    for (const call of await this.planned()) if (call.retryOf === key) await this.cancel(call.id);
  }

  async wakeForNext() {
    const [next] = await this.planned();
    if (next) await this.storage.setAlarm(next.at);
  }

  /** Cloudflare calls this when the next planned call is due. */
  async alarm() {
    for (const call of (await this.planned()).filter(({ at }) => at <= Date.now())) {
      // Delete first: Cloudflare may repeat an alarm, and no call is better than the same call twice.
      await this.storage.delete(`call:${call.id}`);
      try {
        await placeCall(call, this.env);
      } catch (error) {
        console.error(error.message);
        await sendEmail(this.env, `Planned call to ${call.to} was not placed`,
          `<p>It was planned for ${localTime(new Date(call.at), this.env)}: ${escapeHtml(call.task)}</p><p>Reason: ${escapeHtml(error.message)}</p>`)
          .catch((mailError) => console.error(mailError.message));
      }
    }
    await this.wakeForNext();
  }
}

export async function placeCall(call, env) {
  let { context } = call;
  // The calendar is only ever read out to the owner's own phone.
  if (call.agenda && call.to === env.OWNER_PHONE) {
    const day = localTime(new Date(), env).slice(0, 10);
    const agenda = await readCalendar(env, day, 1).then(
      (events) => (events.length ? events.map(describeEvent).join('\n') : 'Nothing planned.'),
      () => 'The calendar could not be read. Say so.',
    );
    context = `${context}\n\n${AGENDA_TITLE}${day}:\n${agenda}`;
  }
  const response = await fetch('https://api.elevenlabs.io/v1/convai/twilio/outbound-call', {
    method: 'POST',
    headers: { 'xi-api-key': env.ELEVENLABS_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      agent_id: env.OUTBOUND_AGENT_ID,
      agent_phone_number_id: env.PHONE_NUMBER_ID,
      to_number: call.to,
      conversation_initiation_client_data: {
        dynamic_variables: {
          principal_name: call.principal_name || env.OWNER_NAME,
          opening_line: call.opening_line,
          callback_line: call.callback_line ?? '',
          task: call.task,
          context,
          call_language: call.call_language,
          origin: 'phone',
          retry: call.retry ?? 'no',
          attempt: String(call.attempt ?? 1),
        },
      },
    }),
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok || answer.success === false) throw new Error(`ElevenLabs did not place the call: ${response.status} ${answer.message ?? ''}`);
}

const describeEvent = (event) => `- ${event.allDay ? 'all day' : `${event.start.slice(11)} to ${event.end.slice(11)}`}: ${event.title}${event.location ? `, ${event.location}` : ''}`;
