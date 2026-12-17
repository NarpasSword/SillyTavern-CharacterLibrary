// FlaxBrowseView - flax.chat browse/search UI for the Online tab

import { BrowseView } from '../browse-view.js';
import CoreAPI from '../../core-api.js';
import { IMG_PLACEHOLDER, formatNumber, BROWSE_PURIFY_CONFIG, skeletonLines, deferRender, deferCall, isMobileMode, finishBrowseImport, renderBrowseError } from '../provider-utils.js';
import {
    FLAX_SORT_OPTIONS,
    FLAX_PAGE_SIZE,
    NSFW_LEVEL,
    searchCharacters,
    fetchCreatorCharacters,
    fetchCharacterDetail,
    searchTags,
    getCharacterPageUrl,
    getCreatorPageUrl,
    getFlaxCreatorName,
    getFlaxCreatorUsername,
    getFlaxListingName,
    flaxNsfwMode,
    applyNsfwFilter,
    filterLorebooksForMode,
    getFlaxAltGreetings,
    stripHtml,
    checkFlaxPluginAvailable,
    resetFlaxPluginProbe,
    fetchFlaxSessionInfo,
    flaxSetCookie,
    flaxValidateSession,
    flaxLogin,
    flaxLogout,
    isFlaxSessionActive,
    getFlaxNsfwStatus,
    flaxNsfwBlockReason,
    fetchFlaxFollowing,
    fetchFlaxFeed,
    flaxSetFollowing,
    FLAX_FEED_PAGE_SIZE,
    FLAX_FEED_SORT_OPTIONS,
    fetchFlaxFeedAll,
    sortFlaxFeed,
} from './flax-api.js';

const {
    onElement: on,
    showToast,
    escapeHtml,
    safePurify,
    debugLog,
    getSetting,
    setSetting,
    checkCharacterForDuplicatesAsync,
    showPreImportDuplicateWarning,
    deleteCharacter,
    getCharacterGalleryId,
    formatRichText,
    debounce,
    apiRequest,
    cleanupCreatorNotesContainer,
    renderCreatorNotesSecure,
    renderCardHtmlSecure,
    getProviderExcludeTags,
    renderSkeletonGrid,
} = CoreAPI;

// ========================================
// STATE
// ========================================

let flaxCharacters = [];
let flaxCurrentPage = 1;
let flaxHasMore = true;
let flaxIsLoading = false;
let flaxCurrentSearch = '';
let flaxSortMode = 'trending7d';
let flaxNsfwEnabled = false;
let flaxSelectedChar = null;
let flaxGridRenderedCount = 0;
let flaxLoadToken = 0;
let flaxDetailFetchToken = 0;

/** @type {{username: string, displayName: string}|null} creator view (exact listing, not a search) */
let flaxCreator = null;
let flaxCreatorIsFollowing = false;
/** 'browse' (all characters) or 'following' (feed from followed creators) */
let flaxViewMode = 'browse';
let flaxFeedSort = 'created';
/** Whole feed, sorted, for client-side feed sorts; rebuilt on each page-1 load. */
let flaxFeedCache = null;
let flaxCreatorTotalPages = 1;

// Filters
let flaxFilterHideOwned = false;
let flaxFilterHidePossible = false;
/** @type {Set<string>} server-side include tags */
let flaxIncludeTags = new Set();
/** @type {Set<string>} client-side exclude tags (Flax search has no exclude param) */
let flaxExcludeTags = new Set();
/** tag -> count among loaded results, used as the tag list before the user types */
let flaxSeenTags = new Map();
let flaxTagSearchResults = null;

// Auth
let flaxPluginAvailable = false;
let flaxLoginInProgress = false;
let flaxAccount = null; // { name, username } once validated

let view;

// ========================================
// LOCAL LIBRARY LOOKUP
// ========================================

function isCharInLocalLibrary(hit) {
    if (hit.id && view._lookup.byProviderId.has(hit.id)) return true;
    const names = [(hit.name || '').toLowerCase().trim(), (getFlaxListingName(hit) || '').toLowerCase().trim()];
    const creator = getFlaxCreatorName(hit).toLowerCase().trim();
    if (creator && names.some(n => n && view._lookup.byNameAndCreator.has(`${n}|${creator}`))) return true;
    return false;
}

function isCharPossibleMatchObj(h) {
    if (isCharInLocalLibrary(h)) return false;
    return view.isCharPossibleMatch(h.name || '', getFlaxCreatorName(h));
}

// ========================================
// HELPERS
// ========================================

function previewNsfwMode(hit) {
    return flaxNsfwMode(hit?.isNSFW, flaxNsfwEnabled && isFlaxSessionActive());
}

function hitTags(hit) {
    return Array.isArray(hit?.tags) ? hit.tags.filter(Boolean) : [];
}

function formatDate(iso) {
    if (!iso) return '';
    const t = Date.parse(iso);
    return Number.isNaN(t) ? '' : new Date(t).toLocaleDateString();
}

function nsfwBadge(hit) {
    if (hit.isNSFW === NSFW_LEVEL.NSFW) return '<span class="browse-nsfw-badge">NSFW</span>';
    if (hit.isNSFW === NSFW_LEVEL.MIXED) return '<span class="browse-nsfw-badge flax-mixed-badge" title="Has SFW and NSFW versions">SFW/NSFW</span>';
    return '';
}

function applyClientFilters(list) {
    const exclude = new Set([...flaxExcludeTags, ...getProviderExcludeTags('flax')].map(t => t.toLowerCase()));
    return list.filter(h => {
        if (!flaxNsfwEnabled && h.isNSFW === NSFW_LEVEL.NSFW) return false;
        if (exclude.size && hitTags(h).some(t => exclude.has(t.toLowerCase()))) return false;
        if (isFeedView() && flaxIncludeTags.size) {
            const have = new Set(hitTags(h).map(t => t.toLowerCase()));
            if (![...flaxIncludeTags].every(t => have.has(t.toLowerCase()))) return false;
        }
        if (flaxFilterHideOwned && isCharInLocalLibrary(h)) return false;
        if (flaxFilterHidePossible && isCharPossibleMatchObj(h)) return false;
        return true;
    });
}

function hasClientFilters() {
    return flaxFilterHideOwned || flaxFilterHidePossible || flaxExcludeTags.size > 0
        || getProviderExcludeTags('flax').length > 0 || (isFeedView() && flaxIncludeTags.size > 0);
}

/** True when the grid shows the followed-creators feed (not a creator's own list). */
function isFeedView() {
    return flaxViewMode === 'following' && !flaxCreator;
}

// ========================================
// TAG CLAMPING (preview modal)
// ========================================

function applyTagsClamp(tagsEl) {
    if (!tagsEl) return;
    tagsEl.querySelector('.browse-tags-more')?.remove();
    tagsEl.querySelectorAll('.browse-tag-hidden').forEach(t => t.classList.remove('browse-tag-hidden'));
    tagsEl.classList.remove('browse-tags-collapsed', 'browse-tags-expanded');
    const tags = Array.from(tagsEl.querySelectorAll('.browse-tag'));
    if (!tags.length) return;
    tagsEl.classList.add('browse-tags-collapsed');
    const maxHeight = parseFloat(getComputedStyle(tagsEl).getPropertyValue('--browse-tags-max-height').trim())
        || tagsEl.clientHeight || 64;
    const overflowIndex = tags.findIndex(t => t.offsetTop + t.offsetHeight > maxHeight + 2);
    if (overflowIndex === -1) {
        tagsEl.classList.remove('browse-tags-collapsed');
        return;
    }
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'browse-tag browse-tags-more';
    toggle.textContent = '...';
    toggle.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (tagsEl.classList.contains('browse-tags-collapsed')) {
            tagsEl.classList.remove('browse-tags-collapsed');
            tagsEl.classList.add('browse-tags-expanded');
            tagsEl.querySelectorAll('.browse-tag-hidden').forEach(t => t.classList.remove('browse-tag-hidden'));
            tagsEl.appendChild(toggle);
        } else {
            applyTagsClamp(tagsEl);
        }
    });
    const insertIndex = Math.max(overflowIndex - 1, 0);
    tagsEl.insertBefore(toggle, tags[insertIndex]);
    for (let i = insertIndex; i < tags.length; i++) tags[i].classList.add('browse-tag-hidden');
}

// ========================================
// CARD RENDERING
// ========================================

function createFlaxCard(hit) {
    const name = hit.name || 'Unknown';
    const listing = getFlaxListingName(hit);
    const desc = stripHtml(applyNsfwFilter(hit.tagline || '', previewNsfwMode(hit)));
    const avatarUrl = hit.avatarUrl || '/img/ai4.png';
    const tags = hitTags(hit).slice(0, 3);
    const author = getFlaxCreatorName(hit);
    const authorUsername = getFlaxCreatorUsername(hit);
    const inLibrary = isCharInLocalLibrary(hit);
    const possibleTier = inLibrary ? null : view.getPossibleMatchTier(name, author);
    const possibleMatch = !!possibleTier?.show;

    const badges = [];
    if (inLibrary) {
        badges.push('<span class="browse-feature-badge in-library" title="In Your Library"><i class="fa-solid fa-check"></i></span>');
    } else if (possibleMatch) {
        badges.push(`<span class="browse-feature-badge possible-library pl-${possibleTier.tier}" title="${possibleTier.tooltip}"><i class="fa-solid fa-check"></i></span>`);
    }
    if (hit.forkedFromId) {
        badges.push(`<span class="browse-feature-badge" title="Fork of ${escapeHtml(hit.forkedFromName || 'another character')}"><i class="fa-solid fa-code-fork"></i></span>`);
    }

    const date = formatDate(hit.publishedAt || hit.createdAt);
    const cardClass = inLibrary ? 'browse-card in-library' : possibleMatch ? 'browse-card possible-library' : 'browse-card';
    const titleAttr = [listing, desc].filter(Boolean).join('\n\n');

    return `
        <div class="${cardClass}" data-flax-id="${escapeHtml(hit.id || '')}" ${titleAttr ? `title="${escapeHtml(titleAttr)}"` : ''}>
            <div class="browse-card-image">
                <img data-src="${escapeHtml(avatarUrl)}" src="${IMG_PLACEHOLDER}" alt="${escapeHtml(name)}" decoding="async" fetchpriority="low" onerror="this.dataset.failed='1';this.src='/img/ai4.png'">
                ${nsfwBadge(hit)}
                ${badges.length > 0 ? `<div class="browse-feature-badges">${badges.join('')}</div>` : ''}
            </div>
            <div class="browse-card-body">
                <div class="browse-card-name">${escapeHtml(name)}</div>
                ${author ? `<span class="browse-card-creator-link" data-author="${escapeHtml(authorUsername)}" data-author-name="${escapeHtml(author)}" title="Click to see all characters by ${escapeHtml(author)}">${escapeHtml(author)}</span>` : ''}
                <div class="browse-card-tags">
                    ${tags.map(t => `<span class="browse-card-tag" title="${escapeHtml(t)}">${escapeHtml(t)}</span>`).join('')}
                </div>
            </div>
            <div class="browse-card-footer">
                <span class="browse-card-stat" title="Likes"><i class="fa-solid fa-heart"></i> ${formatNumber(hit.nLikes || 0)}</span>
                <span class="browse-card-stat" title="Downloads"><i class="fa-solid fa-download"></i> ${formatNumber(hit.nDownloads || 0)}</span>
                <span class="browse-card-stat" title="Messages"><i class="fa-solid fa-message"></i> ${formatNumber(hit.nMessages || 0)}</span>
                ${date ? `<span class="browse-card-date"><i class="fa-solid fa-clock"></i> ${date}</span>` : ''}
            </div>
        </div>
    `;
}

