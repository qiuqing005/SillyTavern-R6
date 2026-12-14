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
