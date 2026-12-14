import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { startupBackgroundCache, versionStartupBackground } from '../src/startup-background.js';

const source = path.resolve('fixtures/NVWA-Liquid-Glass/walls/liquid glass ink.png');
const skip = await Promise.all([source, 'dist/startup-pack/wallpaper.webp'].map(file => fs.access(file)))
    .then(() => false, () => 'optional NVWA wallpaper fixture or build not present');
const name = 'liquid glass ink.png';
const pngHash = '10ab5a4945036c11a4cb5f235a27b5d50726d6b2b148d01514ab74386868dc58';
const webpHash = '15c285a399375a89403342812fff4d9d003a5a4f1ec91c4fa1fd0971c3c98687';
const accepts = 'image/avif,image/webp,image/apng,*/*;q=0.8';

test('versioned wallpaper checks account source, webp bytes and browser support', { skip }, async t => {
    const root = await fs.mkdtemp(path.join(process.cwd(), 'wallpaper-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    await Promise.all([fs.mkdir(first), fs.mkdir(second)]);
    await fs.copyFile(source, path.join(first, name));
    await fs.writeFile(path.join(second, name), 'different account image');
    const hash = bytes => createHash('sha256').update(bytes).digest('hex');
    const urlFor = async (backgrounds, file, accept) => {
        const info = { name: file, url: `/backgrounds/${encodeURIComponent(file)}` };
        await versionStartupBackground(info, root, { backgrounds }, accept);
        return info.url;
    };
    const expected = `/backgrounds/${encodeURIComponent(name)}?st-content=${pngHash}&st-webp=${webpHash}`;
    assert.equal(await urlFor(first, name, accepts), expected);
    assert.equal(await urlFor(first, name, 'image/webp;q=0,*/*'), `/backgrounds/${encodeURIComponent(name)}?st-content=${pngHash}`);
    assert.equal(await urlFor(first, name, 'image/png,*/*'), `/backgrounds/${encodeURIComponent(name)}?st-content=${pngHash}`);
    assert.equal(await urlFor(first, name, 'image/webp;q=0.001'), expected);
    assert.equal(await urlFor(first, name, 'image/webp;q=invalid'), `/backgrounds/${encodeURIComponent(name)}?st-content=${pngHash}`);
    const mismatched = { name, url: '/backgrounds/other.png' };
    await versionStartupBackground(mismatched, root, { backgrounds: first }, accepts);
    assert.equal(mismatched.url, `/backgrounds/other.png?st-content=${pngHash}`);
    assert.equal(await urlFor(second, name, accepts), `/backgrounds/${encodeURIComponent(name)}?st-content=${hash('different account image')}`);

    const unicodeName = '背景乱码%测试.png';
    await fs.copyFile(source, path.join(first, unicodeName));
    assert.equal(await urlFor(first, unicodeName, accepts), `/backgrounds/${encodeURIComponent(unicodeName)}?st-content=${pngHash}`);
    const run = async ({ backgrounds = first, file = name, accept = accepts, query = { 'st-content': pngHash, 'st-webp': webpHash } } = {}) => {
        const result = { headers: {} };
        const response = {
            set(key, value) { result.headers[key] = value; return this; },
            vary(value) { result.vary = value; return this; },
            type(value) { result.type = value; return this; },
            send(value) { result.body = value; return this; },
            sendStatus(value) { result.status = value; return this; },
        };
        await startupBackgroundCache(root)({ method: 'GET', path: `/backgrounds/${encodeURIComponent(file)}`,
            user: { directories: { backgrounds } }, query, headers: { accept } }, response, () => { result.fallthrough = true; });
        return result;
    };
    const webp = await run();
    assert.equal(webp.type, 'image/webp');
    assert.equal(hash(webp.body), webpHash);
    assert.equal(webp.vary, 'Accept');
    assert.equal(webp.headers['Cache-Control'], 'private, max-age=31536000, immutable');
    assert.equal((await run({ accept: 'image/png,*/*' })).status, 409);
    assert.equal((await run({ backgrounds: second })).status, 409);
    assert.equal((await run({ file: unicodeName })).status, 409);
    assert.equal((await run({ query: { 'st-content': pngHash, 'st-webp': 'bad' } })).status, 409);
    assert.equal((await run({ query: { 'st-content': 'bad', 'st-webp': webpHash } })).status, 409);
    let malformedStatus;
    const malformedResponse = { set() { return this; }, sendStatus(status) { malformedStatus = status; } };
    await startupBackgroundCache(root)({ method: 'GET', path: '/backgrounds/%E0%A4%A',
        user: { directories: { backgrounds: first } }, query: { 'st-content': pngHash, 'st-webp': webpHash }, headers: { accept: accepts } }, malformedResponse, () => assert.fail('malformed URL bypassed version guard'));
    assert.equal(malformedStatus, 409);
    await fs.writeFile(path.join(first, name), Buffer.alloc((await fs.stat(path.join(first, name))).size));
    assert.equal((await run()).status, 409);
    assert.ok(!(await urlFor(first, name, accepts)).includes('st-webp'));
});

test('modified published artifact falls back and never serves a false version', { skip }, async t => {
    const root = await fs.mkdtemp(path.join(process.cwd(), 'wallpaper-integrity-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.copyFile(source, path.join(root, name));
    const originalReadFile = fs.readFile.bind(fs);
    const mockedRead = t.mock.method(fs, 'readFile', async (...args) => {
        const bytes = await originalReadFile(...args);
        return String(args[0]).endsWith('wallpaper.webp') ? Buffer.concat([bytes, Buffer.from('tampered')]) : bytes;
    });
    const info = { name, url: `/backgrounds/${encodeURIComponent(name)}` };
    await versionStartupBackground(info, root, { backgrounds: root }, accepts);
    assert.equal(info.url, `/backgrounds/${encodeURIComponent(name)}?st-content=${pngHash}`);
    let status;
    const response = { vary() { return this; }, set() { return this; }, sendStatus(code) { status = code; } };
    await startupBackgroundCache(root)({ method: 'GET', path: `/backgrounds/${encodeURIComponent(name)}`,
        user: { directories: { backgrounds: root } }, query: { 'st-content': pngHash, 'st-webp': webpHash }, headers: { accept: accepts } }, response, () => assert.fail('integrity check bypassed'));
    assert.equal(status, 409);
    mockedRead.mock.restore();
});
