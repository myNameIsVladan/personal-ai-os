export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

export async function api<T = unknown>(path: string, init: { method?: string; json?: unknown } = {}): Promise<T> {
  const method = init.method ?? (init.json !== undefined ? "POST" : "GET");
  const headers: Record<string, string> = {};
  if (method !== "GET") headers["x-pai-request"] = "1";
  if (init.json !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`/api${path}`, { method, headers, credentials: "same-origin", body: init.json !== undefined ? JSON.stringify(init.json) : undefined });
  if (res.status === 401 && !path.startsWith("/auth")) onUnauthorized?.();
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(data.error ?? `HTTP ${res.status}`, res.status);
  return data as T;
}

// ---------------------------------------------------------------- shared types (mirror of server rows)
export type TaskStatus =
  | "backlog"
  | "planned"
  | "assigned"
  | "in_progress"
  | "blocked"
  | "awaiting_approval"
  | "in_review"
  | "completed"
  | "failed"
  | "cancelled";

export interface Task {
  id: string;
  title: string;
  description: string | null;
  kind: "user" | "agent";
  agentId: string | null;
  handler: string | null;
  priority: "urgent" | "high" | "medium" | "low";
  isUrgent: boolean;
  isImportant: boolean;
  status: TaskStatus;
  scheduledFor: string | null;
  estimatedMinutes: number | null;
  resultSummary: string | null;
  lastError: string | null;
  attempts: number;
  maxAttempts: number;
  reviewStatus: string;
  acceptanceCriteria: string[];
  createdBy: string;
  updatedAt: string;
}

export interface Plan {
  id: string;
  date: string;
  mainGoal: string;
  topTasks: { title: string; why: string; estimatedMinutes: number; block: string }[];
  learningPlan: string | null;
  projectPlan: string | null;
  opportunities: string | null;
  marketHighlights: string | null;
  estimatedMinutes: number | null;
  content: string;
  isMock: boolean;
}

export interface Approval {
  id: string;
  agentId: string;
  actionType: string;
  level: 2 | 3;
  title: string;
  description: string | null;
  payload: Record<string, unknown>;
  status: string;
  decisionNote: string | null;
  executionResult: Record<string, unknown> | null;
  createdAt: string;
  expiresAt: string | null;
}

export interface AgentRun {
  id: string;
  agentId: string;
  kind: string;
  status: string;
  outputSummary: string | null;
  error: string | null;
  costUsd: number;
  model: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface Budget {
  month: string;
  spentUsd: number;
  limitUsd: number;
  percent: number;
  todayByAgent: Record<string, number>;
}

export interface Stats {
  days: number;
  checkins: number;
  noDataDays: number;
  minutesWorked: number;
  tasksCompleted: number;
  lessonsCompleted: number;
  outreachDays: number;
  streak: number;
}

export interface Goal {
  id: string;
  title: string;
  horizon: string;
  category: string;
  metric: string | null;
  targetValue: number | null;
  currentValue: number | null;
  unit: string | null;
  dueDate: string | null;
  status: string;
}

export interface Lesson {
  id: string;
  date: string;
  title: string;
  content: string;
  exercise: string | null;
  quiz: { question: string; options?: string[]; answer: string; explanation?: string }[];
  status: string;
  isMock: boolean;
}

export interface Notification {
  id: string;
  level: string;
  title: string;
  body: string;
  createdAt: string;
  readAt: string | null;
}

export interface Overview {
  today: string;
  plan: Plan | null;
  todayTasks: Task[];
  agentTasks: Task[];
  pendingApprovals: Approval[];
  budget: Budget;
  stats: Stats;
  goals: Goal[];
  recentRuns: AgentRun[];
  notifications: Notification[];
  emergencyStop: boolean;
  lesson: Lesson | null;
  checkin: { status: string } | null;
  llmMode: "mock" | "anthropic";
}

export const STATUS_LABEL: Record<TaskStatus, string> = {
  backlog: "Backlog",
  planned: "Planirano",
  assigned: "Dodijeljeno",
  in_progress: "U toku",
  blocked: "Blokirano",
  awaiting_approval: "Čeka odobrenje",
  in_review: "U reviewu",
  completed: "Završeno",
  failed: "Neuspjelo",
  cancelled: "Otkazano",
};

export const AGENT_LABEL: Record<string, string> = {
  chief: "Chief Manager",
  learning: "Learning",
  project: "Project",
  research: "Research",
  client: "Client",
  career: "Career",
  accountability: "Accountability",
  business: "Business",
  execution: "Execution",
};

export function fmtMinutes(m: number | null | undefined): string {
  if (m == null) return "—";
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}min` : `${m}min`;
}

export function fmtTime(iso: string): string {
  return new Date(iso).toLocaleString("sr-Latn-ME", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}