function renderGrid(characters, append = false) {
    const grid = document.getElementById('flaxGrid');
    if (!grid) return;
    if (!append) {
        grid.innerHTML = '';
        flaxGridRenderedCount = 0;
    }
    const html = characters.slice(flaxGridRenderedCount).map(createFlaxCard).join('');
    grid.insertAdjacentHTML('beforeend', html);
    flaxGridRenderedCount = characters.length;
    flaxBrowseView.observeImages(grid);
    updateLoadMore();
}

function updateLoadMore() {
    flaxBrowseView.updateLoadMoreVisibility('flaxLoadMore', flaxHasMore, flaxCharacters.length > 0);
}

// ========================================
// SEARCH / LOAD
// ========================================

async function fetchPage(page) {
    const nsfw = flaxNsfwEnabled && isFlaxSessionActive();
    if (flaxCreator) {
        const data = await fetchCreatorCharacters(flaxCreator.username, page, nsfw, apiRequest);
        flaxCreatorTotalPages = data.totalPages || 1;
        if (page === 1) setCreatorFollowState(data.isFollowing, data.isOwnProfile);
        return { characters: data.characters, hasMore: page < flaxCreatorTotalPages };
    }
    if (flaxViewMode === 'following') {
        if (flaxFeedSort === 'updated') return fetchFlaxFeed(page, nsfw, apiRequest);
        // Flax only orders the feed by last update; anything else needs the whole feed.
        if (page === 1 || !flaxFeedCache) {
            const all = await fetchFlaxFeedAll(nsfw, apiRequest);
            flaxFeedCache = sortFlaxFeed(all.characters, flaxFeedSort);
            if (all.truncated) {
                showToast(`Sorted the ${flaxFeedCache.length} most recently updated of ${all.total} timeline characters.`, 'info', 6000);
            }
        }
        const start = (page - 1) * FLAX_FEED_PAGE_SIZE;
        return {
            characters: flaxFeedCache.slice(start, start + FLAX_FEED_PAGE_SIZE),
            hasMore: start + FLAX_FEED_PAGE_SIZE < flaxFeedCache.length,
            total: flaxFeedCache.length,
        };
    }
    return searchCharacters({
        query: flaxCurrentSearch,
        sort: flaxSortMode,
        page,
        tags: [...flaxIncludeTags],
        nsfw,
    }, apiRequest);
}

function rememberTags(list) {
    for (const h of list) {
        for (const t of hitTags(h)) flaxSeenTags.set(t, (flaxSeenTags.get(t) || 0) + 1);
    }
}

async function loadCharacters(append = false) {
    if (append && flaxIsLoading) return;
    const thisToken = ++flaxLoadToken;
    const grid = document.getElementById('flaxGrid');
    if (isFeedView() && !isFlaxSessionActive()) {
        flaxCharacters = [];
        flaxHasMore = false;
        flaxIsLoading = false;
        renderFeedEmpty('login');
        updateLoadMore();
        return;
    }
    flaxIsLoading = true;

    const loadMoreBtn = document.getElementById('flaxLoadMoreBtn');
    if (!append && grid) renderSkeletonGrid(grid);
    if (loadMoreBtn) {
        loadMoreBtn.disabled = true;
        loadMoreBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Loading...';
    }

    try {
        let data = await fetchPage(flaxCurrentPage);
        if (thisToken !== flaxLoadToken || !delegatesInitialized) return;
        rememberTags(data.characters);
        let hits = applyClientFilters(data.characters);
        flaxHasMore = data.hasMore;

        // Client-side filters can thin a page out; top it up from the next few pages.
        const pageSize = isFeedView() ? FLAX_FEED_PAGE_SIZE : FLAX_PAGE_SIZE;
        let autoFetches = 0;
        while (hasClientFilters() && hits.length < pageSize / 2 && flaxHasMore && autoFetches < 3 && delegatesInitialized) {
            autoFetches++;
            flaxCurrentPage++;
            data = await fetchPage(flaxCurrentPage);
            if (thisToken !== flaxLoadToken || !delegatesInitialized) return;
            rememberTags(data.characters);
            hits = hits.concat(applyClientFilters(data.characters));
            flaxHasMore = data.hasMore;
        }
        if (autoFetches) debugLog(`[FlaxBrowse] Auto-fetched ${autoFetches} extra page(s) for client-side filters`);

        if (append) {
            const seen = new Set(flaxCharacters.map(c => c.id));
            flaxCharacters = flaxCharacters.concat(hits.filter(h => !seen.has(h.id)));
        } else {
            flaxCharacters = hits;
        }
        renderGrid(flaxCharacters, append);

        if (!append && flaxCharacters.length === 0 && grid && isFeedView()) {
            renderFeedEmpty(data.total > 0 || hasClientFilters() ? 'filtered' : 'empty');
        } else if (!append && flaxCharacters.length === 0 && grid) {
            grid.innerHTML = `
                <div style="grid-column: 1 / -1; padding: 40px; text-align: center; color: var(--text-muted);">
                    <i class="fa-solid fa-search" style="font-size: 2rem; opacity: 0.5;"></i>
                    <p style="margin-top: 12px;">No characters found</p>
                </div>`;
        }
        debugLog('[FlaxBrowse] Loaded', hits.length, 'characters, page', flaxCurrentPage);
    } catch (err) {
        if (thisToken !== flaxLoadToken) return;
        console.error('[FlaxBrowse] Load error:', err);
        showToast(`Flax request failed: ${err.message}`, 'error');
        if (!append && grid) {
            renderBrowseError(grid, {
                provider: 'flax',
                error: err,
                message: `Search failed: ${err.message}`,
                flags: { nsfw: flaxNsfwEnabled },
                retry: () => loadCharacters(false),
            });
        }
    } finally {
        if (thisToken === flaxLoadToken) {
            flaxIsLoading = false;
            if (loadMoreBtn) {
                loadMoreBtn.disabled = false;
                loadMoreBtn.innerHTML = '<i class="fa-solid fa-plus"></i> Load More';
            }
        }
    }
}

function reload() {
    flaxCurrentPage = 1;
    loadCharacters(false);
}

// ========================================
// PREVIEW MODAL
// ========================================

function setSection(sectionId, elId, text, render, skeleton = 0) {
    const section = document.getElementById(sectionId);
    const el = document.getElementById(elId);
    if (!section) return;
    if (skeleton) {
        section.style.display = 'block';
        if (el) el.innerHTML = skeletonLines(skeleton);
        return;
    }
    if (!text || !text.trim()) {
        section.style.display = 'none';
        if (el) el.innerHTML = '';
        return;
    }
    section.style.display = 'block';
    if (el) render(el, text);
}

const renderRich = (name) => (el, text) => deferRender(el, () => safePurify(formatRichText(text, name, true), BROWSE_PURIFY_CONFIG));

function setStat(id, value, show = true) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
    const wrap = el?.closest('.browse-stat');
    if (wrap && wrap.id) wrap.style.display = show ? 'flex' : 'none';
}

function updateImportButton(hit) {
    const importBtn = document.getElementById('flaxImportBtn');
    if (!importBtn) return;
    const inLibrary = isCharInLocalLibrary(hit);
    const possible = !inLibrary && !!view.getPossibleMatchTier(hit.name || '', getFlaxCreatorName(hit))?.show;
    importBtn.classList.remove('primary', 'secondary', 'warning');
    if (inLibrary) {
        importBtn.innerHTML = '<i class="fa-solid fa-check"></i> In Library';
        importBtn.classList.add('secondary');
    } else if (possible) {
        importBtn.innerHTML = '<i class="fa-solid fa-download"></i> Import (Possible Match)';
        importBtn.classList.add('warning');
    } else {
        importBtn.innerHTML = '<i class="fa-solid fa-download"></i> Import';
        importBtn.classList.add('primary');
    }
    importBtn.disabled = false;
}

