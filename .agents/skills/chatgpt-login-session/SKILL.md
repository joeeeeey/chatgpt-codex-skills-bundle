---
name: chatgpt-login-session
description: Log into ChatGPT web (not Sora) for a specific account, complete OpenAI auth and OTP if needed, and persist session.json plus storage_state.json under that account directory for later automation. Use when ChatGPT Pro delegation needs a fresh session, when asked to log in a ChatGPT account, or when saving api/auth/session locally after browser login.
---

# ChatGPT Login Session

Use `src/chatgpt-login-session.ts`.

## Goal

Produce a usable account directory containing:

- `storage_state.json`
- `session.json`

for a specific ChatGPT account.

## Default workflow

1. Resolve credentials for one account.
2. Log into **ChatGPT** web (not Sora).
3. Complete OTP if required.
4. Save:
   - `data/accounts/<account>/storage_state.json`
   - `data/accounts/<account>/session.json`
5. Return the saved paths, email, plan, and debug dir.

## Command

```bash
npm run chatgpt-login:session -- \
  --account data/accounts/account-xxx@mail.com \
  --otp-provider mail.com \
  --secrets-file /path/to/temp.env \
  --channel chrome \
  --verbose 1
```

## Credentials

Compatible with the existing repo manifest and OTP flow:

- `SORA_EMAIL`
- `MAIL_COM_PASSWORD`
- optional `OPENAI_PASSWORD`

If the repo uses encrypted credentials in `secrets/sora/accounts.yaml`, a practical pattern is:

```bash
TMPFILE="$(./scripts/sora-accounts.sh export user@mail.com)"
npm run chatgpt-login:session -- \
  --account data/accounts/account-user@mail.com \
  --otp-provider mail.com \
  --secrets-file "$TMPFILE" \
  --channel chrome \
  --verbose 1
rm -f "$TMPFILE"
```

## Notes

- This skill must target `chatgpt.com`, not `sora.chatgpt.com`.
- Prefer visible Chrome for login stability.
- `chatgpt-auth:session` can still be used separately, but this skill should already persist `session.json` after a successful login.
- If session extraction cannot produce `sessionToken + user + account`, treat it as failure.

## Handoff to Pro skill

After this skill succeeds, the resulting account dir can be used directly by:

```bash
npm run chatgpt-pro:submit -- --account account-xxx@mail.com --prompt-file /path/to/prompt.md --json
```
