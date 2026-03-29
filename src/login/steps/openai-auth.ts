/**
 * Step C — OpenAI Auth: enter email + trigger OTP email
 *
 * Handles two auth page variants:
 *   1. /log-in-or-create-account — fill email + click Continue
 *   2. /log-in/password — click "Log in with a one-time code"
 *
 * Both flows redirect to /email-verification when successful.
 *
 * Returns `requestTimestamp` — the moment the OTP was triggered — so
 * Step D can filter out stale OTP emails.
 */

import type { Page } from "playwright";

import { captureDebugSnapshot, setupNetworkLogger, maskEmail, log } from "../debug";
import type { StepOptions, StepResult } from "./types";

const STEP_NAME = "step-03-openai-auth";

export async function stepOpenaiAuth(page: Page, opts: StepOptions): Promise<StepResult> {
  const { debugDir, email, timeoutMs = 30_000, verbose = false } = opts;

  if (!email) {
    return { ok: false, nextUrl: page.url(), error: "email is required for Step C" };
  }

  const networkLogger = setupNetworkLogger(page);

  try {
    // Wait for the page to fully render (React SSR hydration)
    log("Step C: waiting for auth page to render...", verbose);
    await page.waitForLoadState("domcontentloaded", { timeout: timeoutMs }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 10_000) }).catch(() => {});

    // The page might be either:
    // - /log-in-or-create-account (email entry)
    // - /log-in/password (password entry with "Log in with a one-time code")
    // Wait for either email input or password input to appear
    const ANY_INPUT = 'input[name="email"], input[type="email"], input[autocomplete="email"], input[autocomplete="current-password"], input[type="password"]';
    try {
      await page.waitForSelector(ANY_INPUT, { state: "visible", timeout: timeoutMs });
    } catch {
      await captureDebugSnapshot(page, `${STEP_NAME}-no-input`, debugDir, networkLogger);
      return { ok: false, nextUrl: page.url(), error: "No input found on OpenAI auth page (timeout waiting for render)" };
    }

    await captureDebugSnapshot(page, `${STEP_NAME}-before`, debugDir);

    // Detect which page we're on
    const currentUrl = page.url();
    const isPasswordPage = currentUrl.includes("/log-in/password") ||
      currentUrl.includes("/create-account/password") ||
      (await page.locator('input[autocomplete="current-password"], input[type="password"]').count().catch(() => 0)) > 0;

    if (isPasswordPage) {
      return await handlePasswordPage(page, { debugDir, timeoutMs, verbose, networkLogger, openaiPassword: opts.openaiPassword });
    }

    return await handleEmailEntryPage(page, { debugDir, email, timeoutMs, verbose, networkLogger, openaiPassword: opts.openaiPassword });
  } catch (error: any) {
    await captureDebugSnapshot(page, `${STEP_NAME}-error`, debugDir, networkLogger);
    return { ok: false, nextUrl: page.url(), error: error?.message || String(error) };
  }
}

// ── Password page: switch to OTP flow ──