function openPreviewModal(hit) {
    flaxSelectedChar = hit;
    const modal = document.getElementById('flaxCharModal');
    if (!modal) return;
    CoreAPI.resetBrowseSectionCollapseState(modal);

    const name = hit.name || 'Unknown';
    const author = getFlaxCreatorName(hit) || 'Unknown';
    const authorUsername = getFlaxCreatorUsername(hit);
    const nsfwMode = previewNsfwMode(hit);

    try {
        const avatarImg = document.getElementById('flaxCharAvatar');
        if (avatarImg) {
            avatarImg.src = hit.avatarUrl || '/img/ai4.png';
            avatarImg.onerror = () => { avatarImg.src = '/img/ai4.png'; };
            BrowseView.adjustPortraitPosition(avatarImg);
        }
        const nameEl = document.getElementById('flaxCharName');
        if (nameEl) nameEl.textContent = name;
        const listingEl = document.getElementById('flaxCharListing');
        if (listingEl) {
            const listing = getFlaxListingName(hit);
            listingEl.textContent = listing || '';
            listingEl.style.display = listing ? '' : 'none';
        }
        const creatorEl = document.getElementById('flaxCharCreator');
        if (creatorEl) {
            creatorEl.textContent = author;
            creatorEl.href = authorUsername ? getCreatorPageUrl(authorUsername) : '#';
            creatorEl.title = `Click to see all characters by ${author}`;
            creatorEl.onclick = (e) => {
                e.preventDefault();
                if (authorUsername) filterByCreator(authorUsername, author);
            };
        }
        const openBtn = document.getElementById('flaxOpenInBrowserBtn');
        if (openBtn) openBtn.href = hit.id ? getCharacterPageUrl(hit.id) : '#';

        const tagline = stripHtml(applyNsfwFilter(hit.tagline || '', nsfwMode));
        const taglineSection = document.getElementById('flaxCharTaglineSection');
        if (taglineSection) {
            taglineSection.style.display = tagline ? 'block' : 'none';
            const t = document.getElementById('flaxCharTagline');
            if (t) t.textContent = tagline;
        }

        setStat('flaxCharLikes', formatNumber(hit.nLikes || 0));
        setStat('flaxCharDownloads', formatNumber(hit.nDownloads || 0));
        setStat('flaxCharMessages', formatNumber(hit.nMessages || 0));
        setStat('flaxCharDate', formatDate(hit.publishedAt || hit.createdAt) || 'Unknown');
        setStat('flaxCharTokens', '…', true);
        setStat('flaxCharGreetingsCount', '0', false);
        setStat('flaxCharLorebookCount', '0', false);
        setStat('flaxCharRegexCount', '0', false);

        const ratingEl = document.getElementById('flaxCharRating');
        if (ratingEl) {
            ratingEl.style.display = hit.isNSFW ? 'flex' : 'none';
            const label = document.getElementById('flaxCharRatingLabel');
            if (label) {
                label.textContent = hit.isNSFW === NSFW_LEVEL.MIXED
                    ? `SFW/NSFW card - showing ${nsfwMode ? 'NSFW' : 'SFW'} version`
                    : 'NSFW';
            }
        }

        const tagsEl = document.getElementById('flaxCharTags');
        if (tagsEl) {
            tagsEl.innerHTML = hitTags(hit).map(t => `<span class="browse-tag">${escapeHtml(t)}</span>`).join('');
            requestAnimationFrame(() => applyTagsClamp(tagsEl));
        }

        // Definitions arrive with the detail fetch; show skeletons until then.
        setSection('flaxCharCreatorNotesSection', 'flaxCharCreatorNotes', null, null, 3);
        setSection('flaxCharDescriptionSection', 'flaxCharDescription', null, null, 3);
        setSection('flaxCharScenarioSection', 'flaxCharScenario', null, null, 2);
        setSection('flaxCharFirstMsgSection', 'flaxCharFirstMsg', null, null, 4);
        setSection('flaxCharExamplesSection', 'flaxCharExamples', null, null, 0);
        const altSection = document.getElementById('flaxCharAltGreetingsSection');
        if (altSection) altSection.style.display = 'none';
        CoreAPI.setBrowseAltGreetings([]);
        const scriptNote = document.getElementById('flaxCharScriptNote');
        if (scriptNote) scriptNote.style.display = 'none';

        updateImportButton(hit);
    } catch (err) {
        console.error('[FlaxBrowse] Error populating preview modal:', err);
    }

    modal.classList.remove('hidden');
    const body = modal.querySelector('.browse-char-body');
    if (body) body.scrollTop = 0;

    const token = ++flaxDetailFetchToken;
    if (hit._detail) {
        populateDetails(hit, hit._detail, token);
    } else {
        fetchCharacterDetail(hit.id, apiRequest)
            .then(detail => populateDetails(hit, detail, token))
            .catch(err => {
                debugLog('[FlaxBrowse] Detail fetch error:', err);
                if (token !== flaxDetailFetchToken) return;
                const descEl = document.getElementById('flaxCharDescription');
                if (descEl) descEl.innerHTML = `<em style="color: var(--text-secondary, #888)">Could not load character definition: ${escapeHtml(err.message)}</em>`;
                ['flaxCharCreatorNotesSection', 'flaxCharScenarioSection', 'flaxCharFirstMsgSection'].forEach(id => {
                    const s = document.getElementById(id);
                    if (s) s.style.display = 'none';
                });
            });
    }
}

function populateDetails(hit, detail, token) {
    if (token !== flaxDetailFetchToken) return;
    const c = detail.character;
    if (flaxSelectedChar?.id === hit.id) flaxSelectedChar._detail = detail;

    const name = c.name || hit.name || 'Unknown';
    const nsfwMode = previewNsfwMode(c);
    const f = (t) => applyNsfwFilter(t || '', nsfwMode);
    const rich = renderRich(name);

    setStat('flaxCharTokens', formatNumber(c.tokenCount || 0));
    const greetings = getFlaxAltGreetings(c, nsfwMode);
    setStat('flaxCharGreetingsCount', String(greetings.length + 1), greetings.length > 0);
    const books = filterLorebooksForMode(c.characterBooks || [], nsfwMode);
    const entryCount = books.reduce((n, b) => n + (b.entries?.length || 0), 0);
    setStat('flaxCharLorebookCount', `${entryCount} entr${entryCount === 1 ? 'y' : 'ies'}`, books.length > 0);
    const regexCount = (detail.regexes || []).length;
    setStat('flaxCharRegexCount', String(regexCount), regexCount > 0);
    const scriptNote = document.getElementById('flaxCharScriptNote');
    if (scriptNote) scriptNote.style.display = c.advancedScript ? '' : 'none';

    requestAnimationFrame(() => {
        if (token !== flaxDetailFetchToken) return;
        const notes = f(c.creatorNotes);
        const notesEl = document.getElementById('flaxCharCreatorNotes');
        const notesSection = document.getElementById('flaxCharCreatorNotesSection');
        if (notes.trim() && notesEl) {
            if (notesSection) notesSection.style.display = 'block';
            deferCall(notesEl, () => renderCreatorNotesSecure(notes, name, notesEl));
        } else if (notesSection) {
            notesSection.style.display = 'none';
            if (notesEl) { cleanupCreatorNotesContainer(notesEl); notesEl.innerHTML = ''; }
        }
        setSection('flaxCharDescriptionSection', 'flaxCharDescription', f(c.description),
            (el, text) => deferCall(el, () => renderCardHtmlSecure(text, name, el)));
        setSection('flaxCharScenarioSection', 'flaxCharScenario', f(c.scenario), rich);
        setSection('flaxCharFirstMsgSection', 'flaxCharFirstMsg', f(c.firstMes), rich);
        setSection('flaxCharExamplesSection', 'flaxCharExamples', f(c.mesExample), rich);
    });

    renderAltGreetings(greetings, name);
}

function renderAltGreetings(greetings, name) {
    const section = document.getElementById('flaxCharAltGreetingsSection');
    const listEl = document.getElementById('flaxCharAltGreetings');
    const countEl = document.getElementById('flaxCharAltGreetingsCount');
    if (!section) return;
    if (!greetings.length) {
        section.style.display = 'none';
        CoreAPI.setBrowseAltGreetings([]);
        return;
    }
    section.style.display = 'block';
    if (countEl) countEl.textContent = `(${greetings.length})`;
    CoreAPI.setBrowseAltGreetings(greetings.map(g => g.text));
    if (!listEl) return;
    const preview = (text) => {
        const cleaned = (text || '').replace(/\s+/g, ' ').trim();
        if (!cleaned) return 'No content';
        return cleaned.length > 90 ? `${cleaned.slice(0, 87)}...` : cleaned;
    };
    listEl.innerHTML = greetings.map((g, idx) => `
        <details class="browse-alt-greeting" data-greeting-idx="${idx}">
            <summary>
                <span class="browse-alt-greeting-index">#${idx + 1}</span>
                <span class="browse-alt-greeting-preview">${escapeHtml(g.title || preview(g.text))}</span>
                <span class="browse-alt-greeting-chevron"><i class="fa-solid fa-chevron-down"></i></span>
            </summary>
            <div class="browse-alt-greeting-body"></div>
        </details>`).join('');
    listEl.querySelectorAll('details.browse-alt-greeting').forEach(details => {
        details.addEventListener('toggle', () => {
            if (!details.open) return;
            const body = details.querySelector('.browse-alt-greeting-body');
            if (body && !body.dataset.rendered) {
                const g = greetings[parseInt(details.dataset.greetingIdx, 10)];
                if (g) deferRender(body, () => safePurify(formatRichText(g.text, name, true), BROWSE_PURIFY_CONFIG));
                body.dataset.rendered = '1';
            }
        }, { once: true });
    });
}

function cleanupFlaxCharModal() {
    BrowseView.closeAvatarViewer();
    CoreAPI.setBrowseAltGreetings(null);
    for (const id of ['flaxCharDescription', 'flaxCharScenario', 'flaxCharFirstMsg', 'flaxCharExamples', 'flaxCharAltGreetings', 'flaxCharTags']) {
        const el = document.getElementById(id);
        if (el) el.innerHTML = '';
    }
    const notesEl = document.getElementById('flaxCharCreatorNotes');
    if (notesEl) cleanupCreatorNotesContainer(notesEl);
}

function closePreviewModal() {
    flaxDetailFetchToken++;
    cleanupFlaxCharModal();
    document.getElementById('flaxCharModal')?.classList.add('hidden');
    flaxSelectedChar = null;
}

// ========================================
// IMPORT
// ========================================

