// The always-on part. Twilio asks it whether to answer a call; ElevenLabs tells it when a call is over.
// Limits come from Twilio's call log; transcripts and audio stay at ElevenLabs.
import { escapeHtml, localTime, sendEmail, sendSms } from './email.js';
import { refreshContacts, tail, whoIs } from './google.js';
import { LIMITS, RECORDING_DAYS } from './limits.js';
import { aboutMissedCall, handleMissed, missedBecause } from './missed.js';
import { store } from './store.js';
import { runTool } from './tools.js';

export { Store } from './store.js';

const ELEVENLABS = 'https://api.elevenlabs.io/v1/convai';
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const MASK = '[PIN removed]';

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    const route = `${request.method} ${pathname}`;
    if (route === 'POST /voice') return answerCall(request, env, ctx);
    if (route === 'POST /post-call') return afterCall(request, env, ctx);
    const tool = route.match(/^POST \/tools\/(\w+)$/);
    if (tool) return runTool(tool[1], request, env);
    const result = route.match(/^POST \/result\/(conv_\w+)$/);
    if (result) return sessionResult(request, env, result[1]);
    const recording = route.match(/^GET \/recording\/(conv_\w+)$/);
    if (recording) return playRecording(request, env, recording[1]);
    return new Response('Not found', { status: 404 });
  },
};

// --- Before the call -------------------------------------------------------------------------

async function answerCall(request, env, ctx) {
  const form = Object.fromEntries(new URLSearchParams(await request.text()));
  const signed = request.url + Object.keys(form).sort().map((key) => key + form[key]).join('');
  const signature = decodeBase64(request.headers.get('x-twilio-signature'));
  if (!(await verify('SHA-1', env.TWILIO_AUTH_TOKEN, signed, signature))) return new Response('Forbidden', { status: 403 });

  try {
    if (!isAllowed(await recentCalls(env), form.From)) return reject();
    const caller = await whoIs(env, form.From);
    const missed = await store(env, 'missed', tail(form.From)).catch(() => null);
    // In the background, for the rest of this call and the next one.
    if (env.GOOGLE_SCRIPT_URL) ctx.waitUntil(refreshContacts(env).catch((error) => console.error(error.message)));
    const response = await fetch(`${ELEVENLABS}/twilio/register-call`, {
      method: 'POST',
      headers: { 'xi-api-key': env.ELEVENLABS_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({
        agent_id: env.INBOUND_AGENT_ID,
        from_number: form.From,
        to_number: form.To,
        direction: 'inbound',
        conversation_initiation_client_data: {
          dynamic_variables: {
            caller_number: form.From,
            caller_name: caller?.name ?? 'unknown',
            returned_call: aboutMissedCall(missed, env),
            greeting: missed?.callback_line || (caller && env.GREETING_KNOWN ? env.GREETING_KNOWN.replace('{name}', caller.first) : env.GREETING),
          },
        },
      }),
    });
    if (!response.ok) throw new Error(`ElevenLabs register-call: ${response.status}`);
    return twiml(await response.text());
  } catch (error) {
    // Fail closed: an unanswered call costs nothing, an unlimited one might.
    console.error(error.message);
    return reject();
  }
}

/** Answered and ongoing inbound calls of the last 24 hours. Rejected calls are not in these two lists. */
async function recentCalls(env) {
  const since = new Date(Date.now() - DAY).toISOString().slice(0, 10);
  const lists = await Promise.all(['completed', 'in-progress'].map(async (status) => {
    const query = new URLSearchParams({ To: env.PHONE_NUMBER, Status: status, 'StartTime>': since, PageSize: '1000' });
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Calls.json?${query}`, {
      headers: { authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}` },
    });
    if (!response.ok) throw new Error(`Twilio call log: ${response.status}`);
    return (await response.json()).calls;
  }));
  return lists.flat().filter((call) => call.direction === 'inbound').map((call) => ({
    from: call.from,
    start: Date.parse(call.start_time),
    // An ongoing call has no final duration yet, so count the most it can take.
    seconds: call.status === 'completed' ? Number(call.duration) : LIMITS.secondsPerCall,
  }));
}

