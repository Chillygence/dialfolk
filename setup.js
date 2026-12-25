// npm run setup: asks for what it needs, then sets up ElevenLabs, Cloudflare, Twilio and the Claude skill.
// Answers are kept in .env. Run it again at any time: it skips what it knows and updates the rest.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { LANGUAGES } from './src/agents.js';
import { sendSms } from './src/email.js';
import { askGoogle } from './src/google.js';
import { connectWebhook, elevenLabs, importPhoneNumber, provisionAgents, removeAgents } from './src/provision.js';

const REGISTRATION_FORM = ''; // Link to the optional registration form. Empty: setup does not mention it.
const WRANGLER = fileURLToPath(new URL('./node_modules/wrangler/bin/wrangler.js', import.meta.url));
process.chdir(fileURLToPath(new URL('.', import.meta.url)));

// --- Settings --------------------------------------------------------------------------------

const COMMAND = `npm run ${process.argv[2] === 'uninstall' ? 'uninstall' : 'setup'}`;
const settings = existsSync('.env') ? { ...parseEnv(readFileSync('.env', 'utf8')) } : {};

function save(values) {
  Object.assign(settings, values);
  const line = ([key, value]) => {
    const quote = ["'", '"', '`'].find((mark) => !String(value).includes(mark));
    return `${key}=${quote}${value}${quote}`;
  };
  writeFileSync('.env', `${Object.entries(settings).map(line).join('\n')}\n`, { mode: 0o600 });
}

function forget(key) {
  delete settings[key];
  save({});
}

// --- Questions -------------------------------------------------------------------------------

/** Opens the terminal only while a question is on screen, so that Wrangler can ask its own questions in between. */
async function question(text, { secret = false } = {}) {
  const output = new Writable({ write(chunk, _, done) { if (!secret) process.stdout.write(chunk); done(); } });
  const terminal = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
  // Only now does the terminal stop showing what is typed, so ask after this and not before.
  process.stdout.write(`${text}\n${secret ? '> ' : ''}`);
  const stopped = () => { console.log(`\nStopped. Run "${COMMAND}" to continue.`); process.exit(1); };
  terminal.on('close', stopped);
  const answer = (await terminal.question(secret ? '' : '> ')).trim();
  terminal.off('close', stopped);
  terminal.close();
  if (secret) process.stdout.write('\n');
  return answer;
}

const confirm = async (text) => /^y(es)?$/i.test(await question(`${text} [y/N]`));

/** Asks until `check` returns nothing. `check` returns the problem as text. Known answers are only checked. */
async function ask(key, text, { secret, fallback, optional, check = () => undefined } = {}) {
  let value = settings[key];
  for (;;) {
    const known = value !== undefined;
    const hint = optional ? '\n  [Enter to skip for now]' : fallback ? `\n  [Enter for: ${fallback}]` : '';
    value ??= (await question(`\n${text}${hint}`, { secret })) || fallback || '';
    if (!value && optional) return;
    if (!value) { value = undefined; continue; }
    const problem = /[\r\n]/.test(value) || ['"', "'", '`'].every((mark) => value.includes(mark)) ? 'That contains characters that cannot be saved.' : await check(value);
    if (!problem) break;
    console.log(`  ✗ ${known ? `${key} in .env: ` : ''}${problem}`);
    value = undefined;
  }
  save({ [key]: value });
}

const step = (text) => console.log(`\n── ${text}`);
const done = (text) => console.log(`  ✓ ${text}`);

// --- Twilio ----------------------------------------------------------------------------------

