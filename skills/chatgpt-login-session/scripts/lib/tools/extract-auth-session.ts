/**
 * Extract ChatGPT auth session token for account renewal.
 *
 * Usage:
 *   npx ts-node src/tools/extract-auth-session.ts --account data/accounts/account-your-email@example.com
 *   npx ts-node src/tools/extract-auth-session.ts --account data/accounts/account-your-email@example.com --out data/accounts/account-your-email@example.com/session.json
 *   run extract-auth-session against your account directory
 *
 * What it does:
 *   1. Launches browser with the account's saved profile (persistent context)
 *   2. Navigates to https://chatgpt.com/api/auth/session
 *   3. Reads the full JSON response
 *   4. Saves it to <account-dir>/session.json by default
 *   5. Also prints the JSON response to stdout for piping / inspection
 *   6. Closes the browser
 *
 * The output JSON contains the auth token needed for account renewal.
 */

import * as fs from 'node:fs';
import * as path from 'path';
import { saveChatgptSessionFromContext } from '../chatgpt/auth-session';
import { launchWithAccount } from '../browser/launchWithAccount';

function getArg(flag: string): string | undefined {
  const argv = process.argv;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith(flag + '=')) return argv[i].substring(flag.length + 1);
  }
  return undefined;
}

async function main() {
  const accountDir = getArg('--account');
  const channel = getArg('--channel') || 'chrome';
  const headless = (getArg('--headless') || '0') !== '0';
  const printStdout = (getArg('--stdout') || '1') !== '0';

  if (!accountDir) {
    console.error('Usage: npx ts-node src/tools/extract-auth-session.ts --account <account-dir>');
    console.error('  e.g. --account data/accounts/account-your-email@example.com');
    process.exit(1);
  }

  const resolvedDir = path.resolve(accountDir);
  const outPath = path.resolve(getArg('--out') || path.join(resolvedDir, 'session.json'));
  console.error(`[auth-session] Launching browser for ${path.basename(resolvedDir)}...`);

  const context = await launchWithAccount(resolvedDir, { channel, headless });

  try {
    console.error('[auth-session] Fetching https://chatgpt.com/api/auth/session via request context...');
    const json = await saveChatgptSessionFromContext(context, outPath);
    console.error(`[auth-session] Saved session JSON to ${outPath}`);
    if (printStdout) {
      // Output to stdout (clean JSON, no log prefixes)
      console.log(JSON.stringify(json, null, 2));
    }

    console.error('[auth-session] Done.');
  } catch (err: any) {
    console.error(`[auth-session] Error: ${err?.message || err}`);
    process.exit(1);
  } finally {
    await context.close();
  }
}

main();
