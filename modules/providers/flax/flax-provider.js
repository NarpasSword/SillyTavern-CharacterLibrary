// Flax Provider - flax.chat character source
//
// Flax serves full character records (definitions, embedded lorebooks, regex scripts) from
// its JSON API but no card files; cards are built client-side from /characters/{id}/detail,
// the same way flax.chat's own JSON/PNG export does. Login (email + password, or a pasted
// session cookie) goes through cl-helper and unlocks NSFW characters.

import { ProviderBase } from '../provider-interface.js';
import CoreAPI from '../../core-api.js';
import { assignGalleryId, importFromPng } from '../provider-utils.js';
import flaxBrowseView from './flax-browse.js';
import {
    FLAX_SITE_BASE,
    searchCharacters,
    fetchCharacterDetail,
    buildFlaxV2Card,
    reportFlaxDownload,
    getCharacterPageUrl,
    parseCharacterUrl,
    isFlaxUrl,
    isFlaxUuid,
    getFlaxCreatorName,
    getFlaxCreatorUsername,
    getFlaxListingName,
    slugify,
    stripHtml,
    isFlaxSessionActive,
    flaxSetCookie,
    flaxSetProxy,
    flaxValidateSession,
    flaxLogin,
    flaxLogout,
    fetchFlaxSessionInfo,
    checkFlaxPluginAvailable,
    flaxNsfwBlockReason,
} from './flax-api.js';

let api = null;

/** Should MIXED (SFW<->NSFW) cards be resolved to their NSFW version? */
function wantNsfw() {
    return CoreAPI.getSetting('flaxNsfw') === true && isFlaxSessionActive();
}

/** Download an avatar from cdn.flax.chat (CORS-open, so direct). */
async function fetchAvatar(url) {
    if (!url) return null;
    try {
        const resp = await fetch(url, { mode: 'cors', cache: 'reload' });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return await resp.arrayBuffer();
    } catch (e) {
        console.warn('[FlaxProvider] Avatar download failed:', e.message);
        return null;
    }
}

class FlaxProvider extends ProviderBase {
    // ── Identity ────────────────────────────────────────────

    get id() { return 'flax'; }
    get name() { return 'Flax'; }
    get icon() { return 'fa-solid fa-wheat-awn'; }
    get iconUrl() { return `${FLAX_SITE_BASE}/icon.png`; }
    // SFW browsing works through ST's /proxy/ without cl-helper; login (and so NSFW) needs it.
    get clHelperFeatures() {
        return {
            login: { minVersion: '1.13.0', label: 'Flax login / NSFW' },
            proxy: { minVersion: '1.14.0', label: 'Flax proxy' },
        };
    }
    get browseView() { return flaxBrowseView; }

    get linkStatFields() {
        return {
            stat1: { icon: 'fa-solid fa-download', label: 'Downloads' },
            stat2: { icon: 'fa-solid fa-heart', label: 'Likes' },
            stat3: { icon: 'fa-solid fa-message', label: 'Messages' },
        };
    }

    // ── Lifecycle ───────────────────────────────────────────

    async init(coreAPI) {
        super.init(coreAPI);
        api = coreAPI;

        // Restore a saved session into cl-helper (its jar is in-memory, so it empties on ST
        // restart). Fire-and-forget: init is boot-critical and cl-helper may be absent.
        const saved = coreAPI.getSetting('flaxCookie');
        const proxy = coreAPI.getSetting('flaxProxy');
        if (saved || proxy) {
            (async () => {
                try {
                    if (!(await checkFlaxPluginAvailable(coreAPI.apiRequest))) return;
                    // The proxy decides which region Flax sees, so set it before validating.
                    if (proxy) await flaxSetProxy(coreAPI.apiRequest, proxy);
                    if (!saved) return;
                    const info = await fetchFlaxSessionInfo(coreAPI.apiRequest);
                    if (!info.active) {
                        const set = await flaxSetCookie(coreAPI.apiRequest, saved);
                        if (!set.ok) return;
                    }
                    const v = await flaxValidateSession(coreAPI.apiRequest);
                    if (v.valid && v.cookie && v.cookie !== saved) coreAPI.setSetting('flaxCookie', v.cookie);
                } catch { /* best-effort */ }
            })();
        }
    }

    async activate(container, options = {}) {
        flaxBrowseView.activate(container, options);
    }

