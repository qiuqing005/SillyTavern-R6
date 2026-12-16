import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const filename = 'ST-Memory-Context/vector_manager.js';
const sourceHash = '58b129279ffd1ca1fb0aef4d537adcfbe3e21ecdb88e2d520ff5de43a5e5794a';

// Keep the extension's own observer, including its first full pass and its
// original rules for nested lists. Plain chat updates cannot add a book entry.
export function onlyMessageTextChanged(records, selector) {
    return records.length > 0 && records.every(({ target, addedNodes, removedNodes }) => {
        if (!target.closest?.('#chat .mes') || target.closest(selector)) return false;
        for (const nodes of [addedNodes, removedNodes]) {
            for (const node of nodes) {
                if (node.nodeType === 1 && (node.matches(selector) || node.querySelector(selector))) return false;
            }
        }
        return true;
    });
}

export function adaptMemoryObserver(bytes) {
    if (createHash('sha256').update(bytes).digest('hex') !== sourceHash) return null;
    const source = bytes.toString('utf8');
    const selector = 'const selector = `option, li, .world_info_entry, label`;';
    const observer = 'const observer = new MutationObserver((mutations) => {';
    const index = source.indexOf(selector);
    const start = source.lastIndexOf(observer, index);
    if (start < 0 || index - start > 400 || source.lastIndexOf(selector) !== index) return null;
    return source.slice(0, start) + `let stScannedBooks = false;\n` +
        source.slice(start, index + selector.length) + `
        if (stScannedBooks && window.stAccountStartup?.complete === false &&
            (${onlyMessageTextChanged.toString()})(mutations, selector)) return;
        stScannedBooks = true;` + source.slice(index + selector.length);
}

export function startupMemoryAdapter(globalDirectory) {
    return async (req, res, next) => {
        if (req.path !== `/scripts/extensions/third-party/${filename}` || !['GET', 'HEAD'].includes(req.method)
            || !req.user?.directories?.extensions || req.headers.range) return next();
        for (const directory of [globalDirectory, req.user.directories.extensions]) {
            try {
                const adapted = adaptMemoryObserver(await fs.readFile(path.join(directory, filename)));
                if (!adapted) return next();
                res.set('Cache-Control', 'private, no-cache');
                return res.type('application/javascript').send(adapted);
            } catch (error) {
                if (error.code !== 'ENOENT') return next();
            }
        }
        return next();
    };
}
