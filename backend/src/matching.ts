import type { Profile } from './profile.js';

/**
 * Deterministic, explainable job scoring (0–100). No external AI calls.
 *   role ≤30 · seniority/experience ≤15 · location ≤25 · skills ≤30 · domain bonus ≤5
 */

export type LocationClass =
  | 'preferred_city'
  | 'remote_india'
  | 'india_other'
  | 'remote_unrestricted'
  | 'remote_other_country'
  | 'other_country'
  | 'unknown';

export interface JobInput {
  title: string;
  company: string;
  location: string;
  workplaceType?: string | null;
  country?: string | null;
  descriptionText: string;
}

export interface MatchResult {
  score: number;
  reasons: string[];
  flags: string[];
  locationClass: LocationClass;
  recommendedResume: 'backend' | 'fullstack';
  breakdown: { role: number; seniority: number; location: number; skills: number; domain: number };
}

/** Other names for the same city, so choosing one name also matches the others. */
const CITY_ALIASES = [
  ['bengaluru', 'bangalore', 'blr'],
  ['gurugram', 'gurgaon'],
  ['mumbai', 'bombay'],
  ['chennai', 'madras'],
  ['kolkata', 'calcutta'],
  ['mysuru', 'mysore'],
  ['kochi', 'cochin'],
  ['thiruvananthapuram', 'trivandrum'],
  ['delhi', 'new delhi'],
];

function withAliases(cities: string[]): string[] {
  return cities
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean)
    .flatMap((c) => CITY_ALIASES.find((names) => names.includes(c)) ?? [c]);
}

