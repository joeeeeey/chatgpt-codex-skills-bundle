import fs from 'node:fs';
import path from 'node:path';

import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright';

import { waitForChatgptUiSettled } from '../chatgpt/auth-session';
import { appendEvent, recordError, recordScreenshot, renameTaskDir, saveDebugJson, saveResponse, updateStatus } from './store';
import type { CheckTaskResult, ProTaskEffort, ProTaskMetadata, ProTaskResolved, ProTaskStatus, SubmitTaskResult } from './types';

const DEFAULT_SESSION = 'data/accounts/account-your-email@example.com/session.json';
const DEFAULT_ACCOUNTS_ROOT = 'data/accounts';
const CHATGPT_HOME_URL = 'https://chatgpt.com/';
const DEFAULT_READY_TIMEOUT_MS = 60_000;

type LaunchOptions = {
  sessionPath: string;
  headless: boolean;
  channel?: string;
  executablePath?: string;
  holdMs?: number;
};

type SubmitOptions = LaunchOptions & {
  attachFiles?: string[];
  readyTimeoutMs?: number;
};

type CheckOptions = LaunchOptions & {
  taskRef?: string;
};

export function resolveSessionPath(explicitPath?: string): string {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Session file not found: ${resolved}`);
    }
    return resolved;
  }

  if (DEFAULT_SESSION) {
    const defaultResolved = path.resolve(DEFAULT_SESSION);
    if (fs.existsSync(defaultResolved)) return defaultResolved;
  }

  const accountsRoot = path.resolve('data/accounts');
  if (!fs.existsSync(accountsRoot)) {
    throw new Error(`No session.json found under ${accountsRoot}`);
  }

  const candidates = fs
    .readdirSync(accountsRoot)
    .map((entry) => path.join(accountsRoot, entry, 'session.json'))
    .filter((p) => fs.existsSync(p))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);

  if (candidates.length === 0) {
    throw new Error(`No session.json found under ${accountsRoot}`);
  }

  return candidates[0];
}

export function resolveAccountDir(account?: string): string | undefined {
  if (!account) return undefined;

  const explicit = path.resolve(account);
  if (fs.existsSync(explicit) && fs.statSync(explicit).isDirectory()) {
    return explicit;
  }

  const underAccounts = path.resolve(DEFAULT_ACCOUNTS_ROOT, account);
  if (fs.existsSync(underAccounts) && fs.statSync(underAccounts).isDirectory()) {
    return underAccounts;
  }

  throw new Error(`Account directory not found: ${account}`);
}

export function resolveSessionInput(opts: { sessionPath?: string; account?: string }): {
  sessionPath: string;
  accountDir?: string;
} {
  if (opts.sessionPath) {
    const resolved = resolveSessionPath(opts.sessionPath);
    const parentDir = path.dirname(resolved);
    return {
      sessionPath: resolved,
      accountDir: fs.existsSync(parentDir) ? parentDir : undefined,
    };
  }

  if (opts.account) {
    const accountDir = resolveAccountDir(opts.account);
    const sessionPath = path.join(accountDir!, 'session.json');
    if (!fs.existsSync(sessionPath)) {
      throw new Error(`session.json not found for account: ${accountDir}`);
    }
    return {
      sessionPath,
      accountDir,
    };
  }

  const sessionPath = resolveSessionPath(undefined);
  return {
    sessionPath,
    accountDir: path.dirname(sessionPath),
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseConversationUuid(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const match = parsed.pathname.match(/^\/c\/([^/?#]+)/);
    return match?.[1];
  } catch {
    return undefined;
  }
}

function loadSession(sessionPath: string): any {
  const session = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
  if (!session?.sessionToken) {
    throw new Error(`Session file is missing sessionToken: ${sessionPath}`);
  }
  if (session?.expires && Date.now() > new Date(session.expires).getTime()) {
    throw new Error(`Session expired at ${session.expires}`);
  }
  const planType = String(session?.account?.planType || '').toLowerCase();
  if (planType && planType !== 'pro') {
    throw new Error(`Current session plan is not Pro: ${session?.account?.planType}`);
  }
  return session;
}

async function launchChatgpt(opts: LaunchOptions): Promise<{
  browser: Browser;
  context: BrowserContext;
  page: Page;
  session: any;
}> {
  const session = loadSession(opts.sessionPath);
  const launchOptions: Parameters<typeof chromium.launch>[0] = {
    headless: opts.headless,
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--disable-blink-features=AutomationControlled',
      '--disable-features=IsolateOrigins,site-per-process',
    ],
  };
  if (opts.channel) (launchOptions as any).channel = opts.channel;
  if (opts.executablePath) launchOptions.executablePath = opts.executablePath;

  const browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1200 },
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://chatgpt.com' }).catch(() => {});
  await context.addCookies([
    {
      name: '__Secure-next-auth.session-token',
      value: session.sessionToken,
      domain: '.chatgpt.com',
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax' as const,
    },
  ]);
  const page = await context.newPage();
  return { browser, context, page, session };
}

async function maybeHold(page: Page, browser: Browser, holdMs = 0): Promise<void> {
  if (holdMs <= 0) return;
  await page.waitForTimeout(holdMs).catch(() => {});
  await browser.close().catch(() => {});
}

async function captureStep(task: ProTaskResolved, page: Page, label: string): Promise<string> {
  const screenshotsDir = path.join(task.dir, 'screenshots');
  fs.mkdirSync(screenshotsDir, { recursive: true });
  const filePath = path.join(screenshotsDir, `${label}.png`);
  await page.screenshot({ path: filePath, fullPage: false });
  recordScreenshot(task, filePath);
  return filePath;
}

async function dismissInterruptingPopups(page: Page): Promise<void> {
  const selectors = [
    'button[data-testid="close-button"]',
    'button[aria-label="关闭"]',
    'button[aria-label="Close"]',
  ];
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if (await locator.isVisible().catch(() => false)) {
      await locator.click({ timeout: 2_000 }).catch(() => {});
      await page.waitForTimeout(300);
    }
  }
}

async function ensureHomeReady(page: Page, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await waitForChatgptUiSettled(page, Math.min(10_000, timeoutMs)).catch(() => {});
    const title = await page.title().catch(() => '');
    const url = page.url();
    const hasPrompt = (await page.locator('#prompt-textarea').count().catch(() => 0)) > 0;
    const hasModelButton =
      (await page.locator('button[data-testid="model-switcher-dropdown-button"]').count().catch(() => 0)) > 0;

    if (url.includes('/auth/') || url.includes('/login')) {
      throw new Error(`Redirected to login while opening ChatGPT: ${url}`);
    }

    if (hasPrompt && hasModelButton && !/just a moment/i.test(title)) {
      return;
    }

    await dismissInterruptingPopups(page);
    await page.waitForTimeout(1_000);
  }

  throw new Error(`ChatGPT home composer not ready within ${Math.round(timeoutMs / 1000)}s`);
}

async function openModelMenu(page: Page): Promise<void> {
  await waitForChatgptUiSettled(page, 15_000).catch(() => {});
  const modelButton = page.locator('button[data-testid="model-switcher-dropdown-button"]').first();
  await modelButton.waitFor({ state: 'visible', timeout: 15_000 });
  for (let i = 0; i < 3; i += 1) {
    await modelButton.click({ force: true }).catch(() => {});
    await page.waitForTimeout(500);
    const expanded = await modelButton.getAttribute('aria-expanded').catch(() => null);
    if (expanded === 'true') {
      return;
    }
  }
  throw new Error('Failed to open the ChatGPT model menu');
}

async function hasComposerProButton(page: Page): Promise<boolean> {
  // ChatGPT UI evolves — try multiple selector patterns
  const selectors = [
    'button:has-text("Pro")',
    'button:has-text("进阶专业")',
    'button:has-text("进阶")',
    'button:has-text("Advanced")',
  ];
  for (const selector of selectors) {
    const buttons = page.locator(selector);
    const count = await buttons.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const candidate = buttons.nth(i);
      const box = await candidate.boundingBox().catch(() => null);
      if (box && box.x > 250 && box.y > 250) {
        return true;
      }
    }
  }
  return false;
}

async function findComposerProButton(page: Page): Promise<Locator | null> {
  const selectors = [
    'button:has-text("Pro")',
    'button:has-text("进阶专业")',
    'button:has-text("进阶")',
    'button:has-text("Advanced")',
  ];
  for (const selector of selectors) {
    const buttons = page.locator(selector);
    const count = await buttons.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const candidate = buttons.nth(i);
      const box = await candidate.boundingBox().catch(() => null);
      if (box && box.x > 250 && box.y > 250) {
        return candidate;
      }
    }
  }
  return null;
}

async function selectProModel(page: Page, task: ProTaskResolved): Promise<void> {
  if (await hasComposerProButton(page)) {
    return;
  }

  await openModelMenu(page);
  await captureStep(task, page, 'submit-02-model-menu');

  const selectors = [
    '[data-testid="model-switcher-gpt-5-4-pro"]',
    '[role="menuitem"]:has-text("Pro")',
    '[role="menuitem"]:has-text("进阶专业")',
    '[role="option"]:has-text("Pro")',
    '[role="option"]:has-text("进阶")',
  ];

  let clicked = false;
  for (const selector of selectors) {
    const target = page.locator(selector).first();
    if (await target.count().catch(() => 0)) {
      await target.click({ force: true }).catch(() => {});
      clicked = true;
      break;
    }
  }

  if (!clicked) {
    throw new Error('Pro mode option was not found in the model menu');
  }

  await page.waitForTimeout(1_500);
  if (!(await hasComposerProButton(page))) {
    throw new Error('Pro mode selection did not surface the composer Pro control');
  }
  await captureStep(task, page, 'submit-03-pro-selected');
}

function effortLabel(effort: ProTaskEffort): string {
  return effort === 'extended' ? '进阶' : '标准';
}

async function openProEffortMenu(page: Page): Promise<Locator> {
  await waitForChatgptUiSettled(page, 15_000).catch(() => {});
  const proButton = await findComposerProButton(page);
  if (!proButton) {
    throw new Error('Composer Pro button not found');
  }
  await proButton.waitFor({ state: 'visible', timeout: 15_000 });
  await proButton.click({ force: true });
  await page.waitForTimeout(700);
  const expanded = await proButton.getAttribute('aria-expanded').catch(() => null);
  if (expanded !== 'true') {
    throw new Error('Failed to open the Pro effort menu');
  }
  const menu = page.locator('[role="menu"]').last();
  await menu.waitFor({ state: 'visible', timeout: 5_000 });
  return menu;
}

async function setProEffort(page: Page, task: ProTaskResolved, effort: ProTaskEffort): Promise<void> {
  const targetLabel = effortLabel(effort);
  const menu = await openProEffortMenu(page);
  const target = menu.locator('[role="menuitemradio"]').filter({ has: page.getByText(targetLabel, { exact: true }) }).first();
  if (!(await target.count().catch(() => 0))) {
    throw new Error(`Effort option not found: ${targetLabel}`);
  }
  await captureStep(task, page, `submit-04-effort-menu-${effort}`);
  await target.click({ force: true });
  await page.waitForTimeout(700);

  const verifyMenu = await openProEffortMenu(page);
  const checked = verifyMenu.locator('[role="menuitemradio"][aria-checked="true"]').first();
  const checkedText = (await checked.innerText().catch(() => '')).trim();
  await page.keyboard.press('Escape').catch(() => {});

  if (!checkedText.includes(targetLabel)) {
    throw new Error(`Effort verification failed; expected ${targetLabel}, got ${checkedText || '(empty)'}`);
  }
  await captureStep(task, page, `submit-05-effort-verified-${effort}`);
}

async function uploadAttachments(page: Page, files: string[]): Promise<number> {
  if (!files.length) return 0;
  await waitForChatgptUiSettled(page, 20_000).catch(() => {});

  // ChatGPT uses a hidden file input. Find it or trigger via the "+" button.
  const fileInput = page.locator('input[type="file"]').first();
  const plusButton = page.locator('button[aria-label*="Attach"], button[aria-label*="附件"], button[aria-label*="上传"]').first();

  // If no file input visible, click the "+" / attach button to reveal it
  if (!(await fileInput.count().catch(() => 0))) {
    if (await plusButton.isVisible().catch(() => false)) {
      await plusButton.click();
      await page.waitForTimeout(1_000);
      await waitForChatgptUiSettled(page, 10_000).catch(() => {});
    }
  }

  // Upload files via the file input
  const input = page.locator('input[type="file"]').first();
  if (!(await input.count().catch(() => 0))) {
    console.error('[chatgpt-pro] No file input found — skipping attachments');
    return 0;
  }

  // Playwright setInputFiles can handle multiple files at once
  const validFiles = files.filter(f => fs.existsSync(f));
  if (!validFiles.length) return 0;

  await input.setInputFiles(validFiles);

  // Wait for uploads to complete — look for file chips to appear
  const maxWaitMs = 60_000; // up to 60s for large files
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    // Check if upload progress indicators are gone
    const uploading = await page.locator('[data-testid*="upload-progress"], [role="progressbar"]').count().catch(() => 0);
    if (uploading === 0) {
      await page.waitForTimeout(2_000); // extra buffer
      break;
    }
    await page.waitForTimeout(1_000);
  }

  return validFiles.length;
}

async function fillPrompt(page: Page, prompt: string): Promise<void> {
  await waitForChatgptUiSettled(page, 15_000).catch(() => {});
  const editor = page.locator('#prompt-textarea').first();
  await editor.waitFor({ state: 'visible', timeout: 10_000 });
  await editor.click();
  const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
  await page.keyboard.down(modKey);
  await page.keyboard.press('KeyA');
  await page.keyboard.up(modKey);
  await page.keyboard.press('Backspace');
  await page.keyboard.insertText(prompt);
}

async function sendPrompt(page: Page): Promise<void> {
  await waitForChatgptUiSettled(page, 15_000).catch(() => {});
  const sendButton = page.locator('button[data-testid="send-button"]').first();
  await sendButton.waitFor({ state: 'visible', timeout: 15_000 });
  // Wait longer for send button to enable — file uploads may take time
  for (let i = 0; i < 60; i += 1) {
    if (await sendButton.isEnabled().catch(() => false)) {
      await sendButton.click({ timeout: 5_000 });
      return;
    }
    await page.waitForTimeout(1_000);
  }
  throw new Error('Send button was never enabled (waited 60s)');
}

async function detectStatusAfterSubmit(page: Page): Promise<ProTaskStatus> {
  const stopButton = page.locator('button[data-testid="stop-button"], button[aria-label*="停止"], button[aria-label*="Stop"]').first();
  if (await stopButton.isVisible().catch(() => false)) {
    return 'thinking';
  }
  return 'submitted';
}

async function gotoConversation(page: Page, chatUrl: string): Promise<void> {
  await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await page.waitForTimeout(2_000);
  await dismissInterruptingPopups(page);
}

async function findLastAssistantMessage(page: Page): Promise<Locator | null> {
  const selectors = [
    '[data-message-author-role="assistant"]',
    'article [data-message-author-role="assistant"]',
  ];

  for (const selector of selectors) {
    const locator = page.locator(selector);
    const count = await locator.count().catch(() => 0);
    if (count > 0) {
      return locator.nth(count - 1);
    }
  }

  return null;
}

async function tryCopyResponse(page: Page, assistant: Locator | null): Promise<string | null> {
  if (assistant) {
    await assistant.hover().catch(() => {});
    await page.waitForTimeout(300);
  }

  const candidates = [
    'button[aria-label*="复制"]',
    'button[aria-label*="Copy"]',
    'button[data-testid*="copy"]',
  ];

  const before = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '');

  for (const selector of candidates) {
    const locator = assistant ? assistant.locator(selector).first() : page.locator(selector).last();
    if (!(await locator.count().catch(() => 0))) continue;
    if (!(await locator.isVisible().catch(() => true))) continue;
    await locator.click({ force: true }).catch(() => {});
    await page.waitForTimeout(500);
    const copied = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '');
    if (copied && copied !== before) {
      return copied;
    }
  }

  const pageWideCopy = page.locator('button[aria-label*="复制"], button[aria-label*="Copy"], button[data-testid*="copy"]').last();
  if (await pageWideCopy.count().catch(() => 0)) {
    await pageWideCopy.click({ force: true }).catch(() => {});
    await page.waitForTimeout(500);
    const copied = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '');
    if (copied && copied !== before) {
      return copied;
    }
  }

  return null;
}

async function extractAssistantMarkdownFallback(assistant: Locator): Promise<string> {
  return assistant.evaluate((root) => {
    function normalize(text: string): string {
      return text.replace(/\u00a0/g, ' ').replace(/\r/g, '');
    }

    function collapse(text: string): string {
      return normalize(text).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    }

    function renderInline(node: Node): string {
      if (node.nodeType === Node.TEXT_NODE) return normalize(node.textContent || '');
      if (!(node instanceof HTMLElement)) return '';

      const tag = node.tagName.toLowerCase();
      if (tag === 'br') return '\n';
      if (tag === 'code' && node.parentElement?.tagName.toLowerCase() !== 'pre') {
        return `\`${normalize(node.innerText || node.textContent || '')}\``;
      }
      if (tag === 'strong' || tag === 'b') return `**${Array.from(node.childNodes).map(renderInline).join('')}**`;
      if (tag === 'em' || tag === 'i') return `*${Array.from(node.childNodes).map(renderInline).join('')}*`;
      if (tag === 'a') {
        const href = node.getAttribute('href') || '';
        const text = Array.from(node.childNodes).map(renderInline).join('') || href;
        return href ? `[${text}](${href})` : text;
      }
      return Array.from(node.childNodes).map(renderInline).join('');
    }

    function renderBlock(node: Node, depth = 0): string {
      if (node.nodeType === Node.TEXT_NODE) return normalize(node.textContent || '');
      if (!(node instanceof HTMLElement)) return '';

      const tag = node.tagName.toLowerCase();
      if (tag === 'pre') {
        const code = normalize(node.innerText || node.textContent || '').replace(/\n$/, '');
        return `\n\`\`\`\n${code}\n\`\`\`\n`;
      }
      if (tag === 'code') return `\`${normalize(node.innerText || node.textContent || '')}\``;
      if (tag === 'p') return `${Array.from(node.childNodes).map((child) => renderInline(child)).join('')}\n\n`;
      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag.slice(1));
        return `${'#'.repeat(level)} ${collapse(Array.from(node.childNodes).map((child) => renderInline(child)).join(''))}\n\n`;
      }
      if (tag === 'blockquote') {
        const content = collapse(Array.from(node.childNodes).map((child) => renderBlock(child, depth + 1)).join(''));
        return `${content.split('\n').map((line) => `> ${line}`.trimEnd()).join('\n')}\n\n`;
      }
      if (tag === 'ul' || tag === 'ol') {
        const items = Array.from(node.children).filter((child) => child.tagName.toLowerCase() === 'li');
        return `${items
          .map((li, index) => {
            const marker = tag === 'ol' ? `${index + 1}.` : '-';
            const rendered = collapse(Array.from(li.childNodes).map((child) => renderBlock(child, depth + 1)).join('') || li.textContent || '');
            const lines = rendered.split('\n');
            return `${'  '.repeat(depth)}${marker} ${lines[0]}\n${lines
              .slice(1)
              .map((line) => `${'  '.repeat(depth + 1)}${line}`)
              .join('\n')}`.trimEnd();
          })
          .join('\n')}\n\n`;
      }
      if (tag === 'table') {
        const rows = Array.from(node.querySelectorAll('tr')).map((tr) =>
          Array.from(tr.querySelectorAll('th,td')).map((cell) => collapse(cell.textContent || ''))
        );
        if (rows.length === 0) return '';
        const header = rows[0];
        const body = rows.slice(1);
        const md = [
          `| ${header.join(' | ')} |`,
          `| ${header.map(() => '---').join(' | ')} |`,
          ...body.map((row) => `| ${row.join(' | ')} |`),
        ];
        return `${md.join('\n')}\n\n`;
      }
      if (tag === 'hr') return '\n---\n\n';

      const renderedChildren = Array.from(node.childNodes).map((child) => renderBlock(child, depth)).join('');
      return renderedChildren || renderInline(node);
    }

    return collapse(Array.from(root.childNodes).map((child) => renderBlock(child)).join(''));
  });
}

