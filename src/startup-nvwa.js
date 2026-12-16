import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendStartupAsset } from './startup-static.js';

export const NVWA_ENTRY_SHA256 = 'dff7ecb5bd8d780a020a84d7096f045879cd8e71f0493d14431f78ba5210acd8';
export const NVWA_LAYOUT_SHA256 = 'd890a395379593a9c7df15dd677fd7f8f2f3c7f06d4b1c6eae4950984011b735';
export const NVWA_STYLE_SHA256 = '63a918577470b1b50f4909b1ae56767652b5c3707057086cf7df801e71c9b2f9';
const entryUrl = '/scripts/extensions/third-party/NVWA-Liquid-Glass/index.js';
export const NVWA_ASSET_SHA256 = 'aec85f63696bfd0452e2d5c13031dc5698256dcad56b1dced0ec99e0ef65ce04';
const publishedDirectory = fileURLToPath(new URL('../dist/startup-pack/nvwa/', import.meta.url));
const artifactMapping = fileURLToPath(new URL('../tools/startup-pack/nvwa-artifacts.json', import.meta.url));
const prefix = entryUrl.slice(0, entryUrl.lastIndexOf('/') + 1);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const glassSources = new Map([
    ['ball-glass.js', 'f629793b388911d9b8bb06b2a0db0bf7bd64232fba4a7f967623c14884675536'],
    ['glass-reflections.js', '06937a7090fa3540f6027ba5e21cb1951ffdaee771276529f255eac29accdf3c'],
    ['liquid-glass-web.js', '2efbff0a4afb85c9cb96be14f22df2e8f09d8bcca97fd9a500af992a11813c63'],
    ['glass2.js', 'b59e1606e9b6b1093cfc7eeac082b8a6ba2d47ea02c5428324896a8942b9eec1'],
]);

// The extension already has a worker queue with a synchronous fallback. Let it
// handle the first frame too, only for the exact modules we reviewed.
export function adaptGlassSurface(file, bytes) {
    if (!bytes || glassSources.get(file) !== digest(bytes)) return null;
    const edits = {
        'ball-glass.js': [
            ['{ workerFactory, computeSync,', '{ workerFactory, deferStartup: true, computeSync,'],
        ],
        'glass-reflections.js': [
            ['if(overlay&&width*height>=16000){', `if(window.stAccountStartup?.complete === false || ((overlay || el.matches('.mes.last_mes')) && width*height>=16000)){`],
            ['if (wanted.get(el) === key && el.style.getPropertyValue', `if (!visible && jobs.get(key)?.clients.has(el)) release(el);
        if (wanted.get(el) === key && el.style.getPropertyValue`],
        ],
        'liquid-glass-web.js': [
            ['!map && item.web?.value && item.web.filter.isConnected && preparation.request',
                `!map && ((item.web?.value && item.web.filter.isConnected) ||
                        (!options.sourcePlane && window.stAccountStartup?.complete === false)) && preparation.request`],
            ["el.style.setProperty('--ilg-web-tint', item.web.tint);", "el.style.setProperty('--ilg-web-tint', item.web?.tint ?? recipe.tint);"],
            ['if (!present(el, options, item.web.value))', 'if (!item.web?.value || !item.web.filter.isConnected || !present(el, options, item.web.value))'],
        ],
        'glass2.js': [
            ["dc.getContext('2d'), nctx = nc?.getContext('2d')",
                "dc.getContext('2d', { willReadFrequently: true }), nctx = nc?.getContext('2d', { willReadFrequently: true })"],
        ],
    }[file];
    let source = bytes.toString('utf8');
    for (const [before, after] of edits) {
        if (source.split(before).length !== 2) return null;
        source = source.replace(before, after);
    }
    return source;
}