    deactivate() {
        flaxBrowseView.deactivate();
    }

    // ── View ────────────────────────────────────────────────

    get hasView() { return true; }

    renderFilterBar() { return flaxBrowseView.renderFilterBar(); }
    renderView() { return flaxBrowseView.renderView(); }
    renderModals() { return flaxBrowseView.renderModals(); }

    // ── Character Linking ───────────────────────────────────

    getLinkInfo(char) {
        if (!char) return null;
        const extensions = char.data?.extensions || char.extensions;
        const fx = extensions?.flax;
        if (!fx?.id) return null;
        return {
            providerId: 'flax',
            id: fx.id,
            fullPath: fx.id,
            linkedAt: fx.linkedAt || null,
        };
    }

    setLinkInfo(char, linkInfo) {
        if (!char) return;
        if (!char.data) char.data = {};
        if (!char.data.extensions) char.data.extensions = {};
        if (linkInfo) {
            const existing = char.data.extensions.flax || {};
            char.data.extensions.flax = {
                ...existing,
                id: linkInfo.id || linkInfo.fullPath,
                linkedAt: linkInfo.linkedAt || new Date().toISOString(),
                pageName: linkInfo.pageName || existing.pageName || null,
            };
        } else {
            delete char.data.extensions.flax;
        }
    }

    getListingName(hitData) {
        return getFlaxListingName(hitData);
    }

    getCharacterUrl(linkInfo) {
        const id = linkInfo?.id || linkInfo?.fullPath;
        return isFlaxUuid(id) ? getCharacterPageUrl(id) : null;
    }

    openLinkUI(char) {
        CoreAPI.openProviderLinkModal?.(char);
    }

    // ── In-App Preview ───────────────────────────────────────

    get supportsInAppPreview() { return true; }

    async buildPreviewObject(char, linkInfo) {
        const id = linkInfo?.id || linkInfo?.fullPath;
        if (!isFlaxUuid(id)) return null;
        try {
            const detail = await fetchCharacterDetail(id, api?.apiRequest);
            const cp = detail.creatorProfile;
            return {
                ...detail.character,
                creatorInfo: cp ? { userId: cp.userId, username: cp.username, displayName: cp.displayName } : null,
                _detail: detail,
            };
        } catch (e) {
            console.warn('[FlaxProvider] buildPreviewObject failed:', e.message);
        }
        const fx = char?.data?.extensions?.flax || {};
        return {
            id,
            name: char?.name || 'Unknown',
            tagline: fx.tagline || '',
            tags: char?.data?.tags || [],
            creator: char?.data?.creator || '',
            creatorInfo: fx.creatorUsername ? { username: fx.creatorUsername, displayName: char?.data?.creator || fx.creatorUsername } : null,
            avatarUrl: null,
        };
    }

    openPreview(previewChar) {
        window.openFlaxCharPreview?.(previewChar);
    }

    // ── Local Import Enrichment ──────────────────────────────

    async enrichLocalImport(cardData, _fileName) {
        const fx = cardData.data?.extensions?.flax;
        if (fx?.id) {
            return {
                cardData,
                providerInfo: {
                    providerId: 'flax',
                    charId: fx.id,
                    fullPath: fx.id,
                    hasGallery: false,
                    avatarUrl: null,
                },
            };
        }

        // Not imported through us: link only on an exact name + creator match.
        const name = cardData.data?.name;
        const creator = (cardData.data?.creator || '').trim();
        if (!name || !creator) return null;
        try {
            const results = await this.searchForBulkLink(name, creator);
            const n = name.toLowerCase().trim();
            const c = creator.toLowerCase();
            const match = results.find(r =>
                [r.name, r.listingName].some(x => (x || '').toLowerCase().trim() === n)
                && [r.creator, r.creatorUsername].some(x => (x || '').toLowerCase() === c));
            if (!match) return null;
            if (!cardData.data.extensions) cardData.data.extensions = {};
            cardData.data.extensions.flax = {
                id: match.id,
                linkedAt: new Date().toISOString(),
                tagline: match.tagline || '',
                pageName: match.listingName || null,
                creatorUsername: match.creatorUsername || null,
            };
            if (!cardData.data.tags?.length && match.tags?.length) {
                cardData.data.tags = CoreAPI.applyTagAliases(match.tags);
            }
            return {
                cardData,
                providerInfo: {
                    providerId: 'flax',
                    charId: match.id,
                    fullPath: match.id,
                    hasGallery: false,
                    avatarUrl: match.avatarUrl || null,
                },
            };
        } catch (e) {
            console.warn('[FlaxProvider] enrichLocalImport failed:', e.message);
            return null;
        }
    }

