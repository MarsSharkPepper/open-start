/**
 * skill_catalog unit tests — mirror Python's test_skill_catalog_mocked.
 *
 * Mock strategy: inject `httpGet` into `scanSkillCatalog` (no real undici,
 * no createServer needed). Fixture marketplace lives under
 * tests/golden/fixtures/marketplace/sample_marketplace.json (byte-exact
 * mirror of the Python fixture).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  scanSkillCatalog,
  parseOwnerRepo,
  type HttpGetFn,
} from '#/skill_catalog';

const FIXTURES = join(process.cwd(), 'tests', 'golden', 'fixtures');
const MARKETPLACE_FIXTURE = join(FIXTURES, 'marketplace', 'sample_marketplace.json');

const STARS: Record<string, number> = {
  'alice/alpha-skill': 1000,
  'bob/beta-skill': 50,
  'carol/gamma-skill': 10,
  'eve/epsilon-skill': 0,
  'eve/zeta-skill': 500,
  'frank/eta-skill': 200,
};

// Reads fixture from disk once; returns Contents-API-shape payload.
let fixturePayload: { content: string; encoding: string };
function loadFixture(): { content: string; encoding: string } {
  if (!fixturePayload) {
    // Lazy require to keep import side-effect-free.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { readFileSync } = require('node:fs') as typeof import('node:fs');
    const raw = readFileSync(MARKETPLACE_FIXTURE, 'utf-8');
    fixturePayload = {
      content: Buffer.from(raw, 'utf-8').toString('base64'),
      encoding: 'base64',
    };
  }
  return fixturePayload;
}

function makeMockHttpGet(callLog: string[]): HttpGetFn {
  return async (url: string) => {
    callLog.push(url);
    if (url.includes('marketplace.json')) {
      return loadFixture();
    }
    const m = /\/repos\/([^/]+)\/([^/?#]+)/.exec(url);
    if (m) {
      const key = `${m[1]}/${m[2]}`;
      if (key in STARS) {
        return { stargazers_count: STARS[key] };
      }
      throw new Error(`HTTP 404: not found`);
    }
    throw new Error(`unexpected URL: ${url}`);
  };
}

describe('parseOwnerRepo', () => {
  it('parses all three URL forms', () => {
    expect(parseOwnerRepo('https://github.com/foo/bar')).toEqual(['foo', 'bar']);
    expect(parseOwnerRepo('https://github.com/foo/bar.git')).toEqual(['foo', 'bar']);
    expect(parseOwnerRepo('git+ssh://git@github.com/foo/bar.git')).toEqual(['foo', 'bar']);
    expect(parseOwnerRepo('https://github.com/foo/bar/tree/main')).toEqual(['foo', 'bar']);
  });
  it('returns null for non-github or missing', () => {
    expect(parseOwnerRepo('https://gitlab.com/foo/bar')).toBeNull();
    expect(parseOwnerRepo(null)).toBeNull();
    expect(parseOwnerRepo('')).toBeNull();
  });
});

describe('scanSkillCatalog', () => {
  let cacheHome: string;
  let callLog: string[];

  beforeEach(() => {
    cacheHome = mkdtempSync(join(tmpdir(), 'oc-skills-'));
    callLog = [];
  });

  afterEach(() => {
    rmSync(cacheHome, { recursive: true, force: true });
  });

  it('default call: 8 skills sorted by stars, null-stars last', async () => {
    const result = await scanSkillCatalog({
      cacheHome,
      githubToken: null,
      httpGet: makeMockHttpGet(callLog),
    });
    expect(result.skills.length).toBe(8);
    // Sorted by stars desc, null-stars last (then by name asc within null group).
    expect(result.skills[0]!.name).toBe('alpha-skill');
    expect(result.skills[0]!.stars).toBe(1000);
    expect(result.skills[1]!.name).toBe('zeta-skill');
    expect(result.skills[1]!.stars).toBe(500);
    expect(result.skills[2]!.name).toBe('eta-skill');
    expect(result.skills[2]!.stars).toBe(200);
    // URL form parsing: beta (.git suffix), gamma (git+ssh form).
    const beta = result.skills.find((s) => s.name === 'beta-skill')!;
    expect(beta.stars).toBe(50);
    const gamma = result.skills.find((s) => s.name === 'gamma-skill')!;
    expect(gamma.stars).toBe(10);
    // Null-stars entries last, name-sorted within null group.
    expect(result.skills[6]!.name).toBe('delta-skill');
    expect(result.skills[6]!.stars_unknown).toBe(true);
    expect(result.skills[7]!.name).toBe('theta-skill');
    expect(result.skills[7]!.stars_unknown).toBe(true);
    // Stats + unauthed.
    expect(result.stats.stars_fetched).toBe(6);
    expect(result.stats.stars_unknown).toBe(2);
    expect(result.unauthed).toBe(true);
    // HTTP call count: 1 marketplace + 6 repo lookups = 7.
    expect(callLog.length).toBe(7);
  });

  it('second call hits cache (no HTTP)', async () => {
    const httpGet = makeMockHttpGet(callLog);
    await scanSkillCatalog({ cacheHome, githubToken: null, httpGet });
    callLog.length = 0;
    await scanSkillCatalog({ cacheHome, githubToken: null, httpGet });
    expect(callLog.length).toBe(0);
  });

  it('category filter', async () => {
    const result = await scanSkillCatalog({
      cacheHome,
      githubToken: null,
      category: 'development',
      httpGet: makeMockHttpGet(callLog),
    });
    expect(result.skills.map((s) => s.name)).toEqual([
      'alpha-skill',
      'eta-skill',
      'beta-skill',
    ]);
  });

  it('minStars filter keeps stars_unknown entries', async () => {
    const result = await scanSkillCatalog({
      cacheHome,
      githubToken: null,
      minStars: 100,
      httpGet: makeMockHttpGet(callLog),
    });
    const names = result.skills.map((s) => s.name);
    expect(names).not.toContain('beta-skill'); // 50 stars, filtered out
    expect(names).toContain('delta-skill'); // null stars, kept
    expect(names).toContain('theta-skill'); // null stars, kept
    expect(names).toContain('alpha-skill'); // 1000 stars
    expect(names).toContain('zeta-skill'); // 500 stars
    expect(names).toContain('eta-skill'); // 200 stars
  });

  it('topN=3 with fresh cache: alphabetical candidates, stars fetched for those', async () => {
    const result = await scanSkillCatalog({
      cacheHome,
      githubToken: null,
      topN: 3,
      httpGet: makeMockHttpGet(callLog),
    });
    expect(result.skills.length).toBe(3);
    // Pre-sort by name (no cached stars initially): alpha, beta, delta candidates.
    // Final sort by fresh stars: alpha (1000), beta (50), delta (null).
    expect(result.skills[0]!.name).toBe('alpha-skill');
    expect(result.skills[0]!.stars).toBe(1000);
    expect(result.skills[1]!.name).toBe('beta-skill');
    expect(result.skills[1]!.stars).toBe(50);
    expect(result.skills[2]!.name).toBe('delta-skill');
    expect(result.skills[2]!.stars_unknown).toBe(true);
  });

  it('caps topN at MAX_TOP_N', async () => {
    const result = await scanSkillCatalog({
      cacheHome,
      githubToken: null,
      topN: 9999,
      httpGet: makeMockHttpGet(callLog),
    });
    expect(result.skills.length).toBe(8); // fixture only has 8
  });

  it('stale cache note when marketplace fetch fails on second call', async () => {
    const httpGet = makeMockHttpGet(callLog);
    // First call populates cache.
    const r1 = await scanSkillCatalog({ cacheHome, githubToken: null, httpGet });
    expect(r1.note).toBeNull();
    // Force a failed marketplace fetch by swapping httpGet; existing marketplace
    // cache is fresh (< 24h) so it will be reused.
    const failingHttpGet: HttpGetFn = async () => {
      throw new Error('network down');
    };
    const r2 = await scanSkillCatalog({
      cacheHome,
      githubToken: null,
      httpGet: failingHttpGet,
      forceRefresh: true, // force refresh → triggers fetch → fails → falls back to stale
    });
    expect(r2.note).not.toBeNull();
    expect(r2.note).toMatch(/stale cache/);
    expect(r2.skills.length).toBe(8); // stale marketplace still has plugins
  });

  it('returns empty + note when no cache and fetch fails', async () => {
    const failingHttpGet: HttpGetFn = async () => {
      throw new Error('network down');
    };
    const result = await scanSkillCatalog({
      cacheHome,
      githubToken: null,
      httpGet: failingHttpGet,
    });
    expect(result.skills).toEqual([]);
    expect(result.note).toMatch(/marketplace unreachable/);
  });
});
