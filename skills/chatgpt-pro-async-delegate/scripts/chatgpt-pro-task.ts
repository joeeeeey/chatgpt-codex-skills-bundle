/**
 * ChatGPT Pro async delegation task runner.
 *
 * Supports:
 * - submit: open ChatGPT, switch to Pro, set effort, submit prompt, persist task state
 * - check: reopen a recorded conversation, detect thinking/completed, recover response.md
 * - list: inspect locally tracked tasks
 *
 * Recommended local usage:
 *   npm run chatgpt-pro:submit -- --prompt-file prompt.md --source codex --json
 *   npm run chatgpt-pro:check -- --task latest --json
 *   npm run chatgpt-pro:check -- --task latest --wait 1 --timeout-ms 120000 --json
 */

import fs from 'node:fs';
import path from 'node:path';

import { submitTask, checkTask, resolveSessionInput } from './lib/chatgpt-pro/automation';
import { inferEffort } from './lib/chatgpt-pro/effort';
import { DEFAULT_TASKS_ROOT, createInitialTask, ensureTasksRoot, resolveTask } from './lib/chatgpt-pro/store';
import type { CheckTaskResult, ProTaskEffortMode, ProTaskResolved, SubmitTaskResult } from './lib/chatgpt-pro/types';

const HELP_TEXT = `ChatGPT Pro async delegation

Usage:
  ts-node skills/chatgpt-pro-async-delegate/scripts/chatgpt-pro-task.ts submit [options]
  ts-node skills/chatgpt-pro-async-delegate/scripts/chatgpt-pro-task.ts check [options]
  ts-node skills/chatgpt-pro-async-delegate/scripts/chatgpt-pro-task.ts list [options]

Submit options:
  --prompt-file <path>       Read the prompt from a markdown/text file
  --prompt <text>            Inline prompt text
  --attach <path>            Attach a context file; repeatable, prefer 5+ files for deep research
  --effort auto|standard|extended
  --source <name>            Metadata source label, default: codex
  --account <dir-or-name>    Account dir or account folder name under data/accounts
  --session <path>           session.json path
  --channel <name>           Browser channel, default: chrome
  --headless 0|1             Default: 0 (visible Chrome is more stable)
  --hold-ms <ms>             Keep browser open briefly after action
  --ready-timeout-ms <ms>    Default: 45000
  --root <dir>               Task root, default: ${DEFAULT_TASKS_ROOT}
  --json                     Print JSON result

Check options:
  --task <id|uuid|latest>    Default: latest
  --account <dir-or-name>
  --wait 0|1                 Poll until completed/thinking timeout, default: 0
  --timeout-ms <ms>          Default: 120000 when waiting
  --poll-interval-ms <ms>    Default: 5000
  --session <path>
  --channel <name>           Default: chrome
  --headless 0|1             Default: 0
  --hold-ms <ms>
  --root <dir>
  --json

List options:
  --root <dir>
  --json

Prompt input:
  If submit does not receive --prompt or --prompt-file, it reads from stdin.
`;

const args = process.argv.slice(2);

function getArgValue(flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0 && args[index + 1] && !args[index + 1].startsWith('-')) {
    return args[index + 1];
  }
  return undefined;
}

function hasFlag(flag: string): boolean {
  return args.includes(flag);
}

function getAllArgValues(flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1] && !args[i + 1].startsWith('-')) {
      values.push(args[i + 1]);
    }
  }
  return values;
}

function parseBool(raw: string | undefined, defaultValue: boolean): boolean {
  if (!raw) return defaultValue;
  return raw !== '0' && raw.toLowerCase() !== 'false';
}

