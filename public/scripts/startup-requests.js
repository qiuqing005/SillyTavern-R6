// Start fetching startup data while the main module graph is still downloading.
async function fetchCsrfToken(signal) {
    const response = await fetch('/csrf-token', { cache: 'no-store', signal });
    if (!response.ok) {
        throw new Error('Could not get a CSRF token');
    }
    const { token } = await response.json();
    if (typeof token !== 'string' || !token) {
        throw new Error('Invalid CSRF token response');
    }
    return token;
}

const csrfRequest = fetchCsrfToken(AbortSignal.timeout?.(30_000));
const version = startupJson('/version');
const languageList = startupJson('/locales/lang.json');
const locale = String(localStorage.getItem('language') || navigator.language || navigator.userLanguage || 'en').toLowerCase();
const translation = languageList.then(languages => Array.isArray(languages) && languages.some(x => x.lang === locale)
    && /^[a-z0-9-]+$/.test(locale) ? startupJson(`/locales/${locale}.json`) : null);
const secretState = csrfRequest.then(token => fetch('/api/secrets/read', {
    method: 'POST', headers: { 'X-CSRF-Token': token }, signal: AbortSignal.timeout(10000),
})).then(response => response.ok ? response : null).catch(() => null);
const appearanceExtension = 'third-party/NVWA-Liquid-Glass';
const appearancePrefix = `/scripts/extensions/${appearanceExtension}/`;
const slashRunner = 'third-party/JS-Slash-Runner';
const appearanceModules = [
    'index.js', 'glass2.js', 'orb.js', 'ios-wallpaper-refraction.js', 'bundled-wallpapers.js',
    'surface-policy.js', 'interaction-diagnostics.js', 'flicker-diagnostics.js', 'chat-compat.js',
    'fixed-position.js', 'message-rendering.js', 'host-interaction-state.js', 'composer-tools.js',
    'composer-layout.js', 'optics-settings.js', 'web-presets.js', 'ball-glass.js', 'mes-icons.js',
    'settings-panel.js', 'liquid-glass-web.js', 'card-clarity.js', 'glass-reflections.js',
    'glass-lighting.js', 'light-scope.js', 'wallpaper-sampling.js', 'appearance-bookmark.js',
    'typography.js', 'viewport.js', 'control-material.js', 'glass-performance.js',
    'ball-raster.js', 'reflection-raster.js', 'web-map-raster.js', 'web-map-cache.js',
    'typography-fonts.js',
];
let startupDiscovery;
const startupManifests = new Map();
const builtins = new Set([
    'assets', 'attachments', 'caption', 'connection-manager', 'expressions', 'gallery', 'memory',
    'quick-reply', 'regex', 'stable-diffusion', 'token-counter', 'translate', 'tts', 'vectors',
]);

// Unknown extensions can use the synchronous preset API during activation. Keep that contract.
export async function needsFullCatalog(data, settings) {
    if (!data.openai_presets_partial) return false;
    const selected = (settings.oai_settings ?? settings).preset_settings_openai ?? 'Default';
    if (!data.openai_settings[data.openai_setting_names.indexOf(selected)]) return true;
    if (!data.enable_extensions) return false;
    const extensions = await startupDiscovery;
    if (!Array.isArray(extensions) || (data.enable_extensions_auto_update && settings.currentVersion !== (await version)?.pkgVersion)) return true;
    const disabled = settings.extension_settings?.disabledExtensions ?? [];
    return extensions.some(({ name }) => !disabled.includes(name) && !builtins.has(name)
        && !(name === appearanceExtension && window.stAccountStartup?.profile.extension?.startupModule));
}

let catalogRequest;
export function takeStartupCatalog() {
    const request = catalogRequest;
    catalogRequest = null;
    return request;
}

function startupJson(url, priority = 'auto') {
    return fetch(url, { priority, signal: AbortSignal.timeout?.(10_000) })
        .then(async response => response.ok ? await response.json() : null)
        .catch(() => null);
}

export async function takeStartupExtensionDiscovery() {
    const discovery = startupDiscovery;
    startupDiscovery = null;
    return discovery;
}