async function detectConversationState(page: Page): Promise<{
  status: ProTaskStatus;
  markdown?: string;
  resultSource?: 'clipboard-copy' | 'dom-fallback';
  debug?: Record<string, unknown>;
}> {
  const stopButton = page.locator('button[data-testid="stop-button"], button[aria-label*="停止"], button[aria-label*="Stop"]').first();
  if (await stopButton.isVisible().catch(() => false)) {
    return { status: 'thinking' };
  }

  const assistant = await findLastAssistantMessage(page);
  if (!assistant) {
    const bodyText = await page.locator('body').innerText().catch(() => '');
    if (/思考中|正在思考|Thought for|Thinking/i.test(bodyText)) {
      return {
        status: 'thinking',
        debug: { reason: 'thinking-indicator-without-assistant-message' },
      };
    }
    return { status: 'unknown', debug: { reason: 'assistant-message-not-found' } };
  }

  const clipboardMarkdown = await tryCopyResponse(page, assistant);
  if (clipboardMarkdown?.trim()) {
    return {
      status: 'completed',
      markdown: clipboardMarkdown,
      resultSource: 'clipboard-copy',
    };
  }

  const markdown = await extractAssistantMarkdownFallback(assistant);
  if (markdown.trim()) {
    return {
      status: 'completed',
      markdown,
      resultSource: 'dom-fallback',
    };
  }

  return {
    status: 'unknown',
    debug: { reason: 'empty-assistant-content' },
  };
}