export async function getNvwaPublishedAssets() {
    try {
        const manifest = JSON.parse(await fs.readFile(path.join(publishedDirectory, 'manifest.json'), 'utf8'));
        const fixed = JSON.parse(await fs.readFile(artifactMapping, 'utf8'));
        if (manifest.version !== 1 || manifest.source !== NVWA_ASSET_SHA256
            || !/^[a-f0-9]{64}$/.test(manifest.module) || !/^[a-f0-9]{64}$/.test(manifest.css)
            || fixed.version !== manifest.version || fixed.source !== manifest.source
            || fixed.module !== manifest.module || fixed.css !== manifest.css) return null;
        const [module, css] = await Promise.all([
            fs.readFile(path.join(publishedDirectory, `${manifest.module}.mjs`)),
            fs.readFile(path.join(publishedDirectory, `${manifest.css}.css`)),
        ]);
        if (digest(module) !== manifest.module || digest(css) !== manifest.css) return null;
        return { ...manifest, moduleBytes: module, cssBytes: css,
            moduleUrl: `${prefix}st-startup-${manifest.module}.mjs`, cssUrl: `${prefix}st-startup-${manifest.css}.css` };
    } catch {
        return null;
    }
}

export function adaptNvwaEntry(bytes, bundled = false) {
    if (createHash('sha256').update(bytes).digest('hex') !== NVWA_ENTRY_SHA256) return null;
    let source = bytes.toString('utf8');
    if (!bundled) {
        for (const [file, hash] of glassSources) {
            source = source.replace(`'./${file}'`, `'./${file}?st-glass=${hash}'`);
        }
        // Never seed the theme's own offscreen height cache with our estimate.
        const resize = 'messageRendering.resize(e.target, e.contentRect.height, e.contentRect.width);';
        if (source.split(resize).length !== 2) return null;
        source = source.replace(resize, `if (!chatEl.hasAttribute('data-st-history-layout')) ${resize}`);
    }
    const edits = [
        ["window.__ilgLoaded = new URL('.', import.meta.url).pathname;", "window.stNvwaTakeover.entryStarted = true;\nwindow.__ilgLoaded = new URL('.', import.meta.url).pathname;"],
        ['const ctx = SillyTavern.getContext();', 'const ctx = window.stNvwaTakeover.context;'],
        ['const chatBgLocked = () => !!SillyTavern.getContext().chatMetadata?.custom_background;', 'const chatBgLocked = () => !!window.stNvwaTakeover.liveContext()?.chatMetadata?.custom_background;'],
        ['const sp = SillyTavern.getContext().streamingProcessor;', 'const sp = window.stNvwaTakeover.liveContext()?.streamingProcessor;'],
        ['buildPanel();', 'window.stNvwaTakeover.defer(() => buildPanel());'],
        ['queueEnsureWalls();\nctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED', 'window.stNvwaTakeover.defer(() => queueEnsureWalls());\nctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED'],
        ["    if (el) new MutationObserver(() => S.enabled && applyTone()).observe(el, { attributes: true, attributeFilter: ['style'] });\n});", "    if (el) new MutationObserver(() => S.enabled && applyTone()).observe(el, { attributes: true, attributeFilter: ['style'] });\n});\nwindow.stNvwaTakeover.entryReady(S, () => applyRoot());"],
    ];
    for (const [before, after] of edits) {
        if (source.indexOf(before) < 0 || source.indexOf(before) !== source.lastIndexOf(before)) return null;
        source = source.replace(before, after);
    }
    return source;
}

// Static public files precede authenticated user files, just as in server-main.js.
export async function findNvwaFile(globalDirectory, userDirectory, file) {
    for (const root of [globalDirectory, userDirectory]) {
        if (!root) continue;
        try {
            const bytes = await fs.readFile(path.join(root, 'NVWA-Liquid-Glass', file));
            return bytes;
        } catch (error) {
            if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && error.code !== 'EISDIR') throw error;
        }
    }
    return null;
}

