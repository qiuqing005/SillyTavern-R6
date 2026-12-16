import { createHash } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';

export const chatEngine = process.env.SILLYTAVERN_CHAT_ENGINE || 'auto';
const maxCoreBytes = 8 * 1024 * 1024;
let snapshotBytes = 0;
let loading;

export function useChatCore(operation, size, mode = chatEngine) {
    if (!size || size > maxCoreBytes) return false;
    if (mode === 'rust') return true;
    return mode === 'auto' && size >= 64 * 1024 && ['search', 'summary', 'card', 'world', 'index'].includes(operation);
}

// Allow one extra byte to detect growth between stat and open. Never allocate
// the replacement file's full length if an editor has swapped in a larger file.
export async function readSearchSnapshot(path, size, consume = data => data) {
    // Listings can fan out to hundreds of files. Leave excess reads on streams.
    if (!size || size > maxCoreBytes || snapshotBytes + size > 2 * maxCoreBytes) return null;
    snapshotBytes += size;
    try {
        const file = await open(path, 'r');
        try {
            const data = Buffer.allocUnsafe(size + 1);
            let used = 0;
            while (used < data.length) {
                const { bytesRead } = await file.read(data, used, data.length - used, used);
                if (!bytesRead) break;
                used += bytesRead;
            }
            return used === size ? await consume(data.subarray(0, size)) : null;
        } finally {
            await file.close();
        }
    } finally {
        snapshotBytes -= size;
    }
}

// Only the built-in /search query has monotone AND semantics. An extension's
// getChatInfo callback can inspect the order and contents of all previous lines.
export function createMessageMatcher(fragments) {
    const pending = new Set(fragments);
    return message => {
        if (!pending.size) return true;
        const text = String(message || '').toLowerCase();
        for (const term of pending) {
            if (text.includes(term)) pending.delete(term);
        }
        return pending.size === 0;
    };
}

// Lazy loading keeps startup and plain Node installations independent of Rust.
export function loadChatCore() {
    return loading ??= instantiateCore().catch(() => {
        console.warn('[Chats] Rust module unavailable, using JavaScript.');
        return null;
    });
}

async function instantiateCore() {
    const [bytes, digest] = await Promise.all([
        readFile(new URL('./chat-core.wasm', import.meta.url)),
        readFile(new URL('./chat-core.wasm.sha256', import.meta.url), 'utf8'),
    ]);
    if (createHash('sha256').update(bytes).digest('hex') !== digest.trim()) throw new Error('Invalid chat core');
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const core = instance.exports;
    let disabled = false;
    for (const name of ['prepare_v1', 'search_v1', 'records_v1', 'lines_v1', 'world_v1', 'card_v1']) {
        if (typeof core[name] !== 'function') throw new Error('Incompatible core API');
    }

    function boundaries(data, itemCounter) {
        if (!itemCounter) return null;
        let end = data.length;
        if (data[end - 1] === 10) end--;
        if (data[end - 1] === 13) end--;
        const start = end ? data.lastIndexOf(10, end - 1) + 1 : 0;
        return { itemCounter, lastLine: data.toString('utf8', start, end) };
    }

    // No await between preparing the shared scratch buffer and copying out
    // the result. Both calls can grow memory and invalidate an earlier view.
    function run(data, operation, query) {
        if (disabled || !data.length || data.length > maxCoreBytes) return null;
        try {
            if (operation === 'search' && (!query?.length || query.length > 32)) return null;
            const prefix = query ? Buffer.from(JSON.stringify(query)) : null;
            if (prefix?.length > 4096) return null;
            const pack = operation === 'records';
            const size = data.length + (prefix?.length ?? (pack ? 2 : 0));
            const address = core.prepare_v1(size);
            const input = Buffer.from(core.memory.buffer, address, size);
            prefix?.copy(input);
            data.copy(input, prefix?.length ?? (pack ? 1 : 0));
            if (prefix) {
                const result = core.search_v1(prefix.length);
                if (!result) return null;
                return { ...boundaries(data, result >>> 1), hasAnyMatch: Boolean(result & 1) };
            }
            if (pack) {
                const length = core.records_v1();
                if (!length) return null;
                return JSON.parse(Buffer.from(core.memory.buffer, address, length).toString('utf8'));
            }
            if (operation === 'summary') return boundaries(data, core.lines_v1());
            if (operation === 'index' || operation === 'checkedIndex') {
                const count = operation === 'index' ? core.index_v1?.() : core.checked_index_v1?.();
                if (!count || count > 131072 || count * 4 > data.length) return null;
                const bytes = Buffer.from(core.memory.buffer, address, count * 4);
                const offsets = new Uint32Array(count);
                for (let i = 0; i < count; i++) offsets[i] = bytes.readUInt32LE(i * 4);
                return offsets;
            }
            const card = operation === 'card';
            const fields = card ? core.card_v1() : core.world_v1();
            if (fields !== (card ? 2 : 4)) return null;
            const offsets = Buffer.from(core.memory.buffer, address, fields * 4);
            function field(position) {
                const start = offsets.readUInt32LE(position);
                const length = offsets.readUInt32LE(position + 4);
                if (start + length > data.length) throw new RangeError('Invalid metadata offset');
                return data.toString('utf8', start, start + length);
            }
            if (card) return Buffer.from(field(0), 'base64').toString('utf8');
            return { name: JSON.parse(field(0) || 'null'), extensions: JSON.parse(field(8) || 'null') };
        } catch (error) {
            // An aborted Rust call may leave borrowed scratch memory behind.
            if (error instanceof WebAssembly.RuntimeError) {
                disabled = true;
                loading = Promise.resolve(null);
                console.warn('[Chats] Rust execution stopped, using JavaScript.');
            }
            return null;
        }
    }
    return {
        search: (data, terms) => run(data, 'search', terms),
        records: data => run(data, 'records'),
        summary: data => run(data, 'summary'),
        index: data => run(data, 'index'),
        checkedIndex: data => run(data, 'checkedIndex'),
        card: data => run(data, 'card'),
        world: data => run(data, 'world'),
    };
}
