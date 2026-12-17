// Shared Flax API utilities - used by flax-provider.js and flax-browse.js
//
// Flax (flax.chat) serves a JSON API at api.flax.chat. Browsing is public, but the API
// sends no CORS headers for foreign origins, and fully-NSFW characters (isNSFW=1) are
// only returned to a logged-in account. Requests therefore go through cl-helper's
// /flax-proxy (which also carries the better-auth session cookie) when cl-helper is
// installed, and through ST's /proxy/ otherwise. Card files are not served by Flax: the
// site builds them client-side, and so do we (buildFlaxV2Card mirrors its export).

import { CL_HELPER_PLUGIN_BASE, fetchWithProxy, readJsonClassified } from '../provider-utils.js';
export { CL_HELPER_PLUGIN_BASE, fetchWithProxy };
export { slugify, stripHtml, formatNumber } from '../provider-utils.js';

// ========================================
// CONSTANTS
// ========================================

export const FLAX_API_BASE = 'https://api.flax.chat';
export const FLAX_SITE_BASE = 'https://flax.chat';
export const FLAX_CDN_BASE = 'https://cdn.flax.chat';

/** Flax content rating. */
export const NSFW_LEVEL = { SFW: 0, NSFW: 1, MIXED: 2 };

/** Sort values accepted by /characters (browse) and /search. */
export const FLAX_SORT_OPTIONS = [
    { value: 'trending7d', label: 'Trending (week)', icon: '📈' },
    { value: 'trending24h', label: 'Trending (today)', icon: '🔥' },
    { value: 'newest', label: 'Newest', icon: '🆕' },
    { value: 'recentlyUpdated', label: 'Recently Updated', icon: '🔄' },
    { value: 'mostLikes', label: 'Most Liked', icon: '❤️' },
    { value: 'mostMessages', label: 'Most Active', icon: '💬' },
];

export const FLAX_PAGE_SIZE = 50;

