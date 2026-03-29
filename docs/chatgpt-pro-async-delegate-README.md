# ChatGPT Pro Async Delegate

把“需要深度分析的任务”委托给当前已登录的 ChatGPT Pro 网页端执行，并通过本地任务状态文件实现异步跟踪与结果回收。

---

## 1. 目标

这套流程解决的问题是：

1. 先在本地准备 prompt / 文档 / 分析问题；
2. 由 Codex / Playwright 自动打开已登录的 ChatGPT Pro 网页；
3. 自动切换到 Pro 模式并设置思考强度；
4. 提交任务后立即返回，不阻塞等待长时间推理；
5. 之后再异步检查任务是否完成；
6. 若已完成，则将最终回答完整保存为本地 `response.md`，供 Codex 继续处理。

---

## 2. E2E 全流程

完整链路分为 4 段：

1. **登录 ChatGPT / ChatGPT**
2. **持久化 auth session**
3. **提交 ChatGPT Pro 分析任务**
4. **异步检查并回收结果**

推荐把前两步独立封装为 skill：

- `skills/chatgpt-login-session/`

### 2.1 登录

已有登录脚本：

```bash
npm run chatgpt-login:session -- \
  --account data/accounts/account-your-email@example.com \
  --otp-provider mail.com \
  --secrets-file /path/to/temp.env \
  --channel chrome \
  --verbose 1
```

这一步会直接完成：

- ChatGPT 登录
- OTP 验证
- `storage_state.json` 保存
- `session.json` 保存

### 2.2 持久化 auth session

如果你只是想从一个**已经登录好的 profile** 重新提取 ChatGPT 的 `/api/auth/session`，也可以单独运行：

```bash
npm run chatgpt-auth:session -- \
  --account data/accounts/account-your-email@example.com
```

默认保存到：

```text
data/accounts/account-your-email@example.com/session.json
```

也可以显式指定输出：

```bash
npm run chatgpt-auth:session -- \
  --account data/accounts/account-your-email@example.com \
  --out data/accounts/account-your-email@example.com/session.json
```

### 2.2.1 重要注意点

- `chatgpt-auth:session` 依赖的是 **已登录的持久化浏览器 profile**，不是单独一个旧的 `session.json`。
- 如果对应账号目录下的浏览器 profile 当前并没有真实登录态，它会**显式失败**，而不是写出一个假的半成品文件。
- 失败时优先检查：
  1. 该账号是否刚通过 `chatgpt-login:auto` 成功登录；
  2. 是否确实使用了同一个 `--account` 目录；
  3. 当前 profile 是否可打开到已登录的 ChatGPT 页面。

### 2.3 提交 Pro 分析任务

```bash
npm run chatgpt-pro:submit -- \
  --account account-your-email@example.com \
  --prompt-file /path/to/prompt.md \
  --attach /path/to/context-1.md \
  --attach /path/to/context-2.zip \
  --attach /path/to/screenshot.png \
  --source codex \
  --json
```

### 2.3.1 深度分析任务的上下文要求

对于真正的 deep research / 深度分析任务，建议：

- 尽可能上传上下文文件
- 复杂任务建议 **至少 5 个附件**
- 优先提供：
  1. PRD / 需求文档
  2. 相关源码或打包代码目录
  3. 截图
  4. 数据样例 / API 响应
  5. 架构说明 / 补充 notes

这一步不是可有可无；ChatGPT Pro 在有丰富上下文时，分析质量会明显更高。

或者直接传 `session.json`：

```bash
npm run chatgpt-pro:submit -- \
  --session data/accounts/account-your-email@example.com/session.json \
  --prompt-file /path/to/prompt.md \
  --json
```

### 2.4 检查任务并回收结果

```bash
npm run chatgpt-pro:check -- --task latest --json
```

或阻塞等待直到完成：

```bash
npm run chatgpt-pro:check -- \
  --task latest \
  --wait 1 \
  --timeout-ms 180000 \
  --poll-interval-ms 5000 \
  --json
```

---

## 3. 账号指定规则

ChatGPT Pro 委托任务支持两种指定方式：

### 方式 A：`--account`

推荐。

```bash
--account account-your-email@example.com
```

它会自动解析为：

```text
data/accounts/account-your-email@example.com/session.json
```

也支持直接给账号目录：

```bash
--account data/accounts/account-your-email@example.com
```

### 方式 B：`--session`

直接指定 session 文件：

```bash
--session data/accounts/account-your-email@example.com/session.json
```

### 优先级

1. `--session`
2. `--account`
3. 若都没给，则回退到默认/最近可用的 `session.json`

### 检查阶段的默认行为

