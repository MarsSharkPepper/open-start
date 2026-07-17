/**
 * Ported from analysis/coder_profile/skill_catalog.py.
 *
 * Fetches Anthropic marketplace manifest + joins GitHub stars to produce
 * a top-N skill catalog for the analysis agent to recommend "应该装但没装"
 * Claude Code skills.
 *
 * Privacy contract (do not violate):
 *   - Only fetches public Anthropic marketplace JSON and public GitHub repo
 *     metadata. No user data leaves the machine.
 *   - GITHUB_TOKEN (if set) goes only into the Authorization header; never
 *     logged, never persisted to cache files, never put in error messages.
 *   - All network/IO errors are swallowed and surfaced via null fields or
 *     the `note` / `error` envelope; this module never throws.
 *
 * `scanSkillCatalog` accepts `cacheHome` / `githubToken` optional overrides
 * for testability (mirrors `scanInstalledSkills`' `PLUGINS_HOME` pattern).
 * Behavior is otherwise byte-exact with the Python spec.
 */

import { request } from 'undici';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';

// ─── module-level constants (mutable via override) ───────────────────────

export const MARKETPLACE_URL =
  'https://api.github.com/repos/anthropics/claude-plugins-official/' +
  'contents/.claude-plugin/marketplace.json';
export const CACHE_HOME = join(homedir(), '.claude', 'cache', 'skills');
export const GITHUB_TOKEN_ENV = 'GITHUB_TOKEN';

export const MARKETPLACE_TTL_SECONDS = 86400; // 24h
export const STAR_TTL_SECONDS = 604800; // 7d
export const MAX_TOP_N = 50;
export const DEFAULT_TOP_N = 12;
export const MAX_WORKERS = 8;
export const UNAUTHED_CAP = 60;

// Matches github.com[/:]owner/repo with optional .git suffix and end markers.
// Byte-exact with the Python `_REPO_RE`.
const REPO_RE = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?(?:$|[/?#])/;

// ─── types ───────────────────────────────────────────────────────────────

export interface SkillCatalogEntry {
  name: string;
  description: string;
  category: string | null;
  author: string | null;
  homepage: string | null;
  source_url: string | null;
  stars: number | null;
  stars_unknown: boolean;
}

export interface SkillCatalogStats {
  total: number;
  returned: number;
  stars_fetched: number;
  stars_unknown: number;
  stars_skipped: number;
}

export interface SkillCatalogResult {
  skills: SkillCatalogEntry[];
  fetched_at: string | null;
  cache_ttl_hours: number;
  rate_limited: boolean;
  unauthed: boolean;
  stats: SkillCatalogStats;
  note: string | null;
}

interface NormalizedPlugin {
  name: string;
  description: string;
  category: string | null;
  author: string | null;
  homepage: string | null;
  source_url: string | null;
}

interface MarketplaceView {
  fetched_at: string;
  plugins: NormalizedPlugin[];
}

interface CacheEnvelope {
  fetched_at: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [k: string]: any;
}

// ─── URL parsing ─────────────────────────────────────────────────────────

export function parseOwnerRepo(url: string | null | undefined): [string, string] | null {
  if (!url) return null;
  const m = REPO_RE.exec(url);
  if (!m || !m[1] || !m[2]) return null;
  return [m[1], m[2]];
}

// ─── cache helpers ───────────────────────────────────────────────────────
//
// Cache files are the full envelope (including `fetched_at`). `_cacheWrite`
// does NOT add another envelope layer — caller controls the on-disk shape.

function isoNow(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function cachePath(name: string, cacheHome: string): string {
  return join(cacheHome, `${name}.json`);
}

async function cacheRead(
  name: string,
  ttlSeconds: number,
  cacheHome: string,
): Promise<{ envelope: CacheEnvelope | null; stale: boolean }> {
  const p = cachePath(name, cacheHome);
  let raw: string;
  try {
    raw = await readFile(p, 'utf-8');
  } catch {
    return { envelope: null, stale: false };
  }
  let envelope: unknown;
  try {
    envelope = JSON.parse(raw);
  } catch {
    return { envelope: null, stale: false };
  }
  if (typeof envelope !== 'object' || envelope === null) {
    return { envelope: null, stale: false };
  }
  const env = envelope as CacheEnvelope;
  const fetchedAt = typeof env['fetched_at'] === 'string' ? env['fetched_at'] : '';
  const ts = Date.parse(fetchedAt);
  if (Number.isNaN(ts)) {
    return { envelope: env, stale: true };
  }
  const age = (Date.now() - ts) / 1000;
  return { envelope: env, stale: age > ttlSeconds };
}

async function cacheWrite(name: string, envelope: CacheEnvelope, cacheHome: string): Promise<void> {
  const p = cachePath(name, cacheHome);
  try {
    await mkdir(join(p, '..'), { recursive: true });
    const tmp = `${p}.tmp`;
    await writeFile(tmp, JSON.stringify(envelope), 'utf-8');
    await rename(tmp, p);
  } catch {
    // cache write failure is non-fatal
  }
}

async function readCachedStars(
  owner: string,
  repo: string,
  cacheHome: string,
): Promise<{ stars: number | null; stale: boolean }> {
  const { envelope, stale } = await cacheRead(
    `stars/${owner}__${repo}`,
    STAR_TTL_SECONDS,
    cacheHome,
  );
  if (envelope === null) return { stars: null, stale: false };
  const stars = envelope['stars'];
  if (typeof stars !== 'number') return { stars: null, stale: true };
  return { stars, stale };
}

async function writeCachedStars(
  owner: string,
  repo: string,
  stars: number,
  cacheHome: string,
): Promise<void> {
  await cacheWrite(
    `stars/${owner}__${repo}`,
    { fetched_at: isoNow(), stars },
    cacheHome,
  );
}

// ─── HTTP helpers ────────────────────────────────────────────────────────

/**
 * Single HTTP entry point. Exported as a type so tests can inject a mock
 * via `scanSkillCatalog({ httpGet: ... })` — mirrors `scanInstalledSkills`'s
 * `pluginsHome` injection pattern. Production calls use the default `httpGetJson`.
 */
export type HttpGetFn = (url: string, token: string | null) => Promise<unknown>;

function ghHeaders(token: string | null): Record<string, string> {
  const h: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'open-context-coder-profile',
  };
  if (token) h['authorization'] = `Bearer ${token}`;
  return h;
}

async function httpGetJson(url: string, token: string | null, timeoutMs = 15000): Promise<unknown> {
  const res = await request(url, {
    headers: ghHeaders(token),
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
  });
  const text = await res.body.text();
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`HTTP ${res.statusCode}: ${text.slice(0, 200)}`);
  }
  return JSON.parse(text);
}

