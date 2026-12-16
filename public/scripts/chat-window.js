// Scope the revision and save order to one successful load, never a global
// filename. A bookmark or a different chat must not inherit a precondition.
export function chatRevision(body, response) {
    const header = 'X-ST-Chat-Revision';
    let revision = response.headers.get(header);
    if (!revision) return null;
    let pending = Promise.resolve();
    return {
        matches: target => body.id === target.id && body.avatar_url === target.avatar_url && body.file_name === target.file_name,
        save(send) {
            const result = pending.then(async () => {
                const response = await send({ [header]: revision });
                if (response.ok) revision = response.headers.get(header) || revision;
                return response;
            });
            pending = result.catch(() => {});
            return result;
        },
    };
}

// A single response keeps the tail and history on the same file revision.
// Never expose the accumulating array to extensions or the save path.
export async function readChatWindow(response, current, onTail) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const data = [];
    let pending = '';
    let tail;
    let total;
    let received = 0;
    let done = false;
    try {
        while (!done) {
            const part = await reader.read();
            done = part.done;
            if (!current()) return null;
            received += part.value?.byteLength ?? 0;
            if (received > 9 * 1024 * 1024) throw new Error('Oversized chat response');
            pending += decoder.decode(part.value, { stream: !done });
            let end;
            while ((end = pending.indexOf('\n')) >= 0) {
                const row = JSON.parse(pending.slice(0, end));
                pending = pending.slice(end + 1);
                if (!Array.isArray(row)) throw new Error('Invalid chat segment');
                const position = row.shift();
                if (row.some(value => !value || typeof value !== 'object' || Array.isArray(value))) throw new Error('Invalid chat record');
                if (!tail) {
                    total = position;
                    if (!Number.isSafeInteger(total) || total <= 60 || total >= 131072 || row.length !== 31) {
                        throw new Error('Invalid chat window');
                    }
                    data.push(row.shift());
                    tail = row;
                    if (Object.hasOwn(data[0], 'chat_metadata')) onTail(tail, total);
                } else {
                    const remaining = total + 1 - tail.length - data.length;
                    if (position !== data.length || row.length !== Math.min(512, remaining) || !row.length) throw new Error('Unexpected chat segment');
                    data.push(...row);
                }
            }
        }
        if (pending || !tail || data.length + tail.length !== total + 1) throw new Error('Incomplete chat');
        data.push(...tail);
        return data;
    } finally {
        if (!done) await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}