// ponytail: calls that ring in the same second do not see each other and can overshoot a limit by one or two.
// A Durable Object counter would close that gap.
export function isAllowed(calls, from, now = Date.now()) {
  const today = calls.filter((call) => now - call.start < DAY);
  const thisHour = today.filter((call) => call.from === from && now - call.start < HOUR);
  const seconds = today.reduce((sum, call) => sum + call.seconds, 0);
  return thisHour.length < LIMITS.callsPerHourPerNumber
    && today.length < LIMITS.callsPerDay
    && seconds < LIMITS.minutesPerDay * 60;
}

const reject = () => twiml('<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>');
const twiml = (body) => new Response(body, { headers: { 'content-type': 'text/xml' } });

// --- After the call --------------------------------------------------------------------------

async function afterCall(request, env, ctx) {
  const body = await request.text();
  const header = Object.fromEntries((request.headers.get('elevenlabs-signature') ?? '').split(',').map((part) => part.split('=')));
  const fresh = Math.abs(Date.now() / 1000 - Number(header.t)) < 30 * 60;
  if (!fresh || !(await verify('SHA-256', env.ELEVENLABS_WEBHOOK_SECRET, `${header.t}.${body}`, decodeHex(header.v0)))) {
    return new Response('Forbidden', { status: 403 });
  }
  const { type, data } = JSON.parse(body);
  // Answer right away: a slow answer would make ElevenLabs retry and open a second session.
  if (type === 'post_call_transcription' || type === 'call_initiation_failure') {
    const failure = type === 'call_initiation_failure' ? { reason: data.failure_reason, to: data.metadata?.body?.To } : null;
    ctx.waitUntil(report(data.conversation_id, new URL(request.url).origin, env, failure).catch((error) => console.error(error.message)));
  }
  return new Response('ok');
}

async function getConversation(conversationId, env) {
  const response = await fetch(`${ELEVENLABS}/conversations/${conversationId}`, { headers: { 'xi-api-key': env.ELEVENLABS_API_KEY } });
  if (!response.ok) throw new Error(`ElevenLabs conversation: ${response.status}`);
  return response.json();
}

export async function report(conversationId, origin, env, failure = null) {
  const conversation = await getConversation(conversationId, env);
  const inbound = conversation.agent_id === env.INBOUND_AGENT_ID;
  const variables = conversation.conversation_initiation_client_data?.dynamic_variables ?? {};
  if (!inbound && conversation.agent_id !== env.OUTBOUND_AGENT_ID) return;

  const call = readCall(conversation);
  const silent = missedBecause(conversation);
  if (!inbound) {
    const reason = failure?.reason ?? silent;
    if (reason) return handleMissed(conversationId, conversation, conversation.metadata?.phone_call?.external_number ?? failure?.to, reason, env);
  }
  // Somebody talked, so an earlier missed call to this number is settled, whoever called whom.
  const missed = silent ? null : await store(env, 'missed', tail(call.number));
  if (missed) await store(env, 'settle', tail(call.number));
  if (inbound) call.returned = missed?.task;
  else if (variables.origin !== 'phone') return; // Calls started from a Claude chat are reported in that chat.

  const name = (await whoIs(env, call.number))?.name;
  call.who = name ? `${name} (${call.number})` : call.number;
  if (call.urgent && env.SMS_FROM) {
    call.sms = await sendSms(env, `${urgentWord(env)}! ${name ?? call.number}: ${call.urgentReason}`).then(() => 'sent', (error) => `not sent (${error.message})`);
  }
  const session = inbound ? await openSession(call, await signedLink('result', conversationId, origin, env), env) : null;
  await sendReport(call, session, await signedLink('recording', conversationId, origin, env), env);
}

const urgentWord = (env) => env.URGENT_WORD || 'URGENT';

