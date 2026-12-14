/**
 * Obsidian Prism Studio — All-in-One SillyTavern UI Theme & Studio Extension
 *
 * Self-contained single-URL extension (no separate Theme JSON import required):
 *  0. Built-in Dual Themes: Obsidian Prism (Night) + Ivory Vellum (Day), cleanly scoped to body.op-studio-active
 *  1. Viewport-Lazy HD Original Image Upgrader (IntersectionObserver + Concurrency Cap + Cache)
 *  2. Auto-Opened Left HD Character Portrait on entering chats (O(1) body.op-has-portrait state class)
 *  3. Infinite Recent Chats expansion + XML/tag noise stripping (O(1) body.op-is-lobby state class)
 *  4. Left-Rail One-Click Day/Night (Obsidian Prism <-> Ivory Vellum) switcher + Dual-Theme Text Contrast
 *  5. Zero-Reflow Adaptive Winter Snowfall micro-canvas inside #send_form (auto-pauses on scroll & generation)
 *  6. Backdrop click & Escape key dismissal for the Borderless Character Gallery Modal
 */

const EXT_ID = 'obsidian-prism-studio';
const STORAGE_MODE = 'obsidian_prism_studio_mode';
const STORAGE_SNOW = 'obsidian_prism_studio_snow';
const STORAGE_PORTRAIT_COLLAPSED = 'obsidian_prism_studio_portrait_collapsed';
const USER_MESSAGE_TOGGLE = ':scope > .mes_block > .ch_name > .op-message-toggle';

const MAX_CONCURRENT_PROBES = 3;
const MAX_HD_ENTRIES = 256;
const SNOW_FRAME_MS = 50; // ~20fps featherweight drift cadence

const motionPreference = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');

const ICONS = {
    orbit: `<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" role="img" aria-label="Obsidian Prism Studio">
        <circle cx="24" cy="24" r="21" stroke-dasharray="1 2" stroke-width="2" opacity=".7"/>
        <g>
            <circle cx="24" cy="24" r="17.5" stroke-width="2.6" stroke-dasharray="32 4 5 5 43 6 12 3"/>
            <circle cx="24" cy="24" r="13.5" stroke="var(--op-orbit-ink)" stroke-width="1.8" stroke-dasharray="46 4 9 3 6 17"/>
            <path d="M24 1v8M39 24h8M24 39v8M1 24h8" stroke="var(--op-orbit-ink)" stroke-width="2"/>
            <path d="M34 8l6 1-1 6z" fill="var(--op-orbit-marker)" stroke="none"/>
        </g>
        <path d="M24 17l1.5 5.5L31 24l-5.5 1.5L24 31l-1.5-5.5L17 24l5.5-1.5z" fill="currentColor" stroke="none"/>
    </svg>`,
    sun: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>`,
    moon: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`,
    snow: `<svg viewBox="0 0 24 24" aria-hidden="true"><line x1="12" y1="2" x2="12" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/><line x1="19.07" y1="4.93" x2="4.93" y2="19.07"/></svg>`,
};

/** Persistent session cache: "${type}:${file}" -> { url, nw, nh } | null */
const hdUrlCache = new Map();

const state = {
    initialized: false,
    dayMode: false,
    snowEnabled: false,
    portraitCollapsed: false,
    currentPortraitSrc: '',
    observers: [],
    cleanups: [],
    imageObserver: null,
    originalImages: new WeakMap(),
    excerpts: new WeakMap(),
    contrastObserver: null,
    contrastScanned: new WeakSet(),
    contrastStyles: new WeakMap(),
    userMessageId: 0,
    snowResizeObserver: null,
    probes: new Map(),
    probeQueue: [],
    activeProbes: 0,
    rafId: 0,
    snowTimer: 0,
    dirtyMessages: new Set(),
    fullContrastScan: false,
    snowParticles: [],
    sparkParticles: [],
    snowDims: { w: 0, h: 0, dpr: 1 },
    isScrolling: false,
    isGenerating: false,
    scrollResumeTimer: 0,
    refreshTimer: 0,
    contrastTimer: 0,
    pendingFlags: { welcome: false, portrait: false, gallery: false, images: false },
};

function getContextSafe() {
    try {
        return globalThis.SillyTavern?.getContext?.() || null;
    } catch {
        return null;
    }
}

function addCleanup(fn) {
    state.cleanups.push(fn);
}

function listen(target, event, handler, options) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(event, handler, options);
    addCleanup(() => target.removeEventListener(event, handler, options));
}

function readPref(key, fallback) {
    try {
        const v = localStorage.getItem(key);
        return v === null ? fallback : v;
    } catch {
        return fallback;
    }
}

function writePref(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch {
        // Ignore storage quota / private mode failures
    }
}

/* ==========================================================================
   1. Viewport-Lazy HD Image Upgrader (IntersectionObserver + Queue + Cache)
   ========================================================================== */

function extractAvatarInfo(img) {
    const rawSrc = img.getAttribute('src') || '';
    const card = img.closest('.recentChat, .character_select, .mes');

    // Source 1: Direct data-avatar attribute on .recentChat (exact filename on disk!)
    const dataAvatar = card?.getAttribute('data-avatar');
    if (dataAvatar && dataAvatar !== 'none' && !dataAvatar.includes('..')) {
        return { type: 'avatar', file: dataAvatar };
    }

    // Source 2: Character gallery chid -> SillyTavern.getContext().characters[chid]
    const chid = card?.getAttribute('chid');
    if (chid !== null && chid !== undefined && chid !== '') {
        const ctx = getContextSafe();
        const ch = ctx?.characters?.[Number(chid)];
        if (ch?.avatar && ch.avatar !== 'none') {
            return { type: 'avatar', file: ch.avatar };
        }
    }

    // Source 3: Parse any /thumbnail? or thumbnail? URL
    if (rawSrc && /(?:^|\/)thumbnail\?/i.test(rawSrc)) {
        try {
            const parsed = new URL(rawSrc, document.baseURI);
            const type = parsed.searchParams.get('type');
            const file = parsed.searchParams.get('file');
            if (file && file !== 'none' && !file.includes('..') && !file.includes('/') && !file.includes('\\')) {
                if (type === 'avatar' || type === 'persona') {
                    return { type, file };
                }
            }
        } catch {
            // Fall through
        }
    }

    // Source 4: Fallback lookup by displayed character name on .recentChat
    if (card?.classList.contains('recentChat')) {
        const charName = card.querySelector('.characterName')?.textContent?.trim();
        const ctx = getContextSafe();
        if (charName && Array.isArray(ctx?.characters)) {
            const match = ctx.characters.find((c) => c?.name === charName && c.avatar && c.avatar !== 'none');
            if (match) return { type: 'avatar', file: match.avatar };
        }
    }

    return null;
}

function buildHdCandidates(type, file) {
    const encoded = encodeURIComponent(file);
    const baseFolder = type === 'persona' ? 'User%20Avatars' : 'characters';
    const path = `${baseFolder}/${encoded}`;
    return [...new Set([new URL(path, document.baseURI).href, new URL('/' + path, document.baseURI).href])];
}

function applyCardOrientation(img, nw, nh) {
    if (!nw || !nh) return;
    img.dataset.opRes = `${nw}x${nh}`;
    const card = img.closest('.recentChat, .character_select');
    if (!card) return;
    card.dataset.opOrient = nw / nh > 1.18 ? 'landscape' : 'portrait';
    // Guard genuinely tiny source PNGs (< 260px wide) so they render crisply framed instead of stretched soup
    if (nw < 260) {
        card.dataset.opLowres = '1';
    } else {
        delete card.dataset.opLowres;
    }
}

function applyResolvedHd(img, entry) {
    if (!img.isConnected) return;
    if (!entry) {
        img.dataset.opHd = 'fallback';
        applyCardOrientation(img, img.naturalWidth || 0, img.naturalHeight || 0);
        return;
    }
    const curSrc = img.getAttribute('src') || '';
    const isThumb = /(?:^|\/)thumbnail\?/i.test(curSrc);
    if (entry.nw > (img.naturalWidth || 0) || isThumb) {
        img.dataset.opHd = 'done';
        img.dataset.opHdUrl = entry.url;
        if (img.src !== entry.url) img.src = entry.url;
        applyCardOrientation(img, entry.nw, entry.nh);
    } else {
        img.dataset.opHd = 'done';
        applyCardOrientation(img, img.naturalWidth || entry.nw, img.naturalHeight || entry.nh);
    }
}

// One in-flight lookup per avatar, regardless of the number of matching messages.
function finishProbe(task, entry) {
    if (state.probes.get(task.key) !== task) return;
    state.probes.delete(task.key);
    state.activeProbes--;
    if (hdUrlCache.size >= MAX_HD_ENTRIES) hdUrlCache.delete(hdUrlCache.keys().next().value);
    hdUrlCache.set(task.key, entry);
    for (const [img, src] of task.targets) {
        if (img.dataset.opThumb !== src) continue;
        delete img.dataset.opHd;
        if (img.isConnected && img.getAttribute('src') === src) applyResolvedHd(img, entry);
    }
    drainProbeQueue();
}

