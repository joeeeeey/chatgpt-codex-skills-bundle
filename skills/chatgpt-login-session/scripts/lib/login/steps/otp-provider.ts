/**
 * OTP Provider abstraction.
 *
 * Defines the contract that any OTP extraction backend must satisfy.
 * The orchestrator (auto.ts) calls `resolveCredentials` once to validate
 * that the provider has what it needs, then calls `fetchOtp` in Step D.
 */

import { createMailComOtpProvider } from "./mail-otp";
import { createMailsBlogOtpProvider } from "./mails-blog-otp";

// ── Shared types ──

/** Browser launch options — providers that open their own browser use these. */
export interface BrowserOptions {
  headless?: boolean;
  channel?: string;
  executablePath?: string;
  /** Proxy URL for the OTP browser (e.g. socks5://user:pass@host:port). */
  proxy?: string;
}

/** What every provider receives when asked to fetch an OTP. */
export interface OtpFetchOptions {
  /** Timestamp (Date.now()) when Step C triggered the OTP email. */
  requestTimestamp: number;
  debugDir: string;
  /** Overall timeout in ms. Provider chooses its own default. */
  timeoutMs?: number;
  verbose?: boolean;
  browser?: BrowserOptions;
}

/** Uniform result from any provider. */
export interface OtpResult {
  ok: boolean;
  /** The OTP code (e.g. 6 digits), if extraction succeeded. */
  code?: string;
  error?: string;
  /** Provider-specific metadata for debugging (e.g. mail subject). */
  meta?: Record<string, unknown>;
}

/** Raw credentials dict loaded from env vars / .env files. */
export type RawCredentials = Record<string, string>;

// ── Provider interface ──

export interface OtpProvider {
  /** Short identifier used in logs and CLI flags. E.g. "mail.com", "outlook". */
  readonly name: string;

  /**
   * Validate and narrow raw credentials into whatever this provider needs.
   * Throws with a human-readable message if required keys are missing.
   *
   * Called once at startup, before Step D. The returned opaque object is
   * stored by the orchestrator and passed back via `fetchOtp`.
   */
  resolveCredentials(raw: RawCredentials): unknown;

  /**
   * Extract the OTP code.
   *
   * `credentials` is the object returned by this provider's own
   * `resolveCredentials` — the orchestrator never inspects it.
   */
  fetchOtp(credentials: unknown, opts: OtpFetchOptions): Promise<OtpResult>;
}

// ── Known provider env-var keys (for credential loading) ──

/** Maps provider name → env-var keys it needs. Used by loadCredentials. */
export const PROVIDER_ENV_KEYS: Record<string, string[]> = {
  "mail.com": ["CHATGPT_EMAIL", "MAIL_COM_PASSWORD"],
  "mails.blog": ["CHATGPT_EMAIL"],
};

// ── Factory ──

const PROVIDERS: Record<string, () => OtpProvider> = {
  "mail.com": createMailComOtpProvider,
  "mails.blog": createMailsBlogOtpProvider,
};

/** Default provider when none is specified. */
export const DEFAULT_PROVIDER_NAME = "mail.com";

/**
 * Create an OTP provider by name.
 *
 * @throws if the name is not recognised.
 */
export function createOtpProvider(name: string = DEFAULT_PROVIDER_NAME): OtpProvider {
  const factory = PROVIDERS[name];
  if (!factory) {
    const known = Object.keys(PROVIDERS).join(", ");
    throw new Error(`Unknown OTP provider "${name}". Known providers: ${known}`);
  }
  return factory();
}
