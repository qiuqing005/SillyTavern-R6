import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { startupBackgroundCache, versionStartupBackground } from '../src/startup-background.js';
import { startupStatic } from '../src/startup-static.js';

test('same-size background and core CSS edits supersede cached startup URLs', async t => {
    const root = await mkdtemp(path.join(process.cwd(), 'startup-asset-test-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const backgrounds = path.join(root, 'account');
    await mkdir(backgrounds);
    const hash = data => createHash('sha256').update(data).digest('hex');
    const version = async () => {
        const info = { name: 'photo.png', url: '/backgrounds/photo.png' };
        await versionStartupBackground(info, root, { backgrounds });
        return info.url;
    };
    const filename = path.join(backgrounds, 'photo.png');
    await writeFile(filename, 'one');
    const previous = await version();
    await writeFile(filename, 'two');
    assert.notEqual(await version(), previous);
    assert.equal(await version(), `/backgrounds/photo.png?st-content=${hash('two')}`);
    const headers = {};
    let status = 0;
    const res = {
        set(key, value) { headers[key] = value; return this; },
        sendStatus(code) { status = code; },
    };
    await startupBackgroundCache(root)({
        method: 'GET', path: '/backgrounds/photo.png', user: { directories: { backgrounds } },
        query: { 'st-content': hash('one') }, headers: {},
    }, res, () => assert.fail('stale URL reached fallback'));
    assert.equal(status, 409);
    assert.equal(headers['Cache-Control'], 'no-store');

    const sheet = 'body{color:red}';
    await writeFile(path.join(root, 'core.css'), sheet);
    await writeFile(path.join(root, 'base.css'), sheet);
    await writeFile(path.join(root, 'core-styles.json'), JSON.stringify({
        sha256: hash(sheet), inputs: { 'base.css': hash(sheet) },
    }));
    const styles = startupStatic(root, root);
    assert.equal(await styles.current(), `/css/st-startup-${hash(sheet)}.css`);
    await writeFile(path.join(root, 'base.css'), 'body{color:tan}');
    assert.equal(await styles.current(), null);
});