// ─── marketplace fetch ───────────────────────────────────────────────────

function decodeMarketplacePayload(payload: unknown): unknown[] {
  // GitHub Contents API: {content: base64, encoding: 'base64'}
  if (typeof payload === 'object' && payload !== null && 'encoding' in payload) {
    const obj = payload as { encoding?: unknown; content?: unknown };
    if (obj.encoding === 'base64' && typeof obj.content === 'string') {
      try {
        const decoded = Buffer.from(obj.content, 'base64').toString('utf-8');
        const parsed = JSON.parse(decoded);
        if (parsed && typeof parsed === 'object' && 'plugins' in parsed) {
          const plugins = (parsed as { plugins?: unknown }).plugins;
          return Array.isArray(plugins) ? plugins : [];
        }
      } catch {
        return [];
      }
      return [];
    }
  }
  if (typeof payload === 'object' && payload !== null && 'plugins' in payload) {
    const plugins = (payload as { plugins?: unknown }).plugins;
    return Array.isArray(plugins) ? plugins : [];
  }
  return [];
}

function normalizePlugin(raw: unknown): NormalizedPlugin {
  if (typeof raw !== 'object' || raw === null) {
    return {
      name: '',
      description: '',
      category: null,
      author: null,
      homepage: null,
      source_url: null,
    };
  }
  const r = raw as Record<string, unknown>;
  const source = r['source'];
  let sourceUrl: string | null = null;
  if (typeof source === 'string') {
    sourceUrl = source;
  } else if (source && typeof source === 'object') {
    const s = source as Record<string, unknown>;
    sourceUrl =
      (typeof s['url'] === 'string' && s['url']) ||
      (typeof s['path'] === 'string' && s['path']) ||
      null;
  }
  const author = r['author'];
  let authorName: string | null = null;
  if (author && typeof author === 'object') {
    const a = author as Record<string, unknown>;
    authorName = typeof a['name'] === 'string' ? a['name'] : null;
  } else if (typeof author === 'string') {
    authorName = author;
  }
  return {
    name: typeof r['name'] === 'string' ? r['name'] : '',
    description: typeof r['description'] === 'string' ? r['description'] : '',
    category: typeof r['category'] === 'string' ? r['category'] : null,
    author: authorName,
    homepage: typeof r['homepage'] === 'string' ? r['homepage'] : null,
    source_url: sourceUrl,
  };
}