export async function isSupportedNvwa(globalDirectory, userDirectory) {
    const files = new Set();
    async function collect(root, relative = '') {
        let entries;
        try {
            entries = await fs.readdir(path.join(root, 'NVWA-Liquid-Glass', relative), { withFileTypes: true });
        } catch (error) {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
            throw error;
        }
        for (const entry of entries) {
            if (entry.name.startsWith('.')) continue;
            const name = relative ? `${relative}/${entry.name}` : entry.name;
            if (entry.isSymbolicLink()) throw new Error('NVWA contains a symbolic link');
            if (entry.isDirectory()) await collect(root, name);
            else if (entry.isFile() && /\.(?:js|css)$/.test(name)) files.add(name);
        }
    }
    for (const root of [globalDirectory, userDirectory]) if (root) await collect(root);
    const hash = createHash('sha256');
    for (const file of [...files].sort()) {
        const bytes = await findNvwaFile(globalDirectory, userDirectory, file);
        if (!bytes) return false;
        hash.update(file).update('\0').update(bytes).update('\0');
    }
    return files.size === 43 && hash.digest('hex') === NVWA_ASSET_SHA256;
}

export function startupNvwaAdapter(globalDirectory, enabled) {
    return async (request, response, next) => {
        if (!enabled || !['GET', 'HEAD'].includes(request.method)
            || request.headers.range || !request.user?.directories?.extensions) return next();
        if (!request.path.startsWith(prefix)) return next();
        const relative = request.path.slice(prefix.length);
        const published = /^st-startup-([a-f0-9]{64})\.(mjs|css)$/.exec(relative);
        if (published) {
            try {
                const assets = await getNvwaPublishedAssets();
                if (!assets || !await isSupportedNvwa(globalDirectory, request.user.directories.extensions)) return response.sendStatus(409);
                const [hash, ext] = [published[1], published[2]];
                if (hash !== (ext === 'mjs' ? assets.module : assets.css)) return response.sendStatus(409);
                response.set('Cache-Control', 'private, max-age=31536000, immutable');
                return sendStartupAsset(request, response, ext === 'mjs' ? assets.moduleBytes : assets.cssBytes,
                    hash, ext === 'mjs' ? 'application/javascript' : 'text/css');
            } catch (error) {
                console.error('Unable to serve verified NVWA startup asset:', error);
                return response.sendStatus(409);
            }
        }
        if (!/^[\w-]+(?:\/[\w-]+)*\.(?:js|css)$/.test(relative)) return next();
        const expected = request.query?.['st-startup-sha256'];
        const contentHash = request.query?.['st-content-sha256'];
        const glassHash = request.query?.['st-glass'];
        try {
            const source = await findNvwaFile(globalDirectory, request.user.directories.extensions, relative);
            if (glassHash) {
                if (contentHash || expected || glassSources.get(relative) !== glassHash) return response.sendStatus(409);
                const adapted = adaptGlassSurface(relative, source);
                if (!adapted) return response.sendStatus(409);
                response.set('Cache-Control', 'private, no-cache');
                return response.type('application/javascript').send(adapted);
            }
            if (contentHash) {
                if (!source || typeof contentHash !== 'string' || contentHash !== digest(source)) return response.sendStatus(409);
                response.set('Cache-Control', 'private, max-age=31536000, immutable');
                return response.type(path.extname(relative)).send(source);
            }
            if (!expected) {
                if (!source) return next();
                response.set('Cache-Control', 'private, no-cache');
                response.set('ETag', `"${createHash('sha256').update(source).digest('hex')}"`);
                delete request.headers['if-modified-since'];
                if (request.fresh) return response.status(304).end();
                return response.type(path.extname(relative)).send(source);
            }
            if (request.path !== entryUrl) return response.sendStatus(409);
            const adapted = source && adaptNvwaEntry(source);
            if (expected && (expected !== NVWA_ENTRY_SHA256 || !adapted || !await isSupportedNvwa(globalDirectory, request.user.directories.extensions))) return response.sendStatus(409);
            if (!adapted) return next();
            response.set('Cache-Control', 'private, no-cache');
            return response.type('application/javascript').send(adapted);
        } catch (error) {
            console.error('Unable to adapt NVWA startup entry:', error);
            if (expected || contentHash || glassHash) return response.sendStatus(409);
            return next();
        }
    };
}