async function importCharacter(hit) {
    if (!hit?.id) return;
    const importBtn = document.getElementById('flaxImportBtn');
    if (importBtn) {
        importBtn.disabled = true;
        importBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Checking...';
    }
    let inheritedGalleryId = null;

    try {
        const provider = CoreAPI.getProvider('flax');
        if (!provider?.importCharacter) throw new Error('Flax provider not available');

        const c = hit._detail?.character || hit;
        const nsfwMode = previewNsfwMode(c);
        const name = c.name || '';
        const creator = getFlaxCreatorName(c, hit._detail?.creatorProfile);

        const duplicateMatches = await checkCharacterForDuplicatesAsync({
            name,
            creator,
            fullPath: hit.id,
            description: applyNsfwFilter(c.description || '', nsfwMode),
            first_mes: applyNsfwFilter(c.firstMes || '', nsfwMode),
            personality: applyNsfwFilter(c.personality || '', nsfwMode),
            scenario: applyNsfwFilter(c.scenario || '', nsfwMode),
        });

        if (duplicateMatches?.length) {
            if (importBtn) importBtn.innerHTML = '<i class="fa-solid fa-exclamation-triangle"></i> Duplicate found...';
            const result = await showPreImportDuplicateWarning({
                name, creator, fullPath: hit.id, avatarUrl: hit.avatarUrl || c.avatarUrl,
            }, duplicateMatches);
            if (result.choice === 'skip') {
                showToast('Import cancelled', 'info');
                updateImportButton(hit);
                return;
            }
            if (result.choice === 'replace') {
                const toReplace = duplicateMatches[0].char;
                inheritedGalleryId = getCharacterGalleryId(toReplace);
                if (importBtn) importBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Replacing...';
                if (!(await deleteCharacter(toReplace, false))) {
                    console.warn('[FlaxBrowse] Could not delete existing character, importing anyway');
                }
            }
        }

        if (importBtn) importBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Importing...';
        const result = await provider.importCharacter(hit.id, hit, {
            inheritedGalleryId,
            wantNsfw: flaxNsfwEnabled && isFlaxSessionActive(),
        });
        if (!result.success) throw new Error(result.error || 'Import failed');

        const mediaUrls = result.embeddedMediaUrls || [];
        const galleryPageUrls = result.galleryPageUrls || [];
        await finishBrowseImport({
            view,
            summaryArgs: {
                mediaCharacters: [{
                    name: result.characterName,
                    avatar: result.fileName,
                    avatarUrl: result.avatarUrl,
                    mediaUrls,
                    galleryPageUrls,
                    galleryId: result.galleryId,
                    cardData: result.cardData,
                }],
            },
            showSummary: (mediaUrls.length > 0 || galleryPageUrls.length > 0) && getSetting('importMediaAction') !== 'none',
            closePreview: closePreviewModal,
            importBtn,
            characterName: result.characterName,
            avatarFileName: result.fileName,
            markImported: () => markCardAsImported(hit.id),
        });
    } catch (err) {
        console.error('[FlaxBrowse] Import failed:', err);
        showToast(`Import failed: ${err.message}`, 'error');
        if (importBtn) {
            importBtn.disabled = false;
            importBtn.innerHTML = '<i class="fa-solid fa-download"></i> Import';
        }
    }
}

function markCardAsImported(id) {
    const card = document.getElementById('flaxGrid')?.querySelector(`[data-flax-id="${CSS.escape(id)}"]`);
    if (!card) return;
    card.classList.add('in-library');
    card.classList.remove('possible-library');
    let badgesEl = card.querySelector('.browse-feature-badges');
    if (!badgesEl) {
        card.querySelector('.browse-card-image')?.insertAdjacentHTML('beforeend', '<div class="browse-feature-badges"></div>');
        badgesEl = card.querySelector('.browse-feature-badges');
    }
    if (badgesEl) {
        badgesEl.querySelector('.possible-library')?.remove();
        if (!badgesEl.querySelector('.in-library')) {
            badgesEl.insertAdjacentHTML('afterbegin', '<span class="browse-feature-badge in-library" title="In Your Library"><i class="fa-solid fa-check"></i></span>');
        }
    }
}

// ========================================
// TAGS DROPDOWN
// ========================================

const runTagSearch = debounce(async (q) => {
    if (!q.trim()) {
        flaxTagSearchResults = null;
        renderTagsList();
        return;
    }
    try {
        flaxTagSearchResults = await searchTags(q, apiRequest);
    } catch (e) {
        debugLog('[FlaxBrowse] Tag search failed:', e.message);
        flaxTagSearchResults = [];
    }
    renderTagsList();
}, 250);

function renderTagsList() {
    const container = document.getElementById('flaxTagsList');
    if (!container) return;

    // Active tags first, then search results (or tags seen in loaded results).
    const active = [...flaxIncludeTags, ...flaxExcludeTags].map(name => ({ name, count: null }));
    const pool = flaxTagSearchResults
        ?? [...flaxSeenTags].sort((a, b) => b[1] - a[1]).slice(0, 60).map(([name, count]) => ({ name, count }));
    const seen = new Set();
    const items = [...active, ...pool].filter(t => {
        const k = t.name.toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });

    if (!items.length) {
        container.innerHTML = `<div class="browse-tags-empty">${flaxTagSearchResults ? 'No matching tags' : 'Type to search Flax tags'}</div>`;
        return;
    }

    container.innerHTML = items.map(({ name, count }) => {
        const inc = flaxIncludeTags.has(name);
        const exc = flaxExcludeTags.has(name);
        const cls = inc ? 'state-include' : exc ? 'state-exclude' : 'state-neutral';
        const icon = inc ? '<i class="fa-solid fa-plus"></i>' : exc ? '<i class="fa-solid fa-minus"></i>' : '';
        const title = inc ? 'Included - click to exclude' : exc ? 'Excluded - click to clear' : 'Click to include';
        return `
            <div class="browse-tag-filter-item" data-tag-name="${escapeHtml(name)}">
                <button class="browse-tag-state-btn ${cls}" title="${title}">${icon}</button>
                <span class="tag-label">${escapeHtml(name)}</span>
                ${count != null ? `<span class="tag-count">${formatNumber(count)}</span>` : ''}
            </div>`;
    }).join('');
}

function cycleTag(name) {
    if (flaxIncludeTags.has(name)) {
        flaxIncludeTags.delete(name);
        flaxExcludeTags.add(name);
    } else if (flaxExcludeTags.has(name)) {
        flaxExcludeTags.delete(name);
    } else {
        flaxIncludeTags.add(name);
    }
    renderTagsList();
    updateTagsButton();
    reload();
}

function updateTagsButton() {
    const btn = document.getElementById('flaxTagsBtn');
    const label = document.getElementById('flaxTagsBtnLabel');
    if (!btn) return;
    const count = flaxIncludeTags.size + flaxExcludeTags.size;
    btn.classList.toggle('has-filters', count > 0);
    if (label) label.innerHTML = count > 0 ? `Tags <span class="tag-count">(${count})</span>` : 'Tags';
}

function updateFiltersButton() {
    const btn = document.getElementById('flaxFiltersBtn');
    if (!btn) return;
    const count = [flaxFilterHideOwned, flaxFilterHidePossible].filter(Boolean).length;
    btn.classList.toggle('has-filters', count > 0);
    const span = btn.querySelector('span');
    if (span) span.textContent = count > 0 ? `Filters (${count})` : 'Filters';
}

// ========================================
// EVENT WIRING
// ========================================

let delegatesInitialized = false;
let modalEventsAttached = false;

