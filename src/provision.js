// Creates, updates and deletes everything the kit needs at ElevenLabs. Running the setup again updates the same agents and tools.
import { inboundAgent, outboundAgent, recentCallsTool, startCallTool, workerTools } from './agents.js';

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function elevenLabs(apiKey) {
  return async (method, path, body) => {
    const response = await fetch(`https://api.elevenlabs.io/v1/${path}`, {
      method,
      headers: { 'xi-api-key': apiKey, ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new ApiError(`ElevenLabs ${method} ${path}: ${response.status} ${text.slice(0, 400)}`, response.status);
    return text ? JSON.parse(text) : {};
  };
}

/** The setup gives this label to a number it adds to ElevenLabs, and the uninstaller only deletes a number that has it. */
const NUMBER_LABEL = 'Dialfolk';

/** Updates the resource saved under `key`, or creates it if there is none (any more). */
async function upsert(api, settings, save, key, { path, create = path, id, body }) {
  if (settings[key]) {
    try {
      await api('PATCH', `${path}/${settings[key]}`, body);
      return settings[key];
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  save({ [key]: (await api('POST', create, body))[id] });
  return settings[key];
}

/** `settings` is updated through `save`, so an interrupted setup continues where it stopped. */
export async function provisionAgents(api, settings, save) {
  for (const [key, secret] of [
    ['ELEVENLABS_SECRET_ID', { name: 'dialfolk_api_key', value: settings.ELEVENLABS_API_KEY }],
    ['TOOLS_SECRET_ID', { name: 'dialfolk_tools', value: settings.TOOLS_SECRET }],
  ]) {
    if (settings[key]) await api('PATCH', `convai/secrets/${settings[key]}`, { type: 'update', ...secret });
    else save({ [key]: (await api('POST', 'convai/secrets', { type: 'new', ...secret })).secret_id });
  }

  const agents = { path: 'convai/agents', create: 'convai/agents/create', id: 'agent_id' };
  const tools = { path: 'convai/tools', id: 'id' };
  const outboundAgentId = await upsert(api, settings, save, 'OUTBOUND_AGENT_ID', { ...agents, body: outboundAgent(settings) });
  const ids = { secretId: settings.ELEVENLABS_SECRET_ID, outboundAgentId, phoneNumberId: settings.PHONE_NUMBER_ID, ownerName: settings.OWNER_NAME };
  const toolIds = [
    await upsert(api, settings, save, 'START_CALL_TOOL_ID', { ...tools, body: startCallTool(ids) }),
    await upsert(api, settings, save, 'RECENT_CALLS_TOOL_ID', { ...tools, body: recentCallsTool(ids) }),
  ];
  const onWorker = workerTools({ workerUrl: settings.WORKER_URL, toolsSecretId: settings.TOOLS_SECRET_ID, ownerName: settings.OWNER_NAME });
  for (const [key, body] of Object.entries(onWorker)) toolIds.push(await upsert(api, settings, save, key, { ...tools, body }));
  await upsert(api, settings, save, 'INBOUND_AGENT_ID', { ...agents, body: inboundAgent(settings, toolIds) });
}

/** ElevenLabs places outbound calls itself, so it has to know the number and the Twilio login. */
export async function importPhoneNumber(api, settings, save) {
  const existing = (await api('GET', 'convai/phone-numbers')).find((number) => number.phone_number === settings.PHONE_NUMBER);
  save({
    PHONE_NUMBER_ID: existing?.phone_number_id ?? (await api('POST', 'convai/phone-numbers', {
      provider: 'twilio',
      phone_number: settings.PHONE_NUMBER,
      label: NUMBER_LABEL,
      sid: settings.TWILIO_ACCOUNT_SID,
      token: settings.TWILIO_AUTH_TOKEN,
    })).phone_number_id,
  });
}

/** Makes ElevenLabs tell the worker when a call of these two agents is over. Other agents are not affected. */
export async function connectWebhook(api, settings, save) {
  if (settings.WEBHOOK_URL !== `${settings.WORKER_URL}/post-call`) {
    const url = `${settings.WORKER_URL}/post-call`;
    const webhook = await api('POST', 'workspace/webhooks', { settings: { auth_type: 'hmac', name: 'Dialfolk', webhook_url: url } });
    save({ WEBHOOK_URL: url, WEBHOOK_ID: webhook.webhook_id, ELEVENLABS_WEBHOOK_SECRET: webhook.webhook_secret });
  }
  const webhooks = { post_call_webhook_id: settings.WEBHOOK_ID, events: ['transcript', 'call_initiation_failure'], exclude_transcript: true };
  for (const id of [settings.INBOUND_AGENT_ID, settings.OUTBOUND_AGENT_ID]) {
    await api('PATCH', `convai/agents/${id}`, { platform_settings: { workspace_overrides: { webhooks } } });
  }
}

/** Deletes everything above, with all recordings. `forget` drops a key from the settings, so a second run continues where this one stopped. */
export async function removeAgents(api, settings, forget) {
  const gone = (error) => { if (error.status !== 404) throw error; };
  const remove = async (path, key) => {
    if (!settings[key]) return;
    await api('DELETE', `${path}/${settings[key]}`).catch(gone);
    forget(key);
  };
  for (const key of ['INBOUND_AGENT_ID', 'OUTBOUND_AGENT_ID'].filter((name) => settings[name])) {
    const calls = [];
    let cursor = '';
    do {
      const page = await api('GET', `convai/conversations?page_size=100&agent_id=${settings[key]}${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
      calls.push(...page.conversations);
      cursor = page.has_more ? page.next_cursor : '';
    } while (cursor);
    for (const call of calls) await api('DELETE', `convai/conversations/${call.conversation_id}`).catch(gone);
    await remove('convai/agents', key);
  }
  // In this order, because ElevenLabs does not delete what is still in use.
  for (const key of Object.keys(settings).filter((name) => name.endsWith('_TOOL_ID'))) await remove('convai/tools', key);
  await remove('workspace/webhooks', 'WEBHOOK_ID');
  forget('WEBHOOK_URL');
  for (const key of ['ELEVENLABS_SECRET_ID', 'TOOLS_SECRET_ID']) await remove('convai/secrets', key);
  if (settings.PHONE_NUMBER_ID) {
    const number = await api('GET', `convai/phone-numbers/${settings.PHONE_NUMBER_ID}`).catch(gone);
    if (number?.label === NUMBER_LABEL) await remove('convai/phone-numbers', 'PHONE_NUMBER_ID');
  }
}
