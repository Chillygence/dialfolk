export const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
export const localTime = (date, env) => date.toLocaleString('sv-SE', { timeZone: env.TIMEZONE, dateStyle: 'short', timeStyle: 'short' });

export async function sendEmail(env, subject, html) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM || 'Phone assistant <onboarding@resend.dev>', to: [env.EMAIL], subject, html }),
  });
  if (!response.ok) throw new Error(`Resend: ${response.status} ${await response.text()}`);
}

/** Plain letters only: one accent would more than halve what fits into an SMS. No dots or slashes, so no links either. */
export const smsText = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9 +,:!?-]/g, ' ').replace(/ +/g, ' ').trim().slice(0, 100);

export async function sendSms(env, text) {
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: 'POST',
    headers: { authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}` },
    body: new URLSearchParams({ From: env.SMS_FROM, To: env.OWNER_PHONE, Body: smsText(text) }),
  });
  const answer = await response.json();
  if (!response.ok) throw new Error(`Twilio SMS: ${response.status} ${answer.message ?? ''}`);
  return answer;
}
