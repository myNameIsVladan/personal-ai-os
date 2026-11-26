/** `npm run docs:agents` — regenerates docs/agents.md from the code (single source of truth). */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_DEFINITIONS } from "../agents/definitions.js";
import { AGENT_IDS } from "../db/schema.js";
import { ACTION_LEVELS } from "../security/permissions.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, "../../../../docs/agents.md");

const lines: string[] = [
  "# Agent Definitions & System Prompts",
  "",
  "> Generated from `apps/server/src/agents/definitions.ts` by `npm run docs:agents`. Do not edit by hand.",
  "",
  "Every agent answers in Serbian/Montenegrin (ijekavica). All agents share the security rules appended by the LLM gateway",
  "(`apps/server/src/security/untrusted.ts → SECURITY_PREAMBLE`).",
  "",
  "| Code | Agent | Phase | Default model tier | Daily budget | Reports to |",
  "|---|---|---|---|---|---|",
  ...AGENT_IDS.map((id) => {
    const a = AGENT_DEFINITIONS[id];
    return `| ${a.code} | ${a.name} | ${a.phase} | ${a.defaultTier} | $${a.dailyBudgetUsd.toFixed(2)} | ${a.reportsTo} |`;
  }),
  "",
];

for (const id of AGENT_IDS) {
  const a = AGENT_DEFINITIONS[id];
  lines.push(
    `## ${a.code} — ${a.name}`,
    "",
    `**Identity:** \`${a.id}\` · **Phase:** ${a.phase} · **Role:** ${a.role}`,
    "",
    "**Responsibilities**",
    ...a.responsibilities.map((r) => `- ${r}`),
    "",
    "**Allowed actions (tools) and autonomy level**",
    ...a.allowedActions.map((x) => `- \`${x}\` — Level ${ACTION_LEVELS[x] ?? 2}${(ACTION_LEVELS[x] ?? 2) > 1 ? " (requires approval)" : " (autonomous)"}`),
    "",
    `**Memory access (scopes):** ${a.memoryScopes.map((s) => `\`${s}\``).join(", ")}`,
    "",
    `**Inputs:** ${a.inputs.join("; ")}  `,
    `**Outputs:** ${a.outputs.join("; ")}`,
    "",
    "**Success criteria**",
    ...a.successCriteria.map((s) => `- ${s}`),
    "",
    "**System prompt**",
    "",
    "```text",
    a.systemPrompt,
    "```",
    "",
  );
}

writeFileSync(out, lines.join("\n"));
console.log(`Wrote ${out}`);