/** Sorts /search accepts (it has no trending sorts; /characters has no relevance). */
const SEARCH_SORTS = new Set(['relevance', 'newest', 'recentlyUpdated', 'mostLikes', 'mostMessages']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ========================================
// TRANSPORT
// ========================================

let flaxSessionActive = false;
let _helperProbe = null;

/**
 * Is cl-helper reachable? Probed once per page load; concurrent callers share the probe.
 * @param {Function} apiRequest - CoreAPI.apiRequest
 * @returns {Promise<boolean>}
 */
export function checkFlaxPluginAvailable(apiRequest) {
    if (!apiRequest) return Promise.resolve(false);
    if (!_helperProbe) {
        _helperProbe = (async () => {
            try {
                const resp = await apiRequest(`${CL_HELPER_PLUGIN_BASE}/health`);
                if (!resp.ok) return false;
                const data = await resp.json();
                // /flax-session only exists from cl-helper 1.13.0; older helpers 404 it.
                if (data?.ok !== true) return false;
                const s = await apiRequest(`${CL_HELPER_PLUGIN_BASE}/flax-session`);
                return s.ok;
            } catch {
                return false;
            }
        })();
    }
    return _helperProbe;
}

/** Forget the cached probe (eg after the user installs/updates cl-helper). */
export function resetFlaxPluginProbe() {
    _helperProbe = null;
}

/**
 * Fetch a Flax API path ("/characters?..."), via cl-helper when available.
 * @param {string} pathAndQuery
 * @param {Function} [apiRequest]
 * @param {{method?: string}} [opts]
 * @returns {Promise<Response>}
 */
export async function flaxFetch(pathAndQuery, apiRequest, opts = {}) {
    const method = opts.method || 'GET';
    if (apiRequest && await checkFlaxPluginAvailable(apiRequest)) {
        return apiRequest(`${CL_HELPER_PLUGIN_BASE}/flax-proxy${pathAndQuery}`, method);
    }
    return fetchWithProxy(`${FLAX_API_BASE}${pathAndQuery}`, method === 'GET' ? {} : { method });
}

async function flaxJson(pathAndQuery, apiRequest) {
    const resp = await flaxFetch(pathAndQuery, apiRequest);
    if (resp.status === 429) {
        const retry = resp.headers.get('retry-after');
        const err = new Error(`Flax rate limit reached${retry ? `, retry in ${retry}s` : ''}`);
        err.status = 429;
        throw err;
    }
    return readJsonClassified(resp);
}

// ========================================
// AUTH (cl-helper cookie session)
// ========================================

let flaxNsfwStatus = null; // { enabled, regionLocked, ageVerified, verification } from the last validation

/** Account-side NSFW state from the last login/validation, or null if unknown. */
export function getFlaxNsfwStatus() {
    return flaxNsfwStatus;
}

/**
 * Why Flax will not return NSFW characters to this account, or null if nothing blocks it.
 * @param {Object|null} status - from getFlaxNsfwStatus()
 * @returns {string|null}
 */
export function flaxNsfwBlockReason(status = flaxNsfwStatus) {
    if (!status) return null;
    if (status.regionLocked && !status.ageVerified) {
        return 'Flax locks NSFW in your region until you verify your age on flax.chat'
            + (status.verification === 'document' ? ' (ID document check)' : '')
            + '. Until then Flax returns no NSFW characters to your account.';
    }
    if (!status.enabled) {
        return 'NSFW is turned off in your flax.chat account settings, so Flax returns no NSFW characters. Turn it on at flax.chat → Settings.';
    }
    return null;
}

/** @returns {boolean} */
export function isFlaxSessionActive() {
    return flaxSessionActive;
}

async function helperJson(apiRequest, path, method = 'GET', body) {
    const resp = await apiRequest(`${CL_HELPER_PLUGIN_BASE}${path}`, method, body);
    let data = null;
    try { data = await resp.json(); } catch { /* ignore */ }
    return { resp, data };
}

/**
 * Log in with email + password (cl-helper performs the better-auth sign-in).
 * @returns {Promise<{ok:boolean, cookie?:string, user?:object, nsfwEnabled?:boolean|null, error?:string}>}
 */
export async function flaxLogin(apiRequest, email, password) {
    try {
        const { resp, data } = await helperJson(apiRequest, '/flax-login', 'POST', { email, password });
        if (!resp.ok || !data?.ok) {
            flaxSessionActive = false;
            return { ok: false, error: data?.error || `Login failed (HTTP ${resp.status})`, code: data?.code };
        }
        flaxSessionActive = true;
        flaxMyUsername = null;
        if (data.nsfw) flaxNsfwStatus = data.nsfw;
        return data;
    } catch (err) {
        return { ok: false, error: err.message || 'Network error' };
    }
}

/**
 * Route cl-helper's Flax calls through an HTTP proxy (e.g. a VPN container); '' clears it.
 * @returns {Promise<{ok:boolean, proxy?:string|null, error?:string}>}
 */
export async function flaxSetProxy(apiRequest, proxy) {
    try {
        const { resp, data } = await helperJson(apiRequest, '/flax-set-proxy', 'POST', { proxy: proxy || '' });
        if (resp.status === 404) return { ok: false, error: 'cl-helper 1.14.0 or newer is needed for a Flax proxy' };
        if (!resp.ok || !data?.ok) return { ok: false, error: data?.error || `HTTP ${resp.status}` };
        return { ok: true, proxy: data.proxy ?? null };
    } catch (err) {
        return { ok: false, error: err.message || 'Network error' };
    }
}

/** Push a saved cookie string into cl-helper's jar. */
export async function flaxSetCookie(apiRequest, cookie) {
    try {
        const { resp, data } = await helperJson(apiRequest, '/flax-set-cookie', 'POST', { cookie });
        if (!resp.ok || !data?.ok) return { ok: false, error: data?.error || `HTTP ${resp.status}` };
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err.message || 'Network error' };
    }
}

