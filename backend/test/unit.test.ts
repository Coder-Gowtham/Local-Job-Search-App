import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { classifyLocation, extractYears, scoreJob } from '../src/matching.js';
import { defaultProfile, ProfileSchema } from '../src/profile.js';
import { normalizeGreenhouse } from '../src/providers/greenhouse.js';
import { fetchBoard, parseBoardInput } from '../src/providers/index.js';
import { fetchAllPages, normalizeLever } from '../src/providers/lever.js';
import { htmlToText } from '../src/providers/text.js';

const fixture = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8'));

/** A made-up candidate. */
export const testProfile = ProfileSchema.parse({
  ...defaultProfile,
  candidate: { ...defaultProfile.candidate, totalExperience: '4' },
  professionalSkills: ['Node.js', 'Express', 'JavaScript', 'SQL', 'REST APIs', 'Microservices', 'CI/CD', 'Testing'],
  personalProjectSkills: ['React', 'TypeScript', 'Docker'],
  domains: ['fintech'],
});

describe('parseBoardInput', () => {
  it.each([
    ['https://boards.greenhouse.io/acmepay', 'greenhouse', 'acmepay', 'global'],
    ['https://job-boards.greenhouse.io/acmepay/jobs/123', 'greenhouse', 'acmepay', 'global'],
    ['https://job-boards.eu.greenhouse.io/acmepay', 'greenhouse', 'acmepay', 'eu'],
    ['https://boards.greenhouse.io/embed/job_board?for=acmepay', 'greenhouse', 'acmepay', 'global'],
    ['https://boards-api.greenhouse.io/v1/boards/acmepay/jobs', 'greenhouse', 'acmepay', 'global'],
    ['https://jobs.lever.co/globex', 'lever', 'globex', 'global'],
    ['jobs.lever.co/globex/abc-123', 'lever', 'globex', 'global'],
    ['https://jobs.eu.lever.co/globex', 'lever', 'globex', 'eu'],
    ['https://api.lever.co/v0/postings/globex?mode=json', 'lever', 'globex', 'global'],
    ['lever:globex', 'lever', 'globex', 'global'],
    ['greenhouse:acmepay', 'greenhouse', 'acmepay', 'global'],
  ])('%s', (input, provider, token, region) => {
    expect(parseBoardInput(input)).toEqual({ provider, boardToken: token, region });
  });
  it('uses the provider hint for bare tokens', () => {
    expect(parseBoardInput('acmepay', 'greenhouse')?.provider).toBe('greenhouse');
    expect(parseBoardInput('acmepay')).toBeNull();
  });
  it('rejects unsupported URLs', () => {
    expect(parseBoardInput('https://www.linkedin.com/jobs/view/123')).toBeNull();
    expect(parseBoardInput('https://example.com/careers')).toBeNull();
  });
});

describe('normalizers', () => {
  it('decodes Greenhouse entity-encoded HTML and keeps publication date separate', () => {
    const r = normalizeGreenhouse(fixture('greenhouse-acme.json'), 'Acme');
    expect(r.complete).toBe(true);
    expect(r.jobs).toHaveLength(4);
    const j = r.jobs[0];
    expect(j.descriptionText).toContain('AcmePay is a fintech payments company.');
    expect(j.descriptionText).toContain('• 3-5 years');
    expect(j.descriptionText).not.toMatch(/<|&lt;/);
    expect(j.publishedAt?.toISOString()).toBe('2026-11-18T14:00:00.000Z');
    expect(r.jobs[2].publishedAt).toBeNull();
  });
  it('flags a Greenhouse feed as incomplete when meta.total disagrees', () => {
    const body = fixture('greenhouse-acme.json');
    body.meta.total = 10;
    expect(normalizeGreenhouse(body, 'Acme').complete).toBe(false);
  });
  it('normalizes Lever postings', () => {
    const r = normalizeLever(fixture('lever-globex.json'), 'Globex');
    expect(r.jobs).toHaveLength(3);
    expect(r.jobs[0]).toMatchObject({
      externalId: 'a1b2c3d4-0001',
      applyUrl: 'https://jobs.lever.co/globex/a1b2c3d4-0001/apply',
      country: 'IN',
      workplaceType: 'remote',
    });
    expect(r.jobs[0].descriptionText).toContain('REST API design');
    expect(r.jobs[0].publishedAt?.getTime()).toBe(1763900000000);
  });
  it('rejects unexpected shapes', () => {
    expect(() => normalizeLever({ ok: false }, 'x')).toThrow();
    expect(() => normalizeGreenhouse([], 'x')).toThrow();
  });
  it('htmlToText strips tags', () => {
    expect(htmlToText('<p>a&nbsp;b</p><script>x()</script><br>c')).toBe('a b\n\nc');
  });
});