async function fetchMarketplace(
  token: string | null,
  forceRefresh: boolean,
  cacheHome: string,
  httpGet: HttpGetFn,
): Promise<{ view: MarketplaceView; note: string | null }> {
  if (!forceRefresh) {
    const { envelope, stale } = await cacheRead(
      'marketplace',
      MARKETPLACE_TTL_SECONDS,
      cacheHome,
    );
    if (envelope !== null && !stale) {
      const plugins = envelope['plugins'];
      if (Array.isArray(plugins)) {
        return {
          view: envelope as unknown as MarketplaceView,
          note: null,
        };
      }
    }
  }
  // Need a fresh fetch.
  try {
    const payload = await httpGet(MARKETPLACE_URL, token);
    const pluginsRaw = decodeMarketplacePayload(payload);
    if (pluginsRaw.length === 0) {
      const note = 'schema drift detected: marketplace has no plugins array';
      const { envelope, stale } = await cacheRead(
        'marketplace',
        MARKETPLACE_TTL_SECONDS,
        cacheHome,
      );
      if (envelope !== null && Array.isArray(envelope['plugins'])) {
        return {
          view: envelope as unknown as MarketplaceView,
          note: note + (stale ? '; using stale cache' : ''),
        };
      }
      return { view: { fetched_at: isoNow(), plugins: [] }, note };
    }
    const plugins = pluginsRaw.map(normalizePlugin);
    const view: MarketplaceView = { fetched_at: isoNow(), plugins };
    await cacheWrite('marketplace', view as unknown as CacheEnvelope, cacheHome);
    return { view, note: null };
  } catch (e) {
    const err = e as Error;
    const { envelope } = await cacheRead('marketplace', MARKETPLACE_TTL_SECONDS, cacheHome);
    if (envelope !== null && Array.isArray(envelope['plugins'])) {
      return {
        view: envelope as unknown as MarketplaceView,
        note: `using stale cache from ${envelope['fetched_at'] ?? '?'}: ${err.name}`,
      };
    }
    return {
      view: { fetched_at: isoNow(), plugins: [] },
      note: `marketplace unreachable: ${err.name}: ${err.message}`,
    };
  }
}

// ─── stars fetch ─────────────────────────────────────────────────────────

