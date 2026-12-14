import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const wallpaperName = 'liquid glass ink.png';
const wallpaperSourceHash = '10ab5a4945036c11a4cb5f235a27b5d50726d6b2b148d01514ab74386868dc58';
const wallpaperWebpHash = '15c285a399375a89403342812fff4d9d003a5a4f1ec91c4fa1fd0971c3c98687';
const wallpaperDirectory = fileURLToPath(new URL('../dist/startup-pack/', import.meta.url));

function acceptsWebp(accept) {
    if (typeof accept !== 'string') return false;
    return accept.split(',').some(part => {
        const [type, ...parameters] = part.split(';');
        if (type.trim().toLowerCase() !== 'image/webp') return false;
        const q = parameters.map(value => value.trim()).find(value => /^q\s*=/i.test(value));
        if (!q) return true;
        const match = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/i.exec(q);
        return !!match && Number(match[1]) > 0;
    });
}

async function readPublishedWallpaper() {
    try {
        const [manifestBytes, bytes] = await Promise.all([
            fs.readFile(path.join(wallpaperDirectory, 'wallpaper.json')),
            fs.readFile(path.join(wallpaperDirectory, 'wallpaper.webp')),
        ]);
        const manifest = JSON.parse(manifestBytes.toString('utf8'));
        if (manifest.version !== 1 || manifest.source !== wallpaperSourceHash || manifest.webp !== wallpaperWebpHash
            || manifest.width !== 1800 || manifest.height !== 1800
            || createHash('sha256').update(bytes).digest('hex') !== wallpaperWebpHash) return null;
        return bytes;
    } catch {
        return null;
    }
}

async function readBackground(publicDirectory, directories, name) {
    if (!name || name.startsWith('.') || /[/\\:\x00-\x1f]/.test(name) || !/\.(png|jpe?g|webp|gif|avif)$/i.test(name)) return null;
    for (const root of [path.join(publicDirectory, 'backgrounds'), directories.backgrounds]) {
        const file = path.join(root, name);
        const metadata = await fs.lstat(file).catch(error => {
            if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
            throw error;
        });
        if (!metadata) continue;
        if (!metadata.isFile() || metadata.size > 12 * 1024 * 1024) return null;
        const bytes = await fs.readFile(file);
        return { bytes, digest: createHash('sha256').update(bytes).digest('hex') };
    }
    return null;
}

export async function versionStartupBackground(background, publicDirectory, directories, accept = '') {
    const asset = await readBackground(publicDirectory, directories, background.name).catch(() => null);
    if (!asset) return;
    if (background.name === wallpaperName && background.url === `/backgrounds/${encodeURIComponent(wallpaperName)}`
        && asset.digest === wallpaperSourceHash && acceptsWebp(accept) && await readPublishedWallpaper()) {
        background.url += `?st-content=${asset.digest}&st-webp=${wallpaperWebpHash}`;
    } else {
        background.url += `?st-content=${asset.digest}`;
    }
}

export function startupBackgroundCache(publicDirectory) {
    return async (req, res, next) => {
        if (!req.user?.directories || !['GET', 'HEAD'].includes(req.method) || req.headers.range || !req.path.startsWith('/backgrounds/')) return next();
        const webpRequested = Object.hasOwn(req.query || {}, 'st-webp');
        let name;
        try { name = decodeURIComponent(req.path.slice('/backgrounds/'.length)); } catch {
            return webpRequested ? res.set('Cache-Control', 'no-store').sendStatus(409) : next();
        }
        try {
            const asset = await readBackground(publicDirectory, req.user.directories, name);
            if (webpRequested) {
                res.vary('Accept');
                const bytes = name === wallpaperName && asset?.digest === wallpaperSourceHash && acceptsWebp(req.headers.accept)
                    && req.query['st-content'] === wallpaperSourceHash && req.query['st-webp'] === wallpaperWebpHash ? await readPublishedWallpaper() : null;
                if (!bytes) return res.set('Cache-Control', 'no-store').sendStatus(409);
                res.set('Cache-Control', 'private, max-age=31536000, immutable');
                res.set('ETag', `"${wallpaperWebpHash}"`);
                delete req.headers['if-modified-since'];
                if (req.fresh) return res.status(304).end();
                return res.type('image/webp').send(bytes);
            }
            if (asset) {
                const version = req.query['st-content'];
                if (version !== undefined && version !== asset.digest) return res.set('Cache-Control', 'no-store').sendStatus(409);
                res.set('Cache-Control', version ? 'private, max-age=31536000, immutable' : 'private, no-cache');
                res.set('ETag', `"${asset.digest}"`);
                // Modification dates cannot distinguish replacements made within the same second.
                delete req.headers['if-modified-since'];
                if (req.fresh) return res.status(304).end();
                return res.type(path.extname(name)).send(asset.bytes);
            }
        } catch {
            if (webpRequested) return res.set('Cache-Control', 'no-store').sendStatus(409);
        }
        return next();
    };
}
