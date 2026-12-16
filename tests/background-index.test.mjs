import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import '../src/fetch-patch.js';
import path from 'node:path';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(path.resolve('default/config.yaml'));
const { getBackgroundAnimationFlags } = await import('../src/endpoints/background-index.js');
const { assignImagesToFolder, commitBackgroundMetadata, createFolder, generateImageMetadata, readMetadataIndex, removeMetadata } = await import('../src/endpoints/image-metadata.js');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXkAAAAASUVORK5CYII=', 'base64');
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const apng = Buffer.concat([png, Buffer.from('acTL')]);
const webp = Buffer.alloc(38);
webp.write('RIFF', 0); webp.write('WEBP', 8); webp.write('VP8X', 12); webp.write('ANIM', 30);
const bmp = Buffer.alloc(58);
bmp.write('BM'); bmp.writeUInt32LE(58, 2); bmp.writeUInt32LE(54, 10);
bmp.writeUInt32LE(40, 14); bmp.writeInt32LE(1, 18); bmp.writeInt32LE(1, 22);
bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28); bmp.writeUInt32LE(4, 34); bmp[56] = 255;

async function until(check) {
    for (let i = 0; i < 200; i++) {
        if (await check()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('Timed out waiting for metadata');
}

test('background flags and incremental metadata preserve concurrent folder changes and user isolation', async t => {
    const base = await fs.mkdtemp(path.resolve('tests/bg-index-'));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const a = path.join(base, 'a');
    const b = path.join(base, 'b');
    await Promise.all([fs.mkdir(path.join(a, 'backgrounds'), { recursive: true }), fs.mkdir(path.join(b, 'backgrounds'), { recursive: true })]);
    await Promise.all([
        fs.copyFile('default/content/user-default.png', path.join(a, 'backgrounds', 'same.png')),
        fs.writeFile(path.join(a, 'backgrounds', 'moving.gif'), gif),
        fs.writeFile(path.join(a, 'backgrounds', 'moving.png'), apng),
        fs.writeFile(path.join(a, 'backgrounds', 'moving.webp'), webp),
        fs.writeFile(path.join(a, 'backgrounds', 'red.bmp'), bmp),
        fs.writeFile(path.join(b, 'backgrounds', 'same.png'), gif),
    ]);
    assert.deepEqual(await getBackgroundAnimationFlags(a, ['same.png', 'moving.gif', 'moving.png', 'moving.webp', 'red.bmp']), [false, true, true, true, false]);
    assert.deepEqual(await getBackgroundAnimationFlags(b, ['same.png']), [true]);
    const folder = await createFolder(a, 'folder');
    await assignImagesToFolder(a, folder.id, ['backgrounds/same.png']);
    await until(async () => Boolean((await readMetadataIndex(a)).images['backgrounds/same.png']?.hash) && Boolean((await readMetadataIndex(b)).images['backgrounds/same.png']?.hash));
    assert.deepEqual((await readMetadataIndex(a)).images['backgrounds/same.png'].folderIds, [folder.id]);
    assert.equal((await readMetadataIndex(b)).images['backgrounds/same.png'].isAnimated, true);
    await until(async () => Boolean((await readMetadataIndex(a)).images['backgrounds/red.bmp']?.hash));
    assert.equal((await readMetadataIndex(a)).images['backgrounds/red.bmp'].dominantColor, '#ff0000');
    const before = (await readMetadataIndex(a)).images['backgrounds/same.png'];
    const original = await generateImageMetadata(path.join(a, 'backgrounds', 'same.png'), 'bg');
    assert.notEqual(original.dominantColor, '#808080');
    assert.equal(before.dominantColor, original.dominantColor);
    assert.equal(before.hash, original.hash);
    assert.deepEqual(await getBackgroundAnimationFlags(a, ['same.png']), [false]);
    assert.deepEqual((await readMetadataIndex(a)).images['backgrounds/same.png'], before);

    const file = path.join(a, 'backgrounds', 'same.png');
    const stats = await fs.stat(file);
    await fs.writeFile(file, gif);
    const stale = { relativePath: 'backgrounds/same.png', fingerprint: stats, metadata: { isAnimated: false } };
    assert.equal(await commitBackgroundMetadata(a, [stale]), false);
    assert.deepEqual(await getBackgroundAnimationFlags(a, ['same.png']), [true]);
    await until(async () => (await readMetadataIndex(a)).images['backgrounds/same.png']?.isAnimated === true);
    assert.deepEqual((await readMetadataIndex(a)).images['backgrounds/same.png'].folderIds, [folder.id]);
    await fs.unlink(file);
    await removeMetadata(a, 'backgrounds/same.png');
    assert.equal(await commitBackgroundMetadata(a, [stale]), false);
    assert.equal((await readMetadataIndex(a)).images['backgrounds/same.png'], undefined);
});
