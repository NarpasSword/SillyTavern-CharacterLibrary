// Request governor: one polite request budget per remote host group (ChubAI, Botbooru).
//
// Classic script, loaded by library.html BEFORE library.js and the module loader, so it wraps
// window.fetch before any provider code captures it. Every fetch whose real target is a governed
// host is paced through a per-group queue, whichever route it takes:
//   - direct:              https://api.chub.ai/...
//   - SillyTavern proxy:   /proxy/<encoded https://api.chub.ai/...>
//   - cl-helper relay:     /api/plugins/cl-helper/botbooru-proxy/...
// Everything else passes straight through untouched.
//
// Per group it enforces:
//   - a concurrency cap (requests in flight at once)
//   - a minimum spacing between request starts (sustained rate)
//   - a shared cooldown on 429 (and 503 + Retry-After): Retry-After is honored, otherwise
//     exponential backoff with jitter; the WHOLE group pauses, not just the one request
//   - automatic retry of idempotent requests (GET/HEAD) that were rate limited
//   - adaptive slow-down: after a 429 the group runs at reduced concurrency and doubled spacing,
//     and recovers step by step after a run of clean responses
//   - block circuit breaker: a 403 with an HTML body (a WAF/"Blocked" page, not the site's JSON API
//     error) means the host has blocked this IP. The group then stops sending for a long time
//     (30 min, doubling up to 6 h if still blocked), persisted across reloads; requests fail fast
//     with a synthetic 503 instead of adding to the load that caused the block
//
// Non-fetch loads (<img> tiles) can share the same budget via CLRequestGovernor.acquire(group).
//
// Overrides: localStorage 'cl-rate-limits' = JSON, e.g.
//   {"chub":{"maxConcurrent":2,"minIntervalMs":500},"botbooru":{"enabled":false}}
(function () {
    'use strict';
    if (window.CLRequestGovernor) return;

    const DEFAULTS = {
        chub: {
            label: 'ChubAI',
            hosts: ['chub.ai', 'characterhub.org'],
            maxConcurrent: 2,
            minIntervalMs: 1000,      // ~1 request start / second sustained (heavy use got this host to block us)
        },
        // Avatar/card PNG CDN: a separate, looser lane so image traffic doesn't starve the API lane
        chubCdn: {
            label: 'ChubAI images',
            hosts: ['charhub.io'],
            maxConcurrent: 3,
            minIntervalMs: 250,
        },
        botbooru: {
            label: 'Botbooru',
            hosts: ['botbooru.com'],
            relayPaths: ['/plugins/cl-helper/botbooru-proxy'],
            maxConcurrent: 3,
            minIntervalMs: 300,       // API + preview images share this budget (host limits by overall pressure)
        },
    };
    const COMMON = {
        enabled: true,
        maxRetries: 4,                // retries of a rate-limited GET/HEAD before handing the 429 back
        baseBackoffMs: 2000,          // 2s, 4s, 8s, 16s (+ jitter) when the server gives no Retry-After
        maxBackoffMs: 60_000,         // cap on any single cooldown (a huge Retry-After must not park the UI)
        recoverAfter: 20,             // clean responses needed to step the slow-down back one level
        toastMinMs: 3000,             // only tell the user about cooldowns at least this long
        blockThreshold: 2,            // consecutive HTML 403s that trip the breaker (1 right after a block ends)
        blockCooldownMs: 30 * 60_000, // first block pause; doubles on each repeat
        maxBlockCooldownMs: 6 * 3600_000,
    };
    const BLOCK_KEY = 'cl-rate-limit-blocks';

    function loadOverrides() {
        try { return JSON.parse(localStorage.getItem('cl-rate-limits') || '{}') || {}; } catch { return {}; }
    }

    function loadBlocks() {
        try { return JSON.parse(localStorage.getItem(BLOCK_KEY) || '{}') || {}; } catch { return {}; }
    }
    function saveBlocks() {
        const out = {};
        for (const g of Object.values(groups)) {
            if (g.blockCount > 0) out[g.id] = { until: g.blockedUntil, count: g.blockCount };
        }
        try {
            Object.keys(out).length ? localStorage.setItem(BLOCK_KEY, JSON.stringify(out)) : localStorage.removeItem(BLOCK_KEY);
        } catch { /* storage unavailable */ }
    }

    const overrides = loadOverrides();
    const savedBlocks = loadBlocks();
    const groups = {};
    for (const [id, def] of Object.entries(DEFAULTS)) {
        const cfg = { ...COMMON, ...def, ...(overrides[id] || {}) };
        groups[id] = {
            id,
            cfg,
            queue: [],            // pending { run, reject, signal, onAbort }
            active: 0,
            lastStart: 0,
            pausedUntil: 0,
            penalty: 0,           // 0 = normal; each level halves concurrency and doubles spacing
            cleanStreak: 0,
            consecutive429: 0,
            timer: 0,
            lastToastAt: 0,
            blockedUntil: +savedBlocks[id]?.until || 0,
            blockCount: +savedBlocks[id]?.count || 0,   // >0: blocked, or blocked and not yet seen a clean response
            blockStreak: 0,                              // consecutive HTML 403s
            stats: { requests: 0, throttled: 0, retried: 0, blocked: 0, refused: 0 },
        };
        groups[id].pausedUntil = groups[id].blockedUntil;   // a saved block also holds image slots
    }

    const nativeFetch = window.fetch.bind(window);

    // ── Classification ────────────────────────────────────────────────

    function hostMatches(hostname, hosts) {
        hostname = String(hostname || '').toLowerCase();
        return hosts.some(h => hostname === h || hostname.endsWith('.' + h));
    }

    function groupForUrl(rawUrl) {
        let u;
        try { u = new URL(rawUrl, location.href); } catch { return null; }
        let target = u;
        if (u.origin === location.origin) {
            for (const g of Object.values(groups)) {
                if (g.cfg.relayPaths?.some(p => u.pathname.includes(p))) return g;
            }
            const m = u.pathname.match(/^\/proxy\/(.+)$/);
            if (!m) return null;
            try { target = new URL(decodeURIComponent(m[1] + u.search)); } catch { return null; }
        }
        for (const g of Object.values(groups)) {
            if (hostMatches(target.hostname, g.cfg.hosts)) return g;
        }
        return null;
    }

    // ── Scheduling ────────────────────────────────────────────────────

    const effConcurrency = g => Math.max(1, g.cfg.maxConcurrent >> g.penalty);
    const effInterval = g => g.cfg.minIntervalMs * (1 << g.penalty);

    function pump(g) {
        if (g.timer) return;
        while (g.queue.length && g.active < effConcurrency(g)) {
            const now = Date.now();
            const wait = Math.max(g.pausedUntil - now, g.lastStart + effInterval(g) - now);
            if (wait > 0) {
                g.timer = setTimeout(() => { g.timer = 0; pump(g); }, wait);
                return;
            }
            const job = g.queue.shift();
            if (job.signal) job.signal.removeEventListener('abort', job.onAbort);
            g.active++;
            g.lastStart = now;
            job.run();
        }
    }

    /** Wait for a slot in the group's budget. Resolves to a release() that MUST be called once. */
    function acquire(g, signal, front = false, failFast = false) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
            let released = false;
            const release = () => {
                if (released) return;
                released = true;
                g.active--;
                pump(g);
            };
            // failFast jobs (fetches) resolve to null when the breaker trips while they wait
            const job = { run: () => resolve(release), reject, signal, failFast, drop: () => resolve(null) };
            if (signal) {
                job.onAbort = () => {
                    const i = g.queue.indexOf(job);
                    if (i >= 0) g.queue.splice(i, 1);
                    reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
                };
                signal.addEventListener('abort', job.onAbort, { once: true });
            }
            front ? g.queue.unshift(job) : g.queue.push(job);
            pump(g);
        });
    }

    // ── Rate-limit feedback ───────────────────────────────────────────

    /** Retry-After is delta-seconds or an HTTP-date. @returns {number|null} ms */
    function parseRetryAfter(v) {
        if (!v) return null;
        const s = Number(v);
        if (Number.isFinite(s)) return Math.max(0, s * 1000);
        const t = Date.parse(v);
        return Number.isFinite(t) ? Math.max(0, t - Date.now()) : null;
    }

    function noteThrottled(g, retryAfterMs) {
        g.stats.throttled++;
        g.consecutive429++;
        g.cleanStreak = 0;
        g.penalty = Math.min(g.penalty + 1, 3);
        const backoff = g.cfg.baseBackoffMs * Math.pow(2, Math.min(g.consecutive429 - 1, 5));
        const jitter = Math.random() * 0.25 * backoff;
        const delay = Math.min(g.cfg.maxBackoffMs, retryAfterMs ?? (backoff + jitter));
        const until = Date.now() + delay;
        if (until > g.pausedUntil) {
            g.pausedUntil = until;
            announce(g, delay);
        }
        console.warn(`[RateLimit] ${g.cfg.label} rate limited; pausing requests for ${Math.round(delay / 1000)}s (slow-down level ${g.penalty})`);
        return delay;
    }

    function noteClean(g) {
        g.consecutive429 = 0;
        if (g.penalty > 0 && ++g.cleanStreak >= g.cfg.recoverAfter) {
            g.penalty--;
            g.cleanStreak = 0;
        }
    }

    const isBlockedNow = g => g.blockedUntil > Date.now();

    /** 403 + HTML body: a WAF/"Blocked" page rather than a JSON API error (private card, auth). */
    const isBlockResponse = r => r.status === 403 && /text\/html/i.test(r.headers.get('content-type') || '');

    function noteBlocked(g) {
        g.stats.blocked++;
        const threshold = g.blockCount > 0 ? 1 : g.cfg.blockThreshold;
        if (++g.blockStreak < threshold || isBlockedNow(g)) return;
        g.blockStreak = 0;
        g.blockCount++;
        const delay = Math.min(g.cfg.maxBlockCooldownMs, g.cfg.blockCooldownMs * Math.pow(2, g.blockCount - 1));
        g.blockedUntil = Date.now() + delay;
        g.penalty = 3;                  // come back at the slowest pace
        g.cleanStreak = 0;
        saveBlocks();
        // Waiting fetches fail fast instead of going out the moment the pause ends
        for (const job of g.queue.filter(j => j.failFast)) {
            g.queue.splice(g.queue.indexOf(job), 1);
            if (job.signal) job.signal.removeEventListener('abort', job.onAbort);
            job.drop();
        }
        // Image slots (acquire API) wait out the pause
        g.pausedUntil = Math.max(g.pausedUntil, g.blockedUntil);
        const mins = Math.round(delay / 60_000);
        console.warn(`[RateLimit] ${g.cfg.label} is blocking requests from this network (HTTP 403). Pausing all ${g.cfg.label} requests for ${mins} min.`);
        window.dispatchEvent(new CustomEvent('cl-rate-limit', {
            detail: { group: g.id, label: g.cfg.label, delayMs: delay, until: g.blockedUntil, blocked: true },
        }));
        g.lastToastAt = Date.now();
        window.showToast?.(`${g.cfg.label} is blocking requests from this network. Paused ${g.cfg.label} requests for ${mins} min so the block can clear.`, 'error', 10000);
    }

    function noteUnblocked(g) {
        g.blockStreak = 0;
        if (g.blockCount > 0 && !isBlockedNow(g)) {
            g.blockCount = 0;
            g.blockedUntil = 0;
            saveBlocks();
        }
    }

    function refusedResponse(g) {
        g.stats.refused++;
        const secs = Math.ceil((g.blockedUntil - Date.now()) / 1000);
        return new Response(JSON.stringify({ error: `${g.cfg.label} requests paused for ${Math.ceil(secs / 60)} min: the host is blocking this network` }), {
            status: 503,
            statusText: 'Paused by request governor',
            headers: { 'content-type': 'application/json', 'retry-after': String(secs), 'x-cl-governor': 'blocked' },
        });
    }

    function announce(g, delay) {
        window.dispatchEvent(new CustomEvent('cl-rate-limit', {
            detail: { group: g.id, label: g.cfg.label, delayMs: delay, until: g.pausedUntil },
        }));
        const now = Date.now();
        if (delay >= g.cfg.toastMinMs && now - g.lastToastAt > 15_000) {
            g.lastToastAt = now;
            window.showToast?.(`${g.cfg.label} asked us to slow down. Pausing requests for ${Math.ceil(delay / 1000)}s, then continuing automatically.`, 'warning', Math.min(delay, 8000));
        }
    }

    const isThrottleResponse = r => r.status === 429 || (r.status === 503 && r.headers.has('retry-after'));

    // ── fetch wrapper ─────────────────────────────────────────────────

    async function governedFetch(g, input, init) {
        const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
        // Only body-less requests are replayable; a Request with a body is consumed by the first send
        const retryable = (method === 'GET' || method === 'HEAD');
        const signal = init?.signal || (input instanceof Request ? input.signal : undefined);

        for (let attempt = 0; ; attempt++) {
            if (isBlockedNow(g)) return refusedResponse(g);
            const release = await acquire(g, signal, attempt > 0, true);
            if (!release) return refusedResponse(g);       // breaker tripped while queued
            if (isBlockedNow(g)) { release(); return refusedResponse(g); }
            let resp;
            try {
                g.stats.requests++;
                resp = await nativeFetch(input, init);
            } catch (e) {
                release();
                throw e;    // network/CORS errors pass through unchanged (fetchWithProxy relies on them)
            }
            if (isBlockResponse(resp)) {
                noteBlocked(g);
                release();
                return resp;                                // never retried
            }
            noteUnblocked(g);
            if (!isThrottleResponse(resp)) {
                noteClean(g);
                release();
                return resp;
            }
            noteThrottled(g, parseRetryAfter(resp.headers.get('retry-after')));
            release();
            if (!retryable || attempt >= g.cfg.maxRetries || signal?.aborted) return resp;
            try { resp.body?.cancel(); } catch { /* already consumed */ }
            g.stats.retried++;
            // loop: re-queued at the FRONT, so it goes first once the group's cooldown ends
        }
    }

    window.fetch = function (input, init) {
        let url;
        try { url = input instanceof Request ? input.url : String(input); } catch { return nativeFetch(input, init); }
        const g = groupForUrl(url);
        if (!g || !g.cfg.enabled) return nativeFetch(input, init);
        return governedFetch(g, input, init);
    };

    // ── Public API ────────────────────────────────────────────────────

    window.CLRequestGovernor = {
        /** Group id for a URL, or null when it isn't governed. */
        groupFor(url) { return groupForUrl(url)?.id ?? null; },
        /**
         * Take a slot in a group's budget for a non-fetch load (an <img>). Resolves to release().
         * Resolves immediately with a no-op when the group is unknown or disabled.
         */
        async acquire(groupId, signal) {
            const g = groups[groupId];
            if (!g || !g.cfg.enabled) return () => {};
            return acquire(g, signal);
        },
        /** Report a rate limit seen outside fetch (e.g. a burst of image errors). */
        reportThrottle(groupId, retryAfterMs = null) {
            const g = groups[groupId];
            if (g && g.cfg.enabled) noteThrottled(g, retryAfterMs);
        },
        reportOk(groupId) {
            const g = groups[groupId];
            if (g) noteClean(g);
        },
        /** Milliseconds until the group may send again (0 when it isn't cooling down). */
        cooldownRemaining(groupId) {
            const g = groups[groupId];
            return g ? Math.max(0, g.pausedUntil - Date.now()) : 0;
        },
        /** Lift a block pause by hand (e.g. after the host confirmed the block is lifted). */
        clearBlock(groupId) {
            const g = groups[groupId];
            if (!g) return;
            g.blockedUntil = 0;
            g.blockCount = 0;
            g.blockStreak = 0;
            g.pausedUntil = Math.min(g.pausedUntil, Date.now());
            saveBlocks();
            pump(g);
        },
        status() {
            return Object.fromEntries(Object.values(groups).map(g => [g.id, {
                enabled: g.cfg.enabled,
                queued: g.queue.length,
                active: g.active,
                maxConcurrent: effConcurrency(g),
                minIntervalMs: effInterval(g),
                slowDownLevel: g.penalty,
                cooldownMs: Math.max(0, g.pausedUntil - Date.now()),
                blockedMs: Math.max(0, g.blockedUntil - Date.now()),
                blockCount: g.blockCount,
                ...g.stats,
            }]));
        },
    };
})();
