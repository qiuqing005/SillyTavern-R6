import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';

const hash = data => createHash('sha256').update(data).digest('hex');
const brotli = promisify(brotliCompress);
const encodings = new Map();
// The callers supply only the verified, fixed core CSS and NVWA bundle hashes.
export async function sendStartupAsset(req, res, bytes, digest, mime) {
    res.type(mime);
    if (!req.acceptsEncodings) return res.send(bytes);
    res.vary('Accept-Encoding');
    if (!req.get('Accept-Encoding') || req.acceptsEncodings('br', 'gzip', 'identity') !== 'br') return res.send(bytes);
    if (!encodings.has(digest)) {
        encodings.set(digest, brotli(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }).catch(() => null));
    }
    const body = await encodings.get(digest);
    if (!body) return res.send(bytes);
    return res.set('Content-Encoding', 'br').send(body);
}
export function startupStatic(publicDir, pack) {
    let initialized;
    async function load() {
        const [json, bytes] = await Promise.all(['core-styles.json', 'core.css'].map(name => readFile(path.join(pack, name))));
        const manifest = JSON.parse(json);
        if (hash(bytes) !== manifest.sha256 || !Object.keys(manifest.inputs).length) throw new Error('Invalid core stylesheet pack');
        return { manifest, bytes, url: `/css/st-startup-${manifest.sha256}.css` };
    }
    const bundle = () => initialized ??= load().catch(() => null);
    return {
        async current() {
            const asset = await bundle();
            if (!asset) return null;
            // Validate the original sheets on each navigation, including equal-size edits.
            const results = await Promise.all(Object.entries(asset.manifest.inputs).map(async ([name, digest]) => {
                if (!/^[\w./-]+\.css$/.test(name) || name.includes('..')) return false;
                return hash(await readFile(path.join(publicDir, name))) === digest;
            })).catch(() => []);
            return results.length && results.every(Boolean) ? asset.url : null;
        },
        async serve(req, res, next) {
            if (!req.path.startsWith('/css/st-startup-') || !['GET', 'HEAD'].includes(req.method)) return next();
            const asset = await bundle();
            if (!asset || req.path !== asset.url) return next();
            res.set('Cache-Control', 'private, max-age=31536000, immutable');
            return sendStartupAsset(req, res, asset.bytes, asset.manifest.sha256, 'css');
        },
    };
}