const INDIA_CITIES = [
  ...CITY_ALIASES.flat(),
  'bengaluru', 'bangalore', 'hyderabad', 'pune', 'mumbai', 'chennai', 'delhi', 'new delhi', 'ncr', 'gurgaon', 'gurugram',
  'noida', 'kolkata', 'ahmedabad', 'jaipur', 'kochi', 'trivandrum', 'thiruvananthapuram', 'coimbatore', 'indore',
  'chandigarh', 'mysore', 'mysuru', 'nagpur', 'bhubaneswar', 'lucknow',
];
const FOREIGN = [
  'united states', 'usa', 'u.s.', 'us', 'america', 'americas', 'north america', 'latam', 'canada', 'mexico', 'brazil',
  'argentina', 'colombia', 'chile', 'united kingdom', 'uk', 'england', 'london', 'ireland', 'dublin', 'germany', 'berlin',
  'munich', 'france', 'paris', 'netherlands', 'amsterdam', 'spain', 'madrid', 'barcelona', 'portugal', 'lisbon', 'poland',
  'warsaw', 'italy', 'sweden', 'stockholm', 'switzerland', 'zurich', 'europe', 'emea', 'eu', 'israel', 'tel aviv',
  'singapore', 'australia', 'sydney', 'melbourne', 'new zealand', 'japan', 'tokyo', 'korea', 'seoul', 'china', 'hong kong',
  'taiwan', 'philippines', 'manila', 'vietnam', 'indonesia', 'malaysia', 'uae', 'dubai', 'saudi', 'egypt', 'nigeria',
  'kenya', 'south africa', 'new york', 'nyc', 'san francisco', 'sf', 'bay area', 'seattle', 'austin', 'boston', 'chicago',
  'los angeles', 'denver', 'atlanta', 'toronto', 'vancouver', 'montreal', 'washington', 'california', 'texas',
  'amer', 'sao paulo', 'são paulo', 'cdmx', 'mexico city', 'bogota', 'bogotá', 'buenos aires', 'lima', 'romania',
  'bucharest', 'luxembourg', 'belgium', 'brussels', 'austria', 'vienna', 'denmark', 'copenhagen', 'norway', 'oslo',
  'finland', 'helsinki', 'czech', 'prague', 'krakow', 'milan', 'rome', 'scotland', 'edinburgh', 'manchester',
  'thailand', 'bangkok', 'jakarta', 'kuala lumpur', 'ho chi minh', 'shanghai', 'beijing', 'shenzhen', 'osaka',
  'auckland', 'brisbane', 'perth', 'cape town', 'lagos', 'nairobi', 'san francsico', 'pakistan', 'bangladesh', 'sri lanka',
];
const US_STATE_CODE = /,\s*(AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\b/;

function hasWord(text: string, word: string): boolean {
  const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z])${esc}([^a-z]|$)`, 'i').test(text);
}

export function classifyLocation(job: JobInput, profile: Profile): { cls: LocationClass; reason: string; flag?: string } {
  const loc = job.location.trim();
  const low = loc.toLowerCase();
  const preferred = withAliases(profile.preferences.preferredCities);
  const country = (job.country ?? '').toUpperCase();
  const desc = job.descriptionText.toLowerCase();

  const remote = /remote|work from home|\bwfh\b|anywhere|distributed|worldwide|\bglobal\b/i.test(loc) || job.workplaceType === 'remote';
  const prefCity = preferred.find((c) => hasWord(low, c));
  const indiaCity = INDIA_CITIES.find((c) => hasWord(low, c));
  const mentionsIndia = hasWord(low, 'india') || !!indiaCity || country === 'IN';
  // "IN" as a US state code (Indiana) is ambiguous; only treat bare state codes as foreign when India isn't mentioned.
  const foreign =
    FOREIGN.find((f) => hasWord(low, f)) ??
    (US_STATE_CODE.test(loc) && !mentionsIndia ? 'US' : undefined) ??
    (country && country !== 'IN' ? country : undefined);

  if (prefCity) {
    return remote
      ? { cls: 'preferred_city', reason: `${loc} — preferred city, remote` }
      : { cls: 'preferred_city', reason: `In ${prefCity[0].toUpperCase()}${prefCity.slice(1)}` };
  }
  if (remote) {
    if (mentionsIndia) return { cls: 'remote_india', reason: 'Remote (India)' };
    if (foreign) return { cls: 'remote_other_country', reason: `Remote, but restricted to ${foreign.toUpperCase()}` };
    const descIndia = /(remote|based|located|work from)[^.\n]{0,40}\bindia\b|\bindia\b[^.\n]{0,20}remote/.test(desc);
    const descForeign =
      /(authori[sz]ed|eligible|legally) to work in the (united states|us|u\.s\.|uk|united kingdom|eu|canada)|(must|need to) (be )?(reside|live|located|based) in (the )?(us|u\.s\.|united states|uk|europe|canada)|us[- ]based|within the (us|united states)/.test(
        desc,
      );
    if (descIndia && !descForeign) {
      return { cls: 'remote_india', reason: 'Remote; description mentions India', flag: 'Remote India inferred from description — confirm' };
    }
    if (descForeign) {
      return { cls: 'remote_other_country', reason: 'Remote, but description restricts to another country' };
    }
    return {
      cls: 'remote_unrestricted',
      reason: 'Remote, no country stated',
      flag: 'Remote with no stated country — confirm India hiring eligibility',
    };
  }
  if (mentionsIndia) {
    return indiaCity
      ? { cls: 'india_other', reason: `India, outside preferred cities (${loc})`, flag: `Located in ${loc} — relocation needed?` }
      : { cls: 'india_other', reason: 'India (city not stated)', flag: 'India location without a city — check the city or whether it is remote' };
  }
  if (foreign) return { cls: 'other_country', reason: `Located outside India (${loc})` };
  if (!loc) return { cls: 'unknown', reason: 'No location given', flag: 'Location missing — review' };
  return { cls: 'unknown', reason: `Unrecognised location “${loc}”`, flag: `Ambiguous location “${loc}” — review` };
}

function locationPoints(cls: LocationClass, profile: Profile): number {
  const p = profile.preferences;
  switch (cls) {
    case 'preferred_city': return 25;
    case 'remote_india': return p.acceptRemoteIndia ? 25 : 10;
    case 'remote_unrestricted': return p.acceptRemoteIndia ? 15 : 8;
    case 'india_other': return p.acceptOtherIndiaCities ? 18 : 8;
    case 'unknown': return 8;
    default: return 0;
  }
}

// --- role -------------------------------------------------------------------
function scoreRole(title: string, profile: Profile): { pts: number; reason: string; flag?: string; offTarget: boolean } {
  const t = title.toLowerCase();
  const targets = profile.preferences.targetRoles.map((r) => r.toLowerCase());
  const wantsFullStack = targets.some((r) => /full[\s-]?stack/.test(r));
  const custom = targets.find((r) => r && t.includes(r));

  if (/\bnode(\.?js)?\b/.test(t)) return { pts: 30, reason: 'Node.js role', offTarget: false };
  if (/back[\s-]?end|server[\s-]side|\bapis?\b engineer|integrations? engineer/.test(t))
    return { pts: 28, reason: 'Backend role', offTarget: false };
  if (/full[\s-]?stack/.test(t))
    return wantsFullStack
      ? { pts: 24, reason: 'Full-stack role', offTarget: false }
      : { pts: 12, reason: 'Full-stack role (not a target)', offTarget: false };
  if (custom) return { pts: 26, reason: `Matches target role “${custom}”`, offTarget: false };
  if (/front[\s-]?end|\bui\b|\bux\b|\bios\b|android|mobile|flutter|react native/.test(t))
    return { pts: 3, reason: 'Frontend/mobile role', offTarget: true };
  if (
    /data scien|machine learning|\bml\b|\bai\b engineer|devops|devsecops|\bsre\b|reliability|analytics|\bqa\b|quality|test engineer|sdet|security|designer|product manager|program manager|sales|account|recruit|marketing|support|analyst|finance|legal|counsel|\bhr\b|people|customer|solutions? (engineer|architect|consultant)|data engineer|embedded|hardware|firmware/.test(
      t,
    )
  )
    return { pts: 0, reason: 'Off-target role', offTarget: true };
  if (/software|developer|programmer|\bsde\b|\bswe\b|engineer|platform/.test(t))
    return { pts: 16, reason: 'General software role', flag: 'Generic engineering title — check the stack', offTarget: false };
  return { pts: 0, reason: 'Not an engineering role', offTarget: true };
}

// --- seniority & experience -------------------------------------------------
interface YearsReq { min: number; max?: number }

export function extractYears(text: string): YearsReq[] {
  const out: YearsReq[] = [];
  const t = text.toLowerCase().replace(/[–—]/g, '-');
  const range = /(\d{1,2})\s*\+?\s*(?:-|to)\s*(\d{1,2})\s*\+?\s*(?:years|yrs|year)/g;
  const plus = /(\d{1,2})\s*\+\s*(?:years|yrs|year)/g;
  const atLeast = /(?:at least|minimum(?: of)?|min\.?|over|more than)\s*(\d{1,2})\s*(?:years|yrs|year)/g;
  const plain = /(\d{1,2})\s*(?:years|yrs)(?:'|’)?\s+(?:of\s+)?(?:[a-z.#+/-]+\s+){0,5}experience/g;
  const spans: [number, number][] = [];
  const push = (r: YearsReq, m: RegExpMatchArray) => {
    const start = m.index!;
    const end = start + m[0].length;
    if (r.min > 25 || (r.max !== undefined && (r.max > 30 || r.max < r.min))) return;
    if (spans.some(([s, e]) => start < e && end > s)) return; // already covered by a more specific match
    spans.push([start, end]);
    out.push(r);
  };
  for (const m of t.matchAll(range)) push({ min: +m[1], max: +m[2] }, m);
  for (const m of t.matchAll(plus)) push({ min: +m[1] }, m);
  for (const m of t.matchAll(atLeast)) push({ min: +m[1] }, m);
  for (const m of t.matchAll(plain)) push({ min: +m[1] }, m);
  return out;
}

function candidateYears(profile: Profile): number {
  const n = parseFloat(profile.candidate.totalExperience);
  if (Number.isFinite(n) && n > 0) return n;
  return (profile.preferences.minYears + profile.preferences.maxYears) / 2;
}

function scoreSeniority(job: JobInput, profile: Profile, reasons: string[], flags: string[]): number {
  const t = job.title.toLowerCase();
  let base = 8;
  if (/\b(intern|internship|trainee|graduate|fresher|junior|jr\.?|entry[\s-]level|new grad)\b/.test(t)) {
    base = 2;
    reasons.push('− Junior/entry title');
  } else if (/\b(staff|principal|lead|architect|head|director|manager|vp|distinguished|fellow)\b/.test(t)) {
    base = 0;
    reasons.push('− Title is above target seniority');
  } else if (/\b(iii|3|l5|e5)\b/.test(t)) {
    base = 5;
    reasons.push('~ Level III title — may be a stretch');
  } else if (/\b(senior|sr\.?)\b/.test(t)) {
    base = 7;
    reasons.push('~ Senior title — check years asked');
  } else if (/\b(ii|2|mid|intermediate|l4|e4|sde[\s-]?2)\b/.test(t)) {
    base = 10;
    reasons.push('+ Mid-level title');
  } else if (/\bassociate\b/.test(t)) {
    base = 5;
  }

  const reqs = extractYears(job.descriptionText);
  const yrs = candidateYears(profile);
  const { minYears } = profile.preferences;
  if (!reqs.length) {
    flags.push('Experience requirement not stated');
    return Math.max(0, Math.min(15, base));
  }
  const mins = [...new Set(reqs.map((r) => r.min))].sort((a, b) => a - b);
  if (mins.length > 1) flags.push(`Several experience figures (${mins.join(', ')} yrs) — check which applies to the role`);
  // The overall requirement is usually the largest "N years" figure; skill-specific ones are smaller.
  const primary = reqs.reduce((a, b) => (b.min > a.min ? b : a));
  const label = primary.max !== undefined ? `${primary.min}–${primary.max} yrs` : `${primary.min}+ yrs`;
  let adj = 0;
  if (primary.max !== undefined && primary.max < minYears) {
    adj = -4;
    reasons.push(`− Asks ${label} (junior)`);
  } else if (primary.min <= yrs) {
    adj = 5;
    reasons.push(`+ Asks ${label} — fits ~${yrs} yrs`);
  } else if (primary.min <= yrs + 1) {
    adj = 0;
    reasons.push(`~ Asks ${label} — slight stretch`);
    flags.push(`Asks ${label}; you have ~${yrs} — worth a look`);
  } else {
    adj = -10;
    reasons.push(`− Asks ${label}`);
  }
  return Math.max(0, Math.min(15, base + adj));
}

// --- skills -----------------------------------------------------------------
interface SkillDef { name: string; re: RegExp; w: number; aliases: string[] }
const SKILLS: SkillDef[] = [
  { name: 'Node.js', re: /\bnode(?:\.?js)?\b/i, w: 9, aliases: ['node', 'node.js', 'nodejs'] },
  { name: 'Express', re: /\bexpress\.?js\b|\bExpress\b/, w: 6, aliases: ['express', 'express.js', 'expressjs'] },
  { name: 'REST APIs', re: /\brestful\b|\brest\s*(?:apis?|services|endpoints|interfaces)\b|\bREST\b/i, w: 5, aliases: ['rest', 'rest api', 'rest apis', 'restful'] },
  { name: 'SQL', re: /\bsql\b|\bmysql\b|postgres(?:ql)?|mariadb|relational databases?/i, w: 5, aliases: ['sql', 'mysql', 'postgresql', 'postgres'] },
  { name: 'Microservices', re: /micro[\s-]?services?|distributed systems|service[\s-]oriented/i, w: 5, aliases: ['microservices', 'microservice'] },
  { name: 'JavaScript', re: /\bjavascript\b|\becmascript\b|\bes6\b/i, w: 3, aliases: ['javascript', 'js'] },
  { name: 'TypeScript', re: /\btypescript\b/i, w: 3, aliases: ['typescript', 'ts'] },
  { name: 'Redis', re: /\bredis\b/i, w: 2, aliases: ['redis'] },
  { name: 'Message queues', re: /\bkafka\b|rabbitmq|bullmq|\bsqs\b|pub\s*\/?\s*sub|message (?:queues?|brokers?)/i, w: 2, aliases: ['bullmq', 'kafka', 'rabbitmq', 'message queues'] },
  { name: 'Docker', re: /\bdocker\b|kubernetes|\bk8s\b/i, w: 2, aliases: ['docker', 'kubernetes'] },
  { name: 'Cloud (GCP/AWS)', re: /\bgcp\b|google cloud|\baws\b|\bazure\b/i, w: 2, aliases: ['gcp', 'gcp logging', 'aws', 'google cloud'] },
  { name: 'API gateway (Apigee)', re: /apigee|api gateway/i, w: 2, aliases: ['apigee'] },
  { name: 'CI/CD', re: /jenkins|ci\s*\/\s*cd|github actions/i, w: 1, aliases: ['jenkins', 'ci/cd'] },
  { name: 'Testing', re: /\bmocha\b|\bchai\b|\bsinon\b|\bjest\b|unit test/i, w: 1, aliases: ['mocha', 'chai', 'sinon', 'jest'] },
  { name: 'Auth (JWT/OAuth)', re: /\bjwt\b|\boauth/i, w: 1, aliases: ['jwt', 'oauth'] },
  { name: 'Integrations', re: /third[\s-]party (?:integrations?|apis?)|payment gateways?|api orchestration/i, w: 1, aliases: ['third-party integrations', 'api orchestration', 'integrations'] },
  { name: 'React', re: /\breact(?:\.?js)?\b/i, w: 2, aliases: ['react', 'react.js'] },
];

const OTHER_STACKS: { name: string; re: RegExp }[] = [
  { name: 'Java', re: /\bjava\b(?!\s*script)|\bspring\b/i },
  { name: 'Go', re: /\bgolang\b|\bGo\b(?= (?:developer|engineer|programming|services))/ },
  { name: 'Python', re: /\bpython\b|\bdjango\b|\bflask\b|\bfastapi\b/i },
  { name: 'Ruby', re: /\bruby\b|\brails\b/i },
  { name: '.NET/C#', re: /\.net\b|\bc#/i },
  { name: 'PHP', re: /\bphp\b|\blaravel\b/i },
  { name: 'Scala/Kotlin', re: /\bscala\b|\bkotlin\b/i },
  { name: 'Rust/C++', re: /\brust\b|c\+\+/i },
];

function skillLevel(skill: SkillDef, profile: Profile): 'professional' | 'personal' | 'none' {
  const norm = (s: string) => s.toLowerCase().trim();
  const matches = (list: string[]) =>
    list.some((s) => skill.aliases.includes(norm(s)) || norm(s) === norm(skill.name) || skill.re.test(s));
  if (!profile.professionalSkills.length && !profile.personalProjectSkills.length) return 'professional';
  if (matches(profile.professionalSkills)) return 'professional';
  if (matches(profile.personalProjectSkills)) return 'personal';
  return 'none';
}

function scoreSkills(job: JobInput, profile: Profile, reasons: string[]): { pts: number; frontendWeight: number } {
  const text = `${job.title}\n${job.descriptionText}`;
  let pts = 0;
  const pro: string[] = [];
  const personal: string[] = [];
  for (const s of SKILLS) {
    if (!s.re.test(text)) continue;
    const lvl = skillLevel(s, profile);
    if (lvl === 'professional') {
      pts += s.w;
      pro.push(s.name);
    } else if (lvl === 'personal') {
      pts += s.w / 2;
      personal.push(s.name);
    }
  }
  if (pro.length) reasons.push(`+ ${pro.slice(0, 6).join(', ')}`);
  if (personal.length) reasons.push(`+ ${personal.join(', ')} (personal projects)`);
  if (!pro.length && !personal.length) reasons.push('− None of your core skills mentioned');

  const node = /\bnode(?:\.?js)?\b/i.test(text);
  const titleStack = OTHER_STACKS.find((o) => o.re.test(job.title));
  if (titleStack && !node) {
    pts -= 15;
    reasons.push(`− Title asks for ${titleStack.name}`);
  } else if (!node) {
    const others = OTHER_STACKS.filter((o) => o.re.test(job.descriptionText)).map((o) => o.name);
    if (others.length) {
      pts -= 6;
      reasons.push(`− Stack looks like ${others.slice(0, 3).join('/')} (no Node.js)`);
    }
  }

  const frontendWeight = (text.match(/\breact\b|frontend|front-end|\bcss\b|\bui\b|angular|vue|next\.js/gi) ?? []).length;
  return { pts: Math.max(0, Math.min(30, Math.round(pts))), frontendWeight };
}

const DOMAIN_PATTERNS: Record<string, RegExp> = {
  fintech: /fintech|payments?\b|banking|\bbank\b|lending|\bloans?\b|\bkyc\b|wallet|\bupi\b|credit card|neobank|financial services|insurtech|onboarding/i,
};

export function scoreJob(job: JobInput, profile: Profile): MatchResult {
  const reasons: string[] = [];
  const flags: string[] = [];

  const role = scoreRole(job.title, profile);
  reasons.push(`${role.pts >= 20 ? '+' : role.pts >= 10 ? '~' : '−'} ${role.reason}`);
  if (role.flag) flags.push(role.flag);

  const seniority = scoreSeniority(job, profile, reasons, flags);
  const seniorityCap = reasons.some((r) => r.includes('above target seniority'))
    ? 35
    : reasons.some((r) => /^− Asks \d+/.test(r) && !r.includes('junior'))
      ? 45
      : null;

  const loc = classifyLocation(job, profile);
  const location = locationPoints(loc.cls, profile);
  reasons.push(`${location >= 20 ? '+' : location >= 8 ? '~' : '−'} ${loc.reason}`);
  if (loc.flag) flags.push(loc.flag);

  const skills = scoreSkills(job, profile, reasons);

  let domain = 0;
  for (const d of profile.domains) {
    const re = DOMAIN_PATTERNS[d.toLowerCase()] ?? new RegExp(`\\b${d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (re.test(`${job.company}\n${job.title}\n${job.descriptionText}`)) {
      domain = 5;
      reasons.push(`+ ${d} domain`);
      break;
    }
  }

  let score = role.pts + seniority + location + skills.pts + domain;
  // Hard caps so a strong signal in one dimension can't hide a deal-breaker in another.
  if (loc.cls === 'other_country' || loc.cls === 'remote_other_country') score = Math.min(score, 30);
  if (role.offTarget) score = Math.min(score, /Not an engineering/.test(role.reason) ? 10 : 15);
  if (seniorityCap !== null) score = Math.min(score, seniorityCap);
  score = Math.max(0, Math.min(100, Math.round(score)));

  const t = job.title.toLowerCase();
  const recommendedResume: 'backend' | 'fullstack' =
    /full[\s-]?stack/.test(t) || (!/back[\s-]?end|node/.test(t) && skills.frontendWeight >= 4) ? 'fullstack' : 'backend';

  return {
    score,
    reasons,
    flags,
    locationClass: loc.cls,
    recommendedResume,
    breakdown: { role: role.pts, seniority, location, skills: skills.pts, domain },
  };
}