/**
 * Validate the stored session. `transient` = the cookie was never judged (Flax or cl-helper
 * unreachable); `definitive` = Flax answered and rejected it.
 */
export async function flaxValidateSession(apiRequest) {
    try {
        const { resp, data } = await helperJson(apiRequest, '/flax-validate');
        if (!resp.ok || !data) return { valid: false, transient: true, reason: 'validation request failed' };
        flaxSessionActive = data.valid === true;
        flaxNsfwStatus = data.valid ? (data.nsfw || null) : null;
        return data;
    } catch {
        return { valid: false, transient: true, reason: 'network error' };
    }
}

/** Passive read of cl-helper's session state (no Flax request). */
export async function fetchFlaxSessionInfo(apiRequest) {
    try {
        const { resp, data } = await helperJson(apiRequest, '/flax-session');
        if (!resp.ok) return { active: false, expires: null };
        flaxSessionActive = data?.active === true;
        return { active: flaxSessionActive, expires: data?.expires ?? null };
    } catch {
        return { active: false, expires: null };
    }
}

export async function flaxLogout(apiRequest) {
    try { await apiRequest(`${CL_HELPER_PLUGIN_BASE}/flax-logout`, 'POST'); } catch { /* ignore */ }
    flaxSessionActive = false;
    flaxNsfwStatus = null;
    flaxMyUsername = null;
}

// ========================================
// API FUNCTIONS
// ========================================

/**
 * Browse (no query) or search. /search needs a query of 2+ chars or tags; otherwise the
 * plain /characters listing is used.
 * @param {Object} opts
 * @param {string} [opts.query]
 * @param {string} [opts.sort]
 * @param {number} [opts.page] 1-based
 * @param {string[]} [opts.tags] include tags (names)
 * @param {boolean} [opts.nsfw]
 * @param {Function} [apiRequest]
 * @returns {Promise<{characters: Array, hasMore: boolean, total: number|null}>}
 */
export async function searchCharacters(opts = {}, apiRequest) {
    const { query = '', sort = 'trending7d', page = 1, tags = [], nsfw = false, limit = FLAX_PAGE_SIZE } = opts;
    const offset = (page - 1) * limit;
    const q = query.trim();
    const params = new URLSearchParams();
    if (q.length >= 2 || tags.length > 0) {
        params.set('q', q);
        params.set('filter', 'all');
        params.set('limit', String(limit));
        params.set('offset', String(offset));
        params.set('includeNSFW', nsfw ? 'true' : 'false');
        // /search rejects the trending sorts ("Invalid sort type"); relevance is its closest match.
        params.set('sortBy', SEARCH_SORTS.has(sort) ? sort : 'relevance');
        params.set('tags', tags.join(','));
        const data = await flaxJson(`/search?${params}`, apiRequest);
        const characters = data?.characters || [];
        const total = typeof data?.totalCharacters === 'number' ? data.totalCharacters
            : (typeof data?.total === 'number' ? data.total : null);
        return {
            characters,
            total,
            hasMore: total != null ? offset + characters.length < total : characters.length >= limit,
        };
    }
    params.set('sortBy', sort === 'relevance' ? 'trending7d' : sort);
    params.set('limit', String(limit));
    params.set('offset', String(offset));
    params.set('includeNSFW', nsfw ? 'true' : 'false');
    const data = await flaxJson(`/characters?${params}`, apiRequest);
    return { characters: data?.characters || [], hasMore: !!data?.hasMore, total: null };
}

/**
 * One page of a creator's characters.
 * @param {string} username
 * @param {number} page 1-based
 * @param {boolean} nsfw
 * @returns {Promise<{characters: Array, profile: Object|null, totalPages: number, total: number}>}
 */
