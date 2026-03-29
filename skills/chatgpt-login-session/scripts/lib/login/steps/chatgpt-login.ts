/**
 * Step B — ChatGPT Auth Login
 *
 * On chatgpt.com/auth/login, click the "Log in" button.
 * Waits for redirect to auth.openai.com.
 */

import type { Page } from "playwright";

import { captureDebugSnapshot, setupNetworkLogger, log } from "../debug";
import type { StepOptions, StepResult } from "./types";

const STEP_NAME = "step-02-chatgpt-login";

export async function stepChatgptLogin(page: Page, opts: StepOptions): Promise<StepResult> {
  const { debugDir, timeoutMs = 10_000, verbose = false } = opts;

  const networkLogger = setupNetworkLogger(page);

  try {
    // Wait for page to render
    log("Step B: waiting for page to render...", verbose);
    await page.waitForLoadState("domcontentloaded", { timeout: timeoutMs }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 10_000) }).catch(() => {});
    await page.waitForTimeout(3_000);

    await captureDebugSnapshot(page, `${STEP_NAME}-before`, debugDir);

    log("Step B: clicking Log in on ChatGPT auth page...", verbose);

    let clicked = false;

    // Priority 1: data-testid (most stable, wait for visible)
    try {
      const btn = page.getByTestId("login-button");
      await btn.waitFor({ state: "visible", timeout: timeoutMs });
      await btn.click({ timeout: timeoutMs });
      clicked = true;
    } catch {}

    // Priority 2: Role selector
    if (!clicked) {
      try {
        const btn = page.getByRole("button", { name: /log in/i }).first();
        await btn.waitFor({ state: "visible", timeout: 5_000 });
        await btn.click({ timeout: 5_000 });
        clicked = true;
      } catch {}
    }

    if (!clicked) {
      await captureDebugSnapshot(page, `${STEP_NAME}-no-button`, debugDir, networkLogger);
      return { ok: false, nextUrl: page.url(), error: "Log in button not found on ChatGPT auth page" };
    }

    // Wait for redirect to auth.openai.com
    log("Step B: waiting for redirect to auth.openai.com...", verbose);
    await page.waitForURL("**/auth.openai.com/**", { timeout: timeoutMs });
    // Extra wait for auth page to load (React SSR hydration)
    await page.waitForTimeout(5_000);

    await captureDebugSnapshot(page, `${STEP_NAME}-after`, debugDir, networkLogger);

    const nextUrl = page.url();
    log(`Step B: done → ${nextUrl}`, verbose);
    return { ok: true, nextUrl };
  } catch (error: any) {
    await captureDebugSnapshot(page, `${STEP_NAME}-error`, debugDir, networkLogger);
    return { ok: false, nextUrl: page.url(), error: error?.message || String(error) };
  }
}