async function twilio(path, form) {
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${settings.TWILIO_ACCOUNT_SID}${path}`, {
    method: form ? 'POST' : 'GET',
    headers: { authorization: `Basic ${btoa(`${settings.TWILIO_ACCOUNT_SID}:${settings.TWILIO_AUTH_TOKEN}`)}` },
    body: form && new URLSearchParams(form),
  });
  if (!response.ok) throw new Error(`Twilio: ${response.status} ${(await response.json().catch(() => ({}))).message ?? ''}`);
  return response.json();
}
const twilioNumber = async (number) =>
  (await twilio(`/IncomingPhoneNumbers.json?${new URLSearchParams({ PhoneNumber: number })}`)).incoming_phone_numbers[0];
const problemOf = (action) => action().then(() => undefined, (error) => error.message);

/** Many numbers cannot send SMS, so offer only the ones that can. */
async function askSmsNumber() {
  if (!settings.OWNER_PHONE) return;
  const numbers = (await twilio('/IncomingPhoneNumbers.json?PageSize=1000')).incoming_phone_numbers.filter((number) => number.capabilities.sms);
  if (!numbers.length) return console.log('\n  None of your Twilio numbers can send SMS, so urgent messages arrive by email only.');
  const list = numbers.map((number) => `\n  ${number.phone_number}  ${number.friendly_name}`).join('');
  await ask('SMS_FROM', `Urgent messages can also reach you by SMS. Which Twilio number should send them? You get a test SMS now${list}`, {
    optional: true, check: (from) => (numbers.some((number) => number.phone_number === from) ? testSms(from) : 'Choose a number from the list.'),
  });
  if (settings.SMS_FROM) save({ SMS_TESTED: `${settings.SMS_FROM} ${settings.OWNER_PHONE}` });
}

async function testSms(from) {
  if (settings.SMS_TESTED === `${from} ${settings.OWNER_PHONE}`) return;
  try {
    let { sid, status, error_code: code } = await sendSms({ ...settings, SMS_FROM: from }, 'Your phone assistant can reach you');
    // Twilio accepts a message first and reports a refusal a few seconds later.
    for (let i = 0; i < 5 && ['accepted', 'queued', 'sending'].includes(status); i++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      ({ status, error_code: code } = await twilio(`/Messages/${sid}.json`));
    }
    if (['failed', 'undelivered'].includes(status)) return `Twilio could not deliver it: https://www.twilio.com/docs/api/errors/${code}`;
    done(`Test SMS: ${status}`);
  } catch (error) {
    return error.message;
  }
}

// --- Google ----------------------------------------------------------------------------------

async function connectGoogle() {
  writeLocal('google/Code.gs');
  writeLocal('google/appsscript.json');
  let contacts;
  const read = async (url, use) => {
    if (!/^https:\/\/script\.google\.com\/[\w./-]+\/exec$/.test(url)) return 'That is not a web app URL. It starts with https://script.google.com/ and ends in /exec.';
    return problemOf(() => use({ ...settings, GOOGLE_SCRIPT_URL: url, GOOGLE_CONTACTS_URL: undefined }));
  };
  await ask('GOOGLE_SCRIPT_URL', `So that it can read your calendar and contacts during a call, the assistant needs a small read-only script in your Google account:
    1. Open https://script.new in the browser where you use that account.
    2. Replace everything in Code.gs with the text of local/google/Code.gs.
    3. Project settings (gear icon): turn on "Show appsscript.json manifest file in editor".
    4. Back in the editor, replace everything in appsscript.json with the text of local/google/appsscript.json. Save both.
    5. Deploy > New deployment > type "Web app". Execute as: Me. Who has access: Anyone. The secret key in the script keeps others out.
    6. Allow the access Google asks about. If it warns that the app is not verified, that is your own script: Advanced > Go to the project. Then copy the web app URL here. It ends in /exec`, {
    optional: true,
    check: (url) => read(url, async (env) => {
      const [today, nextWeek] = [0, 7].map((days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10));
      const { events } = await askGoogle(env, { action: 'calendar', from: today, until: nextWeek, timeZone: settings.TIMEZONE });
      ({ contacts } = await askGoogle(env, { action: 'contacts' }));
      done(`Google works: ${events.length} events in the next 7 days, ${contacts.length} contacts with a number`);
    }),
  });
  if (contacts?.length !== 0) return;
  await ask('GOOGLE_CONTACTS_URL', `This Google account has no contacts with a phone number.
    - If they are in another Google account, create the same script there and paste its web app URL here.
      Open https://script.new in a browser profile or private window where only that account is signed in.
    - If they are only on your phone or in iCloud, import them at https://contacts.google.com. The assistant picks them up by itself.`, {
    optional: true,
    check: (url) => read(url, async (env) => done(`${(await askGoogle(env, { action: 'contacts' })).contacts.length} contacts with a number in the other account`)),
  });
}

// --- Resend ----------------------------------------------------------------------------------

