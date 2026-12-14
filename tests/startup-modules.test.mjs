import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, utimes, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { startupModules } from '../src/startup-modules.js';
import { buildNativeModules } from '../tools/startup-pack/native-modules.mjs';

test('only verified native module URLs survive a new navigation', async t => {
    const directory = await mkdtemp(path.resolve('tests/r6-modules-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await mkdir(path.join(directory, 'scripts'));
    const file = path.join(directory, 'scripts/test.js');
    const original = 'export const value = 1;';
    await writeFile(file, original);
    const sources = new Map([
        ['/scripts/test.js', original],
        ['/scripts/relative.js', 'export const page = import.meta.url;'],
        ['/scripts/dynamic.js', 'export const lazy = () => import("./test.js");'],
        ['/scripts/extensions/third-party/private/index.js', 'export const value = 2;'],
    ]);
    await buildNativeModules(sources, directory, directory);
    const pack = startupModules(directory, directory);
    const asset = await pack.current();
    const manifest = JSON.parse(await readFile(path.join(directory, 'modules.json'), 'utf8'));
    assert.deepEqual(Object.keys(manifest.inputs), ['/scripts/test.js']);
    const bytes = await readFile(path.join(directory, 'modules.js'));
    assert.equal(asset.integrity, `sha256-${createHash('sha256').update(bytes).digest('base64')}`);
    const { mtime } = await stat(file);
    await writeFile(file, 'export const value = 2;');
    await utimes(file, mtime, mtime);
    assert.equal(await pack.current(), null);
    await writeFile(file, original);
    assert.deepEqual(await pack.current(), asset);
    await writeFile(path.join(directory, 'modules.js'), 'modified');
    assert.equal(await startupModules(directory, directory).current(), null);
});
