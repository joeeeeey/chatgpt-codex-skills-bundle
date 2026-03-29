import fs from "node:fs";
import path from "node:path";

import { chromium } from "playwright";
import type { BrowserContext } from "playwright";

export async function launchWithAccount(
  accountDir: string,
  opts: { channel?: string; executablePath?: string; headless?: boolean } = {}
): Promise<BrowserContext> {
  const { channel, executablePath, headless = false } = opts;

  const args = [
    "--disable-blink-features=AutomationControlled",
    "--disable-features=IsolateOrigins,site-per-process",
  ];

  if (process.platform === "linux") {
    args.push(
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--force-device-scale-factor=0.65"
    );
  }

  const launchOptions: Parameters<typeof chromium.launchPersistentContext>[1] = {
    headless,
    ignoreDefaultArgs: ["--enable-automation"],
    args,
  };

  if (channel) (launchOptions as any).channel = channel;
  if (executablePath) launchOptions.executablePath = executablePath;

  const resolvedAccountDir = path.resolve(accountDir);
  let userDataDir = resolvedAccountDir;

  if (process.platform === "linux") {
    const vmProfileDir = path.join(resolvedAccountDir, "vm-profile");
    try {
      fs.mkdirSync(vmProfileDir, { recursive: true });
    } catch {}
    userDataDir = vmProfileDir;
  }

  const context = await chromium.launchPersistentContext(userDataDir, launchOptions);

  // On Linux, inject cookies from storage_state.json via addCookies().
  // The storageState launch option doesn't work reliably with Chrome channel
  // persistent contexts (Chrome encrypts its cookie store).
  if (process.platform === "linux") {
    const storageStatePath = path.join(resolvedAccountDir, "storage_state.json");
    try {
      if (fs.existsSync(storageStatePath)) {
        const state = JSON.parse(fs.readFileSync(storageStatePath, "utf-8"));
        if (Array.isArray(state.cookies) && state.cookies.length > 0) {
          await context.addCookies(state.cookies);
        }
      }
    } catch {}
  }

  return context;
}