const resend = async (key, method, path, body) => (await fetch(`https://api.resend.com/${path}`, {
  method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
})).json();

async function testEmail(email) {
  if (email === settings.EMAIL_TESTED) return;
  const { id, message } = await resend(settings.RESEND_API_KEY, 'POST', 'emails', {
    from: settings.EMAIL_FROM || 'Phone assistant <onboarding@resend.dev>',
    to: [email],
    subject: 'Your phone assistant can reach you',
    text: 'This is the test email from the Dialfolk setup. Reports about your calls will arrive like this one. If it was in your spam folder, mark it as "not spam".',
  });
  const own = message?.match(/your own email address \(([^)\s]+)\)/)?.[1];
  return id ? undefined : own ? `Resend only delivers to the address you signed up with. Enter ${own} here.` : message;
}

// --- Cloudflare ------------------------------------------------------------------------------

function wrangler(args, options = {}) {
  const result = spawnSync(process.execPath, [WRANGLER, ...args], { stdio: 'inherit', ...options });
  if (result.status !== 0 && !options.mayFail) throw new Error(`"wrangler ${args.join(' ')}" failed. See the message above.`);
  return result;
}

function logIn() {
  if (wrangler(['whoami'], { stdio: 'pipe', mayFail: true }).stdout?.toString().includes('not authenticated')) wrangler(['login']);
}

function deploy() {
  const folder = mkdtempSync(join(tmpdir(), 'dialfolk-'));
  const log = join(folder, 'deploy.ndjson');
  try {
    wrangler(['deploy'], { env: { ...process.env, WRANGLER_OUTPUT_FILE_PATH: log } });
    const result = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).find((entry) => entry.type === 'deploy');
    const target = result?.targets?.find((url) => url.includes('.workers.dev'));
    if (!target) throw new Error('Cloudflare did not report a workers.dev address for the worker.');
    return new URL(target.startsWith('http') ? target : `https://${target}`).origin;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** A new workers.dev address has no certificate for its first minutes. Until then, calls would fail. */
async function waitForWorker() {
  for (let attempt = 0; attempt < 60; attempt++) {
    // An unknown tool gives 404, but 403 until the secrets uploaded a moment ago have arrived.
    const status = await fetch(`${settings.WORKER_URL}/tools/none`, { method: 'POST', headers: { 'x-kit-secret': settings.TOOLS_SECRET }, body: '{}' })
      .then((response) => response.status, () => 0);
    if (status === 404) return;
    if (attempt === 0) console.log('  Waiting for Cloudflare. This can take a few minutes.');
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  throw new Error(`${settings.WORKER_URL} is not reachable yet. Your number was not changed.`);
}

const WORKER_SECRETS = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'PHONE_NUMBER', 'ELEVENLABS_API_KEY', 'ELEVENLABS_WEBHOOK_SECRET',
  'INBOUND_AGENT_ID', 'OUTBOUND_AGENT_ID', 'PHONE_NUMBER_ID', 'RESEND_API_KEY', 'EMAIL', 'EMAIL_FROM', 'TIMEZONE', 'LINK_SECRET', 'TOOLS_SECRET',
  'OWNER_NAME', 'OWNER_PHONE', 'GREETING', 'GREETING_KNOWN', 'SMS_FROM', 'URGENT_WORD', 'GOOGLE_SCRIPT_URL', 'GOOGLE_CONTACTS_URL', 'GOOGLE_KEY',
  'OWNER_SESSION_URL', 'OWNER_SESSION_TOKEN', 'GUEST_SESSION_URL', 'GUEST_SESSION_TOKEN'];

function uploadSecrets() {
  const values = Object.fromEntries(WORKER_SECRETS.filter((key) => settings[key]).map((key) => [key, settings[key]]));
  wrangler(['secret', 'bulk'], { input: JSON.stringify(values), stdio: ['pipe', 'inherit', 'inherit'] });
}

// --- Claude ----------------------------------------------------------------------------------

async function connectSession(kind, title, connectors, extra = '') {
  writeLocal(`routines/${kind.toLowerCase()}.md`);
  if (settings[`${kind}_SESSION_TOKEN`]) return;
  console.log(`
  ${title}
    1. Open https://claude.ai/code/routines and create a new scheduled task (routine).
    2. Paste the text of local/routines/${kind.toLowerCase()}.md as its instructions.
    3. Trigger: only "API". Repository: none.
    4. Advanced settings > Connectors: ${connectors}${extra}
    Create it. The URL and the token appear when it is saved.`);
  const url = await question('  URL shown there (Enter to skip for now):');
  if (!url) return;
  if (!/^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/[\w-]+\/fire$/.test(url)) {
    console.log('  ✗ That is not an API trigger URL. It ends in /fire.');
    return connectSession(kind, title, connectors, extra);
  }
  const token = await question('  Token (not shown while you paste):', { secret: true });
  if (!token.startsWith('sk-ant-')) {
    console.log('  ✗ That is not a token. It starts with sk-ant-.');
    return connectSession(kind, title, connectors, extra);
  }
  save({ [`${kind}_SESSION_URL`]: url, [`${kind}_SESSION_TOKEN`]: token });
}

/** Copies a file to local/ with the settings filled in. */
function writeLocal(from, to = from) {
  const target = join('local', to);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, readFileSync(from, 'utf8').replace(/{{(\w+)}}/g, (_, key) => settings[key]), { mode: 0o600 });
}

