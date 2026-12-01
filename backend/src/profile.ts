import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Db } from './db.js';

export const ProfileSchema = z.object({
  candidate: z.object({
    fullName: z.string().default(''),
    email: z.string().default(''),
    phone: z.string().default(''),
    currentLocation: z.string().default(''),
    linkedin: z.string().default(''),
    github: z.string().default(''),
    portfolio: z.string().default(''),
    totalExperience: z.string().default(''),
    currentCtc: z.string().default(''),
    expectedCtc: z.string().default(''),
    noticePeriod: z.string().default(''),
  }),
  summary: z.string().default(''),
  experience: z
    .array(
      z.object({
        company: z.string(),
        role: z.string().default(''),
        period: z.string().default(''),
        highlights: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  /** Skills used professionally (full weight in matching). */
  professionalSkills: z.array(z.string()).default([]),
  /** Skills from personal projects / learning (shown separately, half weight in matching). */
  personalProjectSkills: z.array(z.string()).default([]),
  /** Domains with professional experience, e.g. fintech (small boost). */
  domains: z.array(z.string()).default([]),
  preferences: z.object({
    targetRoles: z.array(z.string()).default([]),
    minYears: z.number().min(0).max(40).default(3),
    maxYears: z.number().min(0).max(40).default(5),
    preferredCities: z.array(z.string()).default([]),
    acceptRemoteIndia: z.boolean().default(true),
    acceptOtherIndiaCities: z.boolean().default(false),
  }),
});
export type Profile = z.infer<typeof ProfileSchema>;

/** Product defaults only — personal facts come from data/profile.seed.json (git-ignored) or the Profile tab. */
export const defaultProfile: Profile = ProfileSchema.parse({
  candidate: {},
  domains: ['fintech'],
  preferences: {
    targetRoles: ['Backend Engineer', 'Node.js Developer', 'Full-Stack Developer'],
    minYears: 3,
    maxYears: 5,
    preferredCities: ['Bengaluru', 'Bangalore'],
    acceptRemoteIndia: true,
    acceptOtherIndiaCities: false,
  },
});

export const defaultAnswers: { question: string; answer: string; tags: string[]; always_show: boolean }[] = [
  { question: 'Expected CTC', answer: '', tags: ['ctc', 'salary', 'compensation'], always_show: true },
  { question: 'Current CTC', answer: '', tags: ['ctc', 'salary'], always_show: true },
  { question: 'Notice period', answer: '', tags: ['notice'], always_show: true },
  { question: 'Total years of experience', answer: '', tags: ['experience'], always_show: true },
  { question: 'Years of experience with Node.js', answer: '', tags: ['node.js', 'experience'], always_show: false },
  { question: 'Are you willing to relocate / work from Bengaluru?', answer: '', tags: ['relocation', 'location'], always_show: false },
  { question: 'Do you require visa sponsorship?', answer: '', tags: ['visa', 'sponsorship', 'authorization'], always_show: false },
  { question: 'Why are you interested in this role?', answer: '', tags: ['motivation'], always_show: false },
];

interface SeedFile {
  profile?: unknown;
  answers?: { question: string; answer?: string; tags?: string[]; always_show?: boolean }[];
}

/** Seeds profile + answers on first run only. Never overwrites existing data. */
export async function ensureSeeded(db: Db, dataDir: string): Promise<void> {
  const existing = await db.query('SELECT 1 FROM profile WHERE id = 1');
  if (existing.rowCount) return;

  let seed: SeedFile = {};
  try {
    seed = JSON.parse(await fs.readFile(path.join(dataDir, 'profile.seed.json'), 'utf8'));
  } catch {
    /* no personal seed: use defaults */
  }
  const profile = seed.profile
    ? ProfileSchema.parse({ ...defaultProfile, ...(seed.profile as object) })
    : defaultProfile;
  await db.query('INSERT INTO profile (id, data) VALUES (1, $1) ON CONFLICT DO NOTHING', [profile]);

  const { rows } = await db.query('SELECT count(*)::int AS n FROM answers');
  if (rows[0].n === 0) {
    const answers = seed.answers?.length ? seed.answers : defaultAnswers;
    for (const a of answers) {
      await db.query('INSERT INTO answers (question, answer, tags, always_show) VALUES ($1, $2, $3, $4)', [
        a.question,
        a.answer ?? '',
        a.tags ?? [],
        a.always_show ?? false,
      ]);
    }
  }
}

export async function getProfile(db: Db): Promise<Profile> {
  const { rows } = await db.query('SELECT data FROM profile WHERE id = 1');
  return rows[0] ? ProfileSchema.parse(rows[0].data) : defaultProfile;
}
