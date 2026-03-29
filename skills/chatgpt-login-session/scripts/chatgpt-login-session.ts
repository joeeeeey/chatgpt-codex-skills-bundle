/**
 * chatgpt-login-session — log into ChatGPT and persist session.json.
 *
 * Flow:
 *   1. Open chatgpt.com and detect whether already logged in
 *   2. If needed, go through ChatGPT auth -> OpenAI auth -> OTP
 *   3. Verify ChatGPT composer is available
 *   4. Save storage_state.json and session.json under the account directory
 */

import fs from 'node:fs';
import path from 'node:path';

import { checkChatgptAuthenticatedPage, extractChatgptSessionFromContext, saveChatgptSessionFromContext } from './lib/chatgpt/auth-session';
import { createDebugDir, log, maskEmail, captureDebugSnapshot, writeErrorSummary } from './lib/login/debug';
import { preflightMailComLogin } from './lib/login/steps/mail-otp';
import { createOtpProvider, DEFAULT_PROVIDER_NAME, PROVIDER_ENV_KEYS, type OtpProvider, type RawCredentials } from './lib/login/steps/otp-provider';
import { stepChatgptLogin } from './lib/login/steps/chatgpt-login';
import { stepOpenaiAuth } from './lib/login/steps/openai-auth';
import { submitOtpAndVerifyChatgpt } from './lib/login/steps/otp-submit-chatgpt';
import { launchWithAccount } from './lib/browser/launchWithAccount';

const HELP_TEXT =
  'Usage: npx ts-node skills/chatgpt-login-session/scripts/chatgpt-login-session.ts \\\n' +
  '  --account data/accounts/account-your-email@example.com \\\n' +
  '  [--otp-provider mail.com] [--otp CODE] \\\n' +
  '  [--channel chrome] [--headless 0|1] [--verbose 0|1] \\\n' +
  '  [--secrets-file path/to/.env] [--hold-ms 60000]\n\n' +
  'This logs into ChatGPT and saves session.json in the account directory.';

function getArgValue(flag: string): string | undefined {
  const argv = process.argv;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === flag) return argv[i + 1];
    if (tok.startsWith(`${flag}=`)) return tok.slice(flag.length + 1);
  }
  return undefined;
}

function parseBool(raw: string | undefined, defaultValue: boolean): boolean {
  if (!raw) return defaultValue;
  return raw !== '0' && raw.toLowerCase() !== 'false';
}

