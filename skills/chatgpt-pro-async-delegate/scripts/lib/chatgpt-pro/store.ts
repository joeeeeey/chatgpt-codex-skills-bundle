import fs from 'node:fs';
import path from 'node:path';

import type {
  ProTaskErrorInfo,
  ProTaskEvent,
  ProTaskMetadata,
  ProTaskResolved,
  ProTaskStatus,
} from './types';

export const DEFAULT_TASKS_ROOT = '/tmp/codex-chatgpt-pro-tasks';

function nowIso(): string {
  return new Date().toISOString();
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

function writeJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function clip(text: string, max = 160): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

export function ensureTasksRoot(rootDir = DEFAULT_TASKS_ROOT): string {
  ensureDir(rootDir);
  return rootDir;
}

export function createInitialTask(opts: {
  rootDir?: string;
  prompt: string;
  source: string;
  sessionPath: string;
  accountRef?: string;
  accountDir?: string;
  accountEmail?: string;
  attachedFiles?: string[];
  effort: ProTaskMetadata['effort'];
  effortMode: ProTaskMetadata['effort_mode'];
  effortSource: ProTaskMetadata['effort_source'];
  effortSignals: string[];
}): ProTaskResolved {
  const rootDir = ensureTasksRoot(opts.rootDir);
  const provisionalId = `task-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 8)}`;
  const dir = path.join(rootDir, provisionalId);
  ensureDir(dir);
  ensureDir(path.join(dir, 'screenshots'));

  const metadata: ProTaskMetadata = {
    task_id: provisionalId,
    created_at: nowIso(),
    updated_at: nowIso(),
    status: 'created',
    source: opts.source,
    account_ref: opts.accountRef,
    account_dir: opts.accountDir,
    account_email: opts.accountEmail,
    root_dir: rootDir,
    task_dir: dir,
    original_prompt_file: path.join(dir, 'prompt.md'),
    original_prompt_excerpt: clip(opts.prompt),
    attached_files: opts.attachedFiles || [],
    session_path: opts.sessionPath,
    model_target: 'gpt-5-4-pro',
    effort: opts.effort,
    effort_mode: opts.effortMode,
    effort_source: opts.effortSource,
    effort_signals: opts.effortSignals,
    screenshots: [],
  };

  fs.writeFileSync(metadata.original_prompt_file, `${opts.prompt.trim()}\n`, 'utf8');
  writeJson(path.join(dir, 'metadata.json'), metadata);
  appendEvent(dir, {
    ts: nowIso(),
    event: 'task_created',
    status: 'created',
    details: {
      effort: metadata.effort,
      effort_source: metadata.effort_source,
      source: metadata.source,
    },
  });

  return {
    dir,
    metadataPath: path.join(dir, 'metadata.json'),
    metadata,
  };
}

export function readTask(dir: string): ProTaskResolved {
  const metadataPath = path.join(dir, 'metadata.json');
  const metadata = readJson<ProTaskMetadata>(metadataPath);
  return { dir, metadataPath, metadata };
}

export function writeTask(task: ProTaskResolved): void {
  task.metadata.updated_at = nowIso();
  task.metadata.task_dir = task.dir;
  writeJson(task.metadataPath, task.metadata);
}

export function renameTaskDir(task: ProTaskResolved, newTaskId: string): ProTaskResolved {
  const oldDir = task.dir;
  const parentDir = path.dirname(task.dir);
  const newDir = path.join(parentDir, newTaskId);
  if (task.dir === newDir) return task;
  if (!fs.existsSync(newDir)) {
    fs.renameSync(task.dir, newDir);
  }
  task.dir = newDir;
  task.metadataPath = path.join(newDir, 'metadata.json');
  task.metadata.task_id = newTaskId;
  task.metadata.task_dir = newDir;
  task.metadata.original_prompt_file = path.join(newDir, 'prompt.md');
  if (task.metadata.result_file) {
    task.metadata.result_file = path.join(newDir, path.basename(task.metadata.result_file));
  }
  task.metadata.screenshots = task.metadata.screenshots.map((p) =>
    p.startsWith(oldDir) ? path.join(newDir, path.relative(oldDir, p)) : p
  );
  writeTask(task);
  return task;
}

export function updateStatus(
  task: ProTaskResolved,
  status: ProTaskStatus,
  stage: string,
  details?: Record<string, unknown>
): void {
  task.metadata.status = status;
  if (status === 'submitted' && !task.metadata.submitted_at) {
    task.metadata.submitted_at = nowIso();
  }
  if (status === 'completed' && !task.metadata.completed_at) {
    task.metadata.completed_at = nowIso();
  }
  writeTask(task);
  appendEvent(task.dir, {
    ts: nowIso(),
    event: stage,
    status,
    details,
  });
}

export function recordError(
  task: ProTaskResolved,
  stage: string,
  message: string,
  recoverable = false
): void {
  const error: ProTaskErrorInfo = {
    at: nowIso(),
    stage,
    message,
    recoverable,
  };
  task.metadata.error = error;
  task.metadata.status = recoverable ? 'unknown' : 'failed';
  writeTask(task);
  appendEvent(task.dir, {
    ts: error.at,
    event: `${stage}_error`,
    status: task.metadata.status,
    details: error,
  });
}

export function appendEvent(dir: string, event: ProTaskEvent): void {
  ensureDir(dir);
  const line = JSON.stringify(event);
  fs.appendFileSync(path.join(dir, 'events.log'), `${line}\n`, 'utf8');
}

export function recordScreenshot(task: ProTaskResolved, screenshotPath: string): void {
  task.metadata.screenshots.push(screenshotPath);
  task.metadata.last_screenshot = screenshotPath;
  writeTask(task);
}

export function saveResponse(task: ProTaskResolved, markdown: string, source: 'clipboard-copy' | 'dom-fallback'): string {
  const resultFile = path.join(task.dir, 'response.md');
  fs.writeFileSync(resultFile, `${markdown.trim()}\n`, 'utf8');
  task.metadata.result_file = resultFile;
  task.metadata.result_source = source;
  task.metadata.status = 'completed';
  writeTask(task);
  appendEvent(task.dir, {
    ts: nowIso(),
    event: 'response_saved',
    status: 'completed',
    details: {
      result_file: resultFile,
      result_source: source,
      bytes: Buffer.byteLength(markdown, 'utf8'),
    },
  });
  return resultFile;
}

export function resolveTask(rootDir: string, taskId?: string): ProTaskResolved {
  ensureTasksRoot(rootDir);
  const dirs = fs
    .readdirSync(rootDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(rootDir, entry.name))
    .filter((dir) => fs.existsSync(path.join(dir, 'metadata.json')))
    .map((dir) => readTask(dir))
    .sort((a, b) => {
      const aTime = Date.parse(a.metadata.updated_at || a.metadata.created_at || '');
      const bTime = Date.parse(b.metadata.updated_at || b.metadata.created_at || '');
      return bTime - aTime;
    });

  if (dirs.length === 0) {
    throw new Error(`No task metadata found under ${rootDir}`);
  }

  if (!taskId || taskId === 'latest') {
    return dirs[0];
  }

  const exact = dirs.find(
    (task) => task.metadata.task_id === taskId || task.metadata.conversation_uuid === taskId || path.basename(task.dir) === taskId
  );
  if (exact) return exact;

  throw new Error(`Task not found: ${taskId}`);
}

export function saveDebugJson(task: ProTaskResolved, fileName: string, payload: unknown): string {
  const target = path.join(task.dir, fileName);
  writeJson(target, payload);
  return target;
}
