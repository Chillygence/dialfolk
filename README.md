# Dialfolk

Your own AI phone assistant, built from Claude, ElevenLabs and Twilio.

- **It answers your number.** It greets your contacts by name and takes messages. If a message is urgent, you also get an SMS.
- **It works for you.** With your PIN, you can ask what is in your calendar, add to it, have it call someone from your contacts, or be called back at a time you choose.
- **It places calls.** Ask Claude: "Call the pizza place on Main Street and order a large Margherita, at most $20." You see the number and the plan first, and it dials only after your yes.
- **It reports.** After every incoming call you get an email with a summary, the transcript and the recording. A Claude session then does what you asked for, and a second email tells you the result.
- **It speaks about 90 languages** and switches to the caller's.

> [!WARNING]
> This is a toy for developers. It comes with no warranty and no data security promise, and you use it at your own risk. Real people get called and real money gets spent. If you need something serious, write to [aaron@chillygence.ro](mailto:aaron@chillygence.ro). If you need an AI receptionist for a company, look at [Katti](https://katti.ai).

## What you need

| Account | What for | Cost |
| --- | --- | --- |
| [Claude](https://claude.ai), paid plan | Placing calls from a chat, follow-up work after calls | Your plan's usage |
| [ElevenLabs](https://elevenlabs.io), paid plan | The voice and the conversation, with Claude as the model. Free accounts [cannot use library voices](https://elevenlabs.io/docs/eleven-creative/voices/voice-library) through the API, and the default voice is one | Your plan, credits per minute |
| [Twilio](https://www.twilio.com) with a voice number | The phone line | Number and minutes |
| [Cloudflare](https://dash.cloudflare.com/sign-up) | The small always-on part | Free plan is enough |
| [Resend](https://resend.com) | The emails | Free plan is enough |

Sign up at Resend **with the address that should get the emails**. Without your own domain, Resend only delivers to that address.

You also need [Node.js](https://nodejs.org) 22.12 or newer.

## Setup

```sh
npx dialfolk
```

This creates the folder `dialfolk` and starts the setup in it. The setup asks for your keys, your number, a PIN, your name, language and greeting. It checks each answer and does the rest itself. If something goes wrong, run `npm run setup` in that folder: it continues where it stopped.

The folder holds all the code. To change something, edit it there and run `npm run setup` again.

These parts are optional. Press Enter to skip one, and run the setup again when you want it:

| Optional part | What it adds |
| --- | --- |
| Your own mobile number | The assistant can call you back, and knows your name when you call |
| A Twilio number that can send SMS | An SMS when a caller leaves an urgent message |
| A read-only script in your Google account | Calendar questions during a call, calling people by name, greeting contacts by name |
| Two Claude sessions | Follow-up work after a call, such as calendar entries |

Some steps have no API, so the setup walks you through them:

1. **The Google script**, created at [script.new](https://script.new). The setup writes the two files to paste into `local/google/`. Use the Google account that has your calendar. If your contacts are in another account, the setup asks for a second script there.

2. **Two Claude routines** for the follow-up work, created at [claude.ai/code/routines](https://claude.ai/code/routines). The setup writes their instructions to `local/routines/`:

   | Routine | Instructions | Connectors |
   | --- | --- | --- |
   | Your own calls | `owner.md` | Google Calendar only |
   | Other callers | `guest.md` | None. Strangers decide what this one reads |

   The routine for your own calls sends its result to your worker. For that, add the worker's address, which the setup shows, to the allowed domains of the routine's cloud environment.

3. **The calling skill**: connect ElevenLabs in your [Claude connectors](https://claude.ai/customize/connectors) and upload `local/phone-call.zip` as a skill. The setup creates that file from `skill/SKILL.md` with your number and agent filled in. For Claude Code, copy the folder `local/phone-call` to `~/.claude/skills/` instead.

## Using it

**Call your number.** Without the PIN, the assistant only takes a message. Say your PIN to unlock the rest:

- "What do I have tomorrow? Am I free on Friday at ten?"
- "Put the dentist in my calendar, next Friday at ten."
- "Call Anna and tell her I will be late."
- "Call me tomorrow at eight and read me my plans for the day."
- "Find three quiet restaurants near the station and put them in the summary."
- "Call +1 415 555 0100 and ask if they are open on Sunday."

Calendar entries and research are done right after you hang up. Entries are added and changed, never deleted. The result of a call you ordered by phone arrives by email. Planned calls happen once; repeating ones are not supported.

**Ask Claude**, in any chat with the skill and the ElevenLabs connector turned on:

- "Call this restaurant and book a table for four on Friday at 7."
- "Ask these five garages what a tyre change costs and compare them."

Claude waits for the call to end and shows you the outcome, the transcript and the recording. Price questions run in parallel, up to three at once. Orders and bookings go one after the other and stop at the first success.

**If nobody answers,** or voicemail does, the assistant sends you an email and tries once more after an hour, between 8:00 and 21:00. If the person calls back within a week, the assistant knows what it was about, takes care of it and drops the second try. Say "do not try again" if you do not want that.

## Limits

| For incoming calls | |
| --- | --- |
| Per caller | 5 calls per hour |
| All callers together | 20 calls and about 30 minutes in 24 hours |
| Per call | 5 minutes |

Calls over a limit get a busy signal and cost nothing. The limits also apply to you. To change them, edit `src/limits.js` and run the setup again. The second try for unanswered calls is set in the same file. Outgoing calls have no such limits, so set a spending limit at ElevenLabs and Twilio.

## How it works

```
caller ──> Twilio ──> Worker: signature and limits OK? ──> ElevenLabs agent (Claude)
                                                                  │ call ends
email  <── Resend <── Worker <── signed webhook <─────────────────┘
                         │
                         └──> Claude session: calendar, research, summary
```

- `src/worker.js` runs on Cloudflare: it answers Twilio, reports by email and plays recordings.
- `src/tools.js` is what the assistant can do during a call. `src/store.js` keeps the planned calls and a copy of your contacts.
- `google/Code.gs` reads your calendar and contacts. It has no permission to change them.
- `src/agents.js` defines the two agents: one answers calls, one places them.
- `src/provision.js` and `setup.js` put everything in place.
- `skill/SKILL.md` teaches Claude how to place calls with your agent.

ElevenLabs compares the PIN on its server. The tools for calls, calendar and contacts exist only behind that check, and the model never sees the right PIN.

## Privacy and security

- **Recording:** every call is recorded, and the assistant says so at the start. Whether that is enough depends on the law where you and the other person are. Find out before you use it.
- **Who has the data:** recordings and transcripts stay at ElevenLabs for 30 days. The transcript also goes to Claude and to your inbox. Twilio keeps its own call log.
- **Your contacts:** names and phone numbers are copied to your own Cloudflare account and refreshed with every call. The calendar is read only when needed. A caller whose number is in your contacts hears their name, and someone you could not reach hears what the call was about. Phone numbers can be faked, so do not put secrets into a task.
- **Recording links** in the emails work without a login for 30 days. Do not forward them. If you said your PIN in a call, **it can be heard in the recording**. It is removed from the emailed transcript, but not from the one at ElevenLabs.
- **Your keys** are in `.env` on your computer, which Git ignores, and as secrets at Cloudflare and ElevenLabs. Never commit `.env`.
- **No tracking:** the kit sends its authors nothing.
- **Do not use it** for advertising calls, emergencies, or anything where a mistake would hurt someone.

## Changing and removing

To change an answer, such as the PIN or the greeting, delete its line from `.env` and run `npm run setup` again. These optional lines are never asked for:

- `VOICE_ID`: the ID of another voice from the [ElevenLabs voice library](https://elevenlabs.io/app/voice-library)
- `EMAIL_FROM`: a sender on your own domain, once it is verified at Resend
- `URGENT_WORD`: what an urgent SMS and email start with, `URGENT` by default

## Uninstall

In the folder `dialfolk`:

```sh
npm run uninstall
```

It lists what it will delete and starts only after you type `uninstall`. It disconnects your number and deletes the assistants, all recordings and transcripts, the worker and your saved keys. Your Twilio number, your emails and your calendar entries stay. At the end it shows the few things you have to delete yourself, such as the two Claude routines and the Google script.

## If something does not work

| Problem | Look here |
| --- | --- |
| You hear a busy signal | You may be over a limit. Otherwise run `npm run logs` and call again |
| No email | Check the spam folder, then the log at Resend |
| The email says that no Claude session was opened | The routine's token is missing or no longer valid. Delete the `OWNER_SESSION_` or `GUEST_SESSION_` lines from `.env` and run the setup again |
| No second email | Open the session link in the first one. The worker's address must be in the allowed domains of the routine's cloud environment |
| The assistant cannot read the calendar | Run the setup again: it tests the Google script and shows the problem |
| Nothing appears in the calendar | Open the session link in the email. The routine needs the Google Calendar connector |

Routines that start through an API are a preview feature at Anthropic and may change.

## Development

`npm test` runs the tests. They need no accounts and place no calls.

Made by [Chillygence](https://github.com/Chillygence), MIT license. Not affiliated with Anthropic, ElevenLabs, Twilio, Cloudflare or Resend.
