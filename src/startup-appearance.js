import fs from 'node:fs/promises';
import path from 'node:path';
import { getNvwaPublishedAssets, isSupportedNvwa, NVWA_ENTRY_SHA256 } from './startup-nvwa.js';
import { readStartupSettingsAsync } from './startup-catalog.js';

const extensionName = 'NVWA-Liquid-Glass';
const extensionPrefix = `/scripts/extensions/third-party/${extensionName}/`;
const appearanceFields = {
    main_text_color: 'string', italics_text_color: 'string', underline_text_color: 'string',
    quote_text_color: 'string', blur_tint_color: 'string', chat_tint_color: 'string',
    user_mes_blur_tint_color: 'string', bot_mes_blur_tint_color: 'string',
    shadow_color: 'string', border_color: 'string', custom_css: 'string',
    blur_strength: 'number', shadow_width: 'number', font_scale: 'number', chat_width: 'number',
    fast_ui_mode: 'boolean', waifuMode: 'boolean', noShadows: 'boolean',
    reduced_motion: 'boolean', compact_input_area: 'boolean',
    chat_display: 'number', avatar_style: 'number',
};
const nvwaFields = {
    enabled: 'boolean', float: 'boolean', icons: 'boolean', font: 'boolean', toneBtn: 'boolean',
    home: 'boolean', floatBall: 'boolean', refract: 'boolean', refractMes: 'boolean',
    iosMaterial: 'boolean', iosSvgTrial: 'boolean', androidWebViewRefract: 'boolean', mobileTilt: 'boolean', panelRead: 'boolean', firstLineIndent: 'boolean',
    justifyText: 'boolean', qrFold: 'boolean', compatibilityMode: 'string', glassStyle: 'string',
    composerLayout: 'string', tone: 'string', customTextTone: 'string', chatBackground: 'string', engine: 'string', webPreset: 'string',
    readingStyle: 'string', avatar: 'string', topShortcut1: 'string', topShortcut2: 'string',
    v: 'number', dayStart: 'number', dayEnd: 'number', chatVeil: 'number', chatFontSize: 'number',
    saturate: 'number', brightness: 'number', highlight: 'number', radius: 'number',
    pShadow: 'number', pSheen: 'number', mesTint: 'number', scrim: 'number', tint: 'number',
    barBlur: 'number', panelBlur: 'number', proseLeading: 'number', proseInset: 'number',
};

async function readJson(file) {
    try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
        return null;
    }
}

async function isFile(file) {
    try {
        return (await fs.stat(file)).isFile();
    } catch {
        return false;
    }
}

// Public static files are checked before the user extension route, on a per-file basis.
async function extensionFile(globalDirectory, userDirectory, name) {
    for (const root of [globalDirectory, userDirectory]) {
        if (root && await isFile(path.join(root, extensionName, name))) return true;
    }
    return false;
}

function validAssetName(name, extension) {
    return typeof name === 'string' && /^[\w.-]+(?:\/[\w.-]+)*$/.test(name)
        && name.split('/').every(part => !part.startsWith('.')) && name.endsWith(extension);
}

