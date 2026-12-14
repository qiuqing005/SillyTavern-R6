import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sendStartupAsset } from './startup-static.js';

const sha = data => createHash('sha256').update(data).digest('hex');

export function startupModules(publicDir, directory) {
    let cached;
    async function load() {
        const manifest = JSON.parse(await readFile(path.join(directory, 'modules.json'), 'utf8'));
        const bytes = await readFile(path.join(directory, 'modules.js'));
        if (sha(bytes) !== manifest.sha256) return null;
        const inputs = Object.entries(manifest.inputs);
        if (!inputs.length || inputs.some(([name]) => !/^\/scripts\/[\w./-]+\.js$/.test(name)
            || name.includes('..') || name.includes('/third-party/'))) return null;
        const url = `/scripts/st-core-${manifest.sha256}.js`;
        const integrity = `sha256-${Buffer.from(manifest.sha256, 'hex').toString('base64')}`;
        return { inputs, bytes, url, integrity, digest: manifest.sha256 };
    }
    const get = () => cached ??= load().catch(() => null);
    return {
        async current() {
            const asset = await get();
            if (!asset) return null;
            try {
                for (let i = 0; i < asset.inputs.length; i += 24) {
                    const valid = await Promise.all(asset.inputs.slice(i, i + 24).map(async ([file, digest]) =>
                        sha(await readFile(path.join(publicDir, file))) === digest));
                    if (!valid.every(Boolean)) return null;
                }
                return { url: asset.url, integrity: asset.integrity };
            } catch {
                return null;
            }
        },
        async serve(req, res, next) {
            if (!req.path.startsWith('/scripts/st-core-') || !['GET', 'HEAD'].includes(req.method)) return next();
            const asset = await get();
            if (!asset || asset.url !== req.path) return next();
            res.set('Cache-Control', 'private, max-age=31536000, immutable');
            return sendStartupAsset(req, res, asset.bytes, asset.digest, 'js');
        },
    };
}