async function finalizeBrowser(task: ProTaskResolved, page: Page, browser: Browser, holdMs = 0): Promise<void> {
  if (holdMs > 0) {
    appendEvent(task.dir, {
      ts: nowIso(),
      event: 'hold_browser_open',
      status: task.metadata.status,
      details: { hold_ms: holdMs },
    });
    await page.waitForTimeout(holdMs).catch(() => {});
  }
  await browser.close().catch(() => {});
}

export async function submitTask(
  task: ProTaskResolved,
  prompt: string,
  effort: ProTaskEffort,
  opts: SubmitOptions
): Promise<SubmitTaskResult> {
  const { browser, context, page } = await launchChatgpt(opts);
  try {
    await page.goto(CHATGPT_HOME_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    // Wait for network to settle — critical on slow connections
    await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
    await ensureHomeReady(page, opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
    await dismissInterruptingPopups(page);
    // Extra stabilization: wait for JS hydration to complete
    await page.waitForTimeout(2_000);
    await captureStep(task, page, 'submit-01-home-ready');

    await selectProModel(page, task);
    await setProEffort(page, task, effort);

    // Upload context files before filling prompt
    // For deep research, attach as much relevant context as possible.
    if (opts.attachFiles?.length) {
      const uploaded = await uploadAttachments(page, opts.attachFiles);
      appendEvent(task.dir, {
        ts: new Date().toISOString(),
        event: `uploaded_${uploaded}_attachments`,
        status: 'created',
        details: {
          requested: opts.attachFiles.length,
          uploaded,
          files: opts.attachFiles,
        },
      });
      await captureStep(task, page, 'submit-05b-files-uploaded');
    }

    await fillPrompt(page, prompt);
    await captureStep(task, page, 'submit-06-prompt-filled');

    await Promise.allSettled([
      page.waitForURL('**/c/**', { timeout: 60_000 }),
      sendPrompt(page),
    ]);
    // Pro extended mode can be slow to redirect — extra wait + retry
    await page.waitForTimeout(5_000);

    let chatUrl = page.url();
    let conversationUuid = parseConversationUuid(chatUrl);

    // Retry: wait longer if still on home page
    if (!conversationUuid) {
      await page.waitForURL('**/c/**', { timeout: 30_000 }).catch(() => {});
      chatUrl = page.url();
      conversationUuid = parseConversationUuid(chatUrl);
    }

    if (!conversationUuid) {
      await captureStep(task, page, 'submit-error');
      throw new Error(`Failed to capture conversation URL after submit: ${chatUrl}`);
    }

    task.metadata.chat_url = chatUrl;
    task.metadata.conversation_uuid = conversationUuid;
    renameTaskDir(task, conversationUuid);
    updateStatus(task, 'submitted', 'submitted_to_chatgpt_pro', {
      chat_url: chatUrl,
      conversation_uuid: conversationUuid,
      effort,
    });

    const status = await detectStatusAfterSubmit(page);
    if (status === 'thinking') {
      updateStatus(task, 'thinking', 'submit_detected_generation', {
        chat_url: chatUrl,
      });
    }

    const screenshot = await captureStep(task, page, 'submit-07-submitted');
    saveDebugJson(task, 'ui_debug.json', {
      last_action: 'submit',
      url: page.url(),
      title: await page.title().catch(() => ''),
    });

    return {
      action: 'submit',
      task_id: task.metadata.task_id,
      status: task.metadata.status,
      effort,
      effort_source: task.metadata.effort_source,
      task_dir: task.dir,
      attached_count: opts.attachFiles?.length || 0,
      chat_url: chatUrl,
      conversation_uuid: conversationUuid,
      screenshot,
    };
  } catch (error: any) {
    recordError(task, 'submit', error?.message || String(error));
    await captureStep(task, page, 'submit-error').catch(() => {});
    throw error;
  } finally {
    await context.close().catch(() => {});
    await finalizeBrowser(task, page, browser, opts.headless ? 0 : opts.holdMs || 0);
  }
}

export async function checkTask(
  task: ProTaskResolved,
  opts: CheckOptions
): Promise<CheckTaskResult> {
  if (!task.metadata.chat_url) {
    throw new Error(`Task ${task.metadata.task_id} does not have a chat_url`);
  }

  const { browser, context, page } = await launchChatgpt(opts);
  try {
    await gotoConversation(page, task.metadata.chat_url);
    await waitForChatgptUiSettled(page, 15_000).catch(() => {});
    await captureStep(task, page, 'check-01-opened');

    let state = await detectConversationState(page);
    if (state.status === 'unknown') {
      await page.waitForTimeout(2_000);
      state = await detectConversationState(page);
    }
    task.metadata.last_checked_at = nowIso();
    saveDebugJson(task, 'ui_debug.json', {
      last_action: 'check',
      url: page.url(),
      title: await page.title().catch(() => ''),
      detected_status: state.status,
      debug: state.debug,
    });

    if (state.status === 'thinking') {
      updateStatus(task, 'thinking', 'check_detected_in_progress');
      const screenshot = await captureStep(task, page, 'check-02-thinking');
      return {
        action: 'check',
        task_id: task.metadata.task_id,
        status: 'thinking',
        task_dir: task.dir,
        chat_url: task.metadata.chat_url,
        conversation_uuid: task.metadata.conversation_uuid,
        last_checked_at: task.metadata.last_checked_at,
        screenshot,
      };
    }

    if (state.status === 'completed' && state.markdown && state.resultSource) {
      const resultFile = saveResponse(task, state.markdown, state.resultSource);
      updateStatus(task, 'completed', 'check_completed', {
        result_file: resultFile,
        result_source: state.resultSource,
      });
      const screenshot = await captureStep(task, page, 'check-02-completed');
      return {
        action: 'check',
        task_id: task.metadata.task_id,
        status: 'completed',
        task_dir: task.dir,
        chat_url: task.metadata.chat_url,
        conversation_uuid: task.metadata.conversation_uuid,
        last_checked_at: task.metadata.last_checked_at,
        result_file: resultFile,
        screenshot,
      };
    }

    updateStatus(task, state.status, 'check_status_unknown', state.debug);
    const screenshot = await captureStep(task, page, 'check-02-unknown');
    return {
      action: 'check',
      task_id: task.metadata.task_id,
      status: state.status,
      task_dir: task.dir,
      chat_url: task.metadata.chat_url,
      conversation_uuid: task.metadata.conversation_uuid,
      last_checked_at: task.metadata.last_checked_at || nowIso(),
      screenshot,
      error: state.debug ? JSON.stringify(state.debug) : undefined,
    };
  } catch (error: any) {
    recordError(task, 'check', error?.message || String(error), true);
    await captureStep(task, page, 'check-error').catch(() => {});
    throw error;
  } finally {
    await context.close().catch(() => {});
    await finalizeBrowser(task, page, browser, opts.headless ? 0 : opts.holdMs || 0);
  }
}
