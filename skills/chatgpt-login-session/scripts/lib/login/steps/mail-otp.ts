/**
 * Step D — mail.com: auto-login + extract OpenAI OTP
 *
 * Launches a **separate** (non-persistent) Playwright browser, logs into
 * mail.com, finds the latest OpenAI verification-code email, and extracts
 * the 6-digit OTP.
 *
 * The separate browser avoids cookie/session conflicts with the main ChatGPT browser context.
 */

import { chromium } from "playwright";
import type { Frame, Page } from "playwright";

import { captureDebugSnapshot, setupNetworkLogger, maskEmail, log } from "../debug";
import type { OtpProvider, OtpFetchOptions, OtpResult, RawCredentials } from "./otp-provider";

// ── Types ──

export interface MailOtpOptions {
  /** mail.com email address (same as the OpenAI login email). */
  email: string;
  /** mail.com password. */
  password: string;
  /** Timestamp (Date.now()) of the Step C "Continue" click. */
  requestTimestamp: number;
  debugDir: string;
  /** Overall timeout in ms (default 90 000). */
  timeoutMs?: number;
  /** How often to refresh inbox in ms (default 5 000). */
  pollIntervalMs?: number;
  /** Max number of inbox refreshes (default 12). */
  maxPolls?: number;
  /** Run mail.com browser headless? (default true). */
  headless?: boolean;
  /** Browser channel (e.g. "chrome") — uses system Chrome instead of bundled Chromium. */
  channel?: string;
  /** Explicit path to browser executable. */
  executablePath?: string;
  /**
   * Proxy URL for mail.com access (residential IP required to avoid 429).
   * Accepts socks5:// or http:// URLs with auth. SOCKS5 auth is auto-converted
   * to HTTP CONNECT since Chromium doesn't support SOCKS5 authentication.
   */
  proxy?: string;
  verbose?: boolean;
}

export interface MailOtpResult {
  ok: boolean;
  /** The 6-digit OTP, if extracted. */
  code?: string;
  error?: string;
  /** Subject of the matched email, for debugging. */
  mailSubject?: string;
}

export interface MailComLoginCheckResult {
  ok: boolean;
  error?: string;
}

// ── Constants ──

const STEP_NAME = "step-04-mail-com-otp";

// mail.com sometimes uses a direct login URL that shows email+password fields
// without needing to click the header "Log in" link.
const MAIL_COM_LOGIN_URL = "https://www.mail.com/int/";

const OTP_REGEX = /\b(\d{6})\b/;
const OTP_KEYWORDS = /verification code|verify|temporary|验证码|代码|one-time/i;
const SENDER_KEYWORDS = /openai|chatgpt/i;

// ── Date helpers ──

/** Max age (in ms) for an OTP email to be considered fresh. */
const MAX_OTP_AGE_MS = 5 * 60 * 1_000; // 5 minutes

function isSupportPage(page: Page): boolean {
  const url = page.url().toLowerCase();
  return url.includes("support.mail.com") || url.includes("help center");
}

async function hasInboxUi(page: Page): Promise<boolean> {
  try {
    if (findMailFrame(page)) return true;
  } catch {}

  const selectors = [
    "#mail-list tbody tr",
    "iframe[name='mail']",
    "[class*='mail-list']",
    "[class*='folder']",
    "text=Inbox",
  ];

  for (const selector of selectors) {
    try {
      const loc = page.locator(selector).first();
      if (await loc.isVisible({ timeout: 1_500 }).catch(() => false)) return true;
      if ((await loc.count().catch(() => 0)) > 0) return true;
    } catch {}
  }

  return false;
}

/**
 * Detect stale OpenAI emails by parsing the date shown in the mail.com row text.
 * mail.com shows:
 *   - Today's emails: time only, e.g. "1:23 PM" (no date → always fresh)
 *   - Older emails: "M/D/YYYY" format, e.g. "1/17/2026"
 * Returns true if the email is definitely too old.
 */
