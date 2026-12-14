import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { SETTINGS_FILE } from './constants.js';

// Content is compared on every read: timestamps and file size alone cannot
// detect all replacements, including writes from another device or process.
const cache = new Map();
const MAX_ENTRIES = 256;
const MAX_BYTES = 32 * 1024 * 1024;
let cacheBytes = 0;

function remember(key, content, kind) {
    const existing = cache.get(key);
    if (existing && existing.content === content) {
        cache.delete(key);
        cache.set(key, existing);
        return existing;
    }
    if (existing) {
        cache.delete(key);
        cacheBytes -= existing.size;
    }

    let parsed = null;
    let valid = true;
    try {
        parsed = JSON.parse(content);
    } catch {
        valid = false;
    }
    const entry = {
        content, valid,
        parsed: kind === 'settings' ? parsed : null,
        revision: kind === 'settings' ? createHash('sha256').update(content).digest('hex') : null,
        // Account for the source, parsed object and cache bookkeeping conservatively.
        size: Buffer.byteLength(content, 'utf8') * (kind === 'settings' ? 6 : 2) + 512,
    };
    if (entry.size <= MAX_BYTES) {
        while (cache.size >= MAX_ENTRIES || cacheBytes + entry.size > MAX_BYTES) {
            const oldest = cache.keys().next().value;
            cacheBytes -= cache.get(oldest).size;
            cache.delete(oldest);
        }
        cache.set(key, entry);
        cacheBytes += entry.size;
    }
    return entry;
}

function keyFor(file, kind) {
    return `${kind}:${path.resolve(file)}`;
}

function readEntry(file, kind) {
    const content = fs.readFileSync(file, 'utf8');
    return remember(keyFor(file, kind), content, kind);
}

export function readStartupSettings(directories) {
    return readEntry(path.join(directories.root, SETTINGS_FILE), 'settings');
}

export async function readStartupSettingsAsync(directories) {
    const file = path.join(directories.root, SETTINGS_FILE);
    const content = await fs.promises.readFile(file, 'utf8');
    return remember(keyFor(file, 'settings'), content, 'settings');
}

export function readStartupPresets(directories, selected) {
    const directory = directories.openAI_Settings;
    const files = fs.readdirSync(directory).sort((a, b) => a.localeCompare(b))
        .filter(file => path.parse(file).ext === '.json');
    const fileContents = [];
    const fileNames = [];
    for (const file of files) {
        const name = path.parse(file).name;
        if (selected !== undefined && name !== selected) {
            fileNames.push(name);
            fileContents.push(null);
            continue;
        }
        try {
            const entry = readEntry(path.join(directory, file), 'preset');
            if (!entry.valid) throw new Error('Invalid preset JSON');
            fileNames.push(name);
            fileContents.push(entry.content);
        } catch {
            if (selected !== undefined) {
                fileNames.push(name);
                fileContents.push(null);
            } else {
                console.warn(`${file} is not a valid JSON`);
            }
        }
    }
    return { fileContents, fileNames };
}

/** Preload one account without allowing a failed read to affect requests. */
export async function warmStartupCatalog(directories) {
    const read = async (file, kind) => {
        try {
            const content = await fs.promises.readFile(file, 'utf8');
            return remember(keyFor(file, kind), content, kind);
        } catch {
            // Requests still use the normal disk read and error handling.
        }
    };
    const settingsFile = path.join(directories.root, SETTINGS_FILE);
    const settings = await read(settingsFile, 'settings');
    const selected = (settings?.parsed?.oai_settings ?? settings?.parsed)?.preset_settings_openai ?? 'Default';
    try {
        const files = await fs.promises.readdir(directories.openAI_Settings);
        for (const file of files) {
            if (path.parse(file).ext === '.json' && path.parse(file).name !== selected) {
                await read(path.join(directories.openAI_Settings, file), 'preset');
            }
        }
        for (const file of files) {
            if (path.parse(file).ext === '.json' && path.parse(file).name === selected) {
                await read(path.join(directories.openAI_Settings, file), 'preset');
            }
        }
        await read(settingsFile, 'settings');
    } catch {
        // The account or preset directory may not exist yet.
    }
}
