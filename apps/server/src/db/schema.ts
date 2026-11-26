/**
 * Personal AI OS — database schema (single source of truth for all agents).
 *
 * Conventions:
 *  - Enums are stored as text and typed with `$type<>()` (simpler migrations).
 *  - All timestamps are timestamptz. Dates for "day" concepts are `date` (Europe/Podgorica local day).
 *  - Tables for Phase 2–4 agents are defined now so the schema is stable; they are unused until enabled.
 */
import {
  bigserial,
  boolean,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => ts("created_at").notNull().defaultNow();
const updatedAt = () => ts("updated_at").notNull().defaultNow();
const id = () => uuid("id").primaryKey().defaultRandom();

// ---------------------------------------------------------------------------
// Shared enum types
// ---------------------------------------------------------------------------
export const TASK_STATUSES = [
  "backlog",
  "planned",
  "assigned",
  "in_progress",
  "blocked",
  "awaiting_approval",
  "in_review",
  "completed",
  "failed",
  "cancelled",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const PRIORITIES = ["urgent", "high", "medium", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const AGENT_IDS = [
  "chief",
  "learning",
  "project",
  "research",
  "client",
  "career",
  "accountability",
  "business",
  "execution",
] as const;
export type AgentId = (typeof AGENT_IDS)[number];

export const MEMORY_KINDS = [
  "long_term",
  "short_term",
  "project",
  "preference",
  "verified_fact",
  "assumption",
] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export type Actor = AgentId | "user" | "system" | "scheduler";

// ---------------------------------------------------------------------------
// User & goals
// ---------------------------------------------------------------------------
export const userProfile = pgTable("user_profile", {
  id: integer("id").primaryKey().default(1),
  name: text("name"),
  timezone: text("timezone").notNull().default("Europe/Podgorica"),
  language: text("language").notNull().default("sr-ME-ijekavica"),
  /** Structured onboarding answers (see docs/onboarding-profile.md). */
  profile: jsonb("profile").$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: updatedAt(),
});

export const goals = pgTable("goals", {
  id: id(),
  title: text("title").notNull(),
  description: text("description"),
  horizon: text("horizon").$type<"day" | "week" | "month" | "quarter" | "year" | "long_term">().notNull(),
  category: text("category")
    .$type<"employment" | "freelance" | "product" | "learning" | "income" | "habit" | "other">()
    .notNull()
    .default("other"),
  metric: text("metric"),
  targetValue: doublePrecision("target_value"),
  currentValue: doublePrecision("current_value").default(0),
  unit: text("unit"),
  dueDate: date("due_date"),
  status: text("status").$type<"active" | "achieved" | "paused" | "dropped">().notNull().default("active"),
  parentGoalId: uuid("parent_goal_id"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// ---------------------------------------------------------------------------
// Learning
// ---------------------------------------------------------------------------
export const skills = pgTable("skills", {
  id: id(),
  name: text("name").notNull().unique(),
  category: text("category"),
  /** 0 = none, 1 = aware, 2 = beginner, 3 = working, 4 = strong, 5 = expert */
  level: integer("level").notNull().default(0),
  targetLevel: integer("target_level"),
  /** Why this skill matters on the market — required for recommendations. */
  marketJustification: text("market_justification"),
  evidence: text("evidence"),
  lastPracticedAt: ts("last_practiced_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export interface RoadmapStep {
  order: number;
  title: string;
  description: string;
  resources: { title: string; url?: string }[];
  estimatedHours: number;
  practicalProject?: string;
  status: "todo" | "in_progress" | "done";
}

export const learningRoadmaps = pgTable("learning_roadmaps", {
  id: id(),
  skillId: uuid("skill_id"),
  title: text("title").notNull(),
  goal: text("goal"),
  justification: text("justification"),
  status: text("status").$type<"active" | "paused" | "completed" | "archived">().notNull().default("active"),
  steps: jsonb("steps").$type<RoadmapStep[]>().notNull().default([]),
  currentStep: integer("current_step").notNull().default(0),
  createdBy: text("created_by").$type<Actor>().notNull().default("learning"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export interface QuizQuestion {
  question: string;
  options?: string[];
  answer: string;
  explanation?: string;
}

export const lessons = pgTable(
  "lessons",
  {
    id: id(),
    date: date("date").notNull(),
    roadmapId: uuid("roadmap_id"),
    stepOrder: integer("step_order"),
    title: text("title").notNull(),
    content: text("content").notNull(),
    exercise: text("exercise"),
    quiz: jsonb("quiz").$type<QuizQuestion[]>().notNull().default([]),
    status: text("status").$type<"planned" | "delivered" | "completed" | "skipped">().notNull().default("planned"),
    isMock: boolean("is_mock").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("lessons_date_idx").on(t.date)],
);

export const learningJournal = pgTable("learning_journal", {
  id: id(),
  date: date("date").notNull(),
  topic: text("topic").notNull(),
  summary: text("summary"),
  skillId: uuid("skill_id"),
  source: text("source").$type<"lesson" | "checkin" | "self" | "project">().notNull().default("self"),
  minutes: integer("minutes"),
  createdAt: createdAt(),
});

/** Spaced-repetition cards (SM-2 style). */
export const learningReviews = pgTable(
  "learning_reviews",
  {
    id: id(),
    skillId: uuid("skill_id"),
    lessonId: uuid("lesson_id"),
    prompt: text("prompt").notNull(),
    answer: text("answer").notNull(),
    easiness: real("easiness").notNull().default(2.5),
    intervalDays: integer("interval_days").notNull().default(0),
    repetitions: integer("repetitions").notNull().default(0),
    dueAt: ts("due_at").notNull().defaultNow(),
    lastReviewedAt: ts("last_reviewed_at"),
    createdAt: createdAt(),
  },
  (t) => [index("learning_reviews_due_idx").on(t.dueAt)],
);

// ---------------------------------------------------------------------------
// Projects & tasks
// ---------------------------------------------------------------------------
export const projects = pgTable("projects", {
  id: id(),
  name: text("name").notNull(),
  description: text("description"),
  type: text("type").$type<"portfolio" | "client" | "product" | "learning" | "system">().notNull().default("portfolio"),
  status: text("status").$type<"idea" | "planned" | "active" | "paused" | "done" | "dropped">().notNull().default("idea"),
  repoUrl: text("repo_url"),
  complexity: integer("complexity"),
  marketValue: integer("market_value"),
  milestones: jsonb("milestones").$type<{ title: string; dueDate?: string; done: boolean }[]>().notNull().default([]),
  dueDate: date("due_date"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const tasks = pgTable(
  "tasks",
  {
    id: id(),
    title: text("title").notNull(),
    description: text("description"),
    /** `user` = something the human does; `agent` = executed by an agent handler. */
    kind: text("kind").$type<"user" | "agent">().notNull().default("user"),
    agentId: text("agent_id").$type<AgentId>(),
    /** Handler key for agent tasks, e.g. `learning.prepare_lesson`. */
    handler: text("handler"),
    input: jsonb("input").$type<Record<string, unknown>>().notNull().default({}),
    priority: text("priority").$type<Priority>().notNull().default("medium"),
    isUrgent: boolean("is_urgent").notNull().default(false),
    isImportant: boolean("is_important").notNull().default(true),
    status: text("status").$type<TaskStatus>().notNull().default("backlog"),
    dueAt: ts("due_at"),
    scheduledFor: date("scheduled_for"),
    dependsOn: jsonb("depends_on").$type<string[]>().notNull().default([]),
    expectedResult: text("expected_result"),
    acceptanceCriteria: jsonb("acceptance_criteria").$type<string[]>().notNull().default([]),
    estimatedMinutes: integer("estimated_minutes"),
    apiBudgetUsd: doublePrecision("api_budget_usd"),
    result: jsonb("result").$type<Record<string, unknown>>(),
    resultSummary: text("result_summary"),
    reviewStatus: text("review_status")
      .$type<"not_required" | "pending" | "approved" | "rejected">()
      .notNull()
      .default("not_required"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    timeoutSeconds: integer("timeout_seconds").notNull().default(180),
    lastError: text("last_error"),
    nextAttemptAt: ts("next_attempt_at"),
    parentTaskId: uuid("parent_task_id"),
    depth: integer("depth").notNull().default(0),
    dedupKey: text("dedup_key"),
    projectId: uuid("project_id"),
    goalId: uuid("goal_id"),
    lockedAt: ts("locked_at"),
    lockedBy: text("locked_by"),
    startedAt: ts("started_at"),
    completedAt: ts("completed_at"),
    createdBy: text("created_by").$type<Actor>().notNull().default("user"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("tasks_dedup_key_uq").on(t.dedupKey),
    index("tasks_status_idx").on(t.status),
    index("tasks_scheduled_idx").on(t.scheduledFor),
  ],
);

// ---------------------------------------------------------------------------
// Daily rhythm
// ---------------------------------------------------------------------------
export const dailyPlans = pgTable("daily_plans", {
  id: id(),
  date: date("date").notNull().unique(),
  mainGoal: text("main_goal").notNull(),
  topTasks: jsonb("top_tasks").$type<{ title: string; why: string; estimatedMinutes: number; block: "morning" | "evening" }[]>().notNull().default([]),
  learningPlan: text("learning_plan"),
  projectPlan: text("project_plan"),
  opportunities: text("opportunities"),
  marketHighlights: text("market_highlights"),
  estimatedMinutes: integer("estimated_minutes"),
  delegatable: jsonb("delegatable").$type<{ title: string; agentId: AgentId }[]>().notNull().default([]),
  content: text("content").notNull(),
  model: text("model"),
  isMock: boolean("is_mock").notNull().default(false),
  createdAt: createdAt(),
});

export const CHECKIN_QUESTIONS = [
  "Šta si danas završio?",
  "Šta si naučio?",
  "Koliko si vremena radio? (npr. 5h ili 300min)",
  "Šta ti je predstavljalo problem?",
  "Jesi li kontaktirao klijente ili se prijavio za posao?",
  "Šta želiš da nastaviš sjutra?",
] as const;

export const dailyLogs = pgTable("daily_logs", {
  id: id(),
  date: date("date").notNull().unique(),
  status: text("status").$type<"pending" | "in_progress" | "completed" | "no_data">().notNull().default("pending"),
  completed: text("completed"),
  learned: text("learned"),
  minutesWorked: integer("minutes_worked"),
  obstacles: text("obstacles"),
  outreach: text("outreach"),
  continueTomorrow: text("continue_tomorrow"),
  answers: jsonb("answers").$type<string[]>().notNull().default([]),
  source: text("source").$type<"telegram" | "dashboard">(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const weeklyReviews = pgTable("weekly_reviews", {
  id: id(),
  periodStart: date("period_start").notNull().unique(),
  periodEnd: date("period_end").notNull(),
  metrics: jsonb("metrics").$type<Record<string, unknown>>().notNull().default({}),
  content: text("content").notNull(),
  recommendations: text("recommendations"),
  createdAt: createdAt(),
});

export const monthlyReviews = pgTable("monthly_reviews", {
  id: id(),
  periodStart: date("period_start").notNull().unique(),
  periodEnd: date("period_end").notNull(),
  metrics: jsonb("metrics").$type<Record<string, unknown>>().notNull().default({}),
  content: text("content").notNull(),
  strategyChange: text("strategy_change"),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------------------
// Market, clients, career, business (Phase 2–3)
// ---------------------------------------------------------------------------
export const researchReports = pgTable("research_reports", {
  id: id(),
  agentId: text("agent_id").$type<AgentId>().notNull(),
  title: text("title").notNull(),
  finding: text("finding").notNull(),
  sourceUrl: text("source_url"),
  sourceDate: date("source_date"),
  relevance: text("relevance"),
  howToUse: text("how_to_use"),
  nextStep: text("next_step"),
  /** 0–1 reliability estimate */
  reliability: real("reliability"),
  isHype: boolean("is_hype").notNull().default(false),
  createdAt: createdAt(),
});

export const marketTrends = pgTable("market_trends", {
  id: id(),
  name: text("name").notNull(),
  description: text("description"),
  evidence: jsonb("evidence").$type<{ url: string; date?: string; note?: string }[]>().notNull().default([]),
  signal: text("signal").$type<"rising" | "stable" | "declining" | "hype">().notNull().default("stable"),
  relevanceScore: integer("relevance_score"),
  firstSeenAt: createdAt(),
  updatedAt: updatedAt(),
});

export const clients = pgTable("clients", {
  id: id(),
  companyName: text("company_name").notNull(),
  website: text("website"),
  industry: text("industry"),
  contactName: text("contact_name"),
  contactEmail: text("contact_email"),
  notes: text("notes"),
  status: text("status").$type<"active" | "past" | "prospect">().notNull().default("prospect"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const leads = pgTable("leads", {
  id: id(),
  companyName: text("company_name").notNull(),
  website: text("website"),
  industry: text("industry"),
  contact: text("contact"),
  problem: text("problem"),
  proposedSolution: text("proposed_solution"),
  skillFit: text("skill_fit"),
  proposedOffer: text("proposed_offer"),
  score: integer("score"),
  status: text("status")
    .$type<"new" | "researched" | "draft_ready" | "contacted" | "replied" | "meeting" | "won" | "lost">()
    .notNull()
    .default("new"),
  nextStep: text("next_step"),
  sourceUrl: text("source_url"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const outreach = pgTable("outreach", {
  id: id(),
  leadId: uuid("lead_id").notNull(),
  channel: text("channel").$type<"email" | "linkedin" | "upwork" | "other">().notNull(),
  type: text("type").$type<"initial" | "follow_up">().notNull().default("initial"),
  subject: text("subject"),
  body: text("body").notNull(),
  status: text("status").$type<"draft" | "awaiting_approval" | "approved" | "sent" | "replied" | "rejected">().notNull().default("draft"),
  approvalId: uuid("approval_id"),
  sentAt: ts("sent_at"),
  createdAt: createdAt(),
});

export const jobOpportunities = pgTable("job_opportunities", {
  id: id(),
  title: text("title").notNull(),
  company: text("company"),
  url: text("url"),
  location: text("location"),
  remote: boolean("remote"),
  requirements: jsonb("requirements").$type<string[]>().notNull().default([]),
  missingSkills: jsonb("missing_skills").$type<string[]>().notNull().default([]),
  relevanceScore: integer("relevance_score"),
  growthScore: integer("growth_score"),
  conditionsScore: integer("conditions_score"),
  fitProbability: real("fit_probability"),
  deadline: date("deadline"),
  status: text("status").$type<"new" | "shortlisted" | "rejected" | "applied">().notNull().default("new"),
  createdAt: createdAt(),
});

export const jobApplications = pgTable("job_applications", {
  id: id(),
  opportunityId: uuid("opportunity_id"),
  coverLetter: text("cover_letter"),
  cvNotes: text("cv_notes"),
  status: text("status")
    .$type<"draft" | "awaiting_approval" | "submitted" | "interview" | "offer" | "rejected" | "withdrawn">()
    .notNull()
    .default("draft"),
  approvalId: uuid("approval_id"),
  submittedAt: ts("submitted_at"),
  followUpAt: ts("follow_up_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const businessIdeas = pgTable("business_ideas", {
  id: id(),
  title: text("title").notNull(),
  description: text("description"),
  type: text("type").$type<"freelance_service" | "productized_service" | "saas" | "micro_saas" | "digital_product" | "other">(),
  scores: jsonb("scores")
    .$type<Partial<Record<"demand" | "revenue" | "complexity" | "resources" | "timeToRevenue" | "skillFit" | "risk" | "validation", number>>>()
    .notNull()
    .default({}),
  validationPlan: text("validation_plan"),
  pricing: text("pricing"),
  status: text("status").$type<"idea" | "validating" | "building" | "launched" | "dropped">().notNull().default("idea"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// ---------------------------------------------------------------------------
// Agents, runs, messages, performance
// ---------------------------------------------------------------------------
export const agents = pgTable("agents", {
  id: text("id").$type<AgentId>().primaryKey(),
  name: text("name").notNull(),
  status: text("status").$type<"active" | "paused" | "disabled">().notNull().default("active"),
  phase: integer("phase").notNull().default(1),
  dailyBudgetUsd: doublePrecision("daily_budget_usd").notNull().default(0.5),
  updatedAt: updatedAt(),
});

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: id(),
    agentId: text("agent_id").$type<AgentId>().notNull(),
    taskId: uuid("task_id"),
    kind: text("kind").notNull(),
    model: text("model"),
    status: text("status").$type<"running" | "succeeded" | "failed" | "timeout" | "skipped">().notNull().default("running"),
    inputSummary: text("input_summary"),
    outputSummary: text("output_summary"),
    error: text("error"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    filesChanged: jsonb("files_changed").$type<string[]>().notNull().default([]),
    testsRun: jsonb("tests_run").$type<string[]>().notNull().default([]),
    unresolved: text("unresolved"),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
  },
  (t) => [index("agent_runs_started_idx").on(t.startedAt)],
);

export const agentMessages = pgTable("agent_messages", {
  id: id(),
  fromAgent: text("from_agent").$type<Actor>().notNull(),
  toAgent: text("to_agent").$type<Actor>().notNull(),
  taskId: uuid("task_id"),
  type: text("type").$type<"report" | "request" | "review" | "info">().notNull().default("report"),
  content: text("content").notNull(),
  createdAt: createdAt(),
});

export const agentPerformance = pgTable("agent_performance", {
  id: id(),
  agentId: text("agent_id").$type<AgentId>().notNull(),
  periodStart: date("period_start").notNull(),
  tasksCompleted: integer("tasks_completed").notNull().default(0),
  tasksFailed: integer("tasks_failed").notNull().default(0),
  avgReviewScore: real("avg_review_score"),
  costUsd: doublePrecision("cost_usd").notNull().default(0),
  notes: text("notes"),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------------------
// Notifications, approvals, chat, decisions
// ---------------------------------------------------------------------------
export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    channel: text("channel").$type<"telegram" | "dashboard">().notNull().default("dashboard"),
    level: text("level").$type<"info" | "action" | "warning" | "critical">().notNull().default("info"),
    title: text("title").notNull(),
    body: text("body").notNull(),
    status: text("status").$type<"pending" | "sent" | "failed" | "read">().notNull().default("pending"),
    relatedType: text("related_type"),
    relatedId: text("related_id"),
    dedupKey: text("dedup_key"),
    error: text("error"),
    createdAt: createdAt(),
    sentAt: ts("sent_at"),
    readAt: ts("read_at"),
  },
  (t) => [uniqueIndex("notifications_dedup_uq").on(t.dedupKey)],
);

export const approvals = pgTable("approvals", {
  id: id(),
  agentId: text("agent_id").$type<Actor>().notNull(),
  taskId: uuid("task_id"),
  actionType: text("action_type").notNull(),
  level: integer("level").$type<2 | 3>().notNull(),
  title: text("title").notNull(),
  description: text("description"),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
  status: text("status")
    .$type<"pending" | "approved" | "rejected" | "expired" | "executed" | "failed">()
    .notNull()
    .default("pending"),
  decidedAt: ts("decided_at"),
  decisionNote: text("decision_note"),
  executionResult: jsonb("execution_result").$type<Record<string, unknown>>(),
  expiresAt: ts("expires_at"),
  createdAt: createdAt(),
});

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: id(),
    channel: text("channel").$type<"dashboard" | "telegram">().notNull(),
    role: text("role").$type<"user" | "assistant">().notNull(),
    content: text("content").notNull(),
    agentId: text("agent_id").$type<AgentId>(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("chat_messages_created_idx").on(t.createdAt)],
);

export const decisions = pgTable("decisions", {
  id: id(),
  decidedBy: text("decided_by").$type<Actor>().notNull(),
  title: text("title").notNull(),
  decision: text("decision").notNull(),
  reasoning: text("reasoning"),
  alternatives: text("alternatives"),
  relatedType: text("related_type"),
  relatedId: text("related_id"),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------
export const memories = pgTable(
  "memories",
  {
    id: id(),
    kind: text("kind").$type<MemoryKind>().notNull(),
    /** `global`, `agent:<id>` or `project:<uuid>` */
    scope: text("scope").notNull().default("global"),
    content: text("content").notNull(),
    source: text("source"),
    /** 0–1. Verified facts should be 1; assumptions < 1. */
    confidence: real("confidence").notNull().default(1),
    expiresAt: ts("expires_at"),
    createdBy: text("created_by").$type<Actor>().notNull().default("system"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("memories_scope_idx").on(t.scope, t.kind)],
);

// ---------------------------------------------------------------------------
// System: usage, settings, audit, conversation state
// ---------------------------------------------------------------------------
export const apiUsage = pgTable(
  "api_usage",
  {
    id: id(),
    agentId: text("agent_id").$type<Actor>().notNull(),
    runId: uuid("run_id"),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    webSearches: integer("web_searches").notNull().default(0),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    isMock: boolean("is_mock").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("api_usage_created_idx").on(t.createdAt)],
);

export const systemSettings = pgTable("system_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<unknown>().notNull(),
  updatedAt: updatedAt(),
});

export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    actor: text("actor").$type<Actor>().notNull(),
    action: text("action").notNull(),
    entityType: text("entity_type"),
    entityId: text("entity_id"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("audit_log_created_idx").on(t.createdAt)],
);

export const conversationState = pgTable("conversation_state", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedAt: updatedAt(),
});