function isStaleEmail(rowText: string, requestTimestamp: number, verbose: boolean): boolean {
  // Match M/D/YYYY or MM/DD/YYYY pattern
  const dateMatch = rowText.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (!dateMatch) {
    // No date found — likely today's email (shows time only) → treat as fresh
    return false;
  }

  const [, month, day, year] = dateMatch;
  const emailDate = new Date(Number(year), Number(month) - 1, Number(day));
  const requestDate = new Date(requestTimestamp);

  // Compare dates (strip time): if the email date is before the request date, it's stale
  const emailDay = new Date(emailDate.getFullYear(), emailDate.getMonth(), emailDate.getDate()).getTime();
  const requestDay = new Date(requestDate.getFullYear(), requestDate.getMonth(), requestDate.getDate()).getTime();

  if (emailDay < requestDay) {
    if (verbose) {
      log(`Step D.3: skipping stale OpenAI email from ${month}/${day}/${year} (request was ${requestDate.toISOString().slice(0, 10)})`, true);
    }
    return true;
  }

  return false;
}

// ── Main ──

export async function fetchMailComOtp(opts: MailOtpOptions): Promise<MailOtpResult> {
  const {
    email,
    password,
    requestTimestamp,
    debugDir,
    timeoutMs = 90_000,
    pollIntervalMs = 5_000,
    maxPolls = 12,
    headless = true,
    channel,
    executablePath,
    proxy,
    verbose = false,
  } = opts;

  log(`Step D: fetching OTP from mail.com for ${maskEmail(email)}...`, verbose);

  // Parse proxy URL — convert socks5:// to http:// for Playwright compatibility
  let proxyConfig: { server: string; username?: string; password?: string } | undefined;
  if (proxy) {
    try {
      // socks5://user:pass@host:port → http://host:port + separate auth
      const url = new URL(proxy.replace(/^socks5:\/\//, "http://"));
      proxyConfig = {
        server: `http://${url.hostname}:${url.port}`,
        username: url.username || undefined,
        password: url.password || undefined,
      };
      log(`Step D: using proxy ${url.hostname}:${url.port}`, verbose);
    } catch (e: any) {
      log(`Step D: invalid proxy URL: ${proxy} — ${e.message}`, verbose);
    }
  }

  const browser = await chromium.launch({
    headless,
    channel,
    executablePath,
    proxy: proxyConfig,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-features=IsolateOrigins,site-per-process",
      ...(process.platform === "linux"
        ? ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"]
        : []),
    ],
  });

  let page: Page | null = null;

  try {
    const context = await browser.newContext();
    page = await context.newPage();
    const networkLogger = setupNetworkLogger(page);

    // ── D.1 + D.2: Navigate to mail.com and log in ──
    const loginResult = await loginToMailCom(page, email, password, {
      debugDir,
      timeoutMs,
      verbose,
    });
    if (!loginResult.ok) {
      await captureDebugSnapshot(page, `${STEP_NAME}-login-failed`, debugDir, networkLogger);
      return { ok: false, error: loginResult.error };
    }

    // ── D.3: Find OpenAI OTP email ──
    log("Step D: searching inbox for OpenAI verification email...", verbose);
    await captureDebugSnapshot(page, `${STEP_NAME}-inbox`, debugDir, networkLogger);

    const otpResult = await pollForOtpEmail(page, {
      requestTimestamp,
      maxPolls,
      pollIntervalMs,
      debugDir,
      verbose,
    });

    await captureDebugSnapshot(page, `${STEP_NAME}-result`, debugDir, networkLogger);

    if (!otpResult.ok) {
      return otpResult;
    }

    log(`Step D: OTP extracted successfully`, verbose);
    return otpResult;
  } catch (error: any) {
    if (page) {
      await captureDebugSnapshot(page, `${STEP_NAME}-error`, debugDir).catch(() => {});
    }
    return { ok: false, error: error?.message || String(error) };
  } finally {
    await browser.close().catch(() => {});
  }
}

export async function preflightMailComLogin(opts: {
  email: string;
  password: string;
  debugDir: string;
  timeoutMs?: number;
  headless?: boolean;
  channel?: string;
  executablePath?: string;
  proxy?: string;
  verbose?: boolean;
}): Promise<MailComLoginCheckResult> {
  const {
    email,
    password,
    debugDir,
    timeoutMs = 60_000,
    headless = true,
    channel,
    executablePath,
    proxy,
    verbose = false,
  } = opts;

  let proxyConfig: { server: string; username?: string; password?: string } | undefined;
  if (proxy) {
    try {
      const url = new URL(proxy.replace(/^socks5:\/\//, "http://"));
      proxyConfig = {
        server: `http://${url.hostname}:${url.port}`,
        username: url.username || undefined,
        password: url.password || undefined,
      };
    } catch {}
  }

  const browser = await chromium.launch({
    headless,
    channel,
    executablePath,
    proxy: proxyConfig,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-features=IsolateOrigins,site-per-process",
      ...(process.platform === "linux"
        ? ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"]
        : []),
    ],
  });

  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const result = await loginToMailCom(page, email, password, { debugDir, timeoutMs, verbose });
    await context.close().catch(() => {});
    return result;
  } catch (error: any) {
    return { ok: false, error: error?.message || String(error) };
  } finally {
    await browser.close().catch(() => {});
  }
}

// ── Login ──

async function loginToMailCom(
  page: Page,
  email: string,
  password: string,
  opts: { debugDir: string; timeoutMs: number; verbose: boolean }
): Promise<{ ok: boolean; error?: string }> {
  const { debugDir, timeoutMs, verbose } = opts;

  try {
    log("Step D.1: navigating to mail.com...", verbose);
    await page.goto(MAIL_COM_LOGIN_URL, { waitUntil: "domcontentloaded", timeout: timeoutMs });

    // Wait for the page to stabilize
    await page.waitForTimeout(3_000);

    // Dismiss cookie consent dialog if present
    // mail.com uses a consent iframe (permission-core-iframe) or direct buttons
    try {
      // Strategy 1: consent iframe (GDPR regions)
      const consentIframe = page.frameLocator('.permission-core-iframe, iframe[title*="Cookie"]');
      for (const btnText of ['Accept all', 'Agree and continue', 'OK', 'Accept']) {
        try {
          const btn = consentIframe.getByRole('button', { name: new RegExp(btnText, 'i') }).first();
          if (await btn.isVisible({ timeout: 2_000 }).catch(() => false)) {
            log(`Step D.1: dismissing consent iframe (${btnText})...`, verbose);
            await btn.click({ timeout: 5_000 });
            await page.waitForTimeout(3_000);
            break;
          }
        } catch {}
      }

      // Strategy 2: direct page buttons
      for (const selector of [
        'button:has-text("Agree and continue")',
        'button:has-text("Accept all")',
        '#consentAcceptAll',
      ]) {
        try {
          const btn = page.locator(selector).first();
          if (await btn.isVisible({ timeout: 1_000 }).catch(() => false)) {
            log("Step D.1: dismissing consent dialog (direct button)...", verbose);
            await btn.click({ timeout: 5_000 });
            await page.waitForTimeout(2_000);
            break;
          }
        } catch {}
      }
    } catch {}

    // After consent, page might redirect — wait and re-check
    await page.waitForTimeout(2_000);
    if (page.url().includes("consentpage")) {
      // Still on consent page — try reloading
      await page.goto(MAIL_COM_LOGIN_URL, { waitUntil: "domcontentloaded", timeout: timeoutMs });
      await page.waitForTimeout(3_000);
    }

    await captureDebugSnapshot(page, `${STEP_NAME}-home`, debugDir);

    // Prefer a directly visible form first. On some mail.com variants the
    // homepage already exposes the login form; clicking the top-right "Log in"
    // can redirect to Help Center instead of opening the mailbox flow.
    const visibleEmailInput = page.locator('#login-email, input[name="username"]').first();
    if (!(await visibleEmailInput.isVisible().catch(() => false))) {
      log("Step D.1: clicking Log in on mail.com...", verbose);
      let clicked = false;

      for (const selector of [
        '#login-button',
        'a[aria-label="Log in"]',
        'a:has-text("Log in")',
      ]) {
        try {
          const btn = page.locator(selector).first();
          if (await btn.isVisible().catch(() => false)) {
            await btn.click({ timeout: 10_000 });
            clicked = true;
            break;
          }
        } catch {}
      }

      if (!clicked) {
        return { ok: false, error: "Log in button/link not found on mail.com" };
      }

      // Wait for the login form to become visible
      await page.waitForTimeout(3_000);
    }

    // ── D.2: Fill email + password ──
    log("Step D.2: filling credentials...", verbose);

    // Wait for email input to be visible (the form may animate open)
    const EMAIL_SELECTOR = '#login-email, input[name="username"]';
    try {
      await page.waitForSelector(EMAIL_SELECTOR, { state: "visible", timeout: 10_000 });
    } catch {
      // Form might be on a different page after clicking — check current state
      await captureDebugSnapshot(page, `${STEP_NAME}-after-login-click`, debugDir);
    }

    // Email
    let emailFilled = false;
    for (const selector of ['#login-email', 'input[name="username"]', 'input[autocomplete="username"]']) {
      try {
        const input = page.locator(selector).first();
        if ((await input.isVisible()) === true) {
          await input.fill(email, { timeout: 5_000 });
          emailFilled = true;
          break;
        }
      } catch {}
    }
    if (!emailFilled) {
      return { ok: false, error: "Email input not found on mail.com login form" };
    }

    // Password
    let passwordFilled = false;
    for (const selector of ['#login-password', 'input[name="password"]', 'input[type="password"]']) {
      try {
        const input = page.locator(selector).first();
        if ((await input.isVisible()) === true) {
          await input.fill(password, { timeout: 5_000 });
          passwordFilled = true;
          break;
        }
      } catch {}
    }
    if (!passwordFilled) {
      return { ok: false, error: "Password input not found on mail.com login form" };
    }

    // Submit
    log("Step D.2: submitting login...", verbose);
    let submitted = false;
    for (const selector of ['button.login-submit', 'button[type="submit"]']) {
      try {
        const btn = page.locator(selector).first();
        if ((await btn.count()) > 0) {
          await btn.click({ timeout: 5_000 });
          submitted = true;
          break;
        }
      } catch {}
    }
    if (!submitted) {
      return { ok: false, error: "Submit button not found on mail.com login form" };
    }

    // Wait for inbox to load — mail.com usually redirects to the webmail interface
    log("Step D.2: waiting for inbox to load...", verbose);
    try {
      await page.waitForURL(
        (url) => {
          const href = url.toString().toLowerCase();
          return href.includes("mail") && !href.includes("login") && !href.includes("support.mail.com");
        },
        { timeout: 20_000 }
      );
    } catch {
      // URL check failed — see if we can detect the inbox by DOM
      await page.waitForTimeout(3_000);
    }

    await captureDebugSnapshot(page, `${STEP_NAME}-inbox-loaded`, debugDir);

    if (isSupportPage(page)) {
      return {
        ok: false,
        error: "mail.com redirected to Help Center after submit (likely login blocked, credentials rejected, or current IP flagged)",
      };
    }

    // Check for HTTP 429 rate limiting — mail.com returns raw JSON error
    try {
      const bodyText = (await page.locator("body").textContent({ timeout: 3_000 })) ?? "";
      if (bodyText.includes('"429"') || bodyText.includes("Too Many Requests")) {
        return { ok: false, error: "mail.com rate limited (429 Too Many Requests) — wait before retrying" };
      }
    } catch {}

    // Check for login error messages
    try {
      const errorEl = page.locator('.login-error, [class*="error-message"], [role="alert"]').first();
      if ((await errorEl.count()) > 0) {
        const errorText = await errorEl.textContent();
        if (errorText && errorText.trim().length > 0) {
          return { ok: false, error: `mail.com login error: ${errorText.trim()}` };
        }
      }
    } catch {}

    if (!(await hasInboxUi(page))) {
      return {
        ok: false,
        error: `mail.com login did not reach inbox UI (current url: ${page.url()})`,
      };
    }

    log("Step D.2: mail.com login appears successful", verbose);
    return { ok: true };
  } catch (error: any) {
    return { ok: false, error: `mail.com login failed: ${error?.message || String(error)}` };
  }
}

// ── Mail frame helpers ──

/**
 * mail.com loads the inbox inside an iframe named "mail".
 * All mail list DOM is inside this iframe, not the top-level page.
 */
function findMailFrame(page: Page): Frame | null {
  return page.frames().find(f => f.name() === "mail") ||
         page.frames().find(f => f.url().includes("3c-") && f.url().includes("mail.com")) ||
         null;
}

// ── OTP email polling ──

async function pollForOtpEmail(
  page: Page,
  opts: {
    requestTimestamp: number;
    maxPolls: number;
    pollIntervalMs: number;
    debugDir: string;
    verbose: boolean;
  }
): Promise<MailOtpResult> {
  const { requestTimestamp, maxPolls, pollIntervalMs, debugDir, verbose } = opts;

  // Wait for the mail iframe to load initially (mail.com can be slow)
  await page.waitForTimeout(8_000);

  for (let attempt = 0; attempt < maxPolls; attempt++) {
    if (attempt > 0) {
      log(`Step D.3: poll ${attempt + 1}/${maxPolls} — refreshing inbox...`, verbose);
      // Refresh by reloading the page (which reloads the mail iframe too)
      try {
        await page.reload({ waitUntil: "domcontentloaded" });
      } catch {}
      await page.waitForTimeout(pollIntervalMs + 3_000); // extra time for iframe to reload
    }

    const result = await tryExtractOtp(page, requestTimestamp, debugDir, verbose);
    if (result) return result;
  }

  return {
    ok: false,
    error: `OTP email not found after ${maxPolls} polls (${(maxPolls * pollIntervalMs) / 1_000}s)`,
  };
}

async function tryExtractOtp(
  page: Page,
  requestTimestamp: number,
  debugDir: string,
  verbose: boolean
): Promise<MailOtpResult | null> {
  try {
    // mail.com loads inbox inside an iframe named "mail"
    const mailFrame = findMailFrame(page);

    if (!mailFrame) {
      log("Step D.3: mail iframe not found, trying top-level page...", verbose);
      return tryExtractOtpFromPage(page, requestTimestamp, verbose);
    }

    // Wait for the mail frame content to load
    try {
      await mailFrame.waitForLoadState("domcontentloaded", { timeout: 10_000 });
    } catch {}

    // Wait for the mail list table to appear
    try {
      await mailFrame.waitForSelector("#mail-list tbody tr", { timeout: 10_000 });
    } catch {
      log("Step D.3: mail list table not found in iframe", verbose);
    }

    // Strategy 1: scan table rows in the mail iframe
    // The mail list is table#mail-list with tbody tr rows.
    // Each row contains sender, time, and subject text.
    // Rows with class "js-component" are ad/UI rows — skip them.
    const rows = mailFrame.locator("#mail-list tbody tr");
    const rowCount = await rows.count().catch(() => 0);

    if (rowCount > 0) {
      log(`Step D.3: found ${rowCount} rows in mail list`, verbose);

      for (let i = 0; i < Math.min(rowCount, 15); i++) {
        const row = rows.nth(i);

        // Skip ad/UI rows
        const cls = await row.getAttribute("class").catch(() => "") ?? "";
        if (cls.includes("js-component")) continue;

        const text = (await row.textContent().catch(() => "")) ?? "";
        if (!SENDER_KEYWORDS.test(text)) continue;

        // Found an OpenAI/ChatGPT email — check if it's recent enough
        // mail.com row text contains dates like "2/24/2026" or "1:23 PM" (today's emails show time only)
        if (isStaleEmail(text, requestTimestamp, verbose)) continue;

        // Try to extract OTP from row text
        // The subject often contains the code directly, e.g. "你的 ChatGPT 代码为 926440"
        log(`Step D.3: found OpenAI email row: ${text.slice(0, 80).replace(/\s+/g, " ").trim()}`, verbose);

        const match = text.match(OTP_REGEX);
        if (match) {
          const subject = text.replace(/\s+/g, " ").trim().slice(0, 80);
          log(`Step D.3: OTP extracted from mail list row`, verbose);
          return { ok: true, code: match[1], mailSubject: subject };
        }

        // OTP not in row text — click to open and look in email body
        log("Step D.3: OTP not in subject, opening email...", verbose);
        try {
          await row.click({ timeout: 5_000 });
          await page.waitForTimeout(3_000);

          const code = await extractOtpFromOpenMail(mailFrame, page, verbose);
          if (code) {
            const subject = text.replace(/\s+/g, " ").trim().slice(0, 80);
            return { ok: true, code, mailSubject: subject };
          }
        } catch {}

        // Go back to inbox list (click a navigation element or wait)
        log("Step D.3: no OTP in email body, trying next...", verbose);
        try {
          // mail.com typically has a back/inbox link
          const backBtn = mailFrame.locator('a:has-text("Inbox"), [class*="back"]').first();
          if ((await backBtn.count()) > 0) {
            await backBtn.click({ timeout: 5_000 });
            await page.waitForTimeout(2_000);
          }
        } catch {}
      }
    }

    // Strategy 2: scan subject elements directly (only if no date or today's date)
    const subjects = mailFrame.locator('[class*="subject"]');
    const subjectCount = await subjects.count().catch(() => 0);
    if (subjectCount > 0) {
      for (let i = 0; i < Math.min(subjectCount, 15); i++) {
        const subjectEl = subjects.nth(i);
        const text = (await subjectEl.textContent().catch(() => "")) ?? "";

        if (!SENDER_KEYWORDS.test(text) && !OTP_KEYWORDS.test(text)) continue;
        if (isStaleEmail(text, requestTimestamp, verbose)) continue;

        const match = text.match(OTP_REGEX);
        if (match) {
          log(`Step D.3: OTP extracted from subject element`, verbose);
          return { ok: true, code: match[1], mailSubject: text.slice(0, 80) };
        }
      }
    }

    // Strategy 3 removed — full-text scan was returning stale OTP codes from old emails.
    // Strategies 1 and 2 with date filtering are sufficient.
  } catch (error: any) {
    log(`Step D.3: error scanning inbox — ${error?.message}`, verbose);
    await captureDebugSnapshot(page, `${STEP_NAME}-scan-error`, debugDir).catch(() => {});
  }

  return null; // not found yet
}

/**
 * Fallback: scan the top-level page (or any frame) for OpenAI OTP emails
 * when the dedicated mail iframe isn't found.
 *
 * mail.com sometimes renders the inbox directly on the page (no iframe),
 * or in a differently-named iframe after UI updates.
 */
async function tryExtractOtpFromPage(target: Page | Frame, requestTimestamp: number, verbose: boolean): Promise<MailOtpResult | null> {
  try {
    // Strategy 1: look for #mail-list rows on the top-level page itself
    const rows = target.locator("#mail-list tbody tr, [class*='mail-item'], [class*='message-list'] [class*='row'], table tbody tr");
    const rowCount = await rows.count().catch(() => 0);
    if (rowCount > 0) {
      log(`Step D.3: found ${rowCount} rows on top-level page`, verbose);
      for (let i = 0; i < Math.min(rowCount, 20); i++) {
        const text = (await rows.nth(i).textContent().catch(() => "")) ?? "";
        if (!SENDER_KEYWORDS.test(text)) continue;
        if (isStaleEmail(text, requestTimestamp, verbose)) continue;
        log(`Step D.3: found OpenAI email on page: ${text.slice(0, 80).replace(/\s+/g, " ").trim()}`, verbose);
        const match = text.match(OTP_REGEX);
        if (match) {
          log(`Step D.3: OTP extracted from top-level page row`, verbose);
          return { ok: true, code: match[1], mailSubject: text.replace(/\s+/g, " ").trim().slice(0, 80) };
        }
      }
    }

    // Strategy 2: scan all frames (iframe names may have changed)
    if ('frames' in target) {
      const page = target as Page;
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        try {
          const fRows = frame.locator("#mail-list tbody tr, table tbody tr");
          const fCount = await fRows.count().catch(() => 0);
          if (fCount === 0) continue;
          log(`Step D.3: found ${fCount} rows in frame ${frame.name() || frame.url().slice(0, 60)}`, verbose);
          for (let i = 0; i < Math.min(fCount, 20); i++) {
            const text = (await fRows.nth(i).textContent().catch(() => "")) ?? "";
            if (!SENDER_KEYWORDS.test(text)) continue;
            if (isStaleEmail(text, requestTimestamp, verbose)) continue;
            const match = text.match(OTP_REGEX);
            if (match) {
              log(`Step D.3: OTP extracted from alternate frame`, verbose);
              return { ok: true, code: match[1], mailSubject: text.replace(/\s+/g, " ").trim().slice(0, 80) };
            }
          }
        } catch {}
      }
    }

    // Strategy 3: full page text scan for OpenAI + 6-digit code (last resort)
    const bodyText = (await target.locator("body").textContent().catch(() => "")) ?? "";
    if (SENDER_KEYWORDS.test(bodyText)) {
      // Find all 6-digit numbers near OpenAI/ChatGPT keywords
      const segments = bodyText.split(/\n/).filter(line => SENDER_KEYWORDS.test(line));
      for (const seg of segments) {
        if (isStaleEmail(seg, requestTimestamp, verbose)) continue;
        const match = seg.match(OTP_REGEX);
        if (match) {
          log(`Step D.3: OTP extracted from page body text`, verbose);
          return { ok: true, code: match[1], mailSubject: seg.replace(/\s+/g, " ").trim().slice(0, 80) };
        }
      }
    }
  } catch (e: any) {
    log(`Step D.3: top-level scan error — ${e?.message}`, verbose);
  }
  return null;
}

