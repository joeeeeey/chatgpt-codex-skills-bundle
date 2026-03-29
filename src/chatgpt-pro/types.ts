export type ProTaskStatus =
  | 'created'
  | 'submitted'
  | 'thinking'
  | 'completed'
  | 'failed'
  | 'unknown';

export type ProTaskEffort = 'standard' | 'extended';
export type ProTaskEffortMode = ProTaskEffort | 'auto';

export interface ProTaskErrorInfo {
  at: string;
  stage: string;
  message: string;
  recoverable?: boolean;
}

export interface ProTaskMetadata {
  task_id: string;
  created_at: string;
  updated_at: string;
  status: ProTaskStatus;
  source: string;
  account_ref?: string;
  account_dir?: string;
  account_email?: string;
  root_dir: string;
  task_dir: string;
  original_prompt_file: string;
  original_prompt_excerpt: string;
  attached_files: string[];
  session_path: string;
  model_target: 'gpt-5-4-pro';
  effort: ProTaskEffort;
  effort_mode: ProTaskEffortMode;
  effort_source: 'default' | 'inferred' | 'explicit';
  effort_signals: string[];
  conversation_uuid?: string;
  chat_url?: string;
  submitted_at?: string;
  last_checked_at?: string;
  completed_at?: string;
  result_file?: string;
  result_source?: 'clipboard-copy' | 'dom-fallback';
  screenshots: string[];
  last_screenshot?: string;
  error?: ProTaskErrorInfo;
}

export interface ProTaskEvent {
  ts: string;
  event: string;
  status: ProTaskStatus;
  details?: unknown;
}

export interface ProTaskResolved {
  dir: string;
  metadataPath: string;
  metadata: ProTaskMetadata;
}

export interface EffortInferenceResult {
  effort: ProTaskEffort;
  source: 'default' | 'inferred' | 'explicit';
  signals: string[];
}

export interface SubmitTaskResult {
  action: 'submit';
  task_id: string;
  status: ProTaskStatus;
  effort: ProTaskEffort;
  effort_source: string;
  task_dir: string;
  attached_count?: number;
  chat_url?: string;
  conversation_uuid?: string;
  screenshot?: string;
}

export interface CheckTaskResult {
  action: 'check';
  task_id: string;
  status: ProTaskStatus;
  task_dir: string;
  chat_url?: string;
  conversation_uuid?: string;
  last_checked_at: string;
  result_file?: string;
  screenshot?: string;
  error?: string;
}