export async function takeStartupExtensionManifest(name) {
    const request = startupManifests.get(name);
    startupManifests.delete(name);
    return request ?? null;
}

async function preloadAppearance(disabled) {
    if (disabled.includes(appearanceExtension)) return;
    if (window.stAccountStartup?.profile.extension?.startupModule) return;
    const manifest = await startupManifests.get(appearanceExtension);
    if (!manifest || manifest.minimum_client_version || manifest.requires?.length || manifest.dependencies?.length) return;

    // Start fetching this UI extension while the application is still preparing its settings.
    // The extension loader still applies its stylesheet and executes its module in activation order.
    const links = [];
    if (manifest.js === 'index.js' && document.createElement('link').relList.supports('modulepreload')) {
        for (const file of appearanceModules) {
            const link = document.createElement('link');
            link.rel = 'modulepreload';
            link.href = appearancePrefix + file;
            links.push(link);
        }
    }
    if (manifest.css === 'style.css') {
        for (const file of [manifest.css, 'settings-panel.css', 'typography.css', 'composer-icons.css']) {
            const link = document.createElement('link');
            link.rel = 'preload';
            link.as = 'style';
            link.href = appearancePrefix + file;
            links.push(link);
        }
    }
    document.head.append(...links);
}

async function preloadSlashRunner(disabled) {
    if (disabled.includes(slashRunner)) return;
    const manifest = await startupManifests.get(slashRunner);
    if (manifest?.version !== '4.12.2' || manifest.js !== 'dist/index.js'
        || manifest.requires?.length || manifest.dependencies?.length
        || !document.createElement('link').relList.supports('modulepreload')) return;

    // This dependency is discovered only when Slash Runner activates.
    const link = document.createElement('link');
    link.rel = 'modulepreload';
    link.href = `/scripts/extensions/${slashRunner}/lib/jsoneditor.js`;
    document.head.append(link);
}

if (document.documentElement.hasAttribute('data-startup-appearance-loading')) {
    startupDiscovery = startupJson('/api/extensions/discover?startup=1').then(extensions => {
        if (!Array.isArray(extensions)) return null;
        for (const extension of extensions) {
            const name = extension?.name;
            if (typeof name === 'string' && /^(?:third-party\/)?[\w-][\w.-]*$/.test(name) && !startupManifests.has(name)) {
                const priority = name === appearanceExtension || name === slashRunner ? 'auto' : 'low';
                const builtin = extension.type === 'system' && builtins.has(name) && extension.manifest;
                startupManifests.set(name, builtin ? Promise.resolve(extension.manifest) : startupJson(`/scripts/extensions/${name}/manifest.json`, priority));
            }
        }
        return extensions;
    });
}

let pendingSettings = csrfRequest.then(async token => {
    const response = await fetch('/api/settings/get', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        body: JSON.stringify({ view: 'startup' }),
        cache: 'no-cache',
        signal: AbortSignal.timeout?.(60_000),
    });
    const settings = response.ok ? await response.text() : null;
    if (settings && startupDiscovery) {
        const payload = JSON.parse(settings);
        const current = JSON.parse(payload.settings);
        void startupDiscovery.then(() => {
            if (!payload.enable_extensions) return;
            const disabled = current?.extension_settings?.disabledExtensions;
            const names = Array.isArray(disabled) ? disabled : [];
            return Promise.all([preloadAppearance(names), preloadSlashRunner(names)]);
        }).catch(() => {});
        if (await needsFullCatalog(payload, current)) {
            catalogRequest = fetch('/api/settings/get', {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
                body: JSON.stringify({ view: 'openai-presets' }), cache: 'no-cache',
                signal: AbortSignal.timeout(30000),
            }).then(response => response.ok ? response.json() : null).catch(() => null);
        }
    }
    return settings;
}).catch(() => null);

export async function takeStartupRequests() {
    const settings = pendingSettings;
    pendingSettings = null;
    try {
        return { token: await csrfRequest, settings, version, languageList, translation, secretState };
    } catch {
        // Early network failures must not change the regular startup retry path.
        return { token: await fetchCsrfToken(), settings: null };
    }
}
