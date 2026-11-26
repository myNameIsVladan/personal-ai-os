/** `npm run db:migrate` — applies migrations, syncs agents and seeds the onboarding profile (idempotent). */
import { syncAgents } from "../agents/index.js";
import { loadConfig } from "../config.js";
import { createDb } from "../db/client.js";
import { seedIfEmpty } from "../db/seed.js";

const config = loadConfig();
const handle = await createDb(config.DATABASE_URL);
await handle.migrate();
await syncAgents(handle.db);
const seeded = await seedIfEmpty(handle.db);
console.log(`Migrations applied (${handle.kind}).${seeded ? " Onboarding profile seeded." : ""}`);
await handle.close();