export async function fetchCreatorCharacters(username, page = 1, nsfw = false, apiRequest) {
    const params = new URLSearchParams({
        charactersPage: String(page),
        lorebooksPage: '1',
        includeNSFW: nsfw ? 'true' : 'false',
    });
    const data = await flaxJson(`/profile/username/${encodeURIComponent(username)}/detail?${params}`, apiRequest);
    const pg = data?.charactersPagination || {};
    return {
        characters: data?.characters || [],
        profile: data?.userProfile || null,
        isFollowing: data?.isFollowing === true,
        isOwnProfile: data?.isOwnProfile === true,
        totalPages: pg.totalPages || 1,
        total: pg.total || 0,
    };
}

// ========================================
// FOLLOWING (needs a cl-helper session)
// ========================================

const FLAX_USERNAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export const FLAX_FEED_PAGE_SIZE = 30;
let flaxMyUsername = null;

/** The logged-in account's Flax username (cached for the session). */
export async function getFlaxMyUsername(apiRequest) {
    if (flaxMyUsername) return flaxMyUsername;
    const data = await flaxJson('/profile', apiRequest);
    flaxMyUsername = data?.profile?.username || null;
    return flaxMyUsername;
}

/**
 * Every creator the account follows.
 * @returns {Promise<Array<{userId:string, username:string, displayName:string, avatarUrl:string, followersCount:number, followedAt:string}>>}
 */
export async function fetchFlaxFollowing(apiRequest) {
    const me = await getFlaxMyUsername(apiRequest);
    if (!me) throw new Error('Flax did not return your username');
    const out = [];
    for (let page = 1; page <= 40; page++) {
        const data = await flaxJson(`/users/${encodeURIComponent(me)}/following?page=${page}&limit=50`, apiRequest);
        out.push(...(data?.following || []));
        if (page >= (data?.pagination?.totalPages || 1)) break;
    }
    return out;
}

/**
 * New characters from followed creators, newest first.
 * @returns {Promise<{characters: Array, hasMore: boolean, total: number}>}
 */
export async function fetchFlaxFeed(page = 1, nsfw = false, apiRequest, limit = FLAX_FEED_PAGE_SIZE) {
    const params = new URLSearchParams({
        page: String(page),
        limit: String(limit),
        includeNSFW: nsfw ? 'true' : 'false',
    });
    const data = await flaxJson(`/feed?${params}`, apiRequest);
    const pg = data?.pagination || {};
    return {
        characters: data?.characters || [],
        hasMore: page < (pg.totalPages || 0),
        total: pg.total || 0,
    };
}

/** Sorts for the Following tab. Flax's /feed is ordered by last update and takes no sort param. */
export const FLAX_FEED_SORT_OPTIONS = [
    { value: 'created', label: 'Newest Created', icon: '🆕' },
    { value: 'updated', label: 'Recently Updated', icon: '🔄' },
    { value: 'likes', label: 'Most Likes', icon: '❤️' },
    { value: 'messages', label: 'Most Messages', icon: '💬' },
];
const FEED_MAX_PAGES = 20; // 100 per page (Flax's cap) -> up to 2000 characters

/**
 * The whole feed (up to FEED_MAX_PAGES x 100), for sorts Flax cannot do server-side.
 * @returns {Promise<{characters: Array, total: number, truncated: boolean}>}
 */
export async function fetchFlaxFeedAll(nsfw = false, apiRequest) {
    const seen = new Set();
    const out = [];
    let total = 0;
    let page = 1;
    for (; page <= FEED_MAX_PAGES; page++) {
        const data = await fetchFlaxFeed(page, nsfw, apiRequest, 100);
        total = data.total;
        for (const c of data.characters) {
            if (c?.id && !seen.has(c.id)) {
                seen.add(c.id);
                out.push(c);
            }
        }
        if (!data.hasMore || !data.characters.length) break;
    }
    return { characters: out, total, truncated: page > FEED_MAX_PAGES };
}