export function readCall(conversation) {
  const turns = conversation.transcript ?? [];
  const variables = conversation.conversation_initiation_client_data?.dynamic_variables ?? {};
  const phone = conversation.metadata?.phone_call ?? {};
  const pinChecks = (turn) => (turn.tool_calls ?? []).filter((tool) => tool.tool_name === 'update_state');
  const pins = turns.flatMap(pinChecks)
    .map((tool) => String(JSON.parse(tool.params_as_json || '{}').entered_pin ?? '').replace(/\D/g, ''))
    .filter((pin) => pin.length >= 3);
  // "123456", "123 456" and "1, 2, 3, 4, 5, 6" are all the same PIN.
  const mask = (text) => pins.reduce((out, pin) => out.replace(new RegExp([...pin].join('[\\s,.\\-]*'), 'g'), MASK), text ?? '');

  const verified = turns.some((turn) => turn.role === 'agent' && turn.agent_metadata?.workflow_node_id === 'verified');
  const collected = conversation.analysis?.data_collection_results ?? {};
  const lines = [];
  for (const turn of turns) {
    if (pinChecks(turn).length) {
      // A PIN spelled out in words cannot be matched, so drop what the caller said right before the check.
      const spoken = lines.slice(lines.findLastIndex((line) => line.who === 'Assistant') + 1);
      if (!spoken.some((line) => line.text.includes(MASK))) spoken.forEach((line) => { line.text = MASK; });
    }
    if (turn.message?.trim()) lines.push({ who: turn.role === 'agent' ? 'Assistant' : 'Caller', text: mask(turn.message.trim()) });
  }
  return {
    inbound: phone.direction !== 'outbound' && variables.origin !== 'phone',
    // Set by ElevenLabs when the server-side PIN comparison lets the call into this part of the workflow.
    verified,
    urgent: !verified && collected.urgent?.value === true,
    urgentReason: mask(collected.urgent_reason?.value ?? ''),
    number: phone.external_number ?? variables.caller_number ?? variables.system__caller_id ?? 'unknown number',
    time: new Date((conversation.metadata?.start_time_unix_secs ?? 0) * 1000),
    seconds: conversation.metadata?.call_duration_secs ?? 0,
    title: mask(conversation.analysis?.call_summary_title),
    summary: mask(conversation.analysis?.transcript_summary),
    transcript: lines.map((line) => `${line.who}: ${line.text}`).join('\n'),
  };
}

/** Callers with the PIN get the session that can use the calendar; everyone else gets one without connectors. */
async function openSession(call, resultLink, env) {
  const [url, token] = call.verified
    ? [env.OWNER_SESSION_URL, env.OWNER_SESSION_TOKEN]
    : [env.GUEST_SESSION_URL, env.GUEST_SESSION_TOKEN];
  if (!url || !token) return { error: 'Claude sessions are not set up yet' };
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'experimental-cc-routine-2026-04-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        // Only the owner's session gets the link. Strangers decide what the other one reads.
        text: [...(call.verified ? [`Result link: ${resultLink}`] : []), `Caller: ${call.who}`, `Call started: ${localTime(call.time, env)} (${env.TIMEZONE})`, '', 'Transcript:', call.transcript]
          .join('\n').slice(0, 65_000),
      }),
    });
    if (!response.ok) return { error: `Claude answered ${response.status}` };
    return { url: (await response.json()).claude_code_session_url };
  } catch (error) {
    return { error: error.message };
  }
}

async function sendReport(call, session, recording, env) {
  const who = !call.inbound ? 'Call placed for you' : call.verified ? 'You (PIN verified)' : 'Guest (no PIN)';
  const rows = [
    ...(call.urgent ? [[urgentWord(env), call.urgentReason]] : []),
    ...(call.sms ? [['SMS', call.sms]] : []),
    [call.inbound ? 'From' : 'To', call.who],
    ['Who', who],
    ...(call.returned ? [['Called back about', call.returned]] : []),
    ['When', `${localTime(call.time, env)}, ${Math.floor(call.seconds / 60)}:${String(call.seconds % 60).padStart(2, '0')} min`],
  ];
  const subject = `${call.urgent ? `${urgentWord(env)}: ` : ''}${call.inbound ? 'Call from' : 'Call to'} ${call.who}${call.title ? `: ${call.title}` : ''}`;
  await sendEmail(env, subject, `
    <p>${escapeHtml(call.summary || 'No summary available.')}</p>
    <table>${rows.map(([name, value]) => `<tr><td><b>${escapeHtml(name)}</b>&nbsp;</td><td>${escapeHtml(value)}</td></tr>`).join('')}</table>
    <p><a href="${escapeHtml(recording)}">Listen to the recording</a> (anyone with this link can listen, for ${RECORDING_DAYS} days)</p>
    ${session?.url ? `<p><a href="${escapeHtml(session.url)}">Open the Claude session</a>${call.verified ? '. You get a second email when it is done.' : ''}</p>` : ''}
    ${session?.error ? `<p><b>No Claude session was opened:</b> ${escapeHtml(session.error)}. Nothing you asked for in this call has been done.</p>` : ''}
    <h3>Transcript</h3>
    <p>${escapeHtml(call.transcript || 'Nothing was said.').replaceAll('\n', '<br>')}</p>`);
}