function runSingleProbe(task, idx = 0) {
    if (state.probes.get(task.key) !== task) return;
    const url = task.candidates[idx];
    if (!url) return finishProbe(task, null);
    const probe = new Image();
    task.probe = probe;
    probe.decoding = 'async';
    probe.onload = () => finishProbe(task, { url, nw: probe.naturalWidth, nh: probe.naturalHeight });
    probe.onerror = () => runSingleProbe(task, idx + 1);
    probe.src = url;
}

function drainProbeQueue() {
    while (state.activeProbes < MAX_CONCURRENT_PROBES && state.probeQueue.length) {
        const task = state.probeQueue.shift();
        for (const [img, src] of task.targets) {
            if (img.isConnected && img.getAttribute('src') === src) continue;
            task.targets.delete(img);
            if (img.dataset.opThumb === src) delete img.dataset.opHd;
        }
        if (!task.targets.size) {
            state.probes.delete(task.key);
            continue;
        }
        state.activeProbes++;
        runSingleProbe(task);
    }
}

function cancelHdProbes() {
    for (const task of state.probes.values()) {
        if (task.probe) {
            task.probe.onload = task.probe.onerror = null;
            task.probe.removeAttribute('src');
        }
        for (const img of task.targets.keys()) delete img.dataset.opHd;
    }
    state.probes.clear();
    state.probeQueue.length = 0;
    state.activeProbes = 0;
}

function ensureImageObserver() {
    if (state.imageObserver || typeof IntersectionObserver === 'undefined') return state.imageObserver;
    state.imageObserver = new IntersectionObserver(
        (entries, observer) => {
            if (observer !== state.imageObserver || !state.initialized) return;
            for (let i = 0; i < entries.length; i++) {
                const entry = entries[i];
                if (!entry.isIntersecting) continue;
                const img = entry.target;
                observer.unobserve(img);
                observeOrUpgradeImage(img, true);
            }
        },
        { rootMargin: '180px 0px', threshold: 0.01 }
    );
    return state.imageObserver;
}

function observeOrUpgradeImage(img, eager = false) {
    if (!(img instanceof HTMLImageElement) || !img.isConnected) return;
    const rawSrc = img.getAttribute('src') || '';
    if (img.dataset.opHd === 'done' && rawSrc === (img.dataset.opHdUrl || img.dataset.opThumb)) return;
    if (['queued', 'fallback'].includes(img.dataset.opHd) && rawSrc === img.dataset.opThumb) return;
    delete img.dataset.opHdUrl;
    if (!state.originalImages.has(img)) {
        state.originalImages.set(img, { loading: img.getAttribute('loading'), decoding: img.getAttribute('decoding') });
        img.dataset.opImage = '';
    }

    const info = extractAvatarInfo(img);
    if (!info) {
        if (img.complete) applyCardOrientation(img, img.naturalWidth, img.naturalHeight);
        return;
    }
    img.decoding = 'async';
    if (!eager) img.loading = 'lazy';
    const key = `${info.type}:${info.file}`;
    if (hdUrlCache.has(key)) {
        state.imageObserver?.unobserve(img);
        img.dataset.opThumb = rawSrc;
        applyResolvedHd(img, hdUrlCache.get(key));
        return;
    }
    const io = !eager && ensureImageObserver();
    if (io) {
        io.observe(img);
        return;
    }

    img.dataset.opThumb = rawSrc;
    img.dataset.opHd = 'queued';
    const existing = state.probes.get(key);
    if (existing) {
        existing.targets.set(img, rawSrc);
        return;
    }
    const task = { key, candidates: buildHdCandidates(info.type, info.file), targets: new Map([[img, rawSrc]]) };
    state.probes.set(key, task);
    state.probeQueue.push(task);
    drainProbeQueue();
}

function restoreImages() {
    for (const img of document.querySelectorAll('img[data-op-image]')) {
        const attrs = state.originalImages.get(img);
        if (!attrs) continue;
        if (img.dataset.opHdUrl && img.getAttribute('src') === img.dataset.opHdUrl) {
            if (img.dataset.opThumb) img.setAttribute('src', img.dataset.opThumb);
            else img.removeAttribute('src');
        }
        for (const [name, value] of Object.entries(attrs)) {
            if (value === null) img.removeAttribute(name);
            else img.setAttribute(name, value);
        }
        for (const key of ['opImage', 'opThumb', 'opHd', 'opHdUrl', 'opRes']) delete img.dataset[key];
        const card = img.closest('.recentChat, .character_select');
        if (card) {
            delete card.dataset.opOrient;
            delete card.dataset.opLowres;
        }
    }
    state.originalImages = new WeakMap();
}

function upgradeHdImagesInScope(root = document, eager = false) {
    const imgs = root.querySelectorAll(
        '.recentChat .avatar img, #rm_print_characters_block .avatar img, #chat .mes .avatar img'
    );
    for (let i = 0; i < imgs.length; i++) {
        observeOrUpgradeImage(imgs[i], eager);
    }
}

/* ==========================================================================
   2. Infinite Recent Chats & Clean Editorial Excerpt Stripping
   ========================================================================== */

