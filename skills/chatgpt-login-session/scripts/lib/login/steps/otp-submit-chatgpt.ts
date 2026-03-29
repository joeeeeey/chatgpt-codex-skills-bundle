/**
 * Step E (ChatGPT) — submit OTP on auth.openai.com/email-verification
 * and verify that chatgpt.com is authenticated, then save storage_state.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { BrowserContext, Page } from 'playwright';

import { checkChatgptAuthenticatedPage } from '../../chatgpt/auth-session';
import { captureDebugSnapshot, setupNetworkLogger, log } from '../debug';

export interface ChatgptOtpSubmitOptions {
  code: string;
  accountDir: string;
  debugDir: string;
  timeoutMs?: number;
  verbose?: boolean;
}

export interface ChatgptOtpSubmitResult {
  ok: boolean;
  finalUrl: string;
  reason: string;
  error?: string;
  storageStateSaved: boolean;
}

const STEP_NAME = 'step-05-chatgpt-otp-submit';

export async function submitOtpAndVerifyChatgpt(
  page: Page,
  context: BrowserContext,
  opts: ChatgptOtpSubmitOptions
): Promise<ChatgptOtpSubmitResult> {
  const { code, accountDir, debugDir, timeoutMs = 45_000, verbose = false } = opts;
  const networkLogger = setupNetworkLogger(page);

  try {
    await captureDebugSnapshot(page, `${STEP_NAME}-before`, debugDir);

    log('Step E (ChatGPT): entering OTP code...', verbose);
    let filled = false;
    for (const selector of [
      'input[name="code"]',
      'input[autocomplete="one-time-code"]',
      'input[type="text"]',
    ]) {
      try {
        const input = page.locator(selector).first();
        if ((await input.count()) > 0) {
          await input.fill(code, { timeout: 5_000 });
          filled = true;
          break;
        }
      } catch {}
    }

    if (!filled) {
      await captureDebugSnapshot(page, `${STEP_NAME}-no-code-input`, debugDir, networkLogger);
      return {
        ok: false,
        finalUrl: page.url(),
        reason: 'selector_not_found',
        error: 'Code input not found on ChatGPT email-verification page',
        storageStateSaved: false,
      };
    }

    log('Step E (ChatGPT): clicking Continue...', verbose);
    let clicked = false;
    for (const intent of ['validate', 'verify']) {
      try {
        const btn = page.locator(`button[name="intent"][value="${intent}"]`).first();
        if ((await btn.count()) > 0) {
          await btn.click({ timeout: 5_000 });
          clicked = true;
          break;
        }
      } catch {}
    }

    if (!clicked) {
      try {
        const btn = page.getByRole('button', { name: /continue/i }).first();
        if ((await btn.count()) > 0) {
          await btn.click({ timeout: 5_000 });
          clicked = true;
        }
      } catch {}
    }

    if (!clicked) {
      await captureDebugSnapshot(page, `${STEP_NAME}-no-continue`, debugDir, networkLogger);
      return {
        ok: false,
        finalUrl: page.url(),
        reason: 'selector_not_found',
        error: 'Continue button not found on ChatGPT email-verification page',
        storageStateSaved: false,
      };
    }

    await page.waitForTimeout(2_000);

    if (page.url().includes('/about-you')) {
      log('Step E (ChatGPT): /about-you page detected, filling basic profile...', verbose);

      try {
        const nameInput = page.locator('input[name="name"], input[autocomplete="name"]').first();
        if ((await nameInput.count()) > 0) {
          const emailPrefix = path.basename(opts.accountDir).replace(/^account-/, '').split('@')[0] || 'User';
          const fullName = emailPrefix
            .split(/[._-]/)
            .filter(Boolean)
            .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
            .join(' ') || 'User Smith';
          await nameInput.fill(fullName, { timeout: 5_000 });
        }
      } catch {}

      try {
        const month = page.locator('[data-type="month"][role="spinbutton"]').first();
        if ((await month.count()) > 0) {
          await month.click({ timeout: 3_000 });
          await page.keyboard.type('01');
          await page.keyboard.press('Tab');
          await page.keyboard.type('15');
          await page.keyboard.press('Tab');
          await page.keyboard.type('1995');
        }
      } catch {}

      try {
        const btn = page.getByRole('button', { name: /continue/i }).first();
        if ((await btn.count()) > 0) {
          await btn.click({ timeout: 5_000 });
        }
      } catch {}
    }

    try {
      await page.waitForURL(
        (url) => {
          const href = url.toString();
          return !href.includes('auth.openai.com');
        },
        { timeout: timeoutMs }
      );
    } catch {}

    if (!page.url().includes('chatgpt.com')) {
      await page.goto('https://chatgpt.com/', { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
    }

    await page.waitForTimeout(3_000);
    await captureDebugSnapshot(page, `${STEP_NAME}-after`, debugDir, networkLogger);

    const auth = await checkChatgptAuthenticatedPage(page, { composerTimeoutMs: timeoutMs });
    if (!auth.ok) {
      return {
        ok: false,
        finalUrl: auth.url,
        reason: auth.reason,
        error: `ChatGPT auth check failed after OTP submit: reason=${auth.reason}`,
        storageStateSaved: false,
      };
    }

    const resolvedDir = path.resolve(accountDir);
    const storagePath = path.join(resolvedDir, 'storage_state.json');
    await context.storageState({ path: storagePath });
    try {
      fs.writeFileSync(path.join(resolvedDir, 'profile.os'), `${process.platform}\n`, 'utf8');
    } catch {}

    log(`Step E (ChatGPT): login successful, storage_state saved -> ${storagePath}`, verbose);
    return {
      ok: true,
      finalUrl: auth.url,
      reason: 'ok',
      storageStateSaved: true,
    };
  } catch (error: any) {
    await captureDebugSnapshot(page, `${STEP_NAME}-error`, debugDir, networkLogger);
    return {
      ok: false,
      finalUrl: page.url(),
      reason: 'error',
      error: error?.message || String(error),
      storageStateSaved: false,
    };
  }
}