function parseIntArg(flag: string, fallback: number): number {
  const raw = getArgValue(flag);
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function printHelp(exitCode = 0): never {
  const writer = exitCode === 0 ? console.log : console.error;
  writer(HELP_TEXT);
  process.exit(exitCode);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function resolvePrompt(): Promise<string> {
  const promptFile = getArgValue('--prompt-file');
  if (promptFile) {
    return fs.readFileSync(path.resolve(promptFile), 'utf8');
  }

  const inlinePrompt = getArgValue('--prompt');
  if (inlinePrompt) {
    return inlinePrompt;
  }

  if (!process.stdin.isTTY) {
    const input = await readStdin();
    if (input.trim()) return input;
  }

  throw new Error('submit requires --prompt, --prompt-file, or stdin content');
}

function assertCommand(command: string | undefined): asserts command is 'submit' | 'check' | 'list' {
  if (!command || !['submit', 'check', 'list'].includes(command)) {
    console.error(`Unknown or missing command: ${command || '(none)'}`);
    printHelp(1);
  }
}

function humanSubmit(result: SubmitTaskResult): string {
  return [
    'ChatGPT Pro task submitted.',
    `status: ${result.status}`,
    `effort: ${result.effort} (${result.effort_source})`,
    `attached_count: ${result.attached_count ?? 0}`,
    `task_dir: ${result.task_dir}`,
    `chat_url: ${result.chat_url || '(missing)'}`,
    `conversation_uuid: ${result.conversation_uuid || '(missing)'}`,
    `screenshot: ${result.screenshot || '(none)'}`,
  ].join('\n');
}

function humanCheck(result: CheckTaskResult): string {
  return [
    'ChatGPT Pro task check complete.',
    `status: ${result.status}`,
    `task_dir: ${result.task_dir}`,
    `chat_url: ${result.chat_url || '(missing)'}`,
    `conversation_uuid: ${result.conversation_uuid || '(missing)'}`,
    `last_checked_at: ${result.last_checked_at}`,
    `result_file: ${result.result_file || '(not available)'}`,
    `screenshot: ${result.screenshot || '(none)'}`,
    result.error ? `error: ${result.error}` : undefined,
  ]
    .filter(Boolean)
    .join('\n');
}

function listTasks(rootDir: string): Array<Record<string, unknown>> {
  ensureTasksRoot(rootDir);
  return fs
    .readdirSync(rootDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(rootDir, entry.name, 'metadata.json'))
    .filter((p) => fs.existsSync(p))
    .map((p) => JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>)
    .sort((a, b) => Date.parse(String(b.updated_at || b.created_at || '')) - Date.parse(String(a.updated_at || a.created_at || '')));
}

async function runSubmit(): Promise<void> {
  const prompt = await resolvePrompt();
  const source = getArgValue('--source') || 'codex';
  const rootDir = path.resolve(getArgValue('--root') || DEFAULT_TASKS_ROOT);
  const effortMode = (getArgValue('--effort') || 'auto') as ProTaskEffortMode;
  if (!['auto', 'standard', 'extended'].includes(effortMode)) {
    throw new Error(`Invalid --effort value: ${effortMode}`);
  }

  const accountRef = getArgValue('--account');
  const { sessionPath, accountDir } = resolveSessionInput({
    sessionPath: getArgValue('--session'),
    account: accountRef,
  });
  const accountEmail = accountDir ? path.basename(accountDir).replace(/^account-/, '') : undefined;
  const effortInfo = inferEffort(prompt, effortMode);
  const task = createInitialTask({
    rootDir,
    prompt,
    source,
    sessionPath,
    accountRef,
    accountDir,
    accountEmail,
    attachedFiles: getAllArgValues('--attach'),
    effort: effortInfo.effort,
    effortMode,
    effortSource: effortInfo.source,
    effortSignals: effortInfo.signals,
  });

  const attachFiles = getAllArgValues('--attach');

  const result = await submitTask(task, prompt, effortInfo.effort, {
    sessionPath,
    attachFiles,
    headless: parseBool(getArgValue('--headless'), false),
    channel: getArgValue('--channel') || 'chrome',
    executablePath: getArgValue('--executable'),
    holdMs: parseIntArg('--hold-ms', 0),
    readyTimeoutMs: parseIntArg('--ready-timeout-ms', 45_000),
  });

  if (hasFlag('--json')) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(humanSubmit(result));
}

async function runCheck(): Promise<void> {
  const rootDir = path.resolve(getArgValue('--root') || DEFAULT_TASKS_ROOT);
  const taskRef = getArgValue('--task') || 'latest';
  const seedTask = resolveTask(rootDir, taskRef);
  const { sessionPath } = resolveSessionInput({
    sessionPath: getArgValue('--session') || seedTask.metadata.session_path,
    account: getArgValue('--account'),
  });
  const wait = parseBool(getArgValue('--wait'), false);
  const timeoutMs = parseIntArg('--timeout-ms', 120_000);
  const pollIntervalMs = parseIntArg('--poll-interval-ms', 5_000);
  const headless = parseBool(getArgValue('--headless'), false);
  const holdMs = parseIntArg('--hold-ms', 0);
  const channel = getArgValue('--channel') || 'chrome';

  const started = Date.now();
  let lastResult: CheckTaskResult | undefined;
  while (true) {
    const task = resolveTask(rootDir, taskRef);
    lastResult = await checkTask(task, {
      taskRef,
      sessionPath,
      headless,
      holdMs,
      channel,
      executablePath: getArgValue('--executable'),
    });

    if (!wait) break;
    if (lastResult.status === 'completed' || lastResult.status === 'failed') break;
    if (Date.now() - started >= timeoutMs) break;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  if (!lastResult) {
    throw new Error('No check result was produced');
  }

  if (hasFlag('--json')) {
    console.log(JSON.stringify(lastResult, null, 2));
    return;
  }
  console.log(humanCheck(lastResult));
}

function runList(): void {
  const rootDir = path.resolve(getArgValue('--root') || DEFAULT_TASKS_ROOT);
  const tasks = listTasks(rootDir).map((task) => ({
    task_id: task.task_id,
    status: task.status,
    created_at: task.created_at,
    updated_at: task.updated_at,
    effort: task.effort,
    conversation_uuid: task.conversation_uuid,
    chat_url: task.chat_url,
    task_dir: task.task_dir,
  }));
  if (hasFlag('--json')) {
    console.log(JSON.stringify(tasks, null, 2));
    return;
  }
  console.log(JSON.stringify(tasks, null, 2));
}

async function main(): Promise<void> {
  if (hasFlag('--help') || hasFlag('-h')) {
    printHelp(0);
  }

  const command = args[0];
  assertCommand(command);

  if (command === 'submit') {
    await runSubmit();
    return;
  }
  if (command === 'check') {
    await runCheck();
    return;
  }
  runList();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
