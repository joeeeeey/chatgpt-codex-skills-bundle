# ChatGPT Codex Skills Bundle

A publishable bundle of two Codex-style skills plus a minimal TypeScript reference implementation:

1. `chatgpt-login-session`
   - Log into **ChatGPT web**
   - Complete OpenAI auth + OTP
   - Persist `storage_state.json` and `session.json` per account

2. `chatgpt-pro-async-delegate`
   - Submit deep-analysis work to the logged-in **ChatGPT Pro** web UI
   - Track task state asynchronously under `/tmp/codex-chatgpt-pro-tasks`
   - Reopen the conversation later and recover `response.md`

---

## Why this exists

This bundle is for agentic workflows where Codex (or a similar AI agent) should:

- prepare a prompt and supporting context locally
- hand the task off to ChatGPT Pro in the browser
- return immediately instead of blocking for long reasoning jobs
- later check the task and pull the answer back as Markdown

---

## Included skills

```text
skills/chatgpt-login-session/
skills/chatgpt-pro-async-delegate/
```

Both skills include `SKILL.md` and `agents/openai.yaml` metadata.

---

## Reference implementation

This repo also includes a minimal runnable implementation:

```text
skills/chatgpt-login-session/
skills/chatgpt-pro-async-delegate/
```

---

## Quickstart

### Install

```bash
npm install
npx playwright install chromium
```

If you want to use real Chrome instead of bundled Chromium, make sure Chrome is installed and pass `--channel chrome`.

---

## Skill 1: chatgpt-login-session

### What it does

Logs into **ChatGPT** and saves:

```text
data/accounts/account-your-email@example.com/storage_state.json
data/accounts/account-your-email@example.com/session.json
```

### Example

```bash
npm run chatgpt-login:session -- \
  --account data/accounts/account-your-email@example.com \
  --otp-provider mail.com \
  --secrets-file /path/to/temp.env \
  --channel chrome \
  --verbose 1 \
  --hold-ms 60000
```

### Credentials

The login flow expects credentials such as:

- `CHATGPT_EMAIL`
- `MAIL_COM_PASSWORD (if using mail.com)`
- optional `OPENAI_PASSWORD`

You can provide them via:

- `--secrets-file`
- `.env` inside the account directory
- process environment variables

### Notes

- This targets `chatgpt.com`, **not** `chatgpt.com`
- It can reuse the existing mail OTP provider workflow
- Browser stays open with `--hold-ms` for E2E observation

---

## Skill 2: chatgpt-pro-async-delegate

### What it does

Submits a deep-analysis task to ChatGPT Pro and stores local task state:

```text
/tmp/codex-chatgpt-pro-tasks/<conversation_uuid>/
  metadata.json
  prompt.md
  response.md
  events.log
  screenshots/
```

### Submit

```bash
npm run chatgpt-pro:submit -- \
  --account account-your-email@example.com \
  --prompt-file /path/to/prompt.md \
  --attach /path/to/context-1.md \
  --attach /path/to/context-2.zip \
  --attach /path/to/screenshot.png \
  --attach /path/to/data-sample.json \
  --attach /path/to/architecture.md \
  --effort extended \
  --json
```

### Check

```bash
npm run chatgpt-pro:check -- --task latest --json
```

Or poll until completed:

```bash
npm run chatgpt-pro:check -- \
  --task latest \
  --wait 1 \
  --timeout-ms 180000 \
  --poll-interval-ms 5000 \
  --json
```

### Context recommendation

For serious research tasks, attach as much useful context as possible.

Recommended minimum for deep research:

- at least **5 files**
- mix of docs, code, screenshots, and sample data

---

## End-to-end workflow

```mermaid
sequenceDiagram
  participant U as User / Codex
  participant L as chatgpt-login-session
  participant C as ChatGPT Web
  participant S as session.json
  participant P as chatgpt-pro-async-delegate
  participant T as /tmp task store

  U->>L: login account
  L->>C: open ChatGPT, auth, OTP, verify
  L->>S: save session.json

  U->>P: submit deep-analysis prompt
  P->>S: read session.json
  P->>C: switch Pro, set effort, attach files, submit
  P->>T: save metadata.json + screenshots

  U->>P: check task later
  P->>C: reopen /c/<uuid>
  P->>T: save response.md
```

---

## Architecture notes

- waits for Playwright page loading to settle before clicking important buttons
- uses explicit composer / model / Pro / effort verification rather than blind clicks
- prefers clipboard-based response recovery and falls back to DOM Markdown extraction
- treats incomplete session extraction as a hard failure

---

## Docs

See:

- `docs/chatgpt-login-session-README.md`
- `docs/chatgpt-pro-async-delegate-README.md`

---

## Security

Do **not** commit real account credentials, session tokens, or runtime data.

- never commit `data/accounts/**/session.json`
- never commit decrypted `.env` / secrets files
- never publish live tokens in screenshots or logs

---

## License

This project is licensed under MITNC-1.0 (MIT + NO CLAUDE). See [LICENSE](LICENSE).
