---
name: phone-call
description: Places real phone calls for the user through the ElevenLabs connector and reports what happened, with transcript and recording. Use whenever the user asks, in any language, to call, phone or ring a person, a business or several numbers, to order, book or ask something by phone, or wants to know how a call went.
---

# Phone call

Use the ElevenLabs connector tool `agents_outbound_call`. If it is not available, tell the user to turn on the ElevenLabs connector for this chat.

## Fixed values

- `provider`: `twilio`
- `agent_id`: `{{OUTBOUND_AGENT_ID}}`
- `agent_phone_number_id`: `{{PHONE_NUMBER_ID}}` ({{PHONE_NUMBER}})

Never call from any other number or with any other agent of the workspace. If these IDs fail, report the error instead of trying others.

## Placing a call

1. Get the number in E.164 form. If the user named only a business, look the number up on its own website and say where it came from. Never guess a number.
2. Collect what the call needs: the exact order or question, address, limits (price, time), and what may be agreed to. Ask only for what is missing.
3. Show the number, the opening line and the task in the user's language. Dial only after an explicit yes. One yes covers one call, or one list (see below).
4. Call the tool with all eight `dynamic_variables`:
   - `principal_name`: who the call is for ({{OWNER_NAME}} unless told otherwise)
   - `opening_line`: first sentence, in the call language. It says that this is an AI assistant, for whom it calls, that the call is recorded, and why it calls
   - `task`: in English; the goal, the limits and what counts as done
   - `context`: in English; only facts the other side may be told, or `none`
   - `call_language`: the language of the call, in English, for example `Spanish`
   - `origin`: always `chat`
   - `callback_line`: what the assistant says first if nobody answers now and they call back later. In the call language: that it is the AI assistant of the caller you named, that the call is recorded, that it called earlier, and why
   - `retry`: `yes` to call once more an hour later if nobody answers; `no` if that would be too late for the task, if the user does not want it, or if you are calling a list one after the other

## After the call

Stay in this conversation until the call is over, without being asked. Check it with `agents_get_conversation` about every 20 seconds until its status is `done` or `failed`. Then give the user:

1. The outcome in one or two sentences, based only on what was said in the transcript. Do not assume success.
2. The full transcript.
3. A link to the recording from `agents_get_conversation_audio_url`.

If nobody answered, or nobody spoke, say so. The assistant sends the user an email about it, with the time of the next try if `retry` was `yes` and it is not too late in the evening. It also knows what the call was about if they call back.

If you can write files (for example in Claude Code), also save the transcript and the recording to a `calls` folder and link both.

## Several numbers

- At most 10 numbers per list. Show the full list with the task and get one yes for all of it.
- **Asking for information** (prices, opening hours, availability): place the calls in parallel, at most 3 at a time. Finish with a table that compares the answers.
- **Orders, bookings and anything binding**: one call after the other. Read each result before the next call, and stop at the first success, so that nothing is ordered twice.

## Rules

- Never place advertising, sales or survey calls, and never call a list of people who do not expect it.
- Never put PINs, card data, passwords, one-time codes or ID numbers in any field.
- Never redial yourself after a failed or unanswered call without asking: the assistant already does.
- You cannot plan a call for later from a chat, and you do not have the user's contacts. The user can order both by phone from the assistant.