/** Sort feed characters client-side. 'updated' keeps Flax's own order. */
export function sortFlaxFeed(list, sort) {
    const time = (c) => Date.parse(c.createdAt || c.publishedAt || '') || 0;
    const sorted = [...list];
    if (sort === 'created') sorted.sort((a, b) => time(b) - time(a));
    else if (sort === 'likes') sorted.sort((a, b) => (b.nLikes || 0) - (a.nLikes || 0) || time(b) - time(a));
    else if (sort === 'messages') sorted.sort((a, b) => (b.nMessages || 0) - (a.nMessages || 0) || time(b) - time(a));
    return sorted;
}

/**
 * Follow or unfollow a creator by username.
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
export async function flaxSetFollowing(username, follow, apiRequest) {
    if (!FLAX_USERNAME_RE.test(String(username || ''))) return { ok: false, error: 'Invalid Flax username' };
    try {
        const resp = await flaxFetch(`/users/${encodeURIComponent(username)}/${follow ? 'follow' : 'unfollow'}`,
            apiRequest, { method: 'POST' });
        if (resp.ok) return { ok: true };
        let msg = `HTTP ${resp.status}`;
        try { msg = (await resp.json())?.error || msg; } catch { /* not JSON */ }
        if (resp.status === 404) msg = `No Flax creator named "${username}"`;
        return { ok: false, error: msg };
    } catch (err) {
        return { ok: false, error: err.message || 'Network error' };
    }
}

/**
 * Full character record: definitions, embedded lorebooks (with entries) and regex scripts.
 * @param {string} id - character UUID
 * @returns {Promise<{character: Object, regexes: Array, creatorProfile: Object|null}>}
 */
export async function fetchCharacterDetail(id, apiRequest) {
    if (!UUID_RE.test(String(id))) throw new Error(`Invalid Flax character id: ${id}`);
    const data = await flaxJson(`/characters/${id}/detail?ageConfirmed=1`, apiRequest);
    if (!data?.character) throw new Error('Flax returned no character data');
    return { character: data.character, regexes: data.regexes || [], creatorProfile: data.creatorProfile || null };
}

/** Tag name suggestions. */
export async function searchTags(query, apiRequest) {
    const q = (query || '').trim();
    if (!q) return [];
    const data = await flaxJson(`/tags/search?q=${encodeURIComponent(q)}`, apiRequest);
    return (data?.tags || []).map(t => ({ name: t.redirectName || t.name, count: t.usageCount || 0 }));
}

/** Bump Flax's download counter (what the site does on download). Fire-and-forget. */
export function reportFlaxDownload(id, apiRequest) {
    if (!UUID_RE.test(String(id))) return;
    flaxFetch(`/characters/${id}/download`, apiRequest, { method: 'POST' }).catch(() => {});
}

// ========================================
// URL HELPERS
// ========================================

export function getCharacterPageUrl(id) {
    return `${FLAX_SITE_BASE}/characters/${id}`;
}

export function getCreatorPageUrl(username) {
    return `${FLAX_SITE_BASE}/user/${encodeURIComponent(username)}`;
}

/**
 * Parse a flax.chat character URL (or bare UUID) into the character id.
 * @param {string} url
 * @returns {string|null}
 */
export function parseCharacterUrl(url) {
    if (!url) return null;
    const s = String(url).trim();
    if (UUID_RE.test(s)) return s.toLowerCase();
    try {
        const u = new URL(s.startsWith('http') ? s : `https://${s}`);
        if (!/^(www\.)?flax\.chat$/i.test(u.hostname)) return null;
        const m = u.pathname.match(/^\/characters\/([0-9a-f-]{36})(\/|$)/i);
        return m && UUID_RE.test(m[1]) ? m[1].toLowerCase() : null;
    } catch {
        return null;
    }
}

export function isFlaxUrl(url) {
    if (!url) return false;
    try {
        const u = new URL(String(url).startsWith('http') ? url : `https://${url}`);
        return /^(www\.)?flax\.chat$/i.test(u.hostname);
    } catch {
        return false;
    }
}

// ========================================
// FIELD HELPERS
// ========================================