async function getExtension(settings, directories, globalDirectory, extensionsEnabled) {
    const disabled = settings?.extension_settings?.disabledExtensions;
    if (!extensionsEnabled || (Array.isArray(disabled) && disabled.includes(`third-party/${extensionName}`))) return null;
    let manifest = null;
    for (const root of [globalDirectory, directories.extensions]) {
        if (root && await isFile(path.join(root, extensionName, 'manifest.json'))) {
            manifest = await readJson(path.join(root, extensionName, 'manifest.json'));
            break;
        }
    }
    if (!manifest || manifest.minimum_client_version || manifest.requires?.length || manifest.dependencies?.length) return null;
    const asset = async (name, ext) => validAssetName(name, ext) && await extensionFile(globalDirectory, directories.extensions, name)
        ? extensionPrefix + name.split('/').map(encodeURIComponent).join('/') : null;
    const css = await asset(manifest.css, '.css');
    const js = await asset(manifest.js, '.js');
    if (!css && !js) return null;
    const configured = settings.extension_settings?.iosLiquidGlass?.enabled;
    const nvwaEnabled = configured === undefined ? true : typeof configured === 'boolean' ? configured : null;
    const saved = settings.extension_settings?.iosLiquidGlass;
    const nvwa = {};
    for (const [key, type] of Object.entries(nvwaFields)) {
        const value = saved?.[key];
        if (typeof value === type && (type !== 'number' || Number.isFinite(value))
            && (type !== 'string' || /^[\w:.-]{0,120}$/.test(value))) nvwa[key] = value;
    }
    // A custom typography studio configuration cannot be reproduced from this limited profile.
    const customTypography = saved?.typography != null;
    let supported = false;
    let published = null;
    try {
        supported = css === `${extensionPrefix}style.css` && js === `${extensionPrefix}index.js`
            && await isSupportedNvwa(globalDirectory, directories.extensions);
        if (supported) published = await getNvwaPublishedAssets();
    } catch {
        // An unreadable or changing installation must fall back to normal activation.
    }
    return { name: `third-party/${extensionName}`, css, modules: js ? [js] : [], styles: css ? [css] : [], nvwaEnabled, nvwa, customTypography, supported, adapterVersion: supported ? NVWA_ENTRY_SHA256 : null,
        startupModule: published?.moduleUrl ?? null, startupCss: published?.cssUrl ?? null };
}

/** Build only the appearance data needed before the normal settings request completes. */
export async function getStartupAppearance(directories, globalDirectory, extensionsEnabled = true, publicDirectory = '') {
    let settings = null;
    try {
        const entry = await readStartupSettingsAsync(directories);
        settings = entry.valid ? entry.parsed : null;
    } catch {
        // Preserve the appearance fallback for missing or unreadable settings.
    }
    if (!settings || typeof settings !== 'object') return { version: 1, powerUser: {}, background: null, extension: null };
    const powerUser = {};
    for (const [key, type] of Object.entries(appearanceFields)) {
        const value = settings.power_user?.[key];
        if (typeof value === type && (type !== 'number' || Number.isFinite(value))) powerUser[key] = value;
    }

    let background = null;
    const name = settings.background?.name;
    if (typeof name === 'string' && name && name !== '.' && name !== '..' && !/[\\/\0]/.test(name)) {
        const roots = [publicDirectory && path.join(publicDirectory, 'backgrounds'), directories.backgrounds].filter(Boolean);
        if ((await Promise.all(roots.map(root => isFile(path.join(root, name))))).some(Boolean)) {
            background = {
                name,
                url: `/backgrounds/${encodeURIComponent(name)}`,
                fitting: ['classic', 'cover', 'contain', 'stretch', 'center'].includes(settings.background?.fitting) ? settings.background.fitting : 'classic',
            };
        }
    }
    return { version: 1, powerUser, background, extension: await getExtension(settings, directories, globalDirectory, extensionsEnabled) };
}

/** Serialize JSON as inert HTML script text, including arbitrary custom CSS. */
export function serializeStartupAppearance(appearance) {
    const json = JSON.stringify(appearance).replace(/[<>&\u2028\u2029]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
    return `<script type="application/json" id="st-account-appearance">${json}</script>`;
}

/** Avoid cross-account conditional matches for identically named files. */
export function startupAppearanceCacheMiddleware(request, response, next) {
    if ((request.method === 'GET' || request.method === 'HEAD')
        && (request.path.startsWith('/backgrounds/') || request.path.startsWith(extensionPrefix))) {
        response.set('Cache-Control', 'private, no-cache');
        delete request.headers['if-none-match'];
        delete request.headers['if-modified-since'];
    }
    next();
}
