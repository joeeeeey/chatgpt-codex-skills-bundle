import fs from "node:fs";
import path from "node:path";

import type { Page, Request, Response } from "playwright";

// ── Types ──

export interface DebugSnapshot {
  url: string;
  title: string;
  screenshotPath: string;
  domSnapshotPath: string;
  networkLogPath: string;
  timestamp: string;
}

export interface NetworkEntry {
  timestamp: string;
  method: string;
  url: string;
  status: number | null;
  duration_ms: number | null;
  resourceType: string;
}

export interface NetworkLogger {
  /** Stop recording and return collected entries. */
  flush(): NetworkEntry[];
}

export interface ErrorSummary {
  failedStep: string;
  error: string;
  timestamp: string;
  context: Record<string, unknown>;
}

// ── Helpers ──

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function safeWrite(filePath: string, content: string): void {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, content, "utf-8");
}

function isoCompact(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/**
 * Create a timestamped debug directory for an account.
 *
 * Layout: `<accountDir>/debug/<timestamp>/`
 */
export function createDebugDir(accountDir: string): string {
  const dir = path.join(path.resolve(accountDir), "debug", isoCompact());
  ensureDir(dir);
  return dir;
}

// ── Network Logger ──

/**
 * Attach request/response listeners to the page and record API traffic.
 *
 * Only records XHR/Fetch requests and navigation requests — static
 * resources (images, stylesheets, fonts, etc.) are skipped to keep
 * the log concise. Sensitive headers/bodies are **never** recorded.
 */
export function setupNetworkLogger(page: Page): NetworkLogger {
  const entries: NetworkEntry[] = [];
  const pending = new Map<Request, { start: number; entry: NetworkEntry }>();

  const TRACKED_TYPES = new Set(["xhr", "fetch", "document"]);

  const onRequest = (req: Request) => {
    const type = req.resourceType();
    if (!TRACKED_TYPES.has(type)) return;

    const entry: NetworkEntry = {
      timestamp: new Date().toISOString(),
      method: req.method(),
      url: req.url(),
      status: null,
      duration_ms: null,
      resourceType: type,
    };
    pending.set(req, { start: Date.now(), entry });
  };

  const onResponse = (res: Response) => {
    const p = pending.get(res.request());
    if (!p) return;
    p.entry.status = res.status();
    p.entry.duration_ms = Date.now() - p.start;
    entries.push(p.entry);
    pending.delete(res.request());
  };

  const onRequestFailed = (req: Request) => {
    const p = pending.get(req);
    if (!p) return;
    p.entry.status = -1;
    p.entry.duration_ms = Date.now() - p.start;
    entries.push(p.entry);
    pending.delete(req);
  };

  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfailed", onRequestFailed);

  return {
    flush() {
      // Move any still-pending requests into entries
      for (const [, { entry }] of pending) {
        entries.push(entry);
      }
      pending.clear();

      page.removeListener("request", onRequest);
      page.removeListener("response", onResponse);
      page.removeListener("requestfailed", onRequestFailed);

      return [...entries];
    },
  };
}

// ── Debug Snapshot ──

/**
 * Capture a full debug snapshot of the current page state.
 *
 * Saves:
 *  - `screenshot.png`
 *  - `url.txt`
 *  - `dom-snapshot.html`  (outerHTML of `<body>`, truncated to 200 KB)
 *  - `network.json`       (if a NetworkLogger is provided)
 */
export async function captureDebugSnapshot(
  page: Page,
  stepName: string,
  debugDir: string,
  networkLogger?: NetworkLogger
): Promise<DebugSnapshot> {
  const stepDir = path.join(debugDir, stepName);
  ensureDir(stepDir);

  const timestamp = new Date().toISOString();

  // URL
  let url = "";
  try {
    url = page.url();
  } catch {}
  safeWrite(path.join(stepDir, "url.txt"), url);

  // Title
  let title = "";
  try {
    title = await page.title();
  } catch {}

  // Screenshot
  const screenshotPath = path.join(stepDir, "screenshot.png");
  try {
    await page.screenshot({ path: screenshotPath, fullPage: false });
  } catch {
    // Page may have been closed / navigated away
  }

  // DOM snapshot — grab body outerHTML, cap at 200 KB
  const domSnapshotPath = path.join(stepDir, "dom-snapshot.html");
  try {
    const html = await page.evaluate(
      /* istanbul ignore next -- runs in browser context */
      () => {
        // eslint-disable-next-line no-restricted-globals
        const body = (globalThis as any).document?.body;
        if (!body) return "<empty />";
        const raw: string = body.outerHTML;
        return raw.length > 200_000 ? raw.slice(0, 200_000) + "\n<!-- truncated -->" : raw;
      }
    );
    safeWrite(domSnapshotPath, html);
  } catch {
    safeWrite(domSnapshotPath, "<!-- failed to capture DOM -->");
  }

  // Network log
  const networkLogPath = path.join(stepDir, "network.json");
  if (networkLogger) {
    const entries = networkLogger.flush();
    safeWrite(networkLogPath, JSON.stringify({ requests: entries }, null, 2));
  }

  return { url, title, screenshotPath, domSnapshotPath, networkLogPath, timestamp };
}

// ── Error Summary ──

/**
 * Write a JSON error summary when the overall flow fails.
 */
export async function writeErrorSummary(
  debugDir: string,
  failedStep: string,
  error: Error | string,
  context: Record<string, unknown> = {}
): Promise<void> {
  const summary: ErrorSummary = {
    failedStep,
    error: error instanceof Error ? error.message : String(error),
    timestamp: new Date().toISOString(),
    context,
  };
  safeWrite(path.join(debugDir, "error-summary.json"), JSON.stringify(summary, null, 2));
}

// ── Logging helpers ──

/** Mask email for safe logging. */
export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  const prefix = email.slice(0, Math.min(3, at));
  return `${prefix}***${email.slice(at)}`;
}

/** Log with `[chatgpt-login-session]` prefix. */
export function log(message: string, verbose = true): void {
  if (verbose) console.log(`[chatgpt-login-session] ${message}`);
}