async function fetchOneStars(
  owner: string,
  repo: string,
  token: string | null,
  httpGet: HttpGetFn,
): Promise<number | null> {
  const url = `https://api.github.com/repos/${owner}/${repo}`;
  try {
    const body = (await httpGet(url, token)) as { stargazers_count?: unknown };
    if (typeof body['stargazers_count'] === 'number') return body['stargazers_count'];
    if (typeof body['stargazers_count'] === 'string' && /^\d+$/.test(body['stargazers_count'])) {
      return parseInt(body['stargazers_count'], 10);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Map with bounded concurrency — chunked Promise.all, no p-limit dep.
 * GitHub abuse rate limit recommends ≤10 concurrent.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += limit) {
    const chunk = items.slice(i, i + limit);
    const results = await Promise.all(chunk.map(fn));
    out.push(...results);
  }
  return out;
}

async function fetchStarsBatch(
  repos: Array<[string, string]>,
  token: string | null,
  cacheHome: string,
  httpGet: HttpGetFn,
  cap: number | null = null,
): Promise<{ starsMap: Map<string, number | null>; skipped: number }> {
  const targets = cap !== null && repos.length > cap ? repos.slice(0, cap) : repos;
  const skipped = cap !== null && repos.length > cap ? repos.length - cap : 0;
  const out = new Map<string, number | null>();
  if (targets.length === 0) return { starsMap: out, skipped };

  const results = await mapWithConcurrency(targets, MAX_WORKERS, async ([o, r]) => {
    const stars = await fetchOneStars(o, r, token, httpGet);
    return { key: `${o}/${r}`, stars };
  });

  for (const { key, stars } of results) {
    out.set(key, stars);
    if (stars !== null) {
      const [o, r] = key.split('/', 2);
      if (o && r) await writeCachedStars(o, r, stars, cacheHome);
    }
  }
  return { starsMap: out, skipped };
}

// ─── main entry ──────────────────────────────────────────────────────────

type SortKey = [number, number, string];

function sortKeyForSkill(skill: SkillCatalogEntry): SortKey {
  if (skill.stars === null) return [1, 0, skill.name || ''];
  return [0, -skill.stars, skill.name || ''];
}

export interface ScanSkillCatalogOptions {
  category?: string | null;
  topN?: number;
  minStars?: number;
  forceRefresh?: boolean;
  cacheHome?: string;
  githubToken?: string | null;
  /** Test-only HTTP injection. Production calls omit and get real `httpGetJson`. */
  httpGet?: HttpGetFn;
}

export async function scanSkillCatalog(opts: ScanSkillCatalogOptions = {}): Promise<SkillCatalogResult> {
  const cacheHome = opts.cacheHome ?? CACHE_HOME;
  const token = opts.githubToken !== undefined ? opts.githubToken : process.env[GITHUB_TOKEN_ENV] ?? null;
  const httpGet: HttpGetFn = opts.httpGet ?? ((url, tok) => httpGetJson(url, tok));

  // Cap topN.
  let topN = opts.topN ?? DEFAULT_TOP_N;
  if (topN <= 0) topN = DEFAULT_TOP_N;
  if (topN > MAX_TOP_N) topN = MAX_TOP_N;
  const minStars = opts.minStars ?? 0;
  const category = opts.category ?? null;

  // 1. fetch marketplace (24h cache).
  const { view: mpView, note } = await fetchMarketplace(token, opts.forceRefresh ?? false, cacheHome, httpGet);
  let plugins: NormalizedPlugin[] = Array.isArray(mpView.plugins) ? mpView.plugins : [];

  // 2. filter by category.
  if (category) {
    plugins = plugins.filter((p) => p.category === category);
  }

  // 3. pre-sort using cached stars so we fetch stars only for topN candidates.
  // Python's `_read_cached_stars` is sync and callable inside the sort
  // comparator; TS `readCachedStars` is async (fs/promises), so we
  // pre-load all cached stars into a Map first. For 256 plugins that's
  // ~256 small JSON reads (~10ms warm fs cache); bounded and one-shot.
  const starsByUrl = new Map<string, number | null>();
  for (const p of plugins) {
    const or = parseOwnerRepo(p.source_url);
    if (or === null) continue;
    const key = `${or[0]}/${or[1]}`;
    if (starsByUrl.has(key)) continue;
    const { stars } = await readCachedStars(or[0], or[1], cacheHome);
    starsByUrl.set(key, stars);
  }

  const preSortKey = (p: NormalizedPlugin): SortKey => {
    const or = parseOwnerRepo(p.source_url);
    if (or === null) return [1, 0, p.name || ''];
    const stars = starsByUrl.get(`${or[0]}/${or[1]}`) ?? null;
    if (stars === null) return [1, 0, p.name || ''];
    return [0, -stars, p.name || ''];
  };

  const pluginsSorted = [...plugins].sort((a, b) => {
    const ka = preSortKey(a);
    const kb = preSortKey(b);
    if (ka[0] !== kb[0]) return ka[0] - kb[0];
    if (ka[1] !== kb[1]) return ka[1] - kb[1];
    return ka[2].localeCompare(kb[2]);
  });

  // 4. take topN candidates.
  const candidates = pluginsSorted.slice(0, topN);

  // 5. fetch missing/stale stars for candidates.
  const reposToFetch: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const p of candidates) {
    const or = parseOwnerRepo(p.source_url);
    if (or === null) continue;
    const key = `${or[0]}/${or[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const { stars, stale } = await readCachedStars(or[0], or[1], cacheHome);
    if (stars === null || stale) {
      reposToFetch.push(or);
    }
  }

  const unauthed = token === null;
  // Cap applies to the fetch list (mainly for topN > 60 + no token edge).
  const cap = unauthed ? UNAUTHED_CAP : null;
  if (reposToFetch.length > 0) {
    await fetchStarsBatch(reposToFetch, token, cacheHome, httpGet, cap);
  }

  // 6. assemble result with fresh stars from cache.
  const resultSkills: SkillCatalogEntry[] = [];
  let starsFetched = 0;
  let starsUnknown = 0;
  for (const p of candidates) {
    const or = parseOwnerRepo(p.source_url);
    let stars: number | null = null;
    let starsUnknownFlag = true;
    if (or !== null) {
      const { stars: cached } = await readCachedStars(or[0], or[1], cacheHome);
      if (cached !== null) {
        stars = cached;
        starsUnknownFlag = false;
        starsFetched += 1;
      } else {
        starsUnknown += 1;
      }
    } else {
      starsUnknown += 1;
    }
    resultSkills.push({
      name: p.name,
      description: p.description,
      category: p.category,
      author: p.author,
      homepage: p.homepage,
      source_url: p.source_url,
      stars,
      stars_unknown: starsUnknownFlag,
    });
  }

  // 7. re-sort by fresh stars (null last).
  resultSkills.sort((a, b) => {
    const ka = sortKeyForSkill(a);
    const kb = sortKeyForSkill(b);
    if (ka[0] !== kb[0]) return ka[0] - kb[0];
    if (ka[1] !== kb[1]) return ka[1] - kb[1];
    return ka[2].localeCompare(kb[2]);
  });

  // 8. minStars filter (stars_unknown entries always kept).
  let filtered = resultSkills;
  if (minStars > 0) {
    filtered = resultSkills.filter(
      (s) => s.stars_unknown || (s.stars !== null && s.stars >= minStars),
    );
  }

  return {
    skills: filtered,
    fetched_at: mpView.fetched_at,
    cache_ttl_hours: Math.floor(MARKETPLACE_TTL_SECONDS / 3600),
    rate_limited: false,
    unauthed,
    stats: {
      total: plugins.length,
      returned: filtered.length,
      stars_fetched: starsFetched,
      stars_unknown: starsUnknown,
      stars_skipped: 0,
    },
    note,
  };
}
