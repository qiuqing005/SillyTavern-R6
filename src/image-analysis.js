import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { imageSize } from 'image-size';
import { Jimp } from './jimp.js';

export function isAnimatedApng(buffer) {
    return buffer.subarray(0, 200).includes('acTL');
}

export function isAnimatedWebP(buffer) {
    const header = buffer.subarray(0, 200);
    return header.includes('ANIM') || header.includes('ANMF');
}

export function isAnimatedImage(buffer, type) {
    return type === 'gif' || (type === 'png' && isAnimatedApng(buffer)) || (type === 'webp' && isAnimatedWebP(buffer));
}

async function averageColor(buffer) {
    try {
        const image = await Jimp.read(buffer);
        image.resize({ w: 1, h: 1 });
        const color = image.getPixelColor(0, 0);
        return '#' + (color >>> 8).toString(16).padStart(6, '0');
    } catch (error) {
        console.warn('[Jimp] Failed to calculate average color:', error.message);
        return '#808080';
    }
}

// Identical metadata for synchronous API reads and queued background work.
export async function analyzeImage(filePath, thumbnailResolution) {
    const buffer = await fs.readFile(filePath);
    const { width, height, type } = imageSize(buffer);
    if (!width || !height) throw new Error('Could not determine image dimensions.');
    const isAnimated = isAnimatedImage(buffer, type);
    const stats = await fs.stat(filePath);
    return {
        hash: crypto.createHash('sha256').update(buffer).digest('hex'),
        aspectRatio: parseFloat((width / height).toFixed(4)),
        isAnimated,
        dominantColor: isAnimated ? '#808080' : await averageColor(buffer),
        folderIds: [],
        addedTimestamp: Math.floor(stats.birthtimeMs || stats.mtimeMs),
        thumbnailResolution,
    };
}