/** Creator username for a list item or detail record. */
export function getFlaxCreatorUsername(c) {
    return c?.creatorInfo?.username || c?.creatorUsername || '';
}

/** Creator display name for a list item or detail record. */
export function getFlaxCreatorName(c, creatorProfile = null) {
    return c?.creatorInfo?.displayName || creatorProfile?.displayName || c?.creator
        || getFlaxCreatorUsername(c) || '';
}

/** Listing title (Flax's displayName, eg "Aelorne - Musketeer Elf | 2 Greetings"); name is the clean in-chat name. */
export function getFlaxListingName(c) {
    const d = (c?.displayName || '').trim();
    return d && d !== c?.name ? d : null;
}

export function isFlaxUuid(id) {
    return UUID_RE.test(String(id || ''));
}

// ========================================
// NSFW / SFW CONTENT RESOLUTION
// ========================================

const NSFW_BLOCK_RE = /\{\{nsfw\}\}([\s\S]*?)\{\{\/nsfw\}\}/gi;
const SFW_BLOCK_RE = /\{\{sfw\}\}([\s\S]*?)\{\{\/sfw\}\}/gi;

/**
 * Should this character be resolved in NSFW mode? NSFW cards always are; MIXED cards follow
 * the user's choice; SFW cards never are.
 */
export function flaxNsfwMode(isNSFW, wantNsfw) {
    return isNSFW === NSFW_LEVEL.NSFW || (isNSFW === NSFW_LEVEL.MIXED && !!wantNsfw);
}

/**
 * Resolve Flax's {{nsfw}}...{{/nsfw}} and {{sfw}}...{{/sfw}} blocks (Flax's applyNsfwFilter).
 * SillyTavern doesnt know these macros, so they must be resolved before import.
 * @param {string} text
 * @param {boolean} nsfwMode
 */
export function applyNsfwFilter(text, nsfwMode) {
    if (!text) return '';
    const out = nsfwMode
        ? text.replace(NSFW_BLOCK_RE, '$1').replace(SFW_BLOCK_RE, '')
        : text.replace(SFW_BLOCK_RE, '$1').replace(NSFW_BLOCK_RE, '');
    return out.replace(/\n{3,}/g, '\n\n').trim();
}

/** Lorebooks visible in the given mode (Flax's filterLorebooksForMode). */
export function filterLorebooksForMode(books, nsfwMode) {
    if (!Array.isArray(books)) return [];
    if (nsfwMode) return books;
    return books.flatMap(book => {
        const level = book.embedded ? NSFW_LEVEL.MIXED : (book.isNSFW ?? NSFW_LEVEL.SFW);
        if (level === NSFW_LEVEL.NSFW) return [];
        if (level === NSFW_LEVEL.MIXED && Array.isArray(book.entries)) {
            return [{ ...book, entries: book.entries.filter(e => !e.nsfw) }];
        }
        return [book];
    });
}

/** Alternate greetings for the given mode (NSFW-flagged ones drop out in SFW mode). */
export function getFlaxAltGreetings(c, nsfwMode) {
    const list = Array.isArray(c?.alternateGreetings) ? c.alternateGreetings : [];
    const flags = Array.isArray(c?.alternateGreetingsNsfwFlags) ? c.alternateGreetingsNsfwFlags : [];
    const titles = Array.isArray(c?.greetingTitles) ? c.greetingTitles : [];
    // greetingTitles[0] titles first_mes; alternate greeting i is titled by [i + 1].
    const offset = 1;
    const out = [];
    list.forEach((text, i) => {
        if (!nsfwMode && flags[i]) return;
        const resolved = applyNsfwFilter(text, nsfwMode);
        if (resolved) out.push({ text: resolved, title: titles[i + offset] || null, index: i });
    });
    return out;
}

// ========================================
// V2 CARD BUILDING (mirrors flax.chat's own JSON/PNG export)
// ========================================

