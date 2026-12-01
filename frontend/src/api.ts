export type Status = 'new' | 'shortlisted' | 'ready' | 'applied' | 'interview' | 'rejected' | 'skipped';
export const STATUSES: Status[] = ['new', 'shortlisted', 'ready', 'applied', 'interview', 'rejected', 'skipped'];
export const STATUS_LABEL: Record<Status, string> = {
  new: 'New', shortlisted: 'Shortlisted', ready: 'Ready', applied: 'Applied', interview: 'Interview', rejected: 'Rejected', skipped: 'Skipped',
};

export const LOCATION_LABEL: Record<string, string> = {
  preferred_city: 'Preferred city',
  remote_india: 'Remote · India',
  india_other: 'India · other city',
  remote_unrestricted: 'Remote · country unclear',
  remote_other_country: 'Remote · other country',
  other_country: 'Outside India',
  unknown: 'Unclear',
};

export interface Board {
  id: number;
  provider: 'greenhouse' | 'lever' | 'ashby';
  board_token: string;
  region: 'global' | 'eu';
  name: string;
  enabled: boolean;
  last_checked_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  last_error_resolved_at: string | null;
  last_job_count: number | null;
  active_jobs: number;
}

export interface JobSummary {
  id: number;
  provider: string;
  company: string;
  title: string;
  location: string;
  department: string | null;
  apply_url: string;
  posting_url: string;
  published_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
  is_active: boolean;
  inactive_since: string | null;
  initial_import: boolean;
  seen_by_user_at: string | null;
  match_score: number;
  match_reasons: string[];
  match_flags: string[];
  location_class: string;
  recommended_resume: 'backend' | 'fullstack';
  status: Status;
  applied_at: string | null;
}

export interface Answer { id: number; question: string; answer: string; tags: string[]; always_show: boolean }
export interface Resume { variant: 'backend' | 'fullstack'; filename: string | null; summary: string; uploaded_at: string | null; size_bytes?: number | null }
export interface Submission { id: number; state: string; provider: string; approved_at: string; confirmed_at: string | null; confirmation_note: string | null; resume_variant: string | null }

export interface Todo {
  id: number;
  title: string;
  notes: string;
  due_date: string | null; // YYYY-MM-DD
  done_at: string | null;
  job_id: number | null;
  job_title: string | null;
  job_company: string | null;
  gmail_account_id: number | null;
  gmail_thread_id: string | null;
}

export interface GmailAccount {
  id: number;
  email: string | null;
  label: string;
  connected: boolean;
  needsReconnect: boolean;
  /** Whether replies are turned on. If not, the account is read-only. */
  canSend: boolean;
}

export interface GmailStatus {
  missing: string[];
  redirectUri: string;
  accounts: GmailAccount[];
}

export interface ThreadSummary {
  accountId: number;
  id: string;
  subject: string;
  from: string;
  date: string | null;
  messageCount: number;
  unread: boolean;
  job?: { id: number; title: string; company: string } | null;
}

export interface ThreadView {
  accountId: number;
  id: string;
  subject: string;
  omittedMessages: number;
  /** A reply that's being sent, or may or may not have been sent. */
  pendingReply: PendingReply | null;
  job: { id: number; title: string; company: string } | null;
  messages: {
    id: string;
    from: string;
    to: string;
    cc: string;
    date: string | null;
    text: string;
    truncated: boolean;
    attachments: string[];
    sent: boolean;
  }[];
}

export interface PendingReply { id: string; startedAt: string; sending: boolean }
export type ReplyState = 'none' | 'sending' | 'pending' | 'sent' | 'not_sent';
export interface ReplyReview { id: string; from: string; to: string; subject: string; text: string; warnings: string[] }

export interface JobDetail {
  job: JobSummary & { description_text: string; notes: string; resume_variant: string | null };
  events: { id: number; from_status: string | null; to_status: string; note: string | null; at: string }[];
  submissions: Submission[];
  answers: Answer[];
  resumes: Resume[];
  candidate: Record<string, string>;
}

export interface Profile {
  candidate: Record<string, string>;
  summary: string;
  experience: { company: string; role: string; period: string; highlights: string[] }[];
  professionalSkills: string[];
  personalProjectSkills: string[];
  domains: string[];
  preferences: {
    targetRoles: string[];
    minYears: number;
    maxYears: number;
    preferredCities: string[];
    acceptRemoteIndia: boolean;
    acceptOtherIndiaCities: boolean;
  };
}

export interface SyncStatus {
  running: boolean;
  lastRun: { started_at: string; finished_at: string | null; boards_ok: number; boards_failed: number; jobs_new: number; trigger: string } | null;
  nextRunAt: string | null;
  intervalMinutes: number;
}

/** Window event sent when the server says the session has ended. */
export const LOGIN_REQUIRED = 'login-required';

/** Use this for every API request. It adds the header the server needs on changes and detects an ended session. */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('X-App-Request', '1');
  const res = await fetch(`/api${path}`, { ...init, headers });
  if (res.status === 401) window.dispatchEvent(new Event(LOGIN_REQUIRED));
  return res;
}

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data as T;
}

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 0) return `in ${Math.ceil(-s / 60)} min`;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** Today's date on this computer, as YYYY-MM-DD. */
export function todayLocal(): string {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

/** Formats YYYY-MM-DD as a local day. `new Date('YYYY-MM-DD')` would mean UTC and could show the day before. */
export function fmtDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

export function fmtDate(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';
}
