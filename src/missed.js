// When a call the assistant placed reaches nobody: try again later, and know what it was about if they call back.
import { escapeHtml, localTime, sendEmail } from './email.js';
import { tail, whoIs } from './google.js';
import { RETRY } from './limits.js';
import { AGENDA_TITLE, store } from './store.js';

const REASONS = {
  'no-answer': 'Nobody answered.',
  busy: 'The line was busy or the call was declined.',
  unknown: 'The call did not go through.',
  voicemail: 'Voicemail answered.',
  silent: 'Somebody picked up, but nobody spoke.',
};

/** Why a finished outbound call reached nobody, or null if somebody talked to the assistant. */
export function missedBecause(conversation) {
  const turns = conversation.transcript ?? [];
  if (turns.some((turn) => turn.tool_calls?.some((tool) => tool.tool_name === 'voicemail_detection'))) return 'voicemail';
  return turns.some((turn) => turn.role === 'user' && turn.message?.trim()) ? null : 'silent';
}

/** The time of the next try, or null if that would be too late or too early to call somebody. */
export function nextTry(now, timeZone) {
  const at = now + RETRY.afterMinutes * 60_000;
  const hour = Number(new Date(at).toLocaleString('sv-SE', { timeZone }).slice(11, 13));
  return hour >= RETRY.fromHour && hour < RETRY.untilHour ? at : null;
}

export async function handleMissed(conversationId, conversation, to, reason, env) {
  const variables = conversation.conversation_initiation_client_data?.dynamic_variables ?? {};
  if (!to || !['phone', 'chat'].includes(variables.origin)) return;
  if (!(await store(env, 'once', `missed:${conversationId}`))) return;

  const { principal_name, opening_line, callback_line, task, call_language, retry } = variables;
  const [context, agenda] = String(variables.context ?? '').split(AGENDA_TITLE);
  // Without the calendar: whoever calls back from this number would hear it. A second try looks it up again.
  const call = { to, principal_name, opening_line, callback_line, task, context: context.trim(), agenda: agenda !== undefined, call_language, retry };
  await store(env, 'saveMissed', tail(to), { ...call, time: Date.now() });

  const attempt = Number(variables.attempt) || 1;
  const at = retry === 'yes' && attempt <= RETRY.times ? nextTry(Date.now(), env.TIMEZONE) : null;
  const planned = at && (await store(env, 'plan', { ...call, at, attempt: attempt + 1, retryOf: tail(to) }));

  const name = (await whoIs(env, to))?.name;
  await sendEmail(env, `Not reached: ${name ? `${name} (${to})` : to}`, `
    <p>${REASONS[reason] ?? REASONS.unknown} ${planned ? `<b>Next try: ${localTime(new Date(at), env)}.</b> To stop it, call your assistant and ask to cancel the planned call.` : 'There is no further try.'}</p>
    <p>If they call back, the assistant knows what it was about and takes care of it.</p>
    <p><b>Task:</b> ${escapeHtml(task)}</p>`);
}

/** What the inbound agent is told about a missed call to the number that is calling now. */
export function aboutMissedCall(missed, env) {
  if (!missed) return 'No, this caller is not returning a call.';
  return `Yes, probably. On ${localTime(new Date(missed.time), env)} you called this number for ${missed.principal_name || env.OWNER_NAME} and reached nobody.
Task of that call: ${missed.task}
Facts you may share: ${missed.context || 'none'}
Say early why you called, then carry out the task with the caller as if you had reached them. Only agree to what the task clearly allows, and never invent facts. When it is done, repeat the outcome in one sentence and say goodbye. If the caller wants something else, take a message as usual.`;
}