function cleanExcerptText(raw) {
    if (!raw) return '';
    // Work on inert text only. Scene attributes can be multiline and contain ">".
    const text = raw.replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(think|thinking|thought|status|summary|style|script|UpdateVariable|tableEdit)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
    const body = text.match(/<(maintext|main_text|正文)\s*>([\s\S]*?)<\/\1\s*>/i)?.[2] || text;
    const stripTags = value => value
        .replace(/<\/?[a-zA-Z_][\w:.-]*(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return stripTags(body.replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, ' ')) || stripTags(body);
}

function enhanceWelcomePanel() {
    const panel = document.querySelector('#chat .welcomePanel');
    const isLobby = Boolean(panel);
    document.body.classList.toggle('op-is-lobby', isLobby);
    if (!panel) return;

    // Unhide all rendered recent chats (infinite scrollable bento)
    const hiddenCards = panel.querySelectorAll('.recentChat.hidden');
    for (let i = 0; i < hiddenCards.length; i++) {
        hiddenCards[i].dataset.opRevealed = '';
        hiddenCards[i].classList.remove('hidden');
    }

    // Clean raw XML/tag artifacts from card excerpts
    const msgs = panel.querySelectorAll('.recentChat .chatMessage');
    for (let i = 0; i < msgs.length; i++) {
        const node = msgs[i];
        const original = node.textContent || '';
        if (state.excerpts.get(node)?.cleaned === original) continue;
        const cleaned = cleanExcerptText(original) || (original.trim() ? "暂无正文预览" : "");
        if (cleaned && cleaned !== original) {
            state.excerpts.set(node, { children: [...node.childNodes], cleaned });
            node.textContent = cleaned;
        }
    }

    // Lazy-upgrade cover thumbnails (top hero cards eager via viewport IO)
    upgradeHdImagesInScope(panel, false);

    // Optional one-click unlimited recent chats setting booster in welcomeShortcuts
    const shortcuts = panel.querySelector('.welcomeShortcuts');
    if (shortcuts && !shortcuts.querySelector('#op-unlock-infinite-chats')) {
        const btn = document.createElement('button');
        btn.id = 'op-unlock-infinite-chats';
        btn.type = 'button';
        btn.className = 'menu_button menu_button_icon op-infinite-btn';
        btn.title = '将 SillyTavern 最近聊天拉取上限设为 200（刷新迎宾页生效）';
        btn.textContent = '∞ 全部历史';
        btn.addEventListener('click', () => {
            let updated = false;
            try {
                for (let i = 0; i < localStorage.length; i++) {
                    const key = localStorage.key(i);
                    if (key && key.endsWith('recentChatsSettings')) {
                        const settings = JSON.parse(localStorage.getItem(key) || '{}');
                        localStorage.setItem(key, JSON.stringify({ ...settings, maxDisplayed: 200, collapsedDisplayed: 200 }));
                        updated = true;
                    }
                }
                if (!updated) {
                    localStorage.setItem('recentChatsSettings', JSON.stringify({ maxDisplayed: 200, collapsedDisplayed: 200 }));
                }
                btn.textContent = '已设为 200 · 刷新生效';
            } catch {
                btn.textContent = '请在右上 ⚙ 中调大数量';
            }
        });
        shortcuts.appendChild(btn);
    }
}

/* ==========================================================================
   3. Auto-Opened Left HD Character Portrait Showcase (O(1) body.op-has-portrait)
   ========================================================================== */

function ensurePortraitElements() {
    let portrait = document.getElementById('op-auto-portrait');
    if (!portrait) {
        portrait = document.createElement('aside');
        portrait.id = 'op-auto-portrait';
        portrait.setAttribute('aria-label', 'Active Character Portrait');
        portrait.hidden = true;
        portrait.innerHTML = `
            <img class="op-portrait-img" alt="" decoding="async">
            <div class="op-portrait-scrim"></div>
            <div class="op-portrait-meta">
                <div class="op-portrait-name"></div>
                <div class="op-portrait-sub"></div>
            </div>
            <button type="button" class="op-portrait-close" title="收起立绘">收起 ✕</button>
        `;
        portrait.querySelector('.op-portrait-close').addEventListener('click', () => {
            state.portraitCollapsed = true;
            writePref(STORAGE_PORTRAIT_COLLAPSED, '1');
            syncAutoPortrait();
        });
        document.body.appendChild(portrait);
    }

    let restore = document.getElementById('op-portrait-restore');
    if (!restore) {
        restore = document.createElement('button');
        restore.id = 'op-portrait-restore';
        restore.type = 'button';
        restore.hidden = true;
        restore.textContent = '展开立绘';
        restore.addEventListener('click', () => {
            state.portraitCollapsed = false;
            writePref(STORAGE_PORTRAIT_COLLAPSED, '0');
            syncAutoPortrait();
        });
        document.body.appendChild(restore);
    }

    return { portrait, restore };
}

function resolveActiveCharacterInfo() {
    const ctx = getContextSafe();
    if (ctx && Array.isArray(ctx.characters) && ctx.characterId !== undefined && ctx.characterId !== null) {
        const ch = ctx.characters[ctx.characterId];
        if (ch && ch.avatar && ch.avatar !== 'none') {
            const tags = Array.isArray(ch.data?.tags) ? ch.data.tags.filter(Boolean).slice(0, 2).join(' · ') : '';
            const subtitle = tags || ch.data?.character_version || ch.creator || 'CHARACTER PORTRAIT';
            return {
                name: ch.name || 'CHARACTER',
                subtitle: `01 // ${subtitle}`,
                hdSrc: buildHdCandidates('avatar', ch.avatar)[0],
                fallbackSrc: `/thumbnail?type=avatar&file=${encodeURIComponent(ch.avatar)}`,
            };
        }
    }

    // Fallback for group chats or standalone preview DOM
    let lastBot = document.getElementById('chat')?.lastElementChild;
    while (lastBot && !lastBot.matches('.mes[is_user="false"]:not([is_system="true"])')) {
        lastBot = lastBot.previousElementSibling;
    }
    if (!lastBot) return null;
    const img = lastBot.querySelector('.avatar img');
    const name = lastBot.getAttribute('ch_name') || lastBot.querySelector('.name_text')?.textContent?.trim();
    if (!img || !name) return null;
    const src = img.getAttribute('src') || '';
    const info = extractAvatarInfo(img);
    const hdSrc = info ? buildHdCandidates(info.type, info.file)[0] : src;
    return {
        name,
        subtitle: '01 // CHARACTER PORTRAIT',
        hdSrc,
        fallbackSrc: img.dataset.opThumb || src,
    };
}

function syncAutoPortrait() {
    const { portrait, restore } = ensurePortraitElements();
    const isLobby = Boolean(document.querySelector('#chat .welcomePanel'));
    document.body.classList.toggle('op-is-lobby', isLobby);

    const hasNativeZoom = Boolean(document.querySelector('.zoomed_avatar[forChar]:not([style*="display: none"])'));

    if (isLobby || hasNativeZoom) {
        portrait.hidden = true;
        portrait.classList.add('op-collapsed');
        restore.hidden = true;
        document.body.classList.toggle('op-has-portrait', Boolean(hasNativeZoom && !isLobby));
        return;
    }

    const info = resolveActiveCharacterInfo();
    if (!info) {
        portrait.hidden = true;
        portrait.classList.add('op-collapsed');
        restore.hidden = true;
        document.body.classList.remove('op-has-portrait');
        return;
    }

    const imgEl = portrait.querySelector('.op-portrait-img');
    const nameEl = portrait.querySelector('.op-portrait-name');
    const subEl = portrait.querySelector('.op-portrait-sub');

    if (nameEl.textContent !== info.name) nameEl.textContent = info.name;
    if (subEl.textContent !== info.subtitle) subEl.textContent = info.subtitle;

    if (state.currentPortraitSrc !== info.hdSrc) {
        state.currentPortraitSrc = info.hdSrc;
        imgEl.onerror = () => {
            imgEl.onerror = null;
            if (info.fallbackSrc && imgEl.getAttribute('src') !== info.fallbackSrc) {
                imgEl.src = info.fallbackSrc;
            }
        };
        imgEl.src = info.hdSrc;
        imgEl.alt = info.name;
    }

    portrait.hidden = false;
    if (state.portraitCollapsed) {
        portrait.classList.add('op-collapsed');
        restore.hidden = false;
        document.body.classList.remove('op-has-portrait');
    } else {
        portrait.classList.remove('op-collapsed');
        restore.hidden = true;
        document.body.classList.add('op-has-portrait');
    }
}

/* ==========================================================================
   4. Left Rail Studio Dock — Day/Night Switcher & Winter Snowfall Toggle
   ========================================================================== */

function applyThemeMode(isDay) {
    state.dayMode = Boolean(isDay);
    document.body.classList.toggle('op-theme-day', state.dayMode);
    writePref(STORAGE_MODE, state.dayMode ? 'day' : 'night');
    const btn = document.getElementById('op-toggle-theme');
    if (btn) {
        btn.innerHTML = state.dayMode ? ICONS.moon : ICONS.sun;
        btn.title = state.dayMode ? '切换夜间模式 · Obsidian Prism (黑曜石棱镜)' : '切换日间模式 · Ivory Vellum (象牙暖笺)';
        btn.setAttribute('aria-label', btn.title);
        btn.classList.toggle('op-active', state.dayMode);
    }
    resetMessageContrast();
    scheduleContrastScan();
}

/* ==========================================================================
   4B. Message text contrast for both themes
   ========================================================================== */

const CONTRAST_SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'SVG', 'CANVAS', 'IMG', 'VIDEO', 'AUDIO', 'IFRAME',
    'HR', 'BR', 'CODE', 'TEXTAREA', 'INPUT', 'SELECT',
]);
const CSS_COLOR_TOKEN = /rgba?\([^()]*\)|color\(srgb\s+[^()]*\)/gi;
const MIN_TEXT_CONTRAST = 4.5;
const DAY_TEXT_CONTRAST = 7;

