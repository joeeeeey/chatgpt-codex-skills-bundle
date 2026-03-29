import type { Page } from "playwright";

async function waitForComposerUi(page: Page, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const comboboxes = await page.getByRole("combobox").count().catch(() => 0);
    const fileInputs = await page.locator('input[type="file"]').count().catch(() => 0);
    const promptInputs = await page
      .locator('[contenteditable="true"], textarea, [role="textbox"]')
      .count()
      .catch(() => 0);
    if (comboboxes > 0 || fileInputs > 0 || promptInputs > 0) return;
    await page.waitForTimeout(500);
  }
  throw new Error("Timed out waiting for ChatGPT composer UI");
}

export type BrowserAuthCheckResult = {
  ok: boolean;
  url: string;
  title: string;
  reason: "ok" | "redirect_login" | "cloudflare_challenge" | "login_ui" | "ui_not_ready";
};

export function isLoginRedirectUrl(url: string): boolean {
  const lowered = url.toLowerCase();
  return lowered.includes("/login") || lowered.includes("/auth");
}

export function isCloudflareChallengeTitle(title: string): boolean {
  const lowered = title.toLowerCase();
  return (
    lowered.includes("just a moment") ||
    lowered.includes("checking your browser") ||
    lowered.includes("attention required") ||
    lowered.includes("verify you are human") ||
    lowered.includes("请稍候")
  );
}

async function safeTitle(page: Page): Promise<string> {
  try {
    return await page.title();
  } catch {
    return "";
  }
}

async function hasLoginUi(page: Page): Promise<boolean> {
  try {
    const button = page.getByRole("button", { name: /log in|sign in/i }).first();
    if ((await button.count().catch(() => 0)) > 0) return true;
  } catch {}

  try {
    const email = page.locator('input[type="email"], input[name="email"], input[autocomplete="email"]').first();
    if ((await email.count().catch(() => 0)) > 0) return true;
  } catch {}

  try {
    const pass = page
      .locator('input[type="password"], input[name="password"], input[autocomplete="current-password"]')
      .first();
    if ((await pass.count().catch(() => 0)) > 0) return true;
  } catch {}

  try {
    const text = page.getByText(/log in|sign in/i).first();
    if ((await text.count().catch(() => 0)) > 0) return true;
  } catch {}

  return false;
}

export async function checkBrowserAuthenticatedPage(
  page: Page,
  opts: { composerTimeoutMs?: number | undefined; requireComposerUi?: boolean | undefined } = {}
): Promise<BrowserAuthCheckResult> {
  const requireComposerUi = opts.requireComposerUi !== false;
  const composerTimeoutMs = Math.max(1_000, Number(opts.composerTimeoutMs ?? 30_000));

  const currentUrl = page.url();
  const title = await safeTitle(page);

  if (isLoginRedirectUrl(currentUrl)) {
    return { ok: false, url: currentUrl, title, reason: "redirect_login" };
  }

  if (requireComposerUi) {
    const ok = await waitForComposerUi(page, composerTimeoutMs)
      .then(() => true)
      .catch(() => false);
    if (ok) return { ok: true, url: currentUrl, title, reason: "ok" };
  }

  if (isCloudflareChallengeTitle(title)) {
    return { ok: false, url: currentUrl, title, reason: "cloudflare_challenge" };
  }

  if (await hasLoginUi(page)) {
    return { ok: false, url: currentUrl, title, reason: "login_ui" };
  }

  if (!requireComposerUi) {
    return { ok: true, url: currentUrl, title, reason: "ok" };
  }

  return { ok: false, url: currentUrl, title, reason: "ui_not_ready" };
}
