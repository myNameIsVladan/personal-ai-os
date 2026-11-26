/**
 * Seeds the user profile from the initial onboarding (2026-11-26, docs/onboarding-profile.md).
 * Only facts the user stated are stored. Skill levels are NOT invented — they are assessed later.
 * Idempotent: runs only when the profile is empty.
 */
import type { Db } from "./client.js";
import { goals, memories, userProfile } from "./schema.js";

export const ONBOARDING_PROFILE = {
  onboardedAt: "2026-11-26",
  careerDirection: {
    employment: "Želi posao da bi stekao iskustvo od iskusnijih kolega",
    freelance: "Želi freelance da ne bi zavisio samo od posla",
    product: "Paralelno želi da radi na sopstvenom proizvodu",
  },
  primaryArea: "Full-stack development",
  additionalServices: ["AI i automatizacija", "Digitalni marketing"],
  workingStyle: "Agentic engineering (razvoj uz AI agente)",
  selfAssessedLevel: "Junior — dosta znanja, nedovoljno iskustva",
  assets: {
    github: "https://github.com/myNameIsVladan",
    linkedin: "https://www.linkedin.com/in/vladan-%C4%91urovi%C4%87/",
    cv: true,
    portfolioSite: "Postoji; planiran redizajn",
  },
  availability: {
    hoursPerDay: "6+",
    blocks: ["11:00–14:30", "17:00–21:30"],
    note: "Trening između blokova (~14:30–17:00)",
  },
  financialGoal: "Prvi prihod (što prije)",
  systemBudgetEurPerMonth: "10–30",
  hosting: "Hetzner VPS + Cloudflare domen + Supabase (planirano)",
  communication: { mobile: "Telegram", language: "srpski/crnogorski, ijekavica" },
  integrations: { googleCalendar: "read + nacrti", gmail: "read + nacrti, nikad slanje bez odobrenja" },
  autonomy: "Prihvaćeni nivoi L1/L2/L3",
  preferredStack: "TypeScript",
} as const;

export async function seedIfEmpty(db: Db): Promise<boolean> {
  const existing = await db.select({ id: userProfile.id }).from(userProfile).limit(1);
  if (existing.length > 0) return false;

  await db.insert(userProfile).values({ id: 1, name: "Vladan", timezone: "Europe/Podgorica", profile: ONBOARDING_PROFILE });

  await db.insert(goals).values([
    { title: "Prvi freelance ili poslovni prihod", horizon: "quarter", category: "income", metric: "Prihod", targetValue: 1, currentValue: 0, unit: "prva uplata" },
    { title: "Zaposlenje u timu sa iskusnijim kolegama", horizon: "year", category: "employment", metric: "Prijave", targetValue: 20, currentValue: 0, unit: "prijava" },
    { title: "Redizajn portfolio sajta", horizon: "month", category: "freelance", metric: "Objavljen sajt", targetValue: 1, currentValue: 0, unit: "sajt" },
    { title: "Sopstveni proizvod — validirana ideja", horizon: "quarter", category: "product", metric: "Validirane ideje", targetValue: 1, currentValue: 0, unit: "ideja" },
    { title: "Personal AI OS — Faza 1 u produkciji", horizon: "month", category: "learning", metric: "Faza", targetValue: 1, currentValue: 0, unit: "faza" },
  ]);

  await db.insert(memories).values([
    { kind: "preference", content: "Komunikacija na srpskom/crnogorskom, ijekavica. Kod i tehnički nazivi na engleskom.", source: "onboarding", createdBy: "user" },
    { kind: "preference", content: "Radni blokovi 11:00–14:30 i 17:00–21:30 (Europe/Podgorica); trening između.", source: "onboarding", createdBy: "user" },
    { kind: "preference", content: "Ako preskoči dan — bez kritike, prilagoditi plan.", source: "onboarding", createdBy: "user" },
    { kind: "preference", content: "Preferira TypeScript; privatni repozitorijumi.", source: "onboarding", createdBy: "user" },
    { kind: "verified_fact", content: "Samoprocjena: junior full-stack developer; nudi i AI/automatizaciju i digitalni marketing.", source: "onboarding", createdBy: "user" },
    { kind: "verified_fact", content: "Ima GitHub, CV i LinkedIn profil; postojeći portfolio sajt planira da redizajnira.", source: "onboarding", createdBy: "user" },
    { kind: "long_term", content: "Tri paralelna pravca: zaposlenje (učenje od seniora), freelance (nezavisnost), sopstveni proizvod.", source: "onboarding", createdBy: "user" },
    { kind: "assumption", content: "Konkretni nivoi pojedinačnih vještina još nijesu procijenjeni — Learning agent treba da ih procijeni prije prvog roadmap-a.", source: "system", confidence: 0.9, createdBy: "system" },
  ]);
  return true;
}