async function handlePasswordPage(
  page: Page,
  opts: { debugDir: string; timeoutMs: number; verbose: boolean; networkLogger: any; openaiPassword?: string }
): Promise<StepResult> {
  const { debugDir, timeoutMs, verbose, networkLogger, openaiPassword } = opts;

  // Strategy 1: If we have an OpenAI password, try password login first.
  // Password is more reliable than OTP (no external service dependency).
  if (openaiPassword) {
    log("Step C: detected password page — trying password login...", verbose);

    try {
      const pwdInput = page.locator('input[autocomplete="current-password"], input[autocomplete="new-password"], input[type="password"]').first();
      if ((await pwdInput.count()) > 0) {
        await pwdInput.fill(openaiPassword, { timeout: timeoutMs });

        const submitBtn = page.locator('button[name="intent"][value="validate"], button[type="submit"]').first();
        if ((await submitBtn.count()) > 0) {
          const requestTimestamp = Date.now();
          await submitBtn.click({ timeout: timeoutMs });

          try {
            await page.waitForURL(
              (url) => !url.toString().includes("/log-in/password"),
              { timeout: timeoutMs }
            );
          } catch {}

          await page.waitForTimeout(3_000);
          const nextUrl = page.url();

          if (!nextUrl.includes("/log-in/password")) {
            log(`Step C: password login succeeded → ${nextUrl}`, verbose);
            await captureDebugSnapshot(page, `${STEP_NAME}-after`, debugDir, networkLogger);
            return { ok: true, nextUrl, requestTimestamp };
          }
          // Password failed (wrong password, etc.) — fall through to OTP
          log("Step C: password login failed — falling back to OTP flow...", verbose);
          // Reload to reset the password page state
          try {
            await page.goto(page.url(), { waitUntil: "domcontentloaded", timeout: timeoutMs });
            await page.waitForTimeout(2_000);
          } catch {}
        }
      }
    } catch (err: any) {
      log(`Step C: password entry failed (${err?.message}) — falling back to OTP...`, verbose);
    }
  } else {
    log("Step C: detected password page — switching to OTP flow...", verbose);
  }

  // Strategy 2: Try to find a visible OTP login button (varies by locale)
  const otpButtonSelectors = [
    'button[name="intent"][value="passwordless_login_send_otp"]',
    'button[name="intent"][value="passwordless_signup_send_otp"]',
    'button:has-text("one-time code")',
    'button:has-text("Log in with a one-time")',
    'button:has-text("Sign up with a one-time")',
    'button:has-text("一次性验证码")',
    'button:has-text("验证码登录")',
    'button:has-text("Email me a code")',
  ];

  for (const selector of otpButtonSelectors) {
    try {
      const btn = page.locator(selector).first();
      if ((await btn.count()) > 0) {
        const requestTimestamp = Date.now();
        await btn.click({ timeout: timeoutMs });

        log("Step C: clicked OTP button, waiting for email-verification...", verbose);
        await page.waitForURL("**/auth.openai.com/email-verification**", { timeout: timeoutMs });

        await captureDebugSnapshot(page, `${STEP_NAME}-after`, debugDir, networkLogger);

        const nextUrl = page.url();
        log(`Step C: done → ${nextUrl}`, verbose);
        return { ok: true, nextUrl, requestTimestamp };
      }
    } catch {}
  }

  // Strategy 3: Last resort — try password if OTP button wasn't found either.
  // (Strategy 1 already tried password if available; this handles the case
  //  where password wasn't provided in Strategy 1 but is somehow available now.)
  if (openaiPassword) {
    log("Step C: no OTP button found — entering password...", verbose);

    try {
      const pwdInput = page.locator('input[autocomplete="current-password"], input[autocomplete="new-password"], input[type="password"]').first();
      if ((await pwdInput.count()) > 0) {
        await pwdInput.fill(openaiPassword, { timeout: timeoutMs });

        // Click Continue/Submit
        const submitBtn = page.locator('button[name="intent"][value="validate"], button[type="submit"]').first();
        if ((await submitBtn.count()) > 0) {
          const requestTimestamp = Date.now();
          await submitBtn.click({ timeout: timeoutMs });

          // Wait for navigation — might be redirect to Sora or other pages
          try {
            await page.waitForURL(
              (url) => !url.toString().includes("/log-in/password"),
              { timeout: timeoutMs }
            );
          } catch {}

          await page.waitForTimeout(3_000);

          const nextUrl = page.url();

          // Check for error messages on the page (wrong password)
          if (nextUrl.includes("/log-in/password")) {
            let pageError: string | undefined;
            try {
              const alert = page.locator('[role="alert"], [class*="error"]').first();
              if ((await alert.count()) > 0) {
                pageError = (await alert.textContent()) ?? undefined;
              }
            } catch {}
            log(`Step C: password login failed — ${pageError || "stayed on password page"}`, verbose);
            await captureDebugSnapshot(page, `${STEP_NAME}-password-failed`, debugDir, networkLogger);
            return {
              ok: false,
              nextUrl,
              error: pageError ? `Password login failed: ${pageError}` : "Password login failed (stayed on password page)",
            };
          }

          // Password login succeeded — page redirected away from password page
          log(`Step C: password login succeeded → ${nextUrl}`, verbose);
          await captureDebugSnapshot(page, `${STEP_NAME}-after`, debugDir, networkLogger);
          return { ok: true, nextUrl, requestTimestamp };
        }
      }
    } catch (err: any) {
      log(`Step C: password entry failed — ${err?.message}`, verbose);
    }
  }

  // Check if we already ended up on email-verification
  if (page.url().includes("email-verification")) {
    await captureDebugSnapshot(page, `${STEP_NAME}-after`, debugDir, networkLogger);
    return { ok: true, nextUrl: page.url(), requestTimestamp: Date.now() };
  }

  await captureDebugSnapshot(page, `${STEP_NAME}-no-otp-button`, debugDir, networkLogger);
  return {
    ok: false,
    nextUrl: page.url(),
    error: openaiPassword
      ? "Could not switch to OTP flow and password login also failed"
      : "No OTP switch button found and no OPENAI_PASSWORD provided",
  };
}

// ── Email entry page: fill email + click Continue ──

