// Persistent cache for the ChubAI Following (timeline) view and the popular-tag list.
//
// Reopening the Following page used to re-fetch the follows list, up to 8 timeline pages and one
// search per followed creator, and render nothing until all of it finished. With requests paced by
// the request governor (~1/s for ChubAI) that is a long blank page, and it is traffic the host has
// already served us. This keeps the results in IndexedDB so a reopen (or a library reload) inside
// the TTL renders at once with no requests. The Refresh button bypasses it.
//
// Entries are keyed by a hash of the ChubAI token (never the token itself), so another account's
// data is never shown. Storage failures are swallowed: the cache is an optimization only.

const DB_NAME = 'cl-chub-cache';
const STORE = 'kv';
export const FOLLOWS_TTL_MS = 24 * 3600_000;   // who you follow rarely changes; follow/unfollow invalidates
export const TIMELINE_TTL_MS = 15 * 60_000;    // new uploads show up within 15 min, or on Refresh
export const TAGS_TTL_MS = 7 * 24 * 3600_000;   // popular-tag list (8 large searches to build): weekly

let dbPromise = null;

function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
        try {
            const req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = () => req.result.createObjectStore(STORE);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => resolve(null);
            req.onblocked = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
    return dbPromise;
}

async function tx(mode, fn) {
    const db = await openDb();
    if (!db) return undefined;
    return new Promise((resolve) => {
        try {
            const t = db.transaction(STORE, mode);
            const req = fn(t.objectStore(STORE));
            t.oncomplete = () => resolve(req?.result);
            t.onerror = () => resolve(undefined);
            t.onabort = () => resolve(undefined);
        } catch {
            resolve(undefined);
        }
    });
}

/** Short, non-reversible id for the token (FNV-1a). Only used to partition cache entries. */
export function tokenKey(token) {
    let h = 0x811c9dc5;
    const s = String(token || '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
}

/** @returns {Promise<any|null>} the stored value if it is younger than ttlMs */
export async function cacheGet(key, ttlMs) {
    const entry = await tx('readonly', s => s.get(key));
    if (!entry || typeof entry.at !== 'number') return null;
    if (Date.now() - entry.at > ttlMs) return null;
    return entry.value;
}

export async function cacheSet(key, value) {
    await tx('readwrite', s => s.put({ at: Date.now(), value }, key));
}

/** Delete every entry whose key starts with prefix (or everything when prefix is empty). */
export async function cacheClear(prefix = '') {
    const db = await openDb();
    if (!db) return;
    await new Promise((resolve) => {
        try {
            const t = db.transaction(STORE, 'readwrite');
            const store = t.objectStore(STORE);
            const req = store.openCursor();
            req.onsuccess = () => {
                const cur = req.result;
                if (!cur) return;
                if (String(cur.key).startsWith(prefix)) cur.delete();
                cur.continue();
            };
            t.oncomplete = () => resolve();
            t.onerror = () => resolve();
            t.onabort = () => resolve();
        } catch {
            resolve();
        }
    });
}