    // ── Link Stats ───────────────────────────────────────────

    async fetchLinkStats(linkInfo) {
        const id = linkInfo?.id || linkInfo?.fullPath;
        if (!isFlaxUuid(id)) return null;
        try {
            const { character: c } = await fetchCharacterDetail(id, api?.apiRequest);
            return { stat1: c.nDownloads ?? null, stat2: c.nLikes ?? null, stat3: c.nMessages ?? null };
        } catch (e) {
            api?.debugLog?.('[FlaxProvider] fetchLinkStats:', e.message);
            return null;
        }
    }

    // ── Remote Data ─────────────────────────────────────────

    async fetchMetadata(fullPath) {
        if (!isFlaxUuid(fullPath)) return null;
        try {
            const { character } = await fetchCharacterDetail(fullPath, api?.apiRequest);
            return character;
        } catch (e) {
            console.error('[FlaxProvider] fetchMetadata failed:', fullPath, e);
            return null;
        }
    }

    async fetchRemoteCard(linkInfo) {
        const id = linkInfo?.id || linkInfo?.fullPath;
        if (!isFlaxUuid(id)) return null;
        try {
            const detail = await fetchCharacterDetail(id, api?.apiRequest);
            // Compare against the same SFW/NSFW resolution the card was imported with.
            const local = CoreAPI.getAllCharacters?.()?.find?.(ch => ch?.data?.extensions?.flax?.id === id);
            const importedAs = local?.data?.extensions?.flax?.importedAs;
            const card = buildFlaxV2Card(detail, { wantNsfw: importedAs ? importedAs === 'nsfw' : wantNsfw() });
            card._listingName = getFlaxListingName(detail.character);
            return card;
        } catch (e) {
            console.error('[FlaxProvider] fetchRemoteCard failed:', id, e);
            return null;
        }
    }

    normalizeRemoteCard(rawData) {
        if (rawData?.character) return buildFlaxV2Card(rawData, { wantNsfw: wantNsfw() });
        return buildFlaxV2Card({ character: rawData, regexes: [] }, { wantNsfw: wantNsfw() });
    }

    // ── Update Checking ─────────────────────────────────────

    getComparableFields() {
        return [
            {
                path: 'extensions.flax.tagline',
                label: 'Flax Tagline',
                icon: 'fa-solid fa-quote-left',
                optional: true,
                group: 'tagline',
                groupLabel: 'Tagline',
            },
        ];
    }

    get supportsVersionHistory() { return false; }

    // ── Authentication ──────────────────────────────────────

    get hasAuth() { return true; }

    get isAuthenticated() { return isFlaxSessionActive(); }

    openAuthUI() {
        window.openFlaxLoginModal?.();
    }

    getAuthHeaders() { return {}; }

    // ── URL Handling ────────────────────────────────────────

    canHandleUrl(url) {
        return isFlaxUrl(url) && !!parseCharacterUrl(url);
    }

    parseUrl(url) {
        return parseCharacterUrl(url);
    }

    // ── Settings ────────────────────────────────────────────

    getSettings() {
        return [
            {
                key: 'flaxEmail',
                label: 'Email',
                type: 'text',
                defaultValue: null,
                hint: 'Flax account email (login requires the cl-helper plugin)',
                section: 'Authentication',
            },
            {
                key: 'flaxCookie',
                label: 'Session Cookie',
                type: 'textarea',
                defaultValue: null,
                hint: 'Saved automatically after login; or paste the better-auth.session_token cookie from DevTools',
                section: 'Authentication',
            },
        ];
    }

    // ── Bulk Linking ────────────────────────────────────────

    get supportsBulkLink() { return true; }

    openBulkLinkUI() {
        CoreAPI.openBulkAutoLinkModal?.();
    }