function pick(...vals) {
    for (const v of vals) if (v !== undefined && v !== null) return v;
    return undefined;
}

/** Flax lorebook entry -> V2 character_book entry with ST world-info extensions. */
function convertLorebookEntry(e, idx) {
    const x = e.extensions || {};
    const ext = {
        ...x,
        position: pick(e.position, x.position, 4),
        exclude_recursion: pick(e.excludeRecursion, x.exclude_recursion, false),
        display_index: pick(e.displayIndex, x.display_index, idx),
        probability: pick(e.probability, x.probability, 100),
        useProbability: pick(e.useProbability, x.useProbability, true),
        depth: pick(e.depth, x.depth, 4),
        selectiveLogic: pick(e.selectiveLogic, x.selectiveLogic, 0),
        outlet_name: pick(e.outletName, x.outlet_name, ''),
        group: pick(e.group, x.group, ''),
        group_override: pick(e.groupOverride, x.group_override, false),
        group_weight: pick(e.groupWeight, x.group_weight, 100),
        prevent_recursion: pick(e.preventRecursion, x.prevent_recursion, false),
        delay_until_recursion: pick(e.delayUntilRecursion, x.delay_until_recursion, false),
        scan_depth: pick(e.scanDepth, x.scan_depth, null),
        match_whole_words: pick(e.matchWholeWords, x.match_whole_words, null),
        use_group_scoring: pick(e.useGroupScoring, x.use_group_scoring, false),
        case_sensitive: pick(e.caseSensitive, x.case_sensitive, null),
        automation_id: pick(e.automationId, x.automation_id, ''),
        role: pick(e.role, x.role, 0),
        vectorized: pick(e.vectorized, x.vectorized, false),
        sticky: pick(e.sticky, x.sticky, 0),
        cooldown: pick(e.cooldown, x.cooldown, 0),
        delay: pick(e.delay, x.delay, 0),
        match_persona_description: pick(e.matchPersonaDescription, x.match_persona_description, false),
        match_character_description: pick(e.matchCharacterDescription, x.match_character_description, false),
        match_character_personality: pick(e.matchCharacterPersonality, x.match_character_personality, false),
        match_character_depth_prompt: pick(e.matchCharacterDepthPrompt, x.match_character_depth_prompt, false),
        match_scenario: pick(e.matchScenario, x.match_scenario, false),
        match_creator_notes: pick(e.matchCreatorNotes, x.match_creator_notes, false),
        triggers: pick(e.triggers, x.triggers, []),
        ignore_budget: pick(e.ignoreBudget, x.ignore_budget, false),
        addMemo: pick(e.addMemo, x.addMemo, true),
    };
    if (e.characterFilter && (e.characterFilter.names?.length || e.characterFilter.tags?.length)) {
        ext.character_filter = e.characterFilter;
    }
    const name = e.name || e.comment || '';
    return {
        id: typeof e.uid === 'number' ? e.uid : (typeof e.id === 'number' ? e.id : idx),
        keys: Array.isArray(e.keys) ? e.keys : [],
        secondary_keys: Array.isArray(e.secondary_keys) ? e.secondary_keys : (e.secondaryKeys || []),
        comment: e.comment || name,
        name,
        content: e.content || '',
        constant: !!e.constant,
        selective: e.selective !== false,
        insertion_order: pick(e.insertion_order, e.order, 100),
        enabled: e.enabled != null ? !!e.enabled && !e.disable : !e.disable,
        priority: pick(e.priority, 10),
        case_sensitive: pick(e.caseSensitive, null),
        use_regex: !!e.useRegex,
        extensions: ext,
    };
}