function initFlaxView() {
    if (delegatesInitialized) return;
    delegatesInitialized = true;

    const sortEl = document.getElementById('flaxSortSelect');
    if (sortEl) CoreAPI.initCustomSelect?.(sortEl);

    document.getElementById('flaxGrid')?.addEventListener('click', (e) => {
        const authorLink = e.target.closest('.browse-card-creator-link');
        if (authorLink) {
            e.stopPropagation();
            if (authorLink.dataset.author) filterByCreator(authorLink.dataset.author, authorLink.dataset.authorName || authorLink.dataset.author);
            return;
        }
        const card = e.target.closest('.browse-card');
        const id = card?.dataset.flaxId;
        const hit = id && flaxCharacters.find(c => c.id === id);
        if (hit) openPreviewModal(hit);
    });

    on('flaxSearchInput', 'keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            doSearch();
        }
    });
    on('flaxSearchInput', 'input', (e) => {
        document.getElementById('flaxClearSearchBtn')?.classList.toggle('hidden', !e.target.value.trim());
    });
    on('flaxSearchBtn', 'click', () => doSearch());
    on('flaxClearSearchBtn', 'click', () => {
        const input = document.getElementById('flaxSearchInput');
        if (input) input.value = '';
        document.getElementById('flaxClearSearchBtn')?.classList.add('hidden');
        flaxCurrentSearch = '';
        clearCreatorFilter(false);
        reload();
    });
    on('flaxClearAuthorBtn', 'click', () => clearCreatorFilter(true));
    on('flaxFollowCreatorBtn', 'click', () => toggleFollowCreator());
    document.querySelectorAll('.flax-view-btn').forEach(btn => {
        btn.addEventListener('click', () => switchViewMode(btn.dataset.flaxView));
    });
    on('flaxFeedRefreshBtn', 'click', () => reload());
    updateViewModeUI();
    on('flaxLoadMoreBtn', 'click', () => {
        flaxCurrentPage++;
        loadCharacters(true);
    });

    on('flaxNsfwToggle', 'click', async () => {
        if (!isFlaxSessionActive()) {
            if (!(await CoreAPI.ensureFeatureClHelper('flax', 'login'))) return;
            showToast('Log in to Flax to see NSFW characters.', 'warning');
            openFlaxLoginModal();
            return;
        }
        flaxNsfwEnabled = !flaxNsfwEnabled;
        setSetting('flaxNsfw', flaxNsfwEnabled);
        updateNsfwToggle();
        if (flaxNsfwEnabled) {
            // The toggle only asks Flax for NSFW; the account decides. Say so when it wont.
            if (!getFlaxNsfwStatus()) await flaxValidateSession(apiRequest);
            const reason = flaxNsfwBlockReason();
            if (reason) showToast(reason, 'warning', 9000);
        }
        reload();
    });
    updateNsfwToggle();

    on('flaxAccountBtn', 'click', () => openFlaxLoginModal());
    updateAccountButton();

    on('flaxSortSelect', 'change', () => {
        const el = document.getElementById('flaxSortSelect');
        if (el) flaxSortMode = el.value;
        if (flaxCreator) showToast('Sorting does not apply to a creator\'s list', 'info');
        reload();
    });
    on('flaxRefreshBtn', 'click', () => reload());
    const feedSortEl = document.getElementById('flaxFeedSortSelect');
    if (feedSortEl) {
        feedSortEl.value = flaxFeedSort;
        CoreAPI.initCustomSelect?.(feedSortEl);
        feedSortEl.addEventListener('change', () => {
            flaxFeedSort = feedSortEl.value;
            reload();
        });
    }

    // Tags dropdown
    const tagsDropdown = document.getElementById('flaxTagsDropdown');
    const filtersDropdown = document.getElementById('flaxFiltersDropdown');
    on('flaxTagsBtn', 'click', (e) => {
        e.stopPropagation();
        CoreAPI.closeAllTopbarDropdowns();
        filtersDropdown?.classList.add('hidden');
        tagsDropdown?.classList.toggle('hidden');
        renderTagsList();
    });
    tagsDropdown?.addEventListener('click', (e) => e.stopPropagation());
    document.getElementById('flaxTagsList')?.addEventListener('click', (e) => {
        const item = e.target.closest('.browse-tag-filter-item');
        if (item?.dataset.tagName) cycleTag(item.dataset.tagName);
    });
    const tagSearchInput = document.getElementById('flaxTagsSearchInput');
    tagSearchInput?.addEventListener('input', () => runTagSearch(tagSearchInput.value));
    on('flaxTagsClearBtn', 'click', () => {
        flaxIncludeTags.clear();
        flaxExcludeTags.clear();
        renderTagsList();
        updateTagsButton();
        reload();
    });

    // Filters dropdown
    on('flaxFiltersBtn', 'click', (e) => {
        e.stopPropagation();
        CoreAPI.closeAllTopbarDropdowns();
        tagsDropdown?.classList.add('hidden');
        filtersDropdown?.classList.toggle('hidden');
    });
    filtersDropdown?.addEventListener('click', (e) => e.stopPropagation());
    on('flaxFilterHideOwned', 'change', (e) => {
        flaxFilterHideOwned = e.target.checked;
        updateFiltersButton();
        reload();
    });
    on('flaxFilterHidePossible', 'change', (e) => {
        flaxFilterHidePossible = e.target.checked;
        updateFiltersButton();
        reload();
    });

    flaxBrowseView._registerDropdownDismiss([
        { dropdownId: 'flaxTagsDropdown', buttonId: 'flaxTagsBtn' },
        { dropdownId: 'flaxFiltersDropdown', buttonId: 'flaxFiltersBtn' },
    ]);

    if (!modalEventsAttached) {
        modalEventsAttached = true;
        const overlay = document.getElementById('flaxCharModal');
        BrowseView.wireTitleScroll(document.getElementById('flaxCharName'), overlay, overlay?.querySelector('.browse-char-modal'));
        on('flaxCharClose', 'click', () => closePreviewModal());
        const avatar = document.getElementById('flaxCharAvatar');
        avatar?.addEventListener('click', (e) => {
            if (isMobileMode()) return;
            e.stopPropagation();
            if (!avatar.src || avatar.src.endsWith('/img/ai4.png')) return;
            BrowseView.openAvatarViewer(avatar.src, avatar.src);
        });
        on('flaxImportBtn', 'click', () => {
            if (flaxSelectedChar) importCharacter(flaxSelectedChar);
        });
        overlay?.addEventListener('click', (e) => {
            if (e.target === overlay) closePreviewModal();
        });

        // Login modal
        on('flaxLoginClose', 'click', () => closeFlaxLoginModal());
        on('flaxLoginBtn', 'click', () => loginWithPassword());
        on('flaxPasswordInput', 'keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                loginWithPassword();
            }
        });
        on('flaxSaveCookieBtn', 'click', () => saveCookieAndConnect());
        on('flaxLogoutBtn', 'click', () => logoutAction());
        const loginOverlay = document.getElementById('flaxLoginModal');
        loginOverlay?.addEventListener('click', (e) => {
            if (e.target === loginOverlay) closeFlaxLoginModal();
        });

        window.registerOverlay?.({ id: 'flaxCharModal', tier: 7, close: () => closePreviewModal() });
        window.registerOverlay?.({ id: 'flaxLoginModal', tier: 6, close: () => closeFlaxLoginModal() });
        window.registerOverlay?.({ id: 'flaxAuthorBanner', tier: 9, close: () => clearCreatorFilter(true) });
    }
}

// ========================================
// FOLLOWING
// ========================================

function renderFeedEmpty(reason) {
    const grid = document.getElementById('flaxGrid');
    if (!grid) return;
    if (reason === 'login') {
        grid.innerHTML = `
            <div class="chub-timeline-empty">
                <i class="fa-solid fa-key"></i>
                <h3>Login Required</h3>
                <p>Log in to your Flax account to see new characters from creators you follow.</p>
                <button class="action-btn primary" id="flaxFeedLoginBtn">
                    <i class="fa-solid fa-sign-in-alt"></i> Log In
                </button>
            </div>`;
        document.getElementById('flaxFeedLoginBtn')?.addEventListener('click', () => openFlaxLoginModal());
    } else if (reason === 'filtered') {
        grid.innerHTML = `
            <div class="chub-timeline-empty">
                <i class="fa-solid fa-filter"></i>
                <h3>No Matching Characters</h3>
                <p>No characters from creators you follow match your current filters.</p>
            </div>`;
    } else {
        grid.innerHTML = `
            <div class="chub-timeline-empty">
                <i class="fa-solid fa-inbox"></i>
                <h3>No Characters Yet</h3>
                <p>Follow creators to see their new characters here: open a creator from any card and click Follow, or use Manage to follow by name.</p>
            </div>`;
    }
}

function updateViewModeUI() {
    document.querySelectorAll('.flax-view-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.flaxView === flaxViewMode);
    });
    const following = flaxViewMode === 'following';
    document.getElementById('flaxFollowingHeader')?.classList.toggle('hidden', !following || !!flaxCreator);
    // The feed has its own sorts; a creator's list has none.
    const feedSorts = following && !flaxCreator;
    const browseSort = document.getElementById('flaxSortSelect')?.closest('.browse-sort-container');
    const feedSort = document.getElementById('flaxFeedSortContainer');
    browseSort?.classList.toggle('hidden', feedSorts);
    feedSort?.classList.toggle('hidden', !feedSorts);
    if (!following || flaxCreator) view?.closeFollowingManager?.();
}

function switchViewMode(mode) {
    if (mode !== 'browse' && mode !== 'following') return;
    if (mode === flaxViewMode && !flaxCreator) return;
    flaxViewMode = mode;
    clearCreatorFilter(false);
    if (mode === 'following') {
        flaxCurrentSearch = '';
        const input = document.getElementById('flaxSearchInput');
        if (input) input.value = '';
        document.getElementById('flaxClearSearchBtn')?.classList.add('hidden');
    }
    updateViewModeUI();
    reload();
}

