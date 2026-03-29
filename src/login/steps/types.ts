/** Shared types for login step functions. */

export interface StepOptions {
  debugDir: string;
  /** OpenAI / mail.com email (needed by Step C). */
  email?: string;
  /** OpenAI account password — used when password page has no OTP switch. */
  openaiPassword?: string;
  /** Per-step timeout in ms (default 10 000). */
  timeoutMs?: number;
  verbose?: boolean;
}

export interface StepResult {
  ok: boolean;
  /** URL the page ended up on after this step. */
  nextUrl: string;
  error?: string;
  /**
   * Timestamp (Date.now()) when the verification-code request was sent.
   * Only set by Step C (openai-auth) after clicking Continue.
   */
  requestTimestamp?: number;
}
