const MAX_ITEMS = 64;
const MAX_BYTES = 512 * 1024;
const MAX_ITEM_BYTES = 128 * 1024;
const encoder = new TextEncoder();

/** Coalesce concurrent single-message requests without changing their individual results. */
export function createTokenizerBatcher(ajax) {
    const queues = new Map();
    const pending = new WeakMap();
    const bytes = value => encoder.encode(value).length;
    const single = (url, body) => Promise.resolve().then(() => ajax(url, body));

    async function flush(url, starting) {
        const queue = queues.get(url);
        queues.delete(url);
        if (!queue?.length) return;
        if (!starting && queue.length === 1) {
            const [entry] = queue;
            single(url, entry.body).then(entry.resolve, entry.reject);
            return;
        }

        let offset = 0;
        while (offset < queue.length) {
            const group = [];
            let size = bytes('{"items":[]}');
            while (offset < queue.length && group.length < MAX_ITEMS) {
                const entry = queue[offset];
                const nextSize = size + entry.size + (group.length ? 1 : 0);
                if (nextSize > MAX_BYTES) break;
                group.push(entry);
                offset++;
                size = nextSize;
            }
            // Each queued entry is bounded to MAX_ITEM_BYTES, so the group is nonempty.
            const body = `{"items":[${group.map(entry => entry.body).join(',')}]}`;
            const batchUrl = url.replace('/openai/count?', '/openai/count-batch?');
            try {
                const response = await ajax(batchUrl, body, 10000);
                if (!Array.isArray(response?.results) || response.results.length !== group.length) throw new Error('Invalid tokenizer batch response');
                for (let i = 0; i < group.length; i++) {
                    const result = response.results[i];
                    if (result && typeof result.token_count === 'number' && Number.isFinite(result.token_count)) group[i].resolve(result);
                    else single(url, group[i].body).then(group[i].resolve, group[i].reject);
                }
            } catch {
                for (const entry of group) single(url, entry.body).then(entry.resolve, entry.reject);
            }
        }
    }

    function enqueue(url, body, starting) {
        const size = bytes(body);
        if (size > MAX_ITEM_BYTES) return single(url, body);
        return new Promise((resolve, reject) => {
            let queue = queues.get(url);
            if (!queue) {
                queue = [];
                queues.set(url, queue);
                if (starting) setTimeout(() => { void flush(url, true); }, 0);
                else queueMicrotask(() => { void flush(url, false); });
            }
            queue.push({ body, size, resolve, reject });
        });
    }

    return function (url, body, cache, starting = true) {
        if (!cache) return enqueue(url, body, starting);
        // An extension can ask again just after APP_READY, while its earlier batch is still in flight.
        const requests = pending.get(cache) ?? new Map();
        const key = url + '\n' + body;
        if (requests.has(key)) return requests.get(key);
        pending.set(cache, requests);
        const result = enqueue(url, body, starting).finally(() => {
            requests.delete(key);
            if (!requests.size) pending.delete(cache);
        });
        requests.set(key, result);
        return result;
    };
}
