import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { chatEngine, loadChatCore, useChatCore } from './chat-engine.js';

const minBytes = 64 * 1024;
const maxBytes = 8 * 1024 * 1024;
const maxRecords = 131072;
const capacity = 24 * 1024 * 1024;
const entries = new Map();
let used = 0;

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function canIndex(size) {
    return chatEngine !== 'legacy' && size >= minBytes && size <= maxBytes;
}

function forget(path) {
    const entry = entries.get(path);
    if (!entry) return;
    entries.delete(path);
    used -= entry.cost;
}

function lookupChat(path, revision) {
    const current = entries.get(path);
    if (!current || current.revision !== revision) return null;
    entries.delete(path);
    entries.set(path, current);
    return current;
}

function jsIndex(bytes) {
    const offsets = [0];
    for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, i + 1)) {
        if (offsets.length >= maxRecords) return null;
        offsets.push(i + 1);
    }
    return Uint32Array.from(offsets);
}

// Only for JS-serialized records. Compare whole rows on both sides of an
// edit, allowing the header to resize independently of the message history.
function updateOffsets(bytes, count, previous, core) {
    const scan = data => core?.index(data) ?? jsIndex(data);
    if (!previous) return scan(bytes);
    const { body, offsets } = previous;
    const result = new Uint32Array(count);
    let first = 1;
    let last = count;
    let start = bytes.indexOf(10) + 1;
    let end = bytes.length;
    function same(i, pos, stop) {
        return pos >= start && stop <= end && (pos === start || bytes[pos - 1] === 10)
            && (stop === end || bytes[stop] === 10)
            && bytes.compare(body, offsets[i] + 1, offsets[i] + 1 + stop - pos, pos, stop) === 0;
    }
    const length = i => (offsets[i + 1] ?? body.length - 1) - offsets[i] - 1;
    while (first < last && first < offsets.length) {
        const stop = start + length(first);
        if (!same(first, start, stop)) break;
        result[first++] = start;
        start = stop + 1;
    }
    let old = offsets.length;
    while (first < last && first < old) {
        const pos = end - length(--old);
        if (!same(old, pos, end)) break;
        result[--last] = pos;
        end = pos - 1;
    }
    if (first < last) {
        const changed = scan(bytes.subarray(start, end));
        if (changed?.length !== last - first) return null;
        for (let i = 0; i < changed.length; i++) result[first + i] = changed[i] + start;
    }
    return result;
}

function remember(path, body, offsets, revision) {
    if (!offsets || offsets.length < 2 || offsets.length > maxRecords || offsets[0] !== 0) return null;
    const bytes = body.subarray(1, -1);
    for (let i = 1; i < offsets.length; i++) {
        const at = offsets[i];
        if (at <= offsets[i - 1] || bytes[at - 1] !== 10 || bytes[at] !== 123) return null;
        bytes[at - 1] = 44;
    }
    if (bytes.includes(10)) return null;
    const cost = body.length + offsets.byteLength;
    const entry = { body, offsets, revision, cost };
    forget(path);
    while (entries.size >= 32 || used + cost > capacity) forget(entries.keys().next().value);
    used += cost;
    entries.set(path, entry);
    return entry;
}

// The inner bytes can also be used for the synchronous atomic write. Keep
// the original string for the backup callback, which may be throttled.
export function prepareChat(lines, jsonl) {
    if (chatEngine === 'legacy' || lines.length < 2 || lines.length > maxRecords
        || jsonl.length > maxBytes || jsonl.length * 3 < minBytes || !canIndex(Buffer.byteLength(jsonl))
        || !lines.every(line => line?.startsWith('{'))) return null;
    return Buffer.from('[' + jsonl + ']');
}

// Only serialized JS objects from the existing save or compatibility reader.
export async function cacheChat(path, body, count, revision) {
    if (!body) return null;
    const core = useChatCore('index', body.length - 2) ? await loadChatCore() : null;
    return cacheSerialized(path, body, count, revision, core);
}

function cacheSerialized(path, body, count, revision, core) {
    const bytes = body.subarray(1, -1);
    const offsets = updateOffsets(bytes, count, entries.get(path), core);
    if (offsets?.length !== count) return null;
    return remember(path, body, offsets, revision ?? digest(bytes));
}

// A replacement can preserve both timestamp and size. Check the bytes read
// under this request's permissions, even on hits. Never cache a partial parse.
export async function indexChat(path, source, parse) {
    const revision = digest(source);
    const hit = lookupChat(path, revision);
    if (hit) return hit;
    const core = useChatCore('index', source.length) ? await loadChatCore() : null;
    // A parallel request may have published the same snapshot while the
    // shared module was loading. Everything from here to publication is sync.
    const published = lookupChat(path, revision);
    if (published) return published;
    const bytes = source.at(-1) === 10 ? source.subarray(0, -1) : source;
    const offsets = core?.checkedIndex(bytes);
    if (offsets) {
        let valid = true;
        for (let i = offsets.length - 1; i >= 0; i--) {
            if (offsets[i] < 0x80000000) continue;
            offsets[i] &= 0x7fffffff;
            const line = bytes.subarray(offsets[i], (offsets[i + 1] ?? bytes.length + 1) - 1);
            const value = JSON.parse(line.toString('utf8'));
            if (!line.equals(Buffer.from(JSON.stringify(value)))) {
                valid = false;
                break;
            }
        }
        if (valid) {
            const body = Buffer.allocUnsafe(bytes.length + 2);
            body[0] = 91;
            bytes.copy(body, 1);
            body[body.length - 1] = 93;
            const entry = remember(path, body, offsets, revision);
            if (entry) return entry;
        }
    }
    const data = parse(source.toString('utf8'));
    const lines = data.map(record => JSON.stringify(record));
    const body = prepareChat(lines, lines.join('\n'));
    return (body && cacheSerialized(path, body, lines.length, revision, core)) ?? { data };
}

export async function sendIndexedChat(response, entry) {
    if (entry.data) return response.send(entry.data);
    const { body, offsets } = entry;
    const messages = offsets.length - 1;
    response.set('X-ST-Chat-Revision', entry.revision);
    response.vary('X-ST-Chat-Window');
    if (response.req.get('X-ST-Chat-Window') !== 'tail-v1' || messages <= 60) {
        return response.type('application/json; charset=utf-8').send(body);
    }
    // One immutable revision, one request. The header and newest 30 arrive
    // first, then older records in ascending order. Each line is valid JSON.
    const first = offsets.length - 30;
    response.set('Cache-Control', 'private, no-store');
    response.set('X-Accel-Buffering', 'no');
    response.type('application/x-ndjson');
    try {
        await pipeline(async function* () {
            yield `[${messages},`;
            yield body.subarray(1, offsets[1] + 1);
            yield body.subarray(offsets[first] + 1);
            yield '\n';
            response.flush?.();
            for (let i = 1; i < first; i += 512) {
                const end = Math.min(first, i + 512);
                yield `[${i},`;
                yield body.subarray(offsets[i] + 1, offsets[end]);
                yield ']\n';
            }
        }, response);
    } catch (error) {
        if (!response.headersSent && !response.destroyed) throw error;
        response.destroy();
    }
}
