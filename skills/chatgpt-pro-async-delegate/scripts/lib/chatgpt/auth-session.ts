import fs from 'node:fs';
import path from 'node:path';

import type { BrowserContext, Page } from 'playwright';

import { isCloudflareChallengeTitle, isLoginRedirectUrl } from '../browser/auth';

export type ChatgptAuthCheckResult = {
  ok: boolean;
  url: string;
  title: string;
  reason: 'ok' | 'redirect_login' | 'cloudflare_challenge' | 'login_ui' | 'ui_not_ready';
};

async function safeTitle(page: Page): Promise<string> {
  try {
    return await page.title();
  } catch {
    return '';
  }
}

async function hasLoginUi(page: Page): Promise<boolean> {
  const selectors = [
    'input[type="email"]',
    'input[name="email"]',
    'input[autocomplete="email"]',
    'input[type="password"]',
    '[data-testid="login-button"]',
  ];
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if ((await locator.count().catch(() => 0)) > 0) return true;
  }

  try {
    const button = page.getByRole('button', { name: /log in|sign in/i }).first();
    if ((await button.count().catch(() => 0)) > 0) return true;
  } catch {}

  return false;
}

async function waitForChatgptComposer(page: Page, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const title = await safeTitle(page);
    const promptReady = (await page.locator('#prompt-textarea').count().catch(() => 0)) > 0;
    const modelReady =
      (await page.locator('button[data-testid="model-switcher-dropdown-button"]').count().catch(() => 0)) > 0;
    if (promptReady && modelReady && !/just a moment/i.test(title)) return;
    await page.waitForTimeout(500);
  }
  throw new Error('Timed out waiting for ChatGPT composer UI');
}

export async function waitForChatgptUiSettled(page: Page, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  await page.waitForLoadState('domcontentloaded', { timeout: timeoutMs }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: Math.min(timeoutMs, 15_000) }).catch(() => {});

  const loadingSelectors = [
    '[aria-busy="true"]',
    '[data-loading="true"]',
    '[role="progressbar"]',
    'text=加载中',
    'text=Please wait',
    'text=正在加载',
  ];

  while (Date.now() < deadline) {
    const title = await safeTitle(page);
    if (isCloudflareChallengeTitle(title)) {
      throw new Error('ChatGPT page is blocked by Cloudflare challenge.');
    }

    let busy = false;
    for (const selector of loadingSelectors) {
      const locator = page.locator(selector).first();
      if (await locator.isVisible().catch(() => false)) {
        busy = true;
        break;
      }
    }

    if (!busy) return;
    await page.waitForTimeout(500);
  }

  throw new Error('Timed out waiting for ChatGPT loading indicators to disappear');
}

export async function checkChatgptAuthenticatedPage(
  page: Page,
  opts: { composerTimeoutMs?: number } = {}
): Promise<ChatgptAuthCheckResult> {
  const composerTimeoutMs = Math.max(1_000, Number(opts.composerTimeoutMs ?? 30_000));
  const currentUrl = page.url();
  const title = await safeTitle(page);

  if (isLoginRedirectUrl(currentUrl) || currentUrl.includes('auth.openai.com')) {
    return { ok: false, url: currentUrl, title, reason: 'redirect_login' };
  }

  if (isCloudflareChallengeTitle(title)) {
    return { ok: false, url: currentUrl, title, reason: 'cloudflare_challenge' };
  }

  const ready = await waitForChatgptComposer(page, composerTimeoutMs)
    .then(() => true)
    .catch(() => false);
  if (ready) {
    return { ok: true, url: currentUrl, title, reason: 'ok' };
  }

  if (await hasLoginUi(page)) {
    return { ok: false, url: currentUrl, title, reason: 'login_ui' };
  }

  return { ok: false, url: currentUrl, title, reason: 'ui_not_ready' };
}

export async function extractChatgptSessionFromContext(context: BrowserContext): Promise<any> {
  const resp = await context.request.get('https://chatgpt.com/api/auth/session', {
    headers: {
      accept: 'application/json,text/plain,*/*',
    },
  });
  const body = await resp.text();
  let json: any;
  try {
    json = JSON.parse(body);
  } catch {
    throw new Error('The /api/auth/session response was not valid JSON.');
  }

  const cookies = await context.cookies('https://chatgpt.com');
  const sessionTokenCookie = cookies.find((cookie) => cookie.name === '__Secure-next-auth.session-token');
  if (sessionTokenCookie?.value) {
    json.sessionToken = sessionTokenCookie.value;
  }

  if (!json.sessionToken || !json.user || !json.account) {
    throw new Error(
      'Incomplete auth session extracted. The current browser profile does not appear to have a usable logged-in ChatGPT session.'
    );
  }

  return json;
}

export async function saveChatgptSessionFromContext(context: BrowserContext, outPath: string): Promise<any> {
  const json = await extractChatgptSessionFromContext(context);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(json, null, 2) + '\n', 'utf8');
  return json;
}