function buildCharacterBook(books, charName) {
    if (!books.length) return undefined;
    if (books.length === 1) {
        const b = books[0];
        return {
            name: b.name || `${charName}'s lorebook`,
            description: b.description || '',
            scan_depth: b.scanDepth,
            token_budget: b.tokenBudget,
            recursive_scanning: !!b.recursiveScanning,
            extensions: b.extensions || {},
            entries: (b.entries || []).map(convertLorebookEntry),
        };
    }
    // ST cards carry one embedded book; merge like Flax's export does.
    const first = books[0];
    const entries = books.flatMap(b => b.entries || []).map(convertLorebookEntry);
    entries.forEach((e, i) => { e.id = i; e.extensions.display_index = i; });
    return {
        name: `${charName}'s lorebook`,
        description: `Merged from: ${books.map(b => b.name).filter(Boolean).join(', ')}`,
        scan_depth: first.scanDepth,
        token_budget: Math.max(...books.map(b => b.tokenBudget || 0)) || first.tokenBudget,
        recursive_scanning: books.some(b => b.recursiveScanning),
        extensions: {},
        entries,
    };
}

/** Flax regex script -> ST regex_scripts entry. */
function convertRegex(r) {
    const placement = [];
    if (r.affectsUser) placement.push(1);
    if (r.affectsAI) placement.push(2);
    if (r.affectsLorebook) placement.push(5);
    return {
        id: r.id,
        scriptName: r.name || 'Flax regex',
        findRegex: r.findRegex || '',
        replaceString: r.replaceString ?? '',
        trimStrings: [],
        placement,
        disabled: !!r.disabled,
        markdownOnly: !!r.userSide,
        promptOnly: !!r.AISide,
        runOnEdit: true,
        substituteRegex: 0,
        minDepth: r.minDepth ?? null,
        maxDepth: r.maxDepth ?? null,
    };
}

/**
 * Build a chara_card_v2 from a /characters/{id}/detail response.
 * @param {Object} detail - { character, regexes, creatorProfile }
 * @param {Object} [opts]
 * @param {boolean} [opts.wantNsfw] - resolve MIXED cards in NSFW mode
 * @returns {Object} V2 card
 */
export function buildFlaxV2Card(detail, opts = {}) {
    const c = detail.character;
    const nsfwMode = flaxNsfwMode(c.isNSFW, opts.wantNsfw);
    const f = (t) => applyNsfwFilter(t || '', nsfwMode);
    const name = c.name || 'Unknown';
    const books = filterLorebooksForMode(c.characterBooks || [], nsfwMode);
    const regexes = (detail.regexes || []).map(convertRegex);
    const extensions = { ...(c.extensions || {}) };
    if (regexes.length) extensions.regex_scripts = regexes;
    if (c.advancedScript) extensions.flax_logic_script = c.advancedScript;
    const note = f(c.characterNote);
    if (note) {
        extensions.depth_prompt = { prompt: note, depth: c.characterNoteDepth ?? 4, role: c.characterNoteRole ?? 'system' };
    }
    extensions.flax = {
        id: c.id,
        linkedAt: new Date().toISOString(),
        tagline: f(c.tagline),
        pageName: getFlaxListingName(c),
        creatorUsername: getFlaxCreatorUsername(c) || detail.creatorProfile?.username || null,
        isNSFW: c.isNSFW ?? null,
        importedAs: nsfwMode ? 'nsfw' : 'sfw',
        updatedAt: c.updatedAt || null,
    };

    const card = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name,
            description: f(c.description),
            personality: f(c.personality),
            scenario: f(c.scenario),
            first_mes: f(c.firstMes),
            mes_example: f(c.mesExample),
            creator_notes: f(c.creatorNotes),
            system_prompt: f(c.systemPrompt),
            post_history_instructions: f(c.postHistoryInstructions),
            alternate_greetings: getFlaxAltGreetings(c, nsfwMode).map(g => g.text),
            tags: Array.isArray(c.tags) ? c.tags.filter(Boolean) : [],
            creator: getFlaxCreatorName(c, detail.creatorProfile),
            character_version: c.characterVersion || '',
            extensions,
        },
    };
    const book = buildCharacterBook(books, name);
    if (book) card.data.character_book = book;
    return card;
}