async function extractOtpFromOpenMail(
  mailFrame: Frame,
  page: Page,
  verbose: boolean
): Promise<string | null> {
  // After clicking a mail row, the email body loads in the same mail frame
  // (typically in a detail/reading pane area)
  const bodySelectors = [
    '[class*="mail-detail"]',
    '[class*="message-body"]',
    '[class*="msg-body"]',
    '[class*="reading"]',
    '[role="main"]',
    "article",
  ];

  // First check the mail frame itself
  for (const selector of bodySelectors) {
    try {
      const el = mailFrame.locator(selector).first();
      if ((await el.count()) === 0) continue;

      const bodyText = (await el.textContent()) ?? "";
      if (!OTP_KEYWORDS.test(bodyText) && !SENDER_KEYWORDS.test(bodyText)) continue;

      const match = bodyText.match(OTP_REGEX);
      if (match) {
        log(`Step D.4: extracted OTP from email body (${selector})`, verbose);
        return match[1];
      }
    } catch {}
  }

  // Check for iframes inside the mail frame (email content might be in a sub-iframe)
  try {
    const subIframes = mailFrame.locator("iframe");
    const iframeCount = await subIframes.count();
    for (let i = 0; i < iframeCount; i++) {
      try {
        const subFrame = page.frames().find(f => {
          const url = f.url();
          return url.includes("mail.com") && url.includes("blank");
        });
        if (!subFrame) continue;

        const bodyText = await subFrame.locator("body").textContent().catch(() => "");
        if (!bodyText) continue;
        if (!OTP_KEYWORDS.test(bodyText) && !SENDER_KEYWORDS.test(bodyText)) continue;

        const match = bodyText.match(OTP_REGEX);
        if (match) {
          log(`Step D.4: extracted OTP from sub-iframe`, verbose);
          return match[1];
        }
      } catch {}
    }
  } catch {}

  // Last resort: full text of mail frame
  try {
    const fullText = (await mailFrame.locator("body").textContent()) ?? "";
    const match = fullText.match(OTP_REGEX);
    if (match && SENDER_KEYWORDS.test(fullText)) {
      log(`Step D.4: extracted OTP from mail frame full text`, verbose);
      return match[1];
    }
  } catch {}

  return null;
}

