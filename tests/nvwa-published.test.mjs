import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getStartupAppearance } from '../src/startup-appearance.js';
import { getNvwaPublishedAssets, startupNvwaAdapter } from '../src/startup-nvwa.js';

test('published NVWA assets are private, content addressed and gated by the current installation', async t => {
    const assets = await getNvwaPublishedAssets();
    if (!assets) return t.skip('verified NVWA artifacts have not been built');
    const root = await fs.mkdtemp(path.join(process.cwd(), 'nvwa-published-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const global = path.join(root, 'global');
    const account = path.join(root, 'account');
    const extensions = path.join(account, 'extensions');
    const extension = path.join(extensions, 'NVWA-Liquid-Glass');
    await fs.mkdir(extensions, { recursive: true });
    await fs.cp(path.resolve('fixtures/NVWA-Liquid-Glass'), extension, { recursive: true });
    await fs.writeFile(path.join(account, 'settings.json'), JSON.stringify({ extension_settings: { iosLiquidGlass: { enabled: true } } }));
    const directories = { root: account, extensions, backgrounds: path.join(account, 'backgrounds') };
    let appearance = await getStartupAppearance(directories, global);
    assert.equal(appearance.extension.startupModule, assets.moduleUrl);
    assert.equal(appearance.extension.startupCss, assets.cssUrl);
    const adapter = startupNvwaAdapter(global, true);
    async function request(url, query = {}) {
        const result = { headers: {} };
        const response = {
            set: (key, value) => { result.headers[key] = value; return response; },
            type: type => { result.type = type; return response; },
            send: body => { result.body = body; },
            sendStatus: status => { result.status = status; },
        };
        await adapter({ path: url, method: 'GET', headers: {}, query, user: { directories } }, response, () => assert.fail('request bypassed adapter'));
        return result;
    }
    const module = await request(assets.moduleUrl);
    assert.equal(module.headers['Cache-Control'], 'private, max-age=31536000, immutable');
    assert.equal(createHash('sha256').update(module.body).digest('hex'), assets.module);
    const css = await request(assets.cssUrl);
    assert.equal(createHash('sha256').update(css.body).digest('hex'), assets.css);
    const worker = await fs.readFile(path.join(extension, 'glass-worker.js'));
    const workerHash = createHash('sha256').update(worker).digest('hex');
    const workerUrl = '/scripts/extensions/third-party/NVWA-Liquid-Glass/glass-worker.js';
    assert.equal((await request(workerUrl, { 'st-content-sha256': workerHash })).headers['Cache-Control'], 'private, max-age=31536000, immutable');
    assert.equal((await request(workerUrl, { 'st-content-sha256': 'wrong' })).status, 409);
    await fs.appendFile(path.join(extension, 'orb.js'), ' ');
    appearance = await getStartupAppearance(directories, global);
    assert.equal(appearance.extension.supported, false);
    assert.equal(appearance.extension.startupModule, null);
    assert.equal((await request(assets.moduleUrl)).status, 409);
    assert.equal((await request(assets.cssUrl)).status, 409);
});