/** Strip a Flax profile URL or @handle down to a username. */
function parseCreatorQuery(query) {
    let q = String(query || '').trim();
    const m = q.match(/flax\.chat\/(?:user|profile)\/([^/?#]+)/i);
    if (m) q = decodeURIComponent(m[1]);
    return q.replace(/^@/, '').trim();
}

function setCreatorFollowState(isFollowing, isOwn = false) {
    flaxCreatorIsFollowing = !!isFollowing;
    const btn = document.getElementById('flaxFollowCreatorBtn');
    if (!btn) return;
    if (!isFlaxSessionActive() || isOwn || !flaxCreator) {
        btn.style.display = 'none';
        return;
    }
    btn.style.display = '';
    btn.disabled = false;
    btn.classList.toggle('following', flaxCreatorIsFollowing);
    btn.innerHTML = `<i class="fa-solid fa-heart"></i> <span>${flaxCreatorIsFollowing ? 'Following' : 'Follow'}</span>`;
    btn.title = flaxCreatorIsFollowing ? 'Unfollow on Flax' : 'Follow on Flax';
}

async function toggleFollowCreator() {
    if (!flaxCreator) return;
    if (!isFlaxSessionActive()) {
        showToast('Log in to Flax to follow creators', 'warning');
        openFlaxLoginModal();
        return;
    }
    const { username, displayName } = flaxCreator;
    const btn = document.getElementById('flaxFollowCreatorBtn');
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
    }
    const follow = !flaxCreatorIsFollowing;
    const r = await flaxSetFollowing(username, follow, apiRequest);
    if (r.ok) {
        showToast(follow ? `Now following ${displayName}` : `Unfollowed ${displayName}`, follow ? 'success' : 'info');
        setCreatorFollowState(follow);
    } else {
        showToast(`Could not ${follow ? 'follow' : 'unfollow'} ${displayName}: ${r.error}`, 'error');
        setCreatorFollowState(flaxCreatorIsFollowing);
    }
}

function doSearch() {
    const val = (document.getElementById('flaxSearchInput')?.value || '').trim();
    clearCreatorFilter(false);
    if (val && flaxViewMode === 'following') {
        flaxViewMode = 'browse';
        updateViewModeUI();
    }
    flaxCurrentSearch = val;
    document.getElementById('flaxClearSearchBtn')?.classList.toggle('hidden', !val);
    reload();
}

/**
 * Switch to a creator's character list (exact, from their profile, not a keyword search).
 * @param {string} username
 * @param {string} [displayName]
 */
function filterByCreator(username, displayName) {
    if (!username) return;
    flaxCreator = { username, displayName: displayName || username };
    flaxCurrentSearch = '';
    const input = document.getElementById('flaxSearchInput');
    if (input) input.value = '';
    document.getElementById('flaxClearSearchBtn')?.classList.add('hidden');

    const banner = document.getElementById('flaxAuthorBanner');
    const bannerName = document.getElementById('flaxAuthorBannerName');
    const bannerLink = document.getElementById('flaxAuthorBannerLink');
    if (banner && bannerName) {
        bannerName.textContent = flaxCreator.displayName;
        if (bannerLink) bannerLink.href = getCreatorPageUrl(username);
        banner.classList.remove('hidden');
        window.pushOverlayGuard?.();
        view._cdRef = { username, name: flaxCreator.displayName };
    }
    const followBtn = document.getElementById('flaxFollowCreatorBtn');
    if (followBtn) {
        followBtn.style.display = isFlaxSessionActive() ? '' : 'none';
        followBtn.disabled = true;
        followBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
    }
    updateViewModeUI();
    closePreviewModal();
    reload();
}

function clearCreatorFilter(doReload = true) {
    const wasActive = !!flaxCreator;
    flaxCreator = null;
    flaxCreatorIsFollowing = false;
    if (view) view._cdRef = null;
    document.getElementById('flaxAuthorBanner')?.classList.add('hidden');
    updateViewModeUI();
    if (doReload && wasActive) reload();
}

function updateNsfwToggle() {
    const btn = document.getElementById('flaxNsfwToggle');
    if (!btn) return;
    const sessionActive = isFlaxSessionActive();
    if (flaxNsfwEnabled && sessionActive) {
        btn.classList.add('active');
        btn.innerHTML = '<i class="fa-solid fa-fire"></i> <span>NSFW On</span>';
        btn.title = flaxNsfwBlockReason()
            || 'NSFW characters shown; mixed SFW/NSFW cards import their NSFW version. Click for SFW only.';
    } else {
        btn.classList.remove('active');
        btn.innerHTML = '<i class="fa-solid fa-shield-halved"></i> <span>SFW Only</span>';
        btn.title = sessionActive
            ? 'Showing SFW only; mixed cards import their SFW version. Click to include NSFW.'
            : 'Showing SFW only. Log in to Flax to include NSFW.';
    }
    btn.style.opacity = sessionActive ? '' : '0.5';
}

function updateAccountButton() {
    const btn = document.getElementById('flaxAccountBtn');
    if (!btn) return;
    const active = isFlaxSessionActive();
    btn.classList.toggle('active', active);
    const who = flaxAccount?.username || flaxAccount?.name;
    btn.title = active ? `Logged in to Flax${who ? ` as ${who}` : ''}` : 'Log in to Flax';
    btn.innerHTML = active ? '<i class="fa-solid fa-user-check"></i>' : '<i class="fa-solid fa-key"></i>';
}

// ========================================
// AUTH
// ========================================

async function openFlaxLoginModal() {
    resetFlaxPluginProbe();
    flaxPluginAvailable = await checkFlaxPluginAvailable(apiRequest);
    if (flaxPluginAvailable) await fetchFlaxSessionInfo(apiRequest);
    const emailInput = document.getElementById('flaxEmailInput');
    if (emailInput && !emailInput.value) emailInput.value = getSetting('flaxEmail') || '';
    updateLoginUI();
    document.getElementById('flaxLoginModal')?.classList.remove('hidden');
}

function closeFlaxLoginModal() {
    document.getElementById('flaxLoginModal')?.classList.add('hidden');
    const pw = document.getElementById('flaxPasswordInput');
    if (pw) pw.value = '';
}

function updateLoginUI() {
    const active = isFlaxSessionActive();
    const show = (id, visible) => {
        const el = document.getElementById(id);
        if (el) el.style.display = visible ? '' : 'none';
    };
    show('flaxPluginStatusOk', flaxPluginAvailable);
    show('flaxPluginStatusMissing', !flaxPluginAvailable);
    document.getElementById('flaxLoginForm')?.classList.toggle('ct-login-disabled', !flaxPluginAvailable);

    const status = document.getElementById('flaxSessionStatus');
    if (status) {
        if (active) {
            const who = flaxAccount?.username || flaxAccount?.name;
            status.innerHTML = `<i class="fa-solid fa-check-circle" style="color: var(--cl-success-bright);"></i> <strong>Logged in${who ? ` as ${escapeHtml(who)}` : ''}</strong>`;
            status.style.display = '';
        } else {
            status.style.display = 'none';
        }
    }
    show('flaxCredentialFields', !active);
    show('flaxLogoutBtn', active);

    for (const id of ['flaxLoginBtn', 'flaxSaveCookieBtn']) {
        const b = document.getElementById(id);
        if (b) b.disabled = !flaxPluginAvailable || flaxLoginInProgress;
    }
    const loginBtn = document.getElementById('flaxLoginBtn');
    if (loginBtn) {
        loginBtn.innerHTML = flaxLoginInProgress
            ? '<i class="fa-solid fa-spinner fa-spin"></i> Logging in...'
            : '<i class="fa-solid fa-right-to-bracket"></i> Log In';
    }
}

async function afterLogin(result) {
    flaxAccount = result.user || null;
    if (result.cookie) setSetting('flaxCookie', result.cookie);
    flaxNsfwEnabled = getSetting('flaxNsfw') === true;
    const reason = flaxNsfwBlockReason(result.nsfw || getFlaxNsfwStatus());
    if (reason) {
        showToast(`Logged in to Flax. ${reason}`, 'warning', 9000);
    } else {
        showToast(`Logged in to Flax${flaxAccount?.username ? ` as ${flaxAccount.username}` : ''}`, 'success');
    }
    updateNsfwToggle();
    updateAccountButton();
    closeFlaxLoginModal();
    reload();
}

async function loginWithPassword() {
    if (flaxLoginInProgress) return;
    const email = (document.getElementById('flaxEmailInput')?.value || '').trim();
    const password = document.getElementById('flaxPasswordInput')?.value || '';
    if (!email || !password) {
        showToast('Enter your Flax email and password', 'warning');
        return;
    }
    flaxLoginInProgress = true;
    updateLoginUI();
    try {
        const result = await flaxLogin(apiRequest, email, password);
        if (!result.ok) {
            showToast(result.code === 'INVALID_EMAIL_OR_PASSWORD' ? 'Invalid email or password' : (result.error || 'Login failed'), 'error');
            return;
        }
        setSetting('flaxEmail', email);
        await afterLogin(result);
    } catch (err) {
        showToast(`Login error: ${err.message}`, 'error');
    } finally {
        flaxLoginInProgress = false;
        updateLoginUI();
    }
}

async function saveCookieAndConnect() {
    if (flaxLoginInProgress) return;
    const cookie = (document.getElementById('flaxCookieInput')?.value || '').trim();
    if (!cookie) {
        showToast('Paste your Flax session cookie first', 'warning');
        return;
    }
    flaxLoginInProgress = true;
    updateLoginUI();
    try {
        const set = await flaxSetCookie(apiRequest, cookie);
        if (!set.ok) {
            showToast(set.error || 'Could not store the cookie', 'error');
            return;
        }
        const v = await flaxValidateSession(apiRequest);
        if (!v.valid) {
            showToast(`Cookie rejected: ${v.reason || 'unknown'}`, 'error');
            await flaxLogout(apiRequest);
            return;
        }
        const cookieInput = document.getElementById('flaxCookieInput');
        if (cookieInput) cookieInput.value = '';
        await afterLogin({ ...v, cookie: v.cookie || cookie });
    } catch (err) {
        showToast(`Connection error: ${err.message}`, 'error');
    } finally {
        flaxLoginInProgress = false;
        updateLoginUI();
    }
}

async function logoutAction() {
    await flaxLogout(apiRequest);
    flaxAccount = null;
    flaxNsfwEnabled = false;
    setSetting('flaxNsfw', false);
    setSetting('flaxCookie', null);
    updateNsfwToggle();
    updateAccountButton();
    updateLoginUI();
    showToast('Logged out of Flax', 'info');
    closeFlaxLoginModal();
    reload();
}

/** Restore/validate the session before the first load so NSFW results come back in one pass. */
async function tryCheckSession() {
    if (!(await checkFlaxPluginAvailable(apiRequest))) return;
    let info = await fetchFlaxSessionInfo(apiRequest);
    const saved = getSetting('flaxCookie');
    if (!info.active && saved) {
        const set = await flaxSetCookie(apiRequest, saved);
        if (!set.ok) return;
        info = { active: true };
    }
    if (!info.active) return;
    const v = await flaxValidateSession(apiRequest);
    if (v.valid) {
        flaxAccount = v.user || null;
        if (v.cookie && v.cookie !== saved) setSetting('flaxCookie', v.cookie);
        flaxNsfwEnabled = getSetting('flaxNsfw') === true;
    } else if (v.definitive) {
        await flaxLogout(apiRequest);
        setSetting('flaxCookie', null);
        flaxNsfwEnabled = false;
        showToast('Your Flax session has expired. Log in again to see NSFW characters.', 'warning', 5000);
    } else {
        debugLog('[FlaxAuth] Session check transient failure, keeping cookie:', v.reason);
    }
    updateNsfwToggle();
    updateAccountButton();
}

// ========================================
// BROWSE VIEW CLASS
// ========================================

class FlaxBrowseView extends BrowseView {
    constructor(provider) {
        super(provider);
        view = this;
    }

    _extractProviderIds(char, idSet) {
        const id = char.data?.extensions?.flax?.id;
        if (id) idSet.add(id);
    }

    get previewModalId() { return 'flaxCharModal'; }

    getSettingsConfig() {
        return {
            browseSortOptions: FLAX_SORT_OPTIONS.map(o => ({ value: o.value, label: o.label })),
            followingSortOptions: FLAX_FEED_SORT_OPTIONS.map(o => ({ value: o.value, label: o.label })),
            viewModes: [
                { value: 'browse', label: 'Browse' },
                { value: 'following', label: 'Following' },
            ],
        };
    }

    closePreview() {
        closePreviewModal();
    }

    get mobileFilterIds() {
        return {
            sort: 'flaxSortSelect',
            timelineSort: 'flaxFeedSortSelect',
            tags: 'flaxTagsBtn',
            filters: 'flaxFiltersBtn',
            nsfw: 'flaxNsfwToggle',
            refresh: 'flaxRefreshBtn',
            modeBrowseSelector: '.flax-view-btn[data-flax-view="browse"]',
            modeFollowSelector: '.flax-view-btn[data-flax-view="following"]',
            modeBtnClass: 'flax-view-btn',
        };
    }

    get hasModeToggle() { return true; }

    // ── Following Manager ───────────────────────────────────

    get supportsFollowingManager() { return true; }

    async getFollowedCreators() {
        if (!isFlaxSessionActive()) return [];
        try {
            const list = await fetchFlaxFollowing(apiRequest);
            return list.filter(f => f?.username).map(f => ({
                id: f.username,
                name: f.displayName || f.username,
                username: f.username,
                avatar: f.avatarUrl || '',
                followedAt: Date.parse(f.followedAt) || 0,
            }));
        } catch (e) {
            showToast(`Could not load followed creators: ${e.message}`, 'error');
            return [];
        }
    }

    async followCreator(query) {
        if (!isFlaxSessionActive()) {
            showToast('Log in to Flax to follow creators', 'warning');
            return null;
        }
        const username = parseCreatorQuery(query);
        if (!username) return null;
        if (this._mgrCreators?.some(c => c.id.toLowerCase() === username.toLowerCase())) {
            showToast(`Already following ${username}`, 'info');
            return null;
        }
        const r = await flaxSetFollowing(username, true, apiRequest);
        if (!r.ok) {
            showToast(`Could not follow ${username}: ${r.error}`, 'error');
            return null;
        }
        showToast(`Now following ${username}`, 'success');
        this._feedStale = true;
        return { id: username, name: username };
    }

    async unfollowCreator(id) {
        const r = await flaxSetFollowing(id, false, apiRequest);
        if (!r.ok) {
            showToast(`Could not unfollow ${id}: ${r.error}`, 'error');
            return false;
        }
        showToast(`Unfollowed ${id}`, 'info');
        this._feedStale = true;
        return true;
    }

    closeFollowingManager() {
        super.closeFollowingManager?.();
        if (this._feedStale && isFeedView()) {
            this._feedStale = false;
            reload();
        }
    }

    browseCreatorFromManager(creator) {
        this.closeFollowingManager();
        filterByCreator(creator.username || creator.id, creator.name);
    }

    getFollowingManagerSortOptions() {
        return [
            { value: 'recent', label: 'Recently Followed' },
            { value: 'name_asc', label: 'Name A-Z' },
            { value: 'name_desc', label: 'Name Z-A' },
        ];
    }

    /** Called by the settings panel after login/logout there. */
    onAuthChanged() {
        flaxNsfwEnabled = getSetting('flaxNsfw') === true && isFlaxSessionActive();
        if (!isFlaxSessionActive()) flaxAccount = null;
        updateNsfwToggle();
        updateAccountButton();
        if (flaxCreator) setCreatorFollowState(flaxCreatorIsFollowing);
        if (delegatesInitialized) reload();
    }

    renderFilterBar() {
        const sortOptions = FLAX_SORT_OPTIONS.map(o =>
            `<option value="${o.value}"${o.value === 'trending7d' ? ' selected' : ''}>${o.icon} ${o.label}</option>`).join('');
        return `
            <div class="chub-view-toggle">
                <button class="flax-view-btn active" data-flax-view="browse" title="Browse all characters">
                    <i class="fa-solid fa-compass"></i> <span>Browse</span>
                </button>
                <button class="flax-view-btn" data-flax-view="following" title="New from creators you follow (requires login)">
                    <i class="fa-solid fa-users"></i> <span>Following</span>
                </button>
            </div>

            <div class="browse-sort-container">
                <select id="flaxSortSelect" class="glass-select" title="Sort order">
                    ${sortOptions}
                    <option value="relevance">🎯 Relevance (search)</option>
                </select>
            </div>

            <div class="browse-sort-container hidden" id="flaxFeedSortContainer">
                <select id="flaxFeedSortSelect" class="glass-select" title="Sort timeline">
                    ${FLAX_FEED_SORT_OPTIONS.map(o => `<option value="${o.value}">${o.icon} ${o.label}</option>`).join('')}
                </select>
            </div>

            <div class="browse-tags-dropdown-container" style="position: relative;">
                <button id="flaxTagsBtn" class="glass-btn" title="Tag filters">
                    <i class="fa-solid fa-tags"></i> <span id="flaxTagsBtnLabel">Tags</span>
                </button>
                <div id="flaxTagsDropdown" class="dropdown-menu browse-tags-dropdown hidden">
                    <div class="browse-tags-search-row">
                        <input type="search" id="flaxTagsSearchInput" placeholder="Search Flax tags..." autocomplete="one-time-code">
                        <button id="flaxTagsClearBtn" class="glass-btn icon-only" title="Clear all tag filters">
                            <i class="fa-solid fa-rotate-left"></i>
                        </button>
                    </div>
                    <div class="browse-tags-list" id="flaxTagsList"></div>
                    <div class="flax-tags-hint">Included tags are matched by Flax; excluded tags are filtered from the loaded results.</div>
                </div>
            </div>

            <div class="browse-more-filters" style="position: relative;">
                <button id="flaxFiltersBtn" class="glass-btn" title="Library filters">
                    <i class="fa-solid fa-sliders"></i> <span>Filters</span>
                </button>
                <div id="flaxFiltersDropdown" class="dropdown-menu browse-features-dropdown hidden" style="width: 240px;">
                    <div class="dropdown-section-title">Library:</div>
                    <label class="filter-checkbox"><input type="checkbox" id="flaxFilterHideOwned"> <i class="fa-solid fa-check"></i> Hide Owned Characters</label>
                    <label class="filter-checkbox"><input type="checkbox" id="flaxFilterHidePossible"> <i class="fa-solid fa-check" style="color: #f0a500;"></i> Hide Possible Matches</label>
                </div>
            </div>

            <button id="flaxNsfwToggle" class="glass-btn nsfw-toggle" title="Showing SFW only. Log in to Flax to include NSFW." style="opacity: 0.5;">
                <i class="fa-solid fa-shield-halved"></i> <span>SFW Only</span>
            </button>

            <button id="flaxAccountBtn" class="glass-btn icon-only" title="Log in to Flax">
                <i class="fa-solid fa-key"></i>
            </button>

            <button id="flaxRefreshBtn" class="glass-btn icon-only" title="Refresh">
                <i class="fa-solid fa-sync"></i>
            </button>
        `;
    }

    renderView() {
        return `
            <div id="flaxBrowseSection" class="browse-section">
                <div class="browse-search-bar">
                    <div class="browse-search-input-wrapper">
                        <i class="fa-solid fa-search"></i>
                        <input type="search" id="flaxSearchInput" placeholder="Search Flax characters..." autocomplete="one-time-code">
                        <button id="flaxClearSearchBtn" class="browse-search-clear hidden" title="Clear search">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                        <button id="flaxSearchBtn" class="browse-search-submit">
                            <i class="fa-solid fa-arrow-right"></i>
                        </button>
                    </div>
                </div>

                <div id="flaxAuthorBanner" class="browse-author-banner hidden">
                    <div class="browse-author-banner-content">
                        <i class="fa-solid fa-user"></i>
                        <span>Characters by <strong id="flaxAuthorBannerName">Creator</strong></span>
                    </div>
                    <div class="browse-author-banner-actions">
                        <button id="flaxFollowCreatorBtn" class="glass-btn browse-author-follow-btn" title="Follow on Flax" style="display:none;">
                            <i class="fa-solid fa-heart"></i> <span>Follow</span>
                        </button>
                        <a id="flaxAuthorBannerLink" class="glass-btn icon-only" href="#" target="_blank" title="Open creator page on Flax">
                            <i class="fa-solid fa-external-link"></i>
                        </a>
                        <button id="flaxClearAuthorBtn" class="glass-btn icon-only" title="Clear creator filter">
                            <i class="fa-solid fa-times"></i>
                        </button>
                    </div>
                </div>

                <div id="flaxFollowingHeader" class="hidden">
                    <div class="chub-timeline-header">
                        <div class="chub-timeline-header-left">
                            <h3><i class="fa-solid fa-clock"></i> Timeline</h3>
                            <p>New characters from creators you follow</p>
                        </div>
                        <div class="chub-timeline-header-right">
                            <button class="glass-btn icon-only" id="flaxFeedRefreshBtn" title="Refresh timeline">
                                <i class="fa-solid fa-sync"></i>
                            </button>
                            <button class="follow-mgr-toggle-btn glass-btn" id="flaxFollowMgrToggle" title="Manage followed creators">
                                <i class="fa-solid fa-users-gear"></i> Manage
                            </button>
                        </div>
                    </div>
                    ${this.renderFollowingManagerPanel()}
                </div>

                <div id="flaxGrid" class="browse-grid"></div>

                <div class="browse-load-more" id="flaxLoadMore" style="display: none;">
                    <button id="flaxLoadMoreBtn" class="glass-btn">
                        <i class="fa-solid fa-plus"></i> Load More
                    </button>
                </div>
            </div>
        `;
    }

    renderModals() {
        return this._renderLoginModal() + this._renderPreviewModal();
    }

    _renderLoginModal() {
        return `
    <div id="flaxLoginModal" class="modal-overlay hidden">
        <div class="modal-glass browse-login-modal">
            <div class="modal-header">
                <h2><i class="fa-solid fa-wheat-awn"></i> Flax Account</h2>
                <button class="close-btn" id="flaxLoginClose">&times;</button>
            </div>
            <div class="browse-login-body">
                <p class="browse-login-info">
                    <i class="fa-solid fa-check-circle" style="color: var(--cl-success-bright);"></i>
                    <strong>Browsing and importing SFW characters works without logging in.</strong>
                </p>
                <p class="browse-login-info">
                    <i class="fa-solid fa-key" style="color: var(--accent);"></i>
                    <strong>Optional:</strong> log in to see NSFW characters (your account must have NSFW enabled on flax.chat).
                </p>

                <div id="flaxSessionStatus" class="pyg-auth-status" style="display:none;"></div>

                <div class="pyg-login-section">
                    <div class="pyg-plugin-status">
                        <span id="flaxPluginStatusOk" style="display:none;">
                            <i class="fa-solid fa-plug-circle-check" style="color: var(--cl-success-bright);"></i> cl-helper plugin detected
                        </span>
                        <span id="flaxPluginStatusMissing" style="display:none;">
                            <i class="fa-solid fa-plug-circle-xmark" style="color: var(--cl-warning-bright-darker);"></i>
                            cl-helper 1.13.0+ not found; login needs it to keep the Flax session server-side.
                        </span>
                    </div>

                    <div id="flaxLoginForm" class="browse-login-form">
                        <div id="flaxCredentialFields">
                            <div class="form-group">
                                <label for="flaxEmailInput">Email</label>
                                <input type="email" id="flaxEmailInput" class="glass-input" placeholder="you@example.com" autocomplete="username">
                            </div>
                            <div class="form-group">
                                <label for="flaxPasswordInput">Password</label>
                                <input type="password" id="flaxPasswordInput" class="glass-input" placeholder="Your Flax password" autocomplete="current-password">
                            </div>
                            <p class="ct-cookie-note"><i class="fa-solid fa-lock"></i> Your password is sent to Flax once through your SillyTavern server and is not stored; the resulting session cookie is saved so you stay logged in.</p>
                            <div class="browse-login-actions" style="margin-top: 8px;">
                                <button id="flaxLoginBtn" class="action-btn primary">
                                    <i class="fa-solid fa-right-to-bracket"></i> Log In
                                </button>
                                <a href="https://flax.chat" target="_blank" class="action-btn secondary">
                                    <i class="fa-solid fa-external-link"></i> flax.chat
                                </a>
                            </div>

                            <div class="ct-cookie-instructions" style="margin-top: 14px;">
                                <details>
                                    <summary><i class="fa-solid fa-cookie-bite"></i> Signed up with Google / Discord? Use your session cookie instead</summary>
                                    <ol>
                                        <li>Log in to <a href="https://flax.chat" target="_blank">flax.chat</a> in your browser</li>
                                        <li>Open DevTools (<code>F12</code>) → <strong>Application</strong> → <strong>Cookies</strong> → <code>https://api.flax.chat</code></li>
                                        <li>Copy the <code>__Secure-better-auth.session_token</code> value (or the whole cookie line)</li>
                                    </ol>
                                    <div class="form-group">
                                        <textarea id="flaxCookieInput" class="glass-input" rows="2" placeholder="__Secure-better-auth.session_token=..." style="font-family: monospace; font-size: 12px; resize: vertical;"></textarea>
                                    </div>
                                    <button id="flaxSaveCookieBtn" class="action-btn secondary">
                                        <i class="fa-solid fa-plug"></i> Save &amp; Connect
                                    </button>
                                </details>
                            </div>
                        </div>

                        <div class="browse-login-actions" style="margin-top: 12px;">
                            <button id="flaxLogoutBtn" class="action-btn danger" style="display:none;">
                                <i class="fa-solid fa-right-from-bracket"></i> Log Out
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    </div>`;
    }

    _renderPreviewModal() {
        const section = (id, icon, label, extraClass = '') => `
                <div class="browse-char-section ${extraClass}" id="${id}Section" style="display: none;">
                    <h3 class="browse-section-title" data-section="${id}" data-label="${label}" data-icon="${icon}" title="Click to expand">
                        <i class="${icon}"></i> ${label}
                        ${extraClass ? '<span class="browse-section-inline-toggle" title="Toggle inline"><i class="fa-solid fa-chevron-down"></i></span>' : ''}
                    </h3>
                    <div id="${id}" class="scrolling-text${id === 'flaxCharFirstMsg' ? ' first-message-preview' : ''}"></div>
                </div>`;
        return `
    <div id="flaxCharModal" class="modal-overlay hidden">
        <div class="modal-glass browse-char-modal">
            <div class="modal-header">
                <div class="browse-char-header-info">
                    <img id="flaxCharAvatar" src="/img/ai4.png" alt="" class="browse-char-avatar">
                    <div>
                        <h2 id="flaxCharName">Character Name</h2>
                        <p class="browse-char-meta flax-listing-name" id="flaxCharListing" style="display:none;"></p>
                        <p class="browse-char-meta">
                            by <a id="flaxCharCreator" class="browse-meta-identity" href="#" title="Click to see all characters by this creator">Creator</a>
                        </p>
                    </div>
                </div>
                <div class="modal-controls">
                    <a id="flaxOpenInBrowserBtn" href="#" target="_blank" class="action-btn secondary" title="Open on Flax">
                        <i class="fa-solid fa-external-link"></i> Open
                    </a>
                    <button id="flaxImportBtn" class="action-btn primary" title="Download to SillyTavern">
                        <i class="fa-solid fa-download"></i> Import
                    </button>
                    <button class="close-btn" id="flaxCharClose">&times;</button>
                </div>
            </div>
            <div class="browse-char-body">
                <div class="browse-char-tagline" id="flaxCharTaglineSection" style="display: none;">
                    <i class="fa-solid fa-quote-left"></i>
                    <div id="flaxCharTagline" class="browse-tagline-text"></div>
                </div>

                <div class="browse-char-meta-grid">
                    <div class="browse-char-stats">
                        <div class="browse-stat"><i class="fa-solid fa-font"></i> <span id="flaxCharTokens">0</span> tokens</div>
                        <div class="browse-stat"><i class="fa-solid fa-heart"></i> <span id="flaxCharLikes">0</span> likes</div>
                        <div class="browse-stat"><i class="fa-solid fa-download"></i> <span id="flaxCharDownloads">0</span> downloads</div>
                        <div class="browse-stat"><i class="fa-solid fa-message"></i> <span id="flaxCharMessages">0</span> messages</div>
                        <div class="browse-stat"><i class="fa-solid fa-calendar"></i> <span id="flaxCharDate">Unknown</span></div>
                        <div class="browse-stat" id="flaxCharGreetingsStat" style="display: none;"><i class="fa-solid fa-comment-dots"></i> <span id="flaxCharGreetingsCount">0</span> greetings</div>
                        <div class="browse-stat" id="flaxCharLorebookStat" style="display: none;"><i class="fa-solid fa-book"></i> Lorebook: <span id="flaxCharLorebookCount">0</span></div>
                        <div class="browse-stat" id="flaxCharRegexStat" style="display: none;"><i class="fa-solid fa-code"></i> <span id="flaxCharRegexCount">0</span> regex</div>
                        <div class="browse-stat" id="flaxCharRating" style="display: none;"><i class="fa-solid fa-fire"></i> <span id="flaxCharRatingLabel">NSFW</span></div>
                    </div>
                    <div class="browse-char-tags" id="flaxCharTags"></div>
                </div>

                <div class="flax-script-note" id="flaxCharScriptNote" style="display: none;">
                    <i class="fa-solid fa-circle-info"></i> This character uses a Flax logic script. It is kept in the card (<code>extensions.flax_logic_script</code>) but SillyTavern cannot run it.
                </div>

                ${section('flaxCharCreatorNotes', 'fa-solid fa-feather-pointed', "Creator's Notes")}
                ${section('flaxCharDescription', 'fa-solid fa-scroll', 'Description')}
                ${section('flaxCharScenario', 'fa-solid fa-theater-masks', 'Scenario')}
                ${section('flaxCharExamples', 'fa-solid fa-comments', 'Example Dialogs', 'browse-section-collapsed')}
                ${section('flaxCharFirstMsg', 'fa-solid fa-message', 'First Message')}

                <div class="browse-char-section" id="flaxCharAltGreetingsSection" style="display: none;">
                    <h3 class="browse-section-title" data-section="browseAltGreetings" data-label="Alternate Greetings" data-icon="fa-solid fa-comments" title="Click to expand">
                        <i class="fa-solid fa-comments"></i> Alternate Greetings <span class="browse-section-count" id="flaxCharAltGreetingsCount"></span>
                    </h3>
                    <div id="flaxCharAltGreetings" class="browse-alt-greetings-list"></div>
                </div>
            </div>
        </div>
    </div>`;
    }

    // ── Lifecycle ───────────────────────────────────────────

    _getImageGridIds() {
        return ['flaxGrid'];
    }

    canLoadMore() { return flaxHasMore && !flaxIsLoading; }

    loadMore() {
        flaxCurrentPage++;
        loadCharacters(true);
    }

    init() {
        super.init();
        this.buildLocalLibraryLookup();
        initFlaxView();
        const grid = document.getElementById('flaxGrid');
        if (grid) this.observeImages(grid);
    }

    getSearchInputId(mode) {
        return mode === 'character' ? 'flaxSearchInput' : null;
    }

    applyDefaults(defaults) {
        if (defaults.view === 'following') {
            flaxViewMode = 'following';
            if (FLAX_FEED_SORT_OPTIONS.some(o => o.value === defaults.sort)) {
                flaxFeedSort = defaults.sort;
                const el = document.getElementById('flaxFeedSortSelect');
                if (el) el.value = defaults.sort;
            }
        }
        if (defaults.view !== 'following' && defaults.sort && FLAX_SORT_OPTIONS.some(o => o.value === defaults.sort)) {
            flaxSortMode = defaults.sort;
            const el = document.getElementById('flaxSortSelect');
            if (el) el.value = defaults.sort;
        }
        if (defaults.hideOwned) {
            flaxFilterHideOwned = true;
            const el = document.getElementById('flaxFilterHideOwned');
            if (el) el.checked = true;
        }
        if (defaults.hidePossible) {
            flaxFilterHidePossible = true;
            const el = document.getElementById('flaxFilterHidePossible');
            if (el) el.checked = true;
        }
        if (defaults.hideOwned || defaults.hidePossible) updateFiltersButton();
    }

    activate(container, options = {}) {
        if (options.domRecreated) {
            flaxCurrentSearch = '';
            flaxCharacters = [];
            flaxCurrentPage = 1;
            flaxHasMore = true;
            flaxIsLoading = false;
            flaxGridRenderedCount = 0;
            flaxFilterHideOwned = false;
            flaxFilterHidePossible = false;
            flaxIncludeTags = new Set();
            flaxExcludeTags = new Set();
            flaxTagSearchResults = null;
            flaxSortMode = 'trending7d';
            flaxNsfwEnabled = false;
            flaxSelectedChar = null;
            flaxCreator = null;
            flaxCreatorIsFollowing = false;
            flaxViewMode = 'browse';
            flaxFeedSort = 'created';
            flaxFeedCache = null;
        }
        super.activate(container, options);
        updateViewModeUI();
        delegatesInitialized = true;
        this.buildLocalLibraryLookup();
        const grid = document.getElementById('flaxGrid');
        const painted = !!grid?.querySelector('.browse-card');
        if (flaxCharacters.length === 0) {
            tryCheckSession().catch(() => {}).then(() => loadCharacters(false));
        } else if (!painted) {
            flaxGridRenderedCount = 0;
            renderGrid(flaxCharacters, false);
        } else {
            this.reconnectImageObserver();
        }
    }

    refreshInLibraryBadges() {
        super.refreshInLibraryBadges(card => {
            const id = card.dataset.flaxId;
            const hit = flaxCharacters.find(c => c.id === id);
            return hit ? isCharInLocalLibrary(hit) : false;
        });
    }

    deactivate() {
        flaxDetailFetchToken++;
        delegatesInitialized = false;
        super.deactivate();
        this.disconnectImageObserver();
    }
}

const flaxBrowseView = new FlaxBrowseView(null);

window.openFlaxCharPreview = function(hit) {
    openPreviewModal(hit);
};

window.openFlaxLoginModal = function() {
    openFlaxLoginModal();
};

export default flaxBrowseView;