describe('matching', () => {
  const gh = normalizeGreenhouse(fixture('greenhouse-acme.json'), 'Acme').jobs;
  const lv = normalizeLever(fixture('lever-globex.json'), 'Globex').jobs;
  const score = (j: (typeof gh)[number]) => scoreJob(j, testProfile);

  it('ranks a Bengaluru Node.js fintech backend role highest', () => {
    const m = score(gh[0]);
    expect(m.score).toBeGreaterThanOrEqual(85);
    expect(m.locationClass).toBe('preferred_city');
    expect(m.recommendedResume).toBe('backend');
    expect(m.reasons.join(' ')).toMatch(/Node\.js/);
    expect(m.reasons.join(' ')).toMatch(/fintech/);
  });
  it('distinguishes remote India from remote restricted to another country', () => {
    expect(score(gh[1]).locationClass).toBe('remote_india');
    const us = score(gh[2]);
    expect(us.locationClass).toBe('remote_other_country');
    expect(us.score).toBeLessThanOrEqual(30);
    expect(score(lv[0]).locationClass).toBe('remote_india'); // Lever country: IN
  });
  it('flags remote roles with no stated country', () => {
    const m = score(lv[2]);
    expect(m.locationClass).toBe('remote_unrestricted');
    expect(m.flags.join(' ')).toMatch(/confirm India/);
  });
  it('penalises off-target stack and seniority', () => {
    expect(score(gh[3]).score).toBeLessThan(30);
    expect(score(lv[1]).score).toBeLessThanOrEqual(25);
  });
  it('recommends the full-stack résumé for full-stack roles and flags experience ambiguity', () => {
    const m = score(gh[1]);
    expect(m.recommendedResume).toBe('fullstack');
    expect(m.flags.some((f) => /Several experience figures/.test(f))).toBe(true);
    expect(m.reasons.join(' ')).toMatch(/personal projects/);
  });
  it('extracts experience ranges', () => {
    expect(extractYears('3-5 years of experience')).toEqual([{ min: 3, max: 5 }]);
    expect(extractYears('Minimum 4 yrs')).toEqual([{ min: 4 }]);
    expect(extractYears('5+ years building')).toEqual([{ min: 5 }]);
  });
  it('flags unknown locations', () => {
    const r = classifyLocation({ title: '', company: '', location: 'HQ', descriptionText: '' }, testProfile);
    expect(r.cls).toBe('unknown');
    expect(r.flag).toBeTruthy();
  });
});

describe('preferred cities come only from the profile', () => {
  const classify = (location: string, preferredCities: string[]) =>
    classifyLocation(
      { title: '', company: '', location, descriptionText: '' },
      { ...testProfile, preferences: { ...testProfile.preferences, preferredCities } },
    ).cls;

  it('does not prefer Bengaluru unless it is listed', () => {
    expect(classify('Bengaluru, India', ['Pune'])).toBe('india_other');
    expect(classify('BLR', [])).toBe('india_other');
    expect(classify('Pune', ['Pune'])).toBe('preferred_city');
  });
  it('matches other names for a listed city', () => {
    expect(classify('Bengaluru', ['Bangalore'])).toBe('preferred_city');
    expect(classify('Gurgaon', [' Gurugram '])).toBe('preferred_city');
  });
});

describe('EU Greenhouse boards', () => {
  it('uses the standard API host, which serves EU boards too', async () => {
    const urls: string[] = [];
    const fetcher = async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ jobs: [], meta: { total: 0 } }));
    };
    const ref = parseBoardInput('https://job-boards.eu.greenhouse.io/acmepay')!;
    await fetchBoard(ref, 'Acme', { fetcher, timeoutMs: 1000 });
    expect(urls).toEqual(['https://boards-api.greenhouse.io/v1/boards/acmepay/jobs?content=true']);
  });
});

describe('Lever paging', () => {
  const make = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}` }));
  const server = (items: unknown[], cap = 100) => async (skip: number) => items.slice(skip, skip + cap);

  it.each([0, 1, 2, 99, 100, 101, 199, 250])('reads all %i postings exactly once', async (n) => {
    const r = await fetchAllPages(server(make(n)));
    expect(r.complete).toBe(true);
    expect(r.postings).toEqual(make(n));
  });
  it('still reads everything if the server returns smaller pages than requested', async () => {
    const r = await fetchAllPages(server(make(120), 50));
    expect(r).toMatchObject({ complete: true, postings: make(120) });
  });
  it('is incomplete if a posting is removed or added between pages', async () => {
    for (const change of [(a: unknown[]) => a.splice(5, 1), (a: unknown[]) => a.unshift({ id: 'brand-new' })]) {
      const items: unknown[] = make(250);
      let calls = 0;
      const r = await fetchAllPages(async (skip) => {
        if (calls++ === 1) change(items);
        return items.slice(skip, skip + 100);
      });
      expect(r.complete).toBe(false);
    }
  });
  it('stops and is incomplete if skip is ignored', async () => {
    let calls = 0;
    const r = await fetchAllPages(async () => (calls++, make(100)));
    expect(r.complete).toBe(false);
    expect(calls).toBe(2);
  });
  it('is incomplete if a posting is malformed', async () => {
    expect((await fetchAllPages(server([{ id: 'a' }, null, { id: 'b' }]))).complete).toBe(false);
  });
  it('fails as a whole if a later page fails', async () => {
    const ok = server(make(250));
    await expect(
      fetchAllPages(async (skip) => {
        if (skip > 0) throw new Error('page failed');
        return ok(skip);
      }),
    ).rejects.toThrow('page failed');
  });
});
