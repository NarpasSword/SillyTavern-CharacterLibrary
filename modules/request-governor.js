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
            maxConcurrent: 3,
            minIntervalMs: 250,       // ~4 request starts / second sustained
        },
        // Avatar/card PNG CDN: a separate, looser lane so image traffic doesn't starve the API lane
        chubCdn: {
            label: 'ChubAI images',
            hosts: ['charhub.io'],
            maxConcurrent: 4,
            minIntervalMs: 100,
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
    };

    function loadOverrides() {
        try { return JSON.parse(localStorage.getItem('cl-rate-limits') || '{}') || {}; } catch { return {}; }
    }

    const overrides = loadOverrides();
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
            stats: { requests: 0, throttled: 0, retried: 0 },
        };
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
    function acquire(g, signal, front = false) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
            let released = false;
            const release = () => {
                if (released) return;
                released = true;
                g.active--;
                pump(g);
            };
            const job = { run: () => resolve(release), reject, signal };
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
            const release = await acquire(g, signal, attempt > 0);
            let resp;
            try {
                g.stats.requests++;
                resp = await nativeFetch(input, init);
            } catch (e) {
                release();
                throw e;    // network/CORS errors pass through unchanged (fetchWithProxy relies on them)
            }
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
        status() {
            return Object.fromEntries(Object.values(groups).map(g => [g.id, {
                enabled: g.cfg.enabled,
                queued: g.queue.length,
                active: g.active,
                maxConcurrent: effConcurrency(g),
                minIntervalMs: effInterval(g),
                slowDownLevel: g.penalty,
                cooldownMs: Math.max(0, g.pausedUntil - Date.now()),
                ...g.stats,
            }]));
        },
    };
})();
