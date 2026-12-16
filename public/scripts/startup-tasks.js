// The first navigation owns these responses. Explicit refreshes always read the server.
export function startChatReads(headers) {
    const post = (url, body) => fetch(url, {
        method: 'POST', headers: headers({ omitContentType: body === undefined }),
        body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
    }).then(response => response.ok ? response : null).catch(() => null);
    return {
        avatars: post('/api/avatars/get'),
        characters: post('/api/characters/all', {}),
        groups: post('/api/groups/all'),
        backgrounds: post('/api/backgrounds/all', {}),
        folders: post('/api/backgrounds/folders', {}),
    };
}

const panels = [];
let interactive = false;

export const startupPageSize = 30;

// CSS cannot match attribute name prefixes. Exempt messages with inline
// handlers until normal layout resumes, including markup added by extensions.
export function watchHistoryHandlers(chat) {
    const exempt = new Set();
    function mark(node) {
        const row = node.closest('.mes_text')?.closest('.mes');
        if (row?.parentElement !== chat || exempt.has(row)) return;
        exempt.add(row);
        row.setAttribute('data-st-inline-event', '');
    }
    const hasHandler = node => node.hasAttributes() && node.getAttributeNames().some(name => /^on/i.test(name));
    const observer = new MutationObserver(records => {
        for (const { attributeName, target, addedNodes } of records) {
            if (attributeName) {
                if (/^on/i.test(attributeName)) mark(target);
                continue;
            }
            for (const node of addedNodes) {
                if (node.nodeType !== 1) continue;
                if (hasHandler(node)) mark(node);
                for (const child of node.querySelectorAll('.mes_text, .mes_text *')) {
                    if (hasHandler(child)) mark(child);
                }
            }
        }
    });
    observer.observe(chat, { subtree: true, childList: true, attributes: true });
    return () => {
        observer.disconnect();
        for (const row of exempt) row.removeAttribute('data-st-inline-event');
    };
}

// Only an automatic restore may subdivide the first page. An explicit zero means all messages.
export function startupHistoryPlan(length, settings, restoring, templateHistory) {
    const limit = settings.chat_truncation || Number.MAX_SAFE_INTEGER;
    const first = Math.max(0, length - limit);
    const enabled = restoring && settings.progressive_startup_history === true
        && settings.auto_load_chat && settings.auto_scroll_chat_to_bottom && !settings.waifuMode
        && settings.chat_truncation > startupPageSize;
    let startIndex = enabled ? Math.max(first, length - startupPageSize) : first;
    // Prompt Template preloads the initial DOM, but does not process pagination.
    // Keep its original order and scope when an older message contains EJS.
    if (startIndex > first && templateHistory) {
        for (let i = first; i < startIndex; i++) {
            const message = templateHistory[i];
            const ejs = /(?:<|&lt;|&#0*60;|&#x0*3c;)%/i;
            if (ejs.test(message?.mes) || ejs.test(message?.extra?.display_text)) {
                startIndex = first;
                break;
            }
        }
    }
    return { first, startIndex };
}

// Render hooks may add content even to a row without template syntax. Limit
// the preflight to the active books, and keep the original page when unsure.
export async function requiresTemplateHistory(names, loadBook) {
    const books = [...new Set(names.filter(Boolean))];
    if (books.length > 8) return true;
    try {
        const loaded = await Promise.all(books.map(name => loadBook(name)));
        return loaded.some(book => !book?.entries || Object.values(book.entries).some(entry =>
            /@@render_(?:before|after)|<%|&lt;%/i.test(entry?.content) || /^\[RENDER:(?:BEFORE|AFTER)\]/i.test(entry?.comment)));
    } catch {
        return true;
    }
}

// Only work with no chat, prompt, command or extension lifecycle dependencies belongs here.
export function schedulePanel(task) {
    if (interactive || !window.stAccountStartup) return task();
    panels.push(task);
}

export async function finishPanels() {
    interactive = true;
    const results = await Promise.allSettled(panels.splice(0).map(task => Promise.resolve().then(task)));
    const failed = results.filter(result => result.status === 'rejected');
    for (const result of failed) console.warn('Optional panel initialization failed', result.reason);
    document.documentElement.dataset.stPanelsReady = failed.length ? 'degraded' : 'true';
}