function parseEnvFile(filePath: string): Record<string, string> {
  const result: Record<string, string> = {};
  const content = fs.readFileSync(filePath, 'utf-8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

function loadCredentials(accountDir: string, providerName: string, secretsFile?: string): { email: string; raw: RawCredentials } {
  const neededKeys = PROVIDER_ENV_KEYS[providerName] ?? [];
  const allKeys = new Set([...neededKeys, 'CHATGPT_EMAIL', 'OPENAI_PASSWORD']);

  const envRaw: RawCredentials = {};
  for (const key of allKeys) {
    if (process.env[key]) envRaw[key] = process.env[key]!;
  }
  if (envRaw.CHATGPT_EMAIL && neededKeys.every((k) => envRaw[k])) {
    return { email: envRaw.CHATGPT_EMAIL, raw: envRaw };
  }

  if (secretsFile && fs.existsSync(secretsFile)) {
    const env = parseEnvFile(secretsFile);
    if (env.CHATGPT_EMAIL && neededKeys.every((k) => env[k])) {
      return { email: env.CHATGPT_EMAIL, raw: env };
    }
  }

  const accountEnvPath = path.join(path.resolve(accountDir), '.env');
  if (fs.existsSync(accountEnvPath)) {
    const env = parseEnvFile(accountEnvPath);
    if (env.CHATGPT_EMAIL && neededKeys.every((k) => env[k])) {
      return { email: env.CHATGPT_EMAIL, raw: env };
    }
  }

  const dirMatch = path.basename(accountDir).match(/^account-(?:\d{8}-)?(.+@.+)/);
  if (dirMatch) {
    const raw: RawCredentials = { CHATGPT_EMAIL: dirMatch[1] };
    for (const key of neededKeys) {
      if (process.env[key]) raw[key] = process.env[key]!;
    }
    if (neededKeys.every((k) => raw[k])) {
      return { email: dirMatch[1], raw };
    }
  }

  throw new Error(
    `Cannot determine credentials. Set CHATGPT_EMAIL + provider credentials (${neededKeys.join(', ')}) as env vars, ` +
      'or use --secrets-file, or place a .env in the account directory.'
  );
}

type ChatgptLoginState =
  | 'chatgpt_login'
  | 'openai_auth'
  | 'email_verification'
  | 'logged_in'
  | 'cloudflare_challenge'
  | 'unknown';

async function detectChatgptLoginState(page: import('playwright').Page): Promise<ChatgptLoginState> {
  const url = page.url().toLowerCase();
  const title = (await page.title().catch(() => '')).toLowerCase();
  if (title.includes('just a moment') || title.includes('checking your browser') || title.includes('请稍候')) {
    return 'cloudflare_challenge';
  }
  if (url.includes('auth.openai.com/email-verif') || url.includes('auth.openai.com/mfa-challenge')) return 'email_verification';
  if (url.includes('auth.openai.com')) return 'openai_auth';
  if (url.includes('chatgpt.com/auth/login')) return 'chatgpt_login';
  const auth = await checkChatgptAuthenticatedPage(page, { composerTimeoutMs: 8_000 });
  if (auth.ok) return 'logged_in';
  return 'unknown';
}

async function fetchOtp(
  provider: OtpProvider,
  otpCredentials: unknown,
  requestTimestamp: number,
  debugDir: string,
  browserOpts: { headless: boolean; channel?: string; executablePath?: string; proxy?: string },
  verbose: boolean
): Promise<string> {
  const result = await provider.fetchOtp(otpCredentials, {
    requestTimestamp,
    debugDir,
    timeoutMs: 90_000,
    verbose,
    browser: browserOpts,
  });
  if (!result.ok || !result.code) {
    throw new Error(`OTP fetch failed: ${result.error || 'unknown error'}`);
  }
  return result.code;
}

async function main(): Promise<void> {
  if (getArgValue('--help') || process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(HELP_TEXT);
    process.exit(0);
  }

  const accountDir = getArgValue('--account');
  const channel = getArgValue('--channel') || 'chrome';
  const executablePath = getArgValue('--executable');
  const headless = parseBool(getArgValue('--headless'), false);
  const verbose = parseBool(getArgValue('--verbose'), false);
  const holdMs = Number(getArgValue('--hold-ms') || '0') || 0;
  const secretsFile = getArgValue('--secrets-file');
  const manualOtp = getArgValue('--otp');
  const proxyUrl = getArgValue('--proxy') || process.env.PROXY || process.env.MAIL_PROXY || undefined;
  const providerName = getArgValue('--otp-provider') || process.env.OTP_PROVIDER || DEFAULT_PROVIDER_NAME;

  if (!accountDir) {
    console.error(HELP_TEXT);
    process.exit(1);
  }

  const resolvedDir = path.resolve(accountDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  const otpProvider = createOtpProvider(providerName);
  const { email, raw } = loadCredentials(resolvedDir, providerName, secretsFile);
  const otpCredentials = otpProvider.resolveCredentials(raw);
  const openaiPassword = raw.OPENAI_PASSWORD || process.env.OPENAI_PASSWORD || undefined;

  const debugDir = createDebugDir(resolvedDir);
  log(`debug dir: ${debugDir}`, true);
  log(`Account: ${path.basename(resolvedDir)}`, true);
  log(`Email: ${maskEmail(email)}`, true);
  log(`OTP provider: ${manualOtp ? 'manual (--otp)' : otpProvider.name}`, true);

  if (!manualOtp && otpProvider.name === 'mail.com') {
    log('Preflight: verifying mail.com login before triggering ChatGPT OTP...', true);
    const mailCreds = otpCredentials as { email: string; password: string };
    const preflightResult = await preflightMailComLogin({
      email: mailCreds.email,
      password: mailCreds.password,
      debugDir,
      timeoutMs: 60_000,
      headless,
      channel,
      executablePath,
      proxy: proxyUrl,
      verbose,
    });
    if (!preflightResult.ok) {
      throw new Error(`mail.com preflight failed: ${preflightResult.error}`);
    }
    log('Preflight: mail.com login OK.', true);
  }

  const context = await launchWithAccount(resolvedDir, { channel, executablePath, headless });
  const page = context.pages()[0] || (await context.newPage());

  try {
    await page.goto('https://chatgpt.com/', {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
    await page.waitForTimeout(3_000);

    let state = await detectChatgptLoginState(page);
    log(`Detected ChatGPT state: ${state}`, true);

    if (state === 'cloudflare_challenge') {
      await captureDebugSnapshot(page, 'cloudflare-challenge', debugDir);
      log('Cloudflare challenge detected — waiting 20s...', true);
      await page.waitForTimeout(20_000);
      state = await detectChatgptLoginState(page);
      if (state === 'cloudflare_challenge') {
        throw new Error('Cloudflare challenge not resolved after 20s.');
      }
      log(`Cloudflare passed! New state: ${state}`, true);
    }

    let sessionProbe: any = null;
    try {
      sessionProbe = await extractChatgptSessionFromContext(context);
    } catch {}

    if (sessionProbe?.sessionToken && sessionProbe?.user && sessionProbe?.account) {
      log('ChatGPT already logged in. Saving fresh session.json...', true);
    } else {
      await page.goto('https://chatgpt.com/auth/login', {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });
      await page.waitForTimeout(2_000);
      state = await detectChatgptLoginState(page);
      log(`State after navigating to auth/login: ${state}`, true);

      if (state === 'chatgpt_login') {
        const result = await stepChatgptLogin(page, { debugDir, timeoutMs: 20_000, verbose });
        if (!result.ok) throw new Error(`ChatGPT login page step failed: ${result.error}`);
        state = await detectChatgptLoginState(page);
      }

      if (state === 'openai_auth') {
        const result = await stepOpenaiAuth(page, {
          debugDir,
          email,
          openaiPassword,
          timeoutMs: 45_000,
          verbose,
        });
        if (!result.ok) throw new Error(`OpenAI auth step failed: ${result.error}`);

        const nextUrl = page.url();
        if (nextUrl.includes('email-verification') || nextUrl.includes('mfa-challenge')) {
          const code =
            manualOtp ||
            (await fetchOtp(
              otpProvider,
              otpCredentials,
              result.requestTimestamp || Date.now(),
              debugDir,
              { headless, channel, executablePath, proxy: proxyUrl },
              verbose
            ));

          const submitResult = await submitOtpAndVerifyChatgpt(page, context, {
            code,
            accountDir: resolvedDir,
            debugDir,
            timeoutMs: 60_000,
            verbose,
          });
          if (!submitResult.ok) {
            throw new Error(`ChatGPT OTP submit failed: ${submitResult.error} (reason=${submitResult.reason})`);
          }
        }
      }

      await page.goto('https://chatgpt.com/', {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      }).catch(() => {});
      await page.waitForTimeout(3_000);
      const auth = await checkChatgptAuthenticatedPage(page, { composerTimeoutMs: 30_000 });
      if (!auth.ok) {
        throw new Error(`ChatGPT authentication verification failed: ${auth.reason}`);
      }
    }

    const storagePath = path.join(resolvedDir, 'storage_state.json');
    await context.storageState({ path: storagePath });
    const sessionPath = path.join(resolvedDir, 'session.json');
    const session = await saveChatgptSessionFromContext(context, sessionPath);
    await captureDebugSnapshot(page, 'chatgpt-login-success', debugDir);

    console.log(
      JSON.stringify(
        {
          ok: true,
          account_dir: resolvedDir,
          session_path: sessionPath,
          storage_state_path: storagePath,
          chat_url: page.url(),
          email: session?.user?.email || email,
          plan: session?.account?.planType || null,
          debug_dir: debugDir,
        },
        null,
        2
      )
    );
    if (!headless && holdMs > 0) {
      log(`Holding browser open for ${holdMs}ms for inspection...`, true);
      await page.waitForTimeout(holdMs);
    }
  } catch (error: any) {
    await captureDebugSnapshot(page, 'chatgpt-login-error', debugDir).catch(() => {});
    await writeErrorSummary(debugDir, 'chatgpt-login-session', error);
    if (!headless && holdMs > 0) {
      log(`Holding browser open after error for ${holdMs}ms...`, true);
      await page.waitForTimeout(holdMs).catch(() => {});
    }
    throw error;
  } finally {
    await context.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error?.message || String(error));
  process.exit(1);
});
