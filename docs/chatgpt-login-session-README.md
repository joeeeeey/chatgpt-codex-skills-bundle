# ChatGPT Login Session

这个能力只做一件事：

> 登录 ChatGPT 网页端（不是 ChatGPT），并把该账号的 `session.json` / `storage_state.json` 落到本地账号目录。

## 命令

```bash
npm run chatgpt-login:session -- \
  --account data/accounts/account-your-email@example.com \
  --otp-provider mail.com \
  --secrets-file /path/to/temp.env \
  --channel chrome \
  --verbose 1
```

## 输出

成功后会保存：

```text
data/accounts/account-your-email@example.com/storage_state.json
data/accounts/account-your-email@example.com/session.json
```

并输出 JSON，包括：

- `account_dir`
- `session_path`
- `storage_state_path`
- `chat_url`
- `email`
- `plan`
- `debug_dir`

## 凭证来源

兼容当前仓库已有方式：

- `.env`
- `--secrets-file`
- `secrets/chatgpt/accounts.yaml` + `./scripts/chatgpt-accounts.sh export <email>`

## 与 ChatGPT Pro Delegate 的关系

推荐闭环：

```text
chatgpt-login-session
  -> data/accounts/<account>/session.json
  -> chatgpt-pro-async-delegate submit/check
```