    async searchForBulkLink(name, _creator) {
        try {
            const data = await searchCharacters({ query: name, sort: 'relevance', page: 1, limit: 20, nsfw: wantNsfw() }, api?.apiRequest);
            return (data.characters || []).map(c => this._normalizeSearchResult(c));
        } catch (e) {
            console.error('[FlaxProvider] searchForBulkLink error:', e);
            return [];
        }
    }

    getResultAvatarUrl(result) {
        return result.avatarUrl || '';
    }

    // ── Import Pipeline ─────────────────────────────────────

    get supportsImport() { return true; }

    /**
     * Import a Flax character.
     * @param {string} identifier - character UUID or flax.chat URL
     * @param {Object} [hitData] - list item, or a preview object carrying `_detail`
     * @param {Object} [options] - { inheritedGalleryId, wantNsfw }
     */
    async importCharacter(identifier, hitData, options = {}) {
        try {
            const id = parseCharacterUrl(identifier) || identifier;
            if (!isFlaxUuid(id)) throw new Error('Invalid Flax character id');

            const detail = hitData?._detail?.character?.id === id
                ? hitData._detail
                : await fetchCharacterDetail(id, api?.apiRequest);
            const c = detail.character;
            const nsfw = options.wantNsfw ?? wantNsfw();
            const characterCard = buildFlaxV2Card(detail, { wantNsfw: nsfw });
            assignGalleryId(characterCard, options, api);

            const avatarUrl = c.avatarUrl || hitData?.avatarUrl || null;
            const imageBuffer = await fetchAvatar(avatarUrl);
            const characterName = characterCard.data.name;

            const result = await importFromPng({
                characterCard,
                imageBuffer,
                fileName: `flax_${slugify(characterName)}.png`,
                characterName,
                hasGallery: false,
                providerCharId: id,
                fullPath: id,
                avatarUrl,
                api,
            });
            if (result?.success && CoreAPI.getSetting('flaxTrackDownloads') !== false) {
                reportFlaxDownload(id, api?.apiRequest);
            }
            return result;
        } catch (error) {
            console.error(`[FlaxProvider] importCharacter failed for ${identifier}:`, error);
            return { success: false, error: error.message };
        }
    }

    // ── Gallery ─────────────────────────────────────────────

    get supportsGallery() { return false; }

    // ── Private Helpers ─────────────────────────────────────

    _normalizeSearchResult(c) {
        return {
            id: c.id,
            fullPath: c.id,
            name: c.name || 'Unknown',
            listingName: getFlaxListingName(c),
            creator: getFlaxCreatorName(c),
            creatorUsername: getFlaxCreatorUsername(c),
            avatarUrl: c.avatarUrl || '',
            rating: 0,
            starCount: c.nLikes || 0,
            description: stripHtml(c.tagline || ''),
            tagline: c.tagline || '',
            tags: Array.isArray(c.tags) ? c.tags : [],
            nTokens: c.tokenCount || 0,
        };
    }
}

const flaxProvider = new FlaxProvider();

// Settings-panel hooks (library.js calls these; they stay no-ops until the provider loads).
window.flaxLogin = async (email, password) => {
    const r = await flaxLogin(CoreAPI.apiRequest, email, password);
    if (r.ok && r.cookie) CoreAPI.setSetting('flaxCookie', r.cookie);
    flaxBrowseView.onAuthChanged?.();
    return r;
};

window.flaxValidateSession = async (cookieString) => {
    if (cookieString) {
        const set = await flaxSetCookie(CoreAPI.apiRequest, cookieString);
        if (!set.ok) return { valid: false, reason: set.error || 'Failed to set cookie' };
    }
    const r = await flaxValidateSession(CoreAPI.apiRequest);
    if (r.valid && r.cookie) CoreAPI.setSetting('flaxCookie', r.cookie);
    flaxBrowseView.onAuthChanged?.();
    return r;
};

window.flaxLogout = async () => {
    await flaxLogout(CoreAPI.apiRequest);
    CoreAPI.setSetting('flaxCookie', null);
    CoreAPI.setSetting('flaxNsfw', false);
    flaxBrowseView.onAuthChanged?.();
};

window.flaxSessionInfo = async () => fetchFlaxSessionInfo(CoreAPI.apiRequest);

window.flaxSetProxy = async (proxy) => flaxSetProxy(CoreAPI.apiRequest, proxy);

window.flaxNsfwBlockReason = (status) => flaxNsfwBlockReason(status ?? undefined);

export default flaxProvider;