如果 `check` 时未显式给 `--account` / `--session`，会优先使用该任务 `metadata.json` 中记录的 `session_path`。

---

## 4. 本地状态目录

默认根目录：

```text
/tmp/codex-chatgpt-pro-tasks/
```

每个任务一个目录：

```text
/tmp/codex-chatgpt-pro-tasks/<conversation_uuid>/
```

任务目录示例：

```text
metadata.json
prompt.md
response.md
events.log
ui_debug.json
screenshots/
  submit-01-home-ready.png
  submit-03-pro-selected.png
  submit-05-effort-verified-standard.png
  submit-07-submitted.png
  check-01-opened.png
  check-02-completed.png
```

---

## 5. 架构图

### 5.1 组件架构

```mermaid
flowchart LR
  U[User / Codex] --> C[chatgpt-pro-task.ts CLI]
  C --> E[effort inference]
  C --> S[task store<br/>/tmp/codex-chatgpt-pro-tasks]
  C --> P[Playwright automation]
  P --> A[ChatGPT Pro Web App]
  A --> P
  P --> S
  S --> R[response.md / metadata.json / screenshots]
  R --> U
```

### 5.2 登录与 session 持久化

```mermaid
sequenceDiagram
  participant U as User
  participant L as login:auto
  participant M as Mail OTP provider
  participant O as OpenAI / ChatGPT Auth
  participant D as data/accounts/<account>

  U->>L: run login:auto --account ...
  L->>M: fetch OTP / preflight login
  L->>O: complete login flow
  L->>D: save browser profile / storage state
  U->>O: run extract-auth-session.ts
  O-->>U: /api/auth/session JSON
  U->>D: save session.json
```

### 5.3 提交与异步检查

```mermaid
sequenceDiagram
  participant U as User / Codex
  participant T as chatgpt-pro-task submit/check
  participant S as /tmp task store
  participant W as ChatGPT Pro Web

  U->>T: submit prompt
  T->>S: create metadata.json + prompt.md
  T->>W: open home -> switch Pro -> set effort -> submit
  W-->>T: /c/<uuid>
  T->>S: update submitted/thinking + screenshots
  T-->>U: return immediately with task dir + url

  U->>T: check task
  T->>S: load metadata
  T->>W: reopen conversation URL
  alt still thinking
    W-->>T: generating
    T->>S: update thinking + screenshot
    T-->>U: still in progress
  else completed
    W-->>T: final response
    T->>W: copy response / fallback extraction
    T->>S: save response.md + completed
    T-->>U: result file path
  end
```

---

## 6. 当前 MVP 的已验证能力

已真实跑通：

- 打开已登录 ChatGPT 网页
- 切换到 Pro 模式
- 设置 `standard` effort（网页显示为 `标准`）
- 提交 prompt
- 捕获 `/c/<uuid>` 会话 URL
- 创建 `/tmp/codex-chatgpt-pro-tasks/<uuid>/`
- 轮询检查状态
- 通过网页复制结果并保存 `response.md`
- 保存截图用于验证
- `--attach` 文件上下文上传能力已接入 CLI

### 6.1 页面稳定性策略

自动化在点击关键按钮前会优先等待：

- Playwright 页面加载稳定
- `networkidle`
- ChatGPT composer 可交互
- loading / progress 指示器消失

这样能减少：

- 模型菜单还没 hydrate 就点击
- Pro / effort 菜单未 ready
- 文件上传未完成就提交

补充验证：

- `--account account-your-email@example.com` 的 submit/check 流程已实际跑通
- `chatgpt-auth:session` 在 profile 不完整时会显式失败，避免假成功

---

## 7. 与 skill 的协作方式

推荐把下面两个能力组合使用：

1. **登录 / 保存 session 的 skill 或脚本**
   - `npm run chatgpt-login:session -- ...`
   - `npm run chatgpt-auth:session -- --account ...`

2. **ChatGPT Pro 异步委托 skill**
   - `npm run chatgpt-pro:submit -- ...`
   - `npm run chatgpt-pro:check -- ...`

这样可以形成完整闭环：

```text
登录 -> session.json 持久化 -> Codex/Playwright 唤起 ChatGPT Pro -> 提交任务 -> 异步检查 -> 回收 response.md
```

---

## 8. 后续增强项

建议后续继续补：

1. `extended` effort 的真实 E2E 截图验证
2. 更稳定的“仍在思考中”检测
3. 多账号轮换与账号池策略
4. 专门的 repo-level README / demo prompt / sample task fixtures
5. 导出更适合发布的 package / skill 模板
6. 更稳的 DOM fallback Markdown 序列化
7. 完整登录 E2E（含 mail login + auth session 保存）的自动回归脚本