async function handleEmailEntryPage(
  page: Page,
  opts: { debugDir: string; email: string; timeoutMs: number; verbose: boolean; networkLogger: any; openaiPassword?: string }
): Promise<StepResult> {
  const { debugDir, email, timeoutMs, verbose, networkLogger, openaiPassword } = opts;

  log(`Step C: entering email ${maskEmail(email)}...`, verbose);

  // Fill email — try selectors in priority order
  let filled = false;

  for (const selector of [
    'input[name="email"][type="email"]',
    'input[name="email"]',
    'input[autocomplete="email"]',
  ]) {
    try {
      const input = page.locator(selector).first();
      if ((await input.count()) > 0) {
        await input.fill(email, { timeout: timeoutMs });
        filled = true;
        break;
      }
    } catch {}
  }

  if (!filled) {
    try {
      const input = page.getByPlaceholder("Email address");
      if ((await input.count()) > 0) {
        await input.fill(email, { timeout: timeoutMs });
        filled = true;
      }
    } catch {}
  }

  if (!filled) {
    await captureDebugSnapshot(page, `${STEP_NAME}-no-email-input`, debugDir, networkLogger);
    return { ok: false, nextUrl: page.url(), error: "Email input not found on OpenAI auth page" };
  }

  // Click Continue
  log("Step C: clicking Continue...", verbose);

  const continueSelectors = [
    'button[name="intent"][value="email"]',
    'button[type="submit"]',
  ];

  for (const selector of continueSelectors) {
    try {
      const btn = page.locator(selector).first();
      if ((await btn.count()) > 0) {
        const requestTimestamp = Date.now();
        await btn.click({ timeout: timeoutMs });

        // Wait for redirect — could be email-verification or password page
        log("Step C: waiting for redirect...", verbose);
        try {
          await page.waitForURL(
            (url) => {
              const href = url.toString();
              return href.includes("email-verification") || href.includes("/log-in/password") || href.includes("/create-account");
            },
            { timeout: timeoutMs }
          );
        } catch {}

        await page.waitForTimeout(2_000);

        // If we landed on the password page (login or create-account), handle it
        if (page.url().includes("/log-in/password") || page.url().includes("/create-account/password")) {
          log(`Step C: redirected to password page (${page.url()}), switching to OTP flow...`, verbose);
          return await handlePasswordPage(page, { debugDir, timeoutMs, verbose, networkLogger, openaiPassword });
        }

        // If we're on email-verification, we're done
        if (page.url().includes("email-verification")) {
          await captureDebugSnapshot(page, `${STEP_NAME}-after`, debugDir, networkLogger);
          const nextUrl = page.url();
          log(`Step C: done → ${nextUrl}`, verbose);
          return { ok: true, nextUrl, requestTimestamp };
        }

        // Try the generic Continue role selector
        break;
      }
    } catch {}
  }

  // Fallback: try role-based Continue button
  try {
    const btn = page.getByRole("button", { name: /continue/i }).first();
    if ((await btn.count()) > 0) {
      const requestTimestamp = Date.now();
      await btn.click({ timeout: timeoutMs });

      await page.waitForTimeout(3_000);

      // Check where we ended up
      if (page.url().includes("/log-in/password") || page.url().includes("/create-account/password")) {
        return await handlePasswordPage(page, { debugDir, timeoutMs, verbose, networkLogger, openaiPassword });
      }

      if (page.url().includes("email-verification")) {
        await captureDebugSnapshot(page, `${STEP_NAME}-after`, debugDir, networkLogger);
        return { ok: true, nextUrl: page.url(), requestTimestamp };
      }

      // Wait for the email-verification redirect
      try {
        await page.waitForURL("**/auth.openai.com/email-verification**", { timeout: timeoutMs });
        await captureDebugSnapshot(page, `${STEP_NAME}-after`, debugDir, networkLogger);
        return { ok: true, nextUrl: page.url(), requestTimestamp };
      } catch {}
    }
  } catch {}

  // Check if we ended up on email-verification anyway
  if (page.url().includes("email-verification")) {
    await captureDebugSnapshot(page, `${STEP_NAME}-after`, debugDir, networkLogger);
    return { ok: true, nextUrl: page.url(), requestTimestamp: Date.now() };
  }

  // Check for error messages
  let pageError: string | undefined;
  try {
    const alert = page.locator('[role="alert"], [class*="error"]').first();
    if ((await alert.count()) > 0) {
      pageError = (await alert.textContent()) ?? undefined;
    }
  } catch {}

  await captureDebugSnapshot(page, `${STEP_NAME}-no-continue`, debugDir, networkLogger);

  return {
    ok: false,
    nextUrl: page.url(),
    error: pageError
      ? `Page error: ${pageError}`
      : "Continue button not found on OpenAI auth page",
  };
}