// ── Provider adapter ──

export interface MailComCredentials {
  email: string;
  password: string;
}

export function createMailComOtpProvider(): OtpProvider {
  return {
    name: "mail.com",

    resolveCredentials(raw: RawCredentials): MailComCredentials {
      const email = raw.CHATGPT_EMAIL;
      const password = raw.MAIL_COM_PASSWORD;
      if (!email || !password) {
        throw new Error(
          "mail.com OTP provider requires CHATGPT_EMAIL and MAIL_COM_PASSWORD.\n" +
            "Set them as env vars, in --secrets-file, or in the account .env."
        );
      }
      return { email, password };
    },

    async fetchOtp(credentials: unknown, opts: OtpFetchOptions): Promise<OtpResult> {
      const { email, password } = credentials as MailComCredentials;
      const result = await fetchMailComOtp({
        email,
        password,
        requestTimestamp: opts.requestTimestamp,
        debugDir: opts.debugDir,
        timeoutMs: opts.timeoutMs,
        headless: opts.browser?.headless,
        channel: opts.browser?.channel,
        executablePath: opts.browser?.executablePath,
        proxy: opts.browser?.proxy,
        verbose: opts.verbose,
      });
      return {
        ok: result.ok,
        code: result.code,
        error: result.error,
        meta: result.mailSubject ? { mailSubject: result.mailSubject } : undefined,
      };
    },
  };
}
