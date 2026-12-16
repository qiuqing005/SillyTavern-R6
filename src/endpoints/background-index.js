import fs from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { imageSize } from 'image-size';
import { commitBackgroundMetadata, getThumbnailResolution, readMetadataIndex } from './image-metadata.js';
import { isAnimatedImage } from '../image-analysis.js';

const queue = new Map();
const active = new Map();
let running = false;

function fingerprint(stats) {
    return { mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, size: stats.size };
}

function matches(metadata, stats) {
    return metadata && metadata.mtime === stats.mtimeMs && metadata.ctime === stats.ctimeMs && metadata.fileSize === stats.size;
}

async function animationFlag(filePath) {
    const file = await fs.open(filePath, 'r');
    try {
        const header = Buffer.alloc(200);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        let buffer = header.subarray(0, bytesRead);
        const maybeAnimated = buffer.subarray(0, 3).toString('ascii') === 'GIF'
            || buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
            || (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP');
        if (!maybeAnimated) return false;
        let dimensions;
        try { dimensions = imageSize(buffer); } catch { buffer = await file.readFile(); dimensions = imageSize(buffer); }
        if (!dimensions.width || !dimensions.height) return false;
        return isAnimatedImage(buffer, dimensions.type);
    } finally {
        await file.close();
    }
}

function enqueue(root, relativePath, stats) {
    const key = path.resolve(root, relativePath);
    const value = { root, relativePath, filePath: key, fingerprint: fingerprint(stats) };
    const old = queue.get(key) || active.get(key);
    if (!old || JSON.stringify(old.fingerprint) !== JSON.stringify(value.fingerprint)) queue.set(key, value);
    if (!running) void drain();
}

async function drain() {
    running = true;
    let worker;
    try {
        worker = new Worker(new URL('./background-index-worker.js', import.meta.url));
        worker.unref();
        // An idle worker can fail while the previous result is being committed.
        worker.on('error', () => {});
        const entries = [];
        while (queue.size) {
            const [key, job] = queue.entries().next().value;
            queue.delete(key);
            active.set(key, job);
            if (worker.threadId === -1) throw new Error('Worker exited unexpectedly');
            const result = await new Promise((resolve, reject) => {
                const onMessage = message => { cleanup(); resolve(message); };
                const onError = error => { cleanup(); reject(error); };
                const onExit = code => { cleanup(); reject(new Error(`Worker exited: ${code}`)); };
                const cleanup = () => { worker.off('message', onMessage); worker.off('error', onError); worker.off('exit', onExit); };
                worker.once('message', onMessage);
                worker.once('error', onError);
                worker.once('exit', onExit);
                worker.postMessage({ filePath: job.filePath, thumbnailResolution: getThumbnailResolution('bg') });
            });
            if (result.metadata) entries.push({ ...job, metadata: result.metadata });
            else active.delete(key);
            const next = queue.values().next().value;
            if (entries.length && (entries.length >= 32 || next?.root !== job.root)) {
                try {
                    await commitBackgroundMetadata(job.root, entries);
                } catch (error) {
                    console.warn('[Backgrounds] Index update failed:', error.message);
                }
                for (const entry of entries) active.delete(entry.filePath);
                entries.length = 0;
            }
        }
    } catch (error) {
        console.warn('[Backgrounds] Background metadata worker failed:', error.message);
        queue.clear();
    } finally {
        active.clear();
        if (worker) await worker.terminate().catch(() => {});
        running = false;
        if (queue.size) void drain();
    }
}

export async function getBackgroundAnimationFlags(root, images) {
    const index = await readMetadataIndex(root);
    const results = new Array(images.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(images.length, 12) }, async () => {
        while (next < images.length) {
            const i = next++;
            const relativePath = path.join('backgrounds', images[i]);
            const fullPath = path.join(root, relativePath);
            try {
                const stats = await fs.stat(fullPath);
                const cached = index.images[relativePath.replaceAll(path.sep, path.posix.sep)];
                if (matches(cached, stats) && typeof cached.isAnimated === 'boolean') {
                    results[i] = cached.isAnimated;
                } else {
                    results[i] = await animationFlag(fullPath);
                    enqueue(root, relativePath, stats);
                }
            } catch {
                results[i] = false;
            }
        }
    }));
    return results;
}
