/**
 * Step D — mails.blog: API-based OTP extraction for hotmail.com accounts.
 *
 * Unlike the mail.com provider which launches a browser to log into webmail,
 * this provider uses pure HTTP requests to a self-hosted OTP extraction
 * service. No browser / Playwright dependency.
 *
 * Flow:
 *   1. POST /get_mail { email } → { task_id }
 *   2. Poll GET /task/<task_id> → { status, result }
 *   3. Return OTP code when status === "completed"
 */

import type {
  OtpProvider,
  OtpFetchOptions,
  OtpResult,
  RawCredentials,
} from "./otp-provider";

// ── Types ──

export interface MailsBlogCredentials {
  email: string;
  baseUrl: string;
}

interface MailsBlogSubmitResponse {
  status: string;
  task_id: string;
}

interface MailsBlogTaskResponse {
  status: string;
  result?: string;
  error?: string;
}

// ── Constants ──

const DEFAULT_BASE_URL = "https://mails.blog";
const POLL_INTERVAL_MS = 3_500;
const OTP_REGEX = /^\d{6}$/;
const MIN_DELAY_AFTER_TRIGGER_MS = 5_000;
const SUBMIT_MAX_RETRIES = 5;
const SUBMIT_RETRY_DELAY_MS = 5_000;

// ── Core fetch logic ──

export async function fetchMailsBlogOtp(opts: {
  email: string;
  baseUrl: string;
  requestTimestamp?: number;
  timeoutMs?: number;
  verbose?: boolean;
}): Promise<OtpResult> {
  const { email, baseUrl, requestTimestamp, timeoutMs = 90_000, verbose = false } = opts;
  const deadline = Date.now() + timeoutMs;

  // Wait for email delivery — give the email server time to deliver the OTP
  if (requestTimestamp) {
    const elapsed = Date.now() - requestTimestamp;
    const waitMs = MIN_DELAY_AFTER_TRIGGER_MS - elapsed;
    if (waitMs > 0) {
      if (verbose) console.log(`[mails.blog] waiting ${(waitMs / 1000).toFixed(1)}s for email delivery...`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  // Step 1: POST /get_mail — with retry for transient failures (email not yet delivered)
  let submitData: MailsBlogSubmitResponse | undefined;

  for (let attempt = 1; attempt <= SUBMIT_MAX_RETRIES; attempt++) {
    if (verbose) console.log(`[mails.blog] submitting email to ${baseUrl} (attempt ${attempt}/${SUBMIT_MAX_RETRIES})...`);

    const submitRes = await fetch(`${baseUrl}/get_mail`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account: email }),
    });

    if (submitRes.ok) {
      submitData = (await submitRes.json()) as MailsBlogSubmitResponse;
      break;
    }

    const statusText = `${submitRes.status} ${submitRes.statusText}`;
    let errorBody = "";
    try { errorBody = await submitRes.text(); } catch {}
    if (verbose) console.log(`[mails.blog] attempt ${attempt} failed: ${statusText}${errorBody ? ` — ${errorBody}` : ""}`);

    // Only retry on 4xx/5xx that might be transient (email not delivered yet)
    if (attempt < SUBMIT_MAX_RETRIES && Date.now() + SUBMIT_RETRY_DELAY_MS < deadline) {
      if (verbose) console.log(`[mails.blog] retrying in ${SUBMIT_RETRY_DELAY_MS / 1000}s...`);
      await new Promise((r) => setTimeout(r, SUBMIT_RETRY_DELAY_MS));
    } else {
      return {
        ok: false,
        error: `mails.blog: POST /get_mail failed after ${attempt} attempts: ${statusText}`,
      };
    }
  }

  if (!submitData?.task_id) {
    return {
      ok: false,
      error: "mails.blog: POST /get_mail response missing task_id",
    };
  }

  if (verbose) console.log(`[mails.blog] task_id=${submitData.task_id}, polling...`);

  // Step 2: Poll GET /task/<task_id>
  let pollCount = 0;
  while (Date.now() < deadline) {
    pollCount++;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));

    if (verbose) console.log(`[mails.blog] poll ${pollCount} — GET /task/${submitData.task_id}`);

    let taskData: MailsBlogTaskResponse;
    try {
      const taskRes = await fetch(`${baseUrl}/task/${submitData.task_id}`);
      if (!taskRes.ok) {
        if (verbose) console.log(`[mails.blog] poll ${pollCount} HTTP error: ${taskRes.status}`);
        continue;
      }
      taskData = (await taskRes.json()) as MailsBlogTaskResponse;
    } catch (err: any) {
      if (verbose) console.log(`[mails.blog] poll ${pollCount} network error: ${err?.message}`);
      continue;
    }

    if (taskData.status === "completed") {
      const code = taskData.result?.trim();
      if (!code || !OTP_REGEX.test(code)) {
        return {
          ok: false,
          error: `mails.blog: completed but result is not a 6-digit code: "${code}"`,
        };
      }
      if (verbose) console.log("[mails.blog] OTP extracted successfully");
      return {
        ok: true,
        code,
        meta: { taskId: submitData.task_id, polls: pollCount },
      };
    }

    if (taskData.status === "pending" || taskData.status === "processing") {
      if (verbose) console.log(`[mails.blog] poll ${pollCount} — status: ${taskData.status}, continuing...`);
      continue;
    }

    // Failed or unknown status — treat as error
    return {
      ok: false,
      error: `mails.blog: task ${taskData.status}: ${taskData.error || taskData.result || "(no details)"}`,
    };
  }

  return {
    ok: false,
    error: `mails.blog: timeout after ${timeoutMs / 1_000}s (${pollCount} polls)`,
  };
}

// ── Provider adapter ──

export function createMailsBlogOtpProvider(): OtpProvider {
  return {
    name: "mails.blog",

    resolveCredentials(raw: RawCredentials): MailsBlogCredentials {
      const email = raw.CHATGPT_EMAIL;
      if (!email) {
        throw new Error(
          "mails.blog OTP provider requires CHATGPT_EMAIL.\n" +
          "Set it as env var, in --secrets-file, or in the account .env."
        );
      }
      const baseUrl =
        raw.MAILS_BLOG_URL || process.env.MAILS_BLOG_URL || DEFAULT_BASE_URL;
      return { email, baseUrl };
    },

    async fetchOtp(credentials: unknown, opts: OtpFetchOptions): Promise<OtpResult> {
      const { email, baseUrl } = credentials as MailsBlogCredentials;
      return fetchMailsBlogOtp({
        email,
        baseUrl,
        requestTimestamp: opts.requestTimestamp,
        timeoutMs: opts.timeoutMs,
        verbose: opts.verbose,
      });
      // NOTE: opts.browser is intentionally ignored — this provider is API-only.
    },
  };
}