/** The owner's session sends its final answer here, once, and the owner gets it by email. */
async function sessionResult(request, env, conversationId) {
  if (!(await isSigned('result', request, conversationId, env))) return new Response('This link is invalid or has expired.', { status: 403 });
  const text = (await request.text()).trim().slice(0, 20_000);
  if (!text) return new Response('Send the result as the request body.', { status: 400 });
  if (!(await store(env, 'once', `result:${conversationId}`))) return new Response('A result was already sent for this call.', { status: 409 });
  const { title, time } = readCall(await getConversation(conversationId, env));
  await sendEmail(env, `Done after your call: ${title || localTime(time, env)}`, `<p>${escapeHtml(text).replaceAll('\n', '<br>')}</p>`);
  return new Response('Sent.');
}

// --- Signed links and recordings -------------------------------------------------------------

/** `kind` is part of the signature, so a recording link cannot be used to send a result. */
export async function signedLink(kind, conversationId, origin, env, now = Date.now()) {
  const expires = Math.floor((now + RECORDING_DAYS * DAY) / 1000);
  const signature = await crypto.subtle.sign('HMAC', await hmacKey('SHA-256', env.LINK_SECRET, 'sign'), encode(`${kind}.${conversationId}.${expires}`));
  const hex = [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${origin}/${kind}/${conversationId}?expires=${expires}&signature=${hex}`;
}

async function isSigned(kind, request, conversationId, env) {
  const query = new URL(request.url).searchParams;
  const expires = query.get('expires');
  return Number(expires) * 1000 > Date.now()
    && verify('SHA-256', env.LINK_SECRET, `${kind}.${conversationId}.${expires}`, decodeHex(query.get('signature')));
}

async function playRecording(request, env, conversationId) {
  if (!(await isSigned('recording', request, conversationId, env))) return new Response('This link is invalid or has expired.', { status: 403 });

  const response = await fetch(`${ELEVENLABS}/conversations/${conversationId}/audio`, { headers: { 'xi-api-key': env.ELEVENLABS_API_KEY } });
  if (!response.ok) return new Response('The recording is not available.', { status: 404 });
  const audio = await response.arrayBuffer();
  const headers = { 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', 'cache-control': 'private, no-store' };

  // iPhones only play audio from servers that answer range requests.
  const range = request.headers.get('range')?.match(/^bytes=(\d+)-(\d*)$/);
  if (!range) return new Response(audio, { headers });
  const start = Number(range[1]);
  const end = Math.min(range[2] ? Number(range[2]) : Infinity, audio.byteLength - 1);
  if (start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${audio.byteLength}` } });
  return new Response(audio.slice(start, end + 1), {
    status: 206,
    headers: { ...headers, 'content-range': `bytes ${start}-${end}/${audio.byteLength}` },
  });
}

// --- Signatures ------------------------------------------------------------------------------

const encode = (text) => new TextEncoder().encode(text);
const hmacKey = (hash, secret, use) => {
  if (!secret) throw new Error('A secret is missing. Run the setup again.');
  return crypto.subtle.importKey('raw', encode(secret), { name: 'HMAC', hash }, false, [use]);
};
const verify = async (hash, secret, message, signature) =>
  signature !== null && crypto.subtle.verify('HMAC', await hmacKey(hash, secret, 'verify'), signature, encode(message));

function decodeHex(text) {
  return /^([0-9a-f]{2})+$/.test(text ?? '') ? Uint8Array.from(text.match(/../g), (byte) => parseInt(byte, 16)) : null;
}

function decodeBase64(text) {
  try {
    return text ? Uint8Array.from(atob(text), (char) => char.charCodeAt(0)) : null;
  } catch {
    return null;
  }
}