function parseCssColor(value) {
    const str = value.trim();
    if (str === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    if (/^#[0-9a-f]{6}$/i.test(str)) {
        const hex = Number.parseInt(str.slice(1), 16);
        return { r: hex >> 16, g: (hex >> 8) & 255, b: hex & 255, a: 1 };
    }
    const srgb = str.startsWith('color(srgb ');
    const match = str.match(/^(?:rgba?\(|color\(srgb\s+)(-?[\d.]+)[,\s]+(-?[\d.]+)[,\s]+(-?[\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\)$/i);
    if (!match) return null;
    const channel = (v) => Math.max(0, Math.min(255, Number(v) * (srgb ? 255 : 1)));
    return {
        r: channel(match[1]),
        g: channel(match[2]),
        b: channel(match[3]),
        a: match[4] === undefined ? 1 : Number(match[4]) / (match[5] === '%' ? 100 : 1),
    };
}

function blendOver(fg, bg) {
    const a = fg.a;
    return {
        r: fg.r * a + bg.r * (1 - a),
        g: fg.g * a + bg.g * (1 - a),
        b: fg.b * a + bg.b * (1 - a),
        a: 1,
    };
}

function resolveElementBg(style, parentBg) {
    const solid = parseCssColor(style.backgroundColor);
    const base = solid && solid.a > 0 ? blendOver(solid, parentBg) : parentBg;
    if (style.backgroundClip === 'text' || !style.backgroundImage.includes('gradient(')) return base;

    const stops = (style.backgroundImage.match(CSS_COLOR_TOKEN) ?? []).map(parseCssColor).filter(Boolean);
    if (!stops.length) return base;

    const total = { r: 0, g: 0, b: 0, a: 1 };
    for (const stop of stops) {
        const color = blendOver(stop, base);
        total.r += color.r / stops.length;
        total.g += color.g / stops.length;
        total.b += color.b / stops.length;
    }
    return total;
}

function toLinearChannel(v255) {
    const c = v255 / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function relLuminance({ r, g, b }) {
    return 0.2126 * toLinearChannel(r) + 0.7152 * toLinearChannel(g) + 0.0722 * toLinearChannel(b);
}

function contrastRatio(l1, l2) {
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
}

function textContrast(color, bg, bgLuminance, opacity) {
    return contrastRatio(relLuminance(blendOver({ ...color, a: color.a * opacity }, bg)), bgLuminance);
}

function adjustTextColor(color, bg, bgLuminance, opacity, minContrast) {
    if (textContrast(color, bg, bgLuminance, opacity) >= minContrast) return null;

    const edge = contrastRatio(0, bgLuminance) >= contrastRatio(1, bgLuminance) ? 0 : 255;
    let low = 0;
    let high = 1;
    const mix = (amount) => ({
        r: Math.round(color.r + (edge - color.r) * amount),
        g: Math.round(color.g + (edge - color.g) * amount),
        b: Math.round(color.b + (edge - color.b) * amount),
        a: 1,
    });
    // Pull the original color toward the more readable endpoint by the smallest amount.
    for (let i = 0; i < 9; i++) {
        const amount = (low + high) / 2;
        if (textContrast(mix(amount), bg, bgLuminance, opacity) >= minContrast + 0.5) high = amount;
        else low = amount;
    }
    const { r, g, b } = mix(high);
    return `rgb(${r}, ${g}, ${b})`;
}

function getTextContrastStyles(style, bg, parentOpacity) {
    const opacity = Number(style.opacity);
    const effectiveOpacity = opacity * parentOpacity;
    const bgLuminance = relLuminance(bg);
    const minContrast = state.dayMode && bgLuminance >= 0.48 ? DAY_TEXT_CONTRAST : MIN_TEXT_CONTRAST;
    const contrastAtEndpoint = (alpha) => Math.max(
        textContrast({ r: 0, g: 0, b: 0, a: 1 }, bg, bgLuminance, alpha),
        textContrast({ r: 255, g: 255, b: 255, a: 1 }, bg, bgLuminance, alpha)
    );
    const readableOpacity = opacity < 1 && contrastAtEndpoint(effectiveOpacity) < minContrast
        ? parentOpacity : effectiveOpacity;
    const styles = [];

    if (style.backgroundClip === 'text' && style.backgroundImage.includes('gradient(')) {
        const adjusted = style.backgroundImage.replace(CSS_COLOR_TOKEN, (stop) => {
            const color = parseCssColor(stop);
            return color ? adjustTextColor(color, bg, bgLuminance, readableOpacity, minContrast) ?? stop : stop;
        });
        if (adjusted !== style.backgroundImage) styles.push(['background-image', adjusted]);
        if (style.textShadow !== 'none') styles.push(['text-shadow', 'none']);
        if (style.getPropertyValue('-webkit-text-stroke-width') !== '0px') {
            styles.push(['-webkit-text-stroke-width', '0px']);
        }
        if (/^drop-shadow\(/.test(style.filter) && !/\)\s+[a-z-]+\(/.test(style.filter)) {
            styles.push(['filter', 'none']);
        }
    } else {
        const color = parseCssColor(style.getPropertyValue('-webkit-text-fill-color')) ?? parseCssColor(style.color);
        if (!color || color.a === 0) return styles;
        const adjusted = adjustTextColor(color, bg, bgLuminance, readableOpacity, minContrast);
        if (adjusted) {
            styles.push(['color', adjusted], ['-webkit-text-fill-color', 'currentColor']);
            if (style.textShadow !== 'none') styles.push(['text-shadow', 'none']);
            if (style.getPropertyValue('-webkit-text-stroke-width') !== '0px') {
                styles.push(['-webkit-text-stroke-width', '0px']);
            }
            if (style.mixBlendMode !== 'normal') styles.push(['mix-blend-mode', 'normal']);
        }
    }
    if (readableOpacity !== effectiveOpacity) styles.push(['opacity', '1']);
    return styles;
}

function setTextContrast(el, styles) {
    const hadStyle = el.hasAttribute('style');
    const original = styles.map(([property, value]) => {
        const oldValue = el.style.getPropertyValue(property);
        const oldPriority = el.style.getPropertyPriority(property);
        el.style.setProperty(property, value, 'important');
        return { property, oldValue, oldPriority, applied: el.style.getPropertyValue(property) };
    });
    state.contrastStyles.set(el, { original, hadStyle });
    el.setAttribute('data-op-text-contrast', '');
}

function clearTextContrast(scope) {
    for (const el of scope.querySelectorAll('[data-op-text-contrast]')) {
        const saved = state.contrastStyles.get(el);
        if (saved) {
            for (const { property, oldValue, oldPriority, applied } of saved.original) {
                if (el.style.getPropertyValue(property) !== applied || el.style.getPropertyPriority(property) !== 'important') continue;
                if (oldValue) el.style.setProperty(property, oldValue, oldPriority);
                else el.style.removeProperty(property);
            }
            if (!saved.hadStyle && !el.style.length) el.removeAttribute('style');
            state.contrastStyles.delete(el);
        }
        el.removeAttribute('data-op-text-contrast');
    }
}

function hasDirectText(el) {
    for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE && /\S/.test(node.nodeValue)) return true;
    }
    return false;
}

function scanMessageContrast(mes) {
    if (state.contrastScanned.has(mes) || !mes.isConnected) return;
    const mesText = mes.querySelector(':scope > .mes_block > .mes_text');
    const chat = mes.closest('#chat');
    if (!mesText || !chat) return;

    clearTextContrast(mes);
    const bodyStyle = getComputedStyle(document.body);
    const bodyBg = parseCssColor(bodyStyle.getPropertyValue('--op-void')) ?? parseCssColor(bodyStyle.backgroundColor);
    const chatBg = resolveElementBg(getComputedStyle(chat), bodyBg ?? { r: 0, g: 0, b: 0, a: 1 });
    const rowBg = resolveElementBg(getComputedStyle(mes), chatBg);
    const blockBg = resolveElementBg(getComputedStyle(mesText.parentElement), rowBg);
    const fixes = [];

    // Read the original styles before applying any corrections so children sample their own colors.
    const walk = (el, parentBg, parentOpacity) => {
        if (el instanceof SVGElement || CONTRAST_SKIP_TAGS.has(el.tagName)) return;

        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return;

        const bg = resolveElementBg(style, parentBg);
        const alpha = Number(style.opacity);
        let opacity = alpha * parentOpacity;
        const styles = hasDirectText(el) || style.backgroundClip === 'text'
            ? getTextContrastStyles(style, bg, parentOpacity) : [];

        // A dark glyph cannot compensate for an entire translucent group.
        // Correct the group before measuring its nested labels and dialogue.
        if (state.dayMode && alpha < 1 && el.childElementCount && relLuminance(bg) >= .48
            && !el.matches('button, a, [aria-disabled="true"], [aria-hidden="true"]')
            && textContrast({ r: 0, g: 0, b: 0, a: 1 }, bg, relLuminance(bg), opacity) < DAY_TEXT_CONTRAST
            && el.textContent.trim() && !styles.some(([key]) => key === 'opacity')) {
            styles.push(['opacity', '1']);
        }
        if (styles.length) {
            fixes.push({ el, styles });
            if (styles.some(([key]) => key === 'opacity')) opacity = parentOpacity;
        }

        if (el.tagName === 'DETAILS' && !el.open) {
            const summary = el.querySelector(':scope > summary');
            if (summary) walk(summary, bg, opacity);
            return;
        }
        for (const child of el.children) walk(child, bg, opacity);
    };

    walk(mesText, blockBg, 1);
    for (const { el, styles } of fixes) setTextContrast(el, styles);
    state.contrastScanned.add(mes);
}

function resetMessageContrast() {
    clearTimeout(state.contrastTimer);
    state.contrastTimer = 0;
    state.dirtyMessages.clear();
    state.fullContrastScan = false;
    state.contrastObserver?.disconnect();
    state.contrastObserver = null;
    const chat = document.getElementById('chat');
    if (chat) clearTextContrast(chat);
    state.contrastScanned = new WeakSet();
}

function deferMessageContrast(mes) {
    if (mes.getAttribute('is_user') === 'true') {
        return mes.querySelector(USER_MESSAGE_TOGGLE)?.getAttribute('aria-expanded') === 'false';
    }
    return state.isGenerating && mes.classList.contains('last_mes');
}

function observeMessageContrast(mes, chat) {
    if (state.contrastScanned.has(mes) || deferMessageContrast(mes)) return;
    if (typeof IntersectionObserver === 'undefined') {
        scanMessageContrast(mes);
        return;
    }
    if (state.contrastObserver?.root !== chat) {
        state.contrastObserver?.disconnect();
        state.contrastObserver = new IntersectionObserver((entries, observer) => {
            if (!state.initialized || observer !== state.contrastObserver) return;
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                observer.unobserve(entry.target);
                if (!deferMessageContrast(entry.target)) scanMessageContrast(entry.target);
            }
        }, { root: chat, rootMargin: '160px 0px' });
    }
    state.contrastObserver.observe(mes);
}

function scheduleContrastScan(mes) {
    if (mes) {
        state.contrastScanned.delete(mes);
        if (deferMessageContrast(mes)) return;
        if (!state.fullContrastScan) state.dirtyMessages.add(mes);
    } else {
        state.fullContrastScan = true;
    }
    if (state.contrastTimer) return;
    state.contrastTimer = setTimeout(() => {
        state.contrastTimer = 0;
        const chat = document.getElementById('chat');
        if (state.initialized && chat) {
            const messages = state.fullContrastScan ? chat.querySelectorAll('.mes') : state.dirtyMessages;
            for (const message of messages) {
                if (chat.contains(message)) observeMessageContrast(message, chat);
            }
        }
        state.fullContrastScan = false;
        state.dirtyMessages.clear();
    }, 60);
}

/* ==========================================================================
   4C. User message fold controls
   ========================================================================== */

function setUserMessageExpanded(button, expanded) {
    if (button.getAttribute('aria-expanded') === String(expanded)) return;
    button.textContent = expanded ? '折叠' : '展开';
    button.setAttribute('aria-expanded', String(expanded));
}

function syncUserMessageToggle(mes) {
    if (!mes.matches('.mes[is_user="true"]:not([is_system="true"])')) return;
    const mesText = mes.querySelector(':scope > .mes_block > .mes_text');
    const header = mes.querySelector(':scope > .mes_block > .ch_name');
    if (!mesText || !header) return;

    let button = mes.querySelector(USER_MESSAGE_TOGGLE);
    if (!button) {
        button = document.createElement('button');
        button.className = 'op-message-toggle';
        button.type = 'button';
        setUserMessageExpanded(button, false);
        const nativeButtons = header.querySelector(':scope > .mes_buttons');
        header.insertBefore(button, nativeButtons);
    }
    if (!mesText.id) {
        mesText.id = `op-user-message-${++state.userMessageId}`;
        mesText.setAttribute('data-op-message-id', '');
    }
    button.setAttribute('aria-controls', mesText.id);
    button.hidden = Boolean(mesText.querySelector('.edit_textarea'));
    if (button.hidden) setUserMessageExpanded(button, true);
}

// MESSAGE_SENT precedes insertion. Only follow a new tail message when the
// reader was already at the end, never an edit, history load or rewrite prompt.
function watchSentMessage(chat, events, bindEvent) {
    if (!chat || !events.MESSAGE_SENT || !events.USER_MESSAGE_RENDERED) return;
    let pending = null;
    let frame = null;
    let timer = null;
    function cancel() {
        if (!pending) return;
        pending = null;
        if (frame !== null) cancelAnimationFrame(frame);
        clearTimeout(timer);
        frame = timer = null;
    }
    function followsChat(ctx) {
        return ctx?.powerUserSettings?.auto_scroll_chat_to_bottom !== false
            && !ctx?.powerUserSettings?.waifuMode;
    }
    bindEvent(events.MESSAGE_SENT, id => {
        cancel();
        const ctx = getContextSafe();
        const message = ctx?.chat?.[id];
        if (!message?.is_user || message.is_system || message.extra?.auto_rewrite_temporary
            || Number(id) !== ctx.chat.length - 1 || !followsChat(ctx)
            || !chat.clientHeight || chat.scrollHeight - chat.clientHeight - chat.scrollTop > 48) return;
        pending = { id: Number(id), message, chatId: ctx.getCurrentChatId?.() };
        timer = setTimeout(cancel, 3000);
    });
    function align() {
        frame = null;
        const ctx = getContextSafe();
        if (pending?.node?.parentElement !== chat || !chat.isConnected || !followsChat(ctx)
            || ctx?.getCurrentChatId?.() !== pending.chatId
            || ctx?.chat?.[pending.id] !== pending.message) return cancel();
        if (chat.scrollHeight - chat.clientHeight - chat.scrollTop > 1) {
            chat.scrollTo({ top: chat.scrollHeight, behavior: 'instant' });
        }
    }
    function schedule() {
        if (pending?.node && frame === null) frame = requestAnimationFrame(align);
    }
    function rendered(id, node) {
        if (!pending || pending.id !== Number(id) || pending.node) return;
        if (node?.parentElement !== chat || !node.matches('.last_mes[is_user="true"]')) return cancel();
        pending.node = node;
        schedule();
        // Give late layout changes a short window, then leave streaming to ST.
        clearTimeout(timer);
        timer = setTimeout(() => {
            if (frame === null) align();
            cancel();
        }, 650);
    }
    listen(chat, 'scroll', schedule, { passive: true });
    for (const type of ['wheel', 'pointerdown', 'touchstart']) {
        listen(chat, type, cancel, { capture: true, passive: true });
    }
    listen(document, 'keydown', event => {
        if (['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)) cancel();
    }, true);
    listen(window, 'pagehide', cancel);
    addCleanup(cancel);
    return { rendered, cancel };
}

function applySnowMode(enabled, persist = true) {
    state.snowEnabled = Boolean(enabled);
    if (persist) writePref(STORAGE_SNOW, state.snowEnabled ? '1' : '0');
    const btn = document.getElementById('op-toggle-snow');
    if (btn) {
        btn.classList.toggle('op-active', state.snowEnabled);
        btn.title = state.snowEnabled ? '关闭输入栏冬日微雪' : '开启输入栏冬日微雪';
        btn.setAttribute('aria-pressed', String(state.snowEnabled));
        btn.setAttribute('aria-label', '输入栏冬日微雪');
    }
    syncSnowLoop();
}

// Each drawer has its own entrance. The wheel and beam tips move independently
// of the entrance, using browser animations only while a drawer is open.
const ORBIT_POSES = new Map([
    ['left-nav-panel',      { angle: 65,  scale: 1.23, duration: 1000 }],
    ['rm_api_block',        { angle: -86, scale: 1.12, duration: 1220 }],
    ['AdvancedFormatting',  { angle: 28,  scale: 1.38, duration: 1150, peak: 1.49 }],
    ['WorldInfo',           { angle: -52, scale: 1.34, duration: 2600, breathe: .13 }],
    ['user-settings-block', { angle: 18,  scale: 1.18, duration: 2850, breathe: .105 }],
    ['Backgrounds',         { angle: -31, scale: 1.53, duration: 1480, peak: 1.64 }],
    ['rm_extensions_block', { angle: 106, scale: 1.28, duration: 1460 }],
    ['PersonaManagement',   { angle: -40, scale: 1.22, duration: 2370, breathe: .17 }],
    ['right-nav-panel',     { angle: 58,  scale: 1.43, duration: 1300, peak: 1.56 }],
]);

function mountOrbit(brand) {
    const orbit = document.createElement('div');
    orbit.id = 'op-orbit';
    orbit.setAttribute('aria-hidden', 'true');
    const dial = document.createElement('span');
    const wheel = document.createElement('span');
    const rays = document.createElement('span');
    wheel.className = 'op-orbit-wheel';
    rays.className = 'op-orbit-rays';
    wheel.append(rays);
    dial.append(wheel);
    orbit.append(dial);
    document.body.append(orbit);
    const rotor = brand.querySelector('g');
    const opened = new Set();
    const currentPanel = () => Array.from(opened).at(-1);
    const canMove = () => !document.hidden && !prefersReducedMotion() && dial.animate;
    function pose(angle, scale, opacity) {
        const shift = Math.max(0, scale - 1) * 140;
        return { transform: `translate(${-shift}px, ${shift}px) rotate(${angle}deg) scale(${scale})`, opacity };
    }
    const rest = pose(0, 1, .92);
    const ease = 'cubic-bezier(.22,.68,.22,1)';
    let dialAnimation, logoAnimation, spin, pulse;

    function clearPose() {
        dial.style.removeProperty('transform');
        dial.style.removeProperty('opacity');
        rotor.style.removeProperty('transform');
    }

    function reset() {
        for (const animation of [dialAnimation, logoAnimation, spin, pulse]) animation?.cancel();
        dialAnimation = logoAnimation = spin = pulse = null;
        rays.classList.remove('op-lit');
        clearPose();
    }

    function move(panel, initial = false) {
        if (!canMove()) return reset();
        const profile = ORBIT_POSES.get(panel);
        const { angle = 0, scale = 1, duration = 1080, peak, breathe } = profile || {};
        const style = dialAnimation?.playState === 'running' ? getComputedStyle(dial) : dial.style;
        const from = initial ? pose(-15, .97, .52) : {
            transform: style.transform || rest.transform,
            opacity: style.opacity || rest.opacity,
        };
        const logoStyle = logoAnimation?.playState === 'running' ? getComputedStyle(rotor) : rotor.style;
        const logoFrom = initial ? 'rotate(-60deg)' : logoStyle.transform || 'rotate(0deg)';
        const logoTo = `rotate(${angle * 1.5}deg)`;
        const target = profile ? pose(angle, scale, 1) : rest;

        // Fold the live spin into the outer transform before returning home.
        // Matrix interpolation takes the short path even after many revolutions.
        if (!profile && spin) {
            const outer = new DOMMatrix(getComputedStyle(dial).transform);
            const inner = new DOMMatrix(getComputedStyle(wheel).transform);
            from.transform = outer.multiply(inner).toString();
            const beamFrom = getComputedStyle(rays).transform;
            spin.cancel();
            spin = null;
            pulse.cancel();
            rays.classList.remove('op-lit');
            pulse = rays.animate([{ transform: beamFrom }, { transform: 'scale(.91)' }], {
                duration: 600, easing: 'ease-out',
            });
        } else if (profile && !spin) {
            pulse?.cancel();
            rays.classList.add('op-lit');
            spin = wheel.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], {
                duration: 48000, iterations: Infinity,
            });
            pulse = rays.animate([{ transform: 'scale(.99)' }, { transform: 'scale(1.15)' }], {
                duration: 1700, iterations: Infinity, direction: 'alternate', easing: 'ease-in-out',
            });
        }

        // Start a return gently even when the shortest way home is backwards.
        const frames = [{ ...from, easing: profile || initial ? ease : 'cubic-bezier(.36,.04,.24,1)' }];
        if (breathe) {
            frames.push(
                { ...pose(angle, scale + breathe, 1), offset: .33, easing: 'ease-in-out' },
                { ...pose(angle, scale - breathe * .45, .74), offset: .69, easing: 'ease-in-out' }
            );
        } else if (peak) {
            frames.push({ ...pose(angle, peak, 1), offset: .62, easing: 'ease-in-out' });
        }
        frames.push(target);
        dialAnimation?.cancel();
        logoAnimation?.cancel();
        if (profile) {
            Object.assign(dial.style, target);
            rotor.style.transform = logoTo;
        } else {
            clearPose();
        }
        dialAnimation = dial.animate(frames, duration);
        logoAnimation = rotor.animate([{ transform: logoFrom }, { transform: logoTo }], {
            duration: profile ? 620 : 700, easing: ease,
        });
    }

    // Observe the nine drawer roots only. Pinned drawers can stay open behind
    // another one, so return to the most recently opened remaining drawer.
    const panels = new MutationObserver((records) => {
        const previous = currentPanel();
        for (const { target } of records) {
            if (target.classList.contains('openDrawer')) opened.add(target.id);
            else opened.delete(target.id);
        }
        const next = currentPanel();
        if (next !== previous) move(next);
    });
    for (const id of ORBIT_POSES.keys()) {
        const panel = document.getElementById(id);
        if (!panel) continue;
        if (panel.classList.contains('openDrawer')) opened.add(id);
        panels.observe(panel, { attributeFilter: ['class'] });
    }
    state.observers.push(panels);

    function syncMotion() {
        if (!canMove()) reset();
        else if (opened.size) move(currentPanel());
        syncSnowLoop();
    }
    listen(document, 'visibilitychange', syncMotion);
    listen(motionPreference, 'change', syncMotion);
    let reduced = document.body.classList.contains('reduced-motion');
    const observer = new MutationObserver(() => {
        const next = document.body.classList.contains('reduced-motion');
        if (reduced === next) return;
        reduced = next;
        syncMotion();
    });
    observer.observe(document.body, { attributeFilter: ['class'] });
    state.observers.push(observer);
    addCleanup(reset);
    move(currentPanel(), true);
}

function mountRailExtras() {
    const rail = document.getElementById('top-settings-holder');
    if (!rail || document.getElementById('op-rail-extras')) return;

    const brand = document.createElement('span');
    brand.id = 'op-rail-brand';
    brand.innerHTML = ICONS.orbit;
    rail.prepend(brand);
    mountOrbit(brand);

    const dock = document.createElement('div');
    dock.id = 'op-rail-extras';

    const themeBtn = document.createElement('button');
    themeBtn.id = 'op-toggle-theme';
    themeBtn.type = 'button';
    themeBtn.className = 'op-rail-btn';
    themeBtn.addEventListener('click', () => applyThemeMode(!state.dayMode));

    const snowBtn = document.createElement('button');
    snowBtn.id = 'op-toggle-snow';
    snowBtn.type = 'button';
    snowBtn.className = 'op-rail-btn';
    snowBtn.innerHTML = ICONS.snow;
    snowBtn.addEventListener('click', () => applySnowMode(!state.snowEnabled, true));

    dock.append(themeBtn, snowBtn);
    rail.appendChild(dock);

    applyThemeMode(state.dayMode);
    applySnowMode(state.snowEnabled, false);
}

/* ==========================================================================
   5. Borderless Character Gallery Modal Backdrop + Esc Dismissal
   ========================================================================== */

function ensureGalleryBackdrop() {
    let backdrop = document.getElementById('op-gallery-backdrop');
    if (!backdrop) {
        backdrop = document.createElement('div');
        backdrop.id = 'op-gallery-backdrop';
        backdrop.addEventListener('click', () => {
            const rightPanel = document.getElementById('right-nav-panel');
            if (rightPanel && rightPanel.classList.contains('openDrawer')) {
                document.getElementById('rightNavDrawerIcon')?.click();
            }
        });
        document.body.appendChild(backdrop);
    }
    return backdrop;
}

function syncGalleryBackdrop() {
    const backdrop = ensureGalleryBackdrop();
    const rightPanel = document.getElementById('right-nav-panel');
    const open = Boolean(rightPanel && rightPanel.classList.contains('openDrawer'));
    backdrop.classList.toggle('op-visible', open);
    if (open) {
        const list = document.getElementById('rm_print_characters_block') || rightPanel;
        upgradeHdImagesInScope(list, false);
    }
}

/* ==========================================================================
   6. Zero-Reflow Adaptive Winter Snowfall Micro-Canvas Inside #send_form
   ========================================================================== */

function prefersReducedMotion() {
    return document.body.classList.contains('reduced-motion') || Boolean(motionPreference?.matches);
}

function syncSnowCanvasSize(canvas) {
    if (!canvas || !canvas.isConnected) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    const prev = state.snowDims;
    const changedSignificantly = Math.abs(w - prev.w) > 24 || Math.abs(h - prev.h) > 12;
    state.snowDims = { w, h, dpr };
    const targetW = Math.floor(w * dpr);
    const targetH = Math.floor(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
    }
    if (changedSignificantly || state.snowParticles.length === 0) {
        seedSnowParticles(w, h);
    }
}

function ensureSnowCanvas() {
    const sendForm = document.getElementById('send_form');
    if (!sendForm) return null;
    let canvas = document.getElementById('op-snow-canvas');
    if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.id = 'op-snow-canvas';
        canvas.setAttribute('aria-hidden', 'true');
        sendForm.prepend(canvas);
        syncSnowCanvasSize(canvas);
        if (typeof ResizeObserver !== 'undefined' && !state.snowResizeObserver) {
            state.snowResizeObserver = new ResizeObserver(() => syncSnowCanvasSize(canvas));
            state.snowResizeObserver.observe(sendForm);
        }
    }
    return canvas;
}

function seedSnowParticles(w, h) {
    // Featherweight 8..14 flakes (zero visual clutter, ultra-low fill cost)
    const count = Math.min(14, Math.max(8, Math.floor(w / 85)));
    const arr = [];
    for (let i = 0; i < count; i++) {
        arr.push({
            x: Math.random() * w,
            y: Math.random() * h,
            r: 0.8 + Math.random() * 1.35,
            vy: 0.22 + Math.random() * 0.42,
            vx: (Math.random() - 0.35) * 0.26,
            phase: Math.random() * Math.PI * 2,
            alpha: 0.28 + Math.random() * 0.54,
            tint: i % 3,
        });
    }
    state.snowParticles = arr;
}

function triggerSendSparkle() {
    if (!state.snowEnabled || prefersReducedMotion()) return;
    const { w, h } = state.snowDims;
    if (!w || !h) return;
    const originX = Math.max(12, w - 42);
    const originY = h * 0.52;
    for (let i = 0; i < 7; i++) {
        const angle = Math.PI + (Math.random() - 0.5) * 1.9;
        const speed = 0.8 + Math.random() * 1.5;
        state.sparkParticles.push({
            x: originX,
            y: originY,
            vx: Math.cos(angle) * speed,
            vy: Math.sin(angle) * speed - 0.3,
            life: 1,
            r: 1.1 + Math.random() * 1.3,
        });
    }
}

function markScrollingActivity() {
    if (!state.snowEnabled || prefersReducedMotion()) return;
    if (!state.isScrolling) stopSnowLoop();
    state.isScrolling = true;
    if (state.scrollResumeTimer) clearTimeout(state.scrollResumeTimer);
    state.scrollResumeTimer = setTimeout(() => {
        state.scrollResumeTimer = 0;
        state.isScrolling = false;
        syncSnowLoop();
    }, 220);
}

function stopSnowLoop() {
    clearTimeout(state.snowTimer);
    state.snowTimer = 0;
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.rafId = 0;
}

function releaseSnowCanvas() {
    stopSnowLoop();
    state.snowResizeObserver?.disconnect();
    state.snowResizeObserver = null;
    document.getElementById('op-snow-canvas')?.remove();
    state.snowParticles.length = 0;
    state.sparkParticles.length = 0;
    state.snowDims = { w: 0, h: 0, dpr: 1 };
}

function syncSnowLoop() {
    if (!state.initialized || !state.snowEnabled || prefersReducedMotion()) {
        if (state.snowDims.w) releaseSnowCanvas();
        return;
    }
    if (document.hidden || state.isScrolling || state.isGenerating) return stopSnowLoop();
    if (state.rafId || state.snowTimer) return;
    const canvas = ensureSnowCanvas();
    const ctx2d = canvas?.getContext('2d');
    if (!ctx2d) return;

    const frame = () => {
        state.rafId = 0;
        if (!canvas.isConnected) return releaseSnowCanvas();
        // Avoid waking up on every display refresh, especially on 120/144 Hz screens.
        state.snowTimer = setTimeout(() => {
            state.snowTimer = 0;
            state.rafId = requestAnimationFrame(frame);
        }, SNOW_FRAME_MS);
        const { w, h, dpr } = state.snowDims;
        if (!w || !h) return;

        ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx2d.clearRect(0, 0, w, h);

        const isDay = state.dayMode;
        const palette = isDay
            ? ['rgba(201,100,66,', 'rgba(196,132,53,', 'rgba(128,112,96,']
            : ['rgba(255,255,255,', 'rgba(155,235,255,', 'rgba(255,238,196,'];

        for (let i = 0; i < state.snowParticles.length; i++) {
            const p = state.snowParticles[i];
            p.phase += 0.036;
            p.y += p.vy;
            p.x += p.vx + Math.sin(p.phase) * 0.2;
            if (p.y > h + 3) {
                p.y = -3;
                p.x = Math.random() * w;
            }
            if (p.x > w + 4) p.x = -4;
            if (p.x < -4) p.x = w + 4;

            const a = isDay ? p.alpha * 0.42 : p.alpha * 0.78;
            ctx2d.beginPath();
            ctx2d.fillStyle = `${palette[p.tint]}${a.toFixed(2)})`;
            ctx2d.arc(p.x, p.y, p.r, 0, Math.PI * 2);
            ctx2d.fill();
        }

        for (let i = state.sparkParticles.length - 1; i >= 0; i--) {
            const sp = state.sparkParticles[i];
            sp.x += sp.vx;
            sp.y += sp.vy;
            sp.life -= 0.05;
            if (sp.life <= 0) {
                state.sparkParticles.splice(i, 1);
                continue;
            }
            ctx2d.beginPath();
            ctx2d.fillStyle = isDay
                ? `rgba(201,100,66,${(sp.life * 0.75).toFixed(2)})`
                : `rgba(255,242,206,${(sp.life * 0.92).toFixed(2)})`;
            ctx2d.arc(sp.x, sp.y, sp.r * sp.life, 0, Math.PI * 2);
            ctx2d.fill();
        }
    };
    state.rafId = requestAnimationFrame(frame);
}

/* ==========================================================================
   7. Coalesced Debounced Scheduler & Streaming-Safe DOM Observers
   ========================================================================== */

function scheduleRefresh(flags = { welcome: true, portrait: true, gallery: true, images: true }) {
    const f = state.pendingFlags;
    if (flags.welcome) f.welcome = true;
    if (flags.portrait) f.portrait = true;
    if (flags.gallery) f.gallery = true;
    if (flags.images) f.images = true;

    if (state.refreshTimer) return;
    state.refreshTimer = setTimeout(() => {
        state.refreshTimer = 0;
        const run = { ...state.pendingFlags };
        state.pendingFlags = { welcome: false, portrait: false, gallery: false, images: false };

        if (run.welcome) enhanceWelcomePanel();
        if (run.portrait) syncAutoPortrait();
        if (run.gallery) syncGalleryBackdrop();
        if (run.images) upgradeHdImagesInScope(document, false);
    }, 110);
}

function handleChatMutations(records) {
    let needWelcome = false;
    let needPortrait = false;
    const newAvatarImgs = [];

    for (let i = 0; i < records.length; i++) {
        const rec = records[i];
        const target = rec.target;

        if (target instanceof Element) {
            const mesText = target.closest('.mes_text');
            const mes = mesText?.closest('.mes');
            if (mes) {
                if (mes.getAttribute('is_user') === 'true') syncUserMessageToggle(mes);
                scheduleContrastScan(mes);
                continue;
            }
            if (target.closest('.mes_reasoning, .mes_buttons, .extraMesButtons, .mes_edit_buttons, .op-message-toggle')) {
                continue;
            }
        }

        for (let j = 0; j < rec.addedNodes.length; j++) {
            const node = rec.addedNodes[j];
            if (!(node instanceof Element)) continue;
            if (
                node.classList.contains('welcomePanel') ||
                node.classList.contains('recentChat') ||
                node.classList.contains('recentChatList') ||
                node.querySelector?.('.welcomePanel, .recentChat')
            ) {
                needWelcome = true;
                needPortrait = true;
            }
            if (node.classList.contains('mes')) {
                needPortrait = true;
                const av = node.querySelector('.avatar img');
                if (av) newAvatarImgs.push(av);
                syncUserMessageToggle(node);
                scheduleContrastScan(node);
            } else if (node.matches?.('.avatar img')) {
                newAvatarImgs.push(node);
            } else if (node.classList.contains('avatar')) {
                const av = node.querySelector('img');
                if (av) newAvatarImgs.push(av);
            }
        }

        for (let j = 0; j < rec.removedNodes.length; j++) {
            const node = rec.removedNodes[j];
            if (!(node instanceof Element)) continue;
            if (node.classList.contains('mes')) {
                const avatar = node.querySelector('.avatar img');
                if (avatar) state.imageObserver?.unobserve(avatar);
                state.dirtyMessages.delete(node);
                state.contrastScanned.delete(node);
                state.contrastObserver?.unobserve(node);
                clearTextContrast(node);
            }
            if (node.classList.contains('welcomePanel') || node.classList.contains('mes')) {
                needWelcome = true;
                needPortrait = true;
            }
        }
    }

    for (let i = 0; i < newAvatarImgs.length; i++) {
        observeOrUpgradeImage(newAvatarImgs[i], false);
    }

    if (needWelcome || needPortrait) {
        scheduleRefresh({ welcome: needWelcome, portrait: needPortrait, gallery: false, images: false });
    }
}

function initRuntime() {
    if (state.initialized) return;
    state.initialized = true;

    // Activate self-contained bundled theme scope (reverted cleanly on disable/clean)
    document.body.classList.add('op-studio-active');

    state.dayMode = readPref(STORAGE_MODE, 'night') === 'day';
    const savedSnow = readPref(STORAGE_SNOW, null);
    // Keep idle decoration static. Snow runs only after an explicit opt-in via ❄.
    state.snowEnabled = savedSnow === '1';
    state.portraitCollapsed = readPref(STORAGE_PORTRAIT_COLLAPSED, '0') === '1';

    mountRailExtras();
    ensureGalleryBackdrop();

    // Immediate first paint sync (no 110ms flicker on initial load)
    enhanceWelcomePanel();
    syncAutoPortrait();
    syncGalleryBackdrop();
    upgradeHdImagesInScope(document, false);

    // 1. Watch message rendering and edits without reading styles during streaming.
    const chatEl = document.getElementById('chat');
    if (chatEl) {
        for (const mes of chatEl.querySelectorAll('.mes[is_user="true"]')) syncUserMessageToggle(mes);
        scheduleContrastScan();
        listen(chatEl, 'click', (event) => {
            const target = event.target;
            const button = target.closest?.('.op-message-toggle');
            if (button) {
                const expanded = button.getAttribute('aria-expanded') !== 'true';
                setUserMessageExpanded(button, expanded);
                if (expanded) scheduleContrastScan(button.closest('.mes'));
                else state.contrastObserver?.unobserve(button.closest('.mes'));
            } else if (target.closest?.('.mes_edit')) {
                const toggle = target.closest('.mes')?.querySelector(USER_MESSAGE_TOGGLE);
                if (toggle) setUserMessageExpanded(toggle, true);
            }
        }, true);
        listen(chatEl, 'toggle', (event) => {
            const target = event.target;
            const mes = target.closest?.('.mes_text')?.closest('.mes');
            if (mes && target.open) scheduleContrastScan(mes);
        }, true);

        // Some character cards insert hidden text first and fade it in later.
        // Revisit that message after the reveal, without watching style mutations.
        const onReveal = (event) => {
            if (event.type === 'transitionend' && event.propertyName !== 'opacity') return;
            const target = event.target;
            if (event.pseudoElement || target instanceof SVGElement || !target.closest?.('.mes_text')) return;
            if (event.type === 'transitionend' && target.hasAttribute('data-op-text-contrast')
                && target.style.getPropertyPriority('opacity') === 'important') return;
            const mes = target.closest('.mes');
            if (mes && !deferMessageContrast(mes)) scheduleContrastScan(mes);
        };
        listen(chatEl, 'animationend', onReveal);
        listen(chatEl, 'transitionend', onReveal);

        const chatObs = new MutationObserver(handleChatMutations);
        chatObs.observe(chatEl, { childList: true, subtree: true });
        state.observers.push(chatObs);
        listen(chatEl, 'scroll', markScrollingActivity, { passive: true });
    }

    // 2. Class-only observer on #right-nav-panel (ZERO subtree overhead when editing cards or bulk-selecting!)
    const rightPanel = document.getElementById('right-nav-panel');
    if (rightPanel) {
        const panelObs = new MutationObserver(() => syncGalleryBackdrop());
        panelObs.observe(rightPanel, { attributes: true, attributeFilter: ['class'] });
        state.observers.push(panelObs);
    }

    // 3. Direct-child observer on #rm_print_characters_block (only fires on pagination / search re-render)
    const charList = document.getElementById('rm_print_characters_block');
    if (charList) {
        const listObs = new MutationObserver((records) => {
            for (let i = 0; i < records.length; i++) {
                const added = records[i].addedNodes;
                for (let j = 0; j < added.length; j++) {
                    const node = added[j];
                    if (!(node instanceof Element)) continue;
                    const av = node.querySelector?.('.avatar img');
                    if (av) observeOrUpgradeImage(av, false);
                }
            }
        });
        listObs.observe(charList, { childList: true });
        state.observers.push(listObs);
        listen(charList, 'scroll', markScrollingActivity, { passive: true });
    }

    // 4. Direct-child observer on #movingDivs to sync O(1) body.op-has-portrait if user toggles native zoomed avatar
    const movingDivs = document.getElementById('movingDivs');
    if (movingDivs) {
        const zoomObs = new MutationObserver(() => {
            scheduleRefresh({ welcome: false, portrait: true, gallery: false, images: false });
        });
        zoomObs.observe(movingDivs, { childList: true });
        state.observers.push(zoomObs);
    }

    // Bind ST official eventSource hooks when present
    const ctx = getContextSafe();
    const et = ctx?.eventTypes ?? ctx?.event_types;
    if (ctx?.eventSource && et) {
        const bindEvent = (ev, fn) => {
            if (!ev) return;
            ctx.eventSource.on(ev, fn);
            addCleanup(() => ctx.eventSource.removeListener?.(ev, fn));
        };

        const sentMessage = watchSentMessage(chatEl, et, bindEvent);
        bindEvent(et.CHAT_CHANGED, () => {
            sentMessage?.cancel();
            state.currentPortraitSrc = '';
            scheduleRefresh({ welcome: true, portrait: true, gallery: false, images: true });
            scheduleContrastScan();
        });
        bindEvent(et.CHARACTER_EDITED, () => {
            state.currentPortraitSrc = '';
            scheduleRefresh({ welcome: false, portrait: true, gallery: true, images: false });
        });
        bindEvent(et.APP_READY, () => {
            scheduleRefresh({ welcome: true, portrait: true, gallery: true, images: true });
            scheduleContrastScan();
        });
        bindEvent(et.CHARACTER_MESSAGE_RENDERED, (mesId) => {
            if (!state.currentPortraitSrc) {
                scheduleRefresh({ welcome: false, portrait: true, gallery: false, images: false });
            }
            markMessageUpdated(mesId);
        });

        function markMessageUpdated(mesId) {
            if (mesId === undefined || mesId === null) return;
            const mes = document.querySelector(`#chat .mes[mesid="${CSS.escape(String(mesId))}"]`);
            if (mes) {
                syncUserMessageToggle(mes);
                scheduleContrastScan(mes);
            }
            return mes;
        }
        bindEvent(et.USER_MESSAGE_RENDERED, id => {
            const mes = markMessageUpdated(id);
            sentMessage?.rendered(id, mes);
        });
        bindEvent(et.MESSAGE_EDITED, markMessageUpdated);
        bindEvent(et.MESSAGE_SWIPED, markMessageUpdated);
        bindEvent(et.MESSAGE_UPDATED, markMessageUpdated);
        bindEvent(et.GENERATION_STARTED, () => {
            state.isGenerating = true;
            stopSnowLoop();
        });
        const finishGeneration = () => {
            state.isGenerating = false;
            syncSnowLoop();
            scheduleContrastScan(document.querySelector('#chat .last_mes'));
        };
        bindEvent(et.GENERATION_ENDED, finishGeneration);
        bindEvent(et.GENERATION_STOPPED, finishGeneration);
    }

    // Window resize (debounced via scheduleRefresh + sync snow canvas once)
    listen(
        window,
        'resize',
        () => {
            const canvas = document.getElementById('op-snow-canvas');
            if (canvas) syncSnowCanvasSize(canvas);
            scheduleRefresh({ welcome: false, portrait: true, gallery: true, images: false });
        },
        { passive: true }
    );

    listen(document, 'keydown', (e) => {
        if (e.key === 'Escape') {
            const rp = document.getElementById('right-nav-panel');
            if (rp && rp.classList.contains('openDrawer')) {
                document.getElementById('rightNavDrawerIcon')?.click();
            }
        }
    });

    const sendBtn = document.getElementById('send_but');
    const textarea = document.getElementById('send_textarea');
    listen(sendBtn, 'click', () => triggerSendSparkle());
    listen(textarea, 'keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) triggerSendSparkle();
    });
}

export function destroy() {
    document.removeEventListener('DOMContentLoaded', initRuntime);
    releaseSnowCanvas();
    state.pendingFlags = { welcome: false, portrait: false, gallery: false, images: false };
    if (state.refreshTimer) {
        clearTimeout(state.refreshTimer);
        state.refreshTimer = 0;
    }
    if (state.scrollResumeTimer) {
        clearTimeout(state.scrollResumeTimer);
        state.scrollResumeTimer = 0;
    }
    if (state.imageObserver) {
        try {
            state.imageObserver.disconnect();
        } catch {
            // Ignore
        }
        state.imageObserver = null;
    }
    resetMessageContrast();
    document.querySelectorAll('#chat .op-message-toggle').forEach((button) => button.remove());
    document.querySelectorAll('#chat [data-op-message-id]').forEach((el) => {
        if (el.id.startsWith('op-user-message-')) el.removeAttribute('id');
        el.removeAttribute('data-op-message-id');
    });
    cancelHdProbes();
    restoreImages();
    for (const card of document.querySelectorAll('.recentChat[data-op-revealed]')) {
        card.classList.add('hidden');
        delete card.dataset.opRevealed;
    }
    for (const node of document.querySelectorAll('.recentChat .chatMessage')) {
        const saved = state.excerpts.get(node);
        if (saved && saved.cleaned === node.textContent) node.replaceChildren(...saved.children);
    }
    state.excerpts = new WeakMap();
    state.isScrolling = false;
    state.isGenerating = false;

    while (state.observers.length) {
        try {
            state.observers.pop().disconnect();
        } catch {
            // Ignore
        }
    }
    while (state.cleanups.length) {
        try {
            state.cleanups.pop()();
        } catch {
            // Ignore
        }
    }
    for (const id of [
        'op-orbit', 'op-rail-brand', 'op-rail-extras', 'op-gallery-backdrop',
        'op-unlock-infinite-chats', 'op-auto-portrait', 'op-portrait-restore',
    ]) document.getElementById(id)?.remove();
    document.body.classList.remove(
        'op-studio-active',
        'op-theme-day',
        'op-is-lobby',
        'op-has-portrait'
    );
    state.currentPortraitSrc = '';
    state.initialized = false;
}

// Official ST v1.17+ Manifest Lifecycle Hooks
export function onActivate() {
    // Keep synchronous load phase lightweight; defer DOM mount to ready state
}

export function onEnable() {
    initRuntime();
}

export function onDisable() {
    destroy();
}

export function onClean() {
    destroy();
}

// Auto-bootstrap cleanly on DOM ready for both ST 1.17+ and older hosts
if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initRuntime, { once: true });
    } else {
        initRuntime();
    }
}

export { EXT_ID };