function writeSkill() {
  writeLocal('skill/SKILL.md', 'phone-call/SKILL.md');
  rmSync('local/phone-call.zip', { force: true });
  const [command, args] = process.platform === 'win32'
    ? ['powershell', ['-Command', 'Compress-Archive -Path phone-call -DestinationPath phone-call.zip']]
    : ['zip', ['-qr', 'phone-call.zip', 'phone-call']];
  return spawnSync(command, args, { cwd: 'local' }).status === 0 ? 'local/phone-call.zip' : 'the folder local/phone-call (as a ZIP file)';
}

// --- Setup -----------------------------------------------------------------------------------

async function main() {
  console.log('Dialfolk setup\nA toy for developers. Use it at your own risk: it comes with no warranty and no data security promise.');

  step('Your accounts');
  await ask('ELEVENLABS_API_KEY', 'ElevenLabs API key (elevenlabs.io > Developers > API keys; needs write access to Agents and Webhooks)', {
    secret: true, check: (key) => problemOf(() => elevenLabs(key)('GET', 'convai/agents?page_size=1')),
  });
  await ask('TWILIO_ACCOUNT_SID', 'Twilio Account SID (console.twilio.com, starts with AC)', {
    check: (sid) => (/^AC[0-9a-f]{32}$/.test(sid) ? undefined : 'It starts with AC, followed by 32 characters.'),
  });
  await ask('TWILIO_AUTH_TOKEN', 'Twilio Auth Token (next to the Account SID)', {
    secret: true, check: async (token) => {
      settings.TWILIO_AUTH_TOKEN = token;
      const problem = await problemOf(() => twilio('.json'));
      return problem && `${problem}\n    If the Account SID is wrong, press Ctrl+C, delete it from .env and start again.`;
    },
  });
  await ask('PHONE_NUMBER', 'Your Twilio phone number, for example +14155550100', {
    check: async (number) => {
      if (!/^\+[1-9]\d{7,14}$/.test(number)) return 'Write it with + and the country code, without spaces.';
      const found = await twilioNumber(number);
      if (!found) return 'This number is not in your Twilio account.';
      if (!found.capabilities.voice) return 'This number cannot handle voice calls.';
      if (found.trunk_sid || found.voice_application_sid) return 'This number is connected to a SIP trunk or a TwiML app. Disconnect it in Twilio first.';
    },
  });
  await ask('RESEND_API_KEY', 'Resend API key (resend.com, free). Sign up with the address that should get the emails', {
    secret: true, check: async (key) => ((await resend(key, 'GET', 'domains')).message === 'API key is invalid' ? 'Resend does not know this key.' : undefined),
  });

  step('Your assistant');
  await ask('OWNER_NAME', 'Your first name, as the assistant should say it');
  await ask('EMAIL', 'Email address for the call reports (the one you use at Resend). A test email goes there now', { check: testEmail });
  save({ EMAIL_TESTED: settings.EMAIL });
  await ask('LANGUAGE', `Language for the greeting, as a code. The assistant switches to the caller's language by itself.\n  ${LANGUAGES.join(' ')}`, {
    fallback: 'en', check: (code) => (LANGUAGES.includes(code) ? undefined : 'Choose a code from the list.'),
  });
  const english = settings.LANGUAGE === 'en';
  await ask('GREETING', `Greeting${english ? '' : ' in that language'}. It should say that this is an AI and that the call is recorded`, {
    fallback: english ? `Hi, this is ${settings.OWNER_NAME}'s AI assistant. This call is recorded. How can I help?` : undefined,
  });
  await ask('GREETING_KNOWN', `Greeting for callers from your contacts. Write {name} where the first name goes`, {
    fallback: english ? `Hi {name}, this is ${settings.OWNER_NAME}'s AI assistant. This call is recorded. How can I help?` : undefined,
    check: (text) => (text.includes('{name}') ? undefined : 'It needs {name}.'),
  });
  await ask('TIME_UP_MESSAGE', `Goodbye when the 5 minutes are over${english ? '' : ', in that language'}`, {
    fallback: english ? 'Our time is up, so I have to end the call. Goodbye!' : undefined,
  });
  await ask('TIMEZONE', 'Time zone', {
    fallback: Intl.DateTimeFormat().resolvedOptions().timeZone,
    check: (zone) => { try { Intl.DateTimeFormat('en', { timeZone: zone }); } catch { return 'Unknown time zone. Example: Europe/Berlin'; } },
  });
  await ask('PIN', 'PIN with 6 to 12 digits. Whoever knows it can use your calendar and place calls by phone. Do not reuse another PIN', {
    secret: true,
    check: (pin) => (!/^\d{6,12}$/.test(pin) ? 'Use 6 to 12 digits.' : /^(\d)\1*$/.test(pin) || '01234567890 09876543210'.includes(pin) ? 'That is too easy to guess.' : undefined),
  });
  for (const key of ['LINK_SECRET', 'TOOLS_SECRET', 'GOOGLE_KEY']) if (!settings[key]) save({ [key]: randomBytes(32).toString('hex') });
  await ask('OWNER_PHONE', 'Your own mobile number, for example +14155550123. The assistant can call you back there and greets you by name', {
    optional: true,
    check: (own) => (/^\+[1-9]\d{7,14}$/.test(own) && own !== settings.PHONE_NUMBER ? undefined : 'Write your own number with + and the country code, without spaces.'),
  });
  await askSmsNumber();

  const number = await twilioNumber(settings.PHONE_NUMBER);
  const free = ['', 'https://demo.twilio.com/welcome/voice/'].includes(number.voice_url ?? '');
  if (!free && settings.NUMBER_CONFIRMED !== settings.PHONE_NUMBER) {
    console.log(`\n  ${settings.PHONE_NUMBER} is already in use: ${number.voice_url}`);
    if (!(await confirm('  Take it over? Whatever answers it now will stop getting calls.'))) throw new Error('Choose another number: delete PHONE_NUMBER from .env.');
  }
  save({ NUMBER_CONFIRMED: settings.PHONE_NUMBER });

  step('Google (calendar and contacts)');
  await connectGoogle();

  step('Cloudflare');
  logIn();
  save({ WORKER_URL: deploy() });

  step('ElevenLabs');
  const api = elevenLabs(settings.ELEVENLABS_API_KEY);
  await importPhoneNumber(api, settings, save);
  await provisionAgents(api, settings, save);
  await connectWebhook(api, settings, save);
  uploadSecrets();
  done('Agents and tools are ready');

  step('Claude: follow-up work after each call');
  await connectSession('OWNER', 'Session for your own calls (with PIN)', 'keep only Google Calendar and remove all others.', `
    5. Cloud environment: open its settings, keep network access on "Limited" and add this allowed domain,
       so that the session can send you its result: ${new URL(settings.WORKER_URL).host}`);
  await connectSession('GUEST', 'Session for messages from other callers', 'remove all of them. Strangers write what this session reads.');
  if (settings.OWNER_SESSION_TOKEN || settings.GUEST_SESSION_TOKEN) uploadSecrets();
  if (!settings.OWNER_SESSION_TOKEN || !settings.GUEST_SESSION_TOKEN) console.log('  Skipped for now. You still get an email after each call. Run the setup again to add it.');

  step('Phone number');
  // Last, so that the number only switches over when everything behind it works.
  await waitForWorker();
  await twilio(`/IncomingPhoneNumbers/${number.sid}.json`, { VoiceUrl: `${settings.WORKER_URL}/voice`, VoiceMethod: 'POST' });
  done(`${settings.PHONE_NUMBER} is live`);
  if (settings.GOOGLE_SCRIPT_URL) {
    const answer = await fetch(`${settings.WORKER_URL}/tools/refresh_contacts`, { method: 'POST', headers: { 'x-kit-secret': settings.TOOLS_SECRET }, body: '{}' })
      .then((response) => response.json()).catch((error) => ({ error: error.message }));
    // Not fatal: the worker loads them again with every call.
    console.log(answer.error ? `  Contacts are not loaded yet (${answer.error}). They will be after the first call.` : `  ✓ ${answer.count} contacts loaded`);
  }

  step('Calls from Claude');
  console.log(`  1. Connect ElevenLabs at https://claude.ai/customize/connectors
  2. Upload ${writeSkill()} as a skill in the same settings.
     For Claude Code, copy the folder local/phone-call to ~/.claude/skills/ instead.
  Then ask Claude: "Call +1... and ask ..."`);

  if (REGISTRATION_FORM) {
    step('Stay in touch (optional)');
    console.log(`  Setup sends us nothing about you. If you want news about updates, sign up here: ${REGISTRATION_FORM}`);
  }
  console.log(`\nDone. Call ${settings.PHONE_NUMBER} to try it.`);
}

// --- Uninstall -------------------------------------------------------------------------------

async function uninstall() {
  if (!settings.ELEVENLABS_API_KEY) return console.log('Nothing to remove: there is no finished or started setup in this folder.');
  console.log(`This removes Dialfolk for good:
  - ${settings.PHONE_NUMBER ?? 'Your number'} no longer answers. The number itself stays in your Twilio account.
  - ElevenLabs: the two assistants with ALL recordings and transcripts, their tools, webhook and secrets
  - Cloudflare: the worker with the planned calls and its copy of your contacts
  - This folder: your answers and keys (.env) and the folder local/
Links to recordings in old emails stop working. The emails and your calendar entries stay.`);
  if ((await question('\nType "uninstall" to go on, or press Enter to keep everything')) !== 'uninstall') return console.log('Nothing was removed.');

  // The number first, so that no caller reaches a half-removed assistant.
  const number = settings.WORKER_URL && (await twilioNumber(settings.PHONE_NUMBER));
  if (number?.voice_url === `${settings.WORKER_URL}/voice`) {
    await twilio(`/IncomingPhoneNumbers/${number.sid}.json`, { VoiceUrl: '' });
    done(`${settings.PHONE_NUMBER} is disconnected`);
  }
  await removeAgents(elevenLabs(settings.ELEVENLABS_API_KEY), settings, forget);
  done('ElevenLabs is clean');
  if (settings.WORKER_URL) {
    logIn();
    wrangler(['delete', new URL(settings.WORKER_URL).hostname.split('.')[0], '--force']);
    forget('WORKER_URL');
    done('The worker is deleted');
  }

  const routines = ['OWNER', 'GUEST'].map((kind) => settings[`${kind}_SESSION_URL`]?.match(/trig_\w+/)?.[0]).filter(Boolean);
  console.log(`
These have no API, so please delete them yourself:
${[
    ...routines.map((id) => `  - The routine https://claude.ai/code/routines/${id}`),
    '  - The skill "phone-call" at https://claude.ai/customize/connectors',
    settings.GOOGLE_SCRIPT_URL && `  - The script at https://script.google.com${settings.GOOGLE_CONTACTS_URL ? ', in both Google accounts' : ''}`,
    '  - The API keys you created for this at ElevenLabs and Resend',
    '  - The number at Twilio, if you do not need it any more. It costs money every month.',
  ].filter(Boolean).join('\n')}`);
  rmSync('local', { recursive: true, force: true });
  rmSync('.env', { force: true });
  console.log('\nDone. You can delete this folder now.');
}

try {
  await (process.argv[2] === 'uninstall' ? uninstall : main)();
} catch (error) {
  console.error(`\n✗ ${error.message}\nFix this and run "${COMMAND}" again. It continues where it stopped.`);
  process.exitCode = 1;
}
