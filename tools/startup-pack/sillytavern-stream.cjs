/* Local synthetic SSE, real Generate/stream processor, no upstream/model traffic. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { port, connect, seed } = require('./sillytavern-real-nvwa-stage-20261203.cjs');
const workspace = path.resolve(__dirname, '../..');
const { chromium } = require('playwright-core');
const out = path.join(workspace, 'test-results/stream');
const args = Object.fromEntries(process.argv.slice(2).map(s => s.replace(/^--/, '').split('=')));
const mobile = Object.hasOwn(args, 'mobile');
const plain = Object.hasOwn(args, 'plain');
const scroll = args.scroll || 'follow';
const fade = Object.hasOwn(args, 'fade');
const smooth = Object.hasOwn(args, 'smooth');
const profile = Object.hasOwn(args, 'profile');
const compat = Object.hasOwn(args, 'compat');
const candidate = workspace;
const label = args.label || (mobile ? 'android' : 'web');
assert.match(label, /^[a-z0-9_-]+$/i);
const history = Number(args.history || 160);
const size = Number(args.size || 16000);
const ticks = Number(args.ticks || 125);
const interval = Number(args.interval || 20);
const burst = Number(args.burst || 1);
const maxTail = Number(args['max-tail'] || 500);
assert.ok(Number.isSafeInteger(burst) && burst > 0);
const paragraph = 'The old city slept under the stars. *The clock struck twelve.* **Chapter 7**: a letter was waiting by the window. '
    + '\u6df1\u591c\u7684\u706f\u5149\u7167\u4eae\u4e86\u8857\u89d2\uff0c\u8fd9\u662f\u4e00\u6bb5\u6d4b\u8bd5\u5bf9\u8bdd\u3002\n\n';

async function setup(api, root) {
    await seed(api, root, !plain);
    const current = (await api('/api/settings/get', { view: 'startup' })).data;
    const settings = JSON.parse(current.settings);
    const avatar = settings.active_character;
    const chat = 'Streaming test';
    assert.equal((await api('/api/characters/merge-attributes', { avatar, chat })).status, 200);
    const rows = Array.from({ length: history }, (_, i) => ({
        name: i % 2 ? 'Assistant' : 'User', is_user: i % 2 === 0, send_date: '2026-12-01T00:00:01Z',
        mes: `History ${i}.\n\n${paragraph.repeat(3).trim()}`,
    }));
    assert.equal((await api('/api/chats/save', { avatar_url: avatar, file_name: chat,
        chat: [{ user_name: 'User', character_name: 'Assistant', chat_metadata: { integrity: 'test' } }, ...rows] })).status, 200);
    Object.assign(settings.power_user, { auto_load_chat: true, chat_truncation: history + 5, streaming_fps: 30,
        smooth_streaming: smooth, stream_fade_in: fade, auto_scroll_chat_to_bottom: scroll !== 'disabled' });
    if (compat) settings.power_user.reasoning = { ...settings.power_user.reasoning, auto_parse: true, prefix: '<think>', suffix: '</think>' };
    if (plain) settings.extension_settings.disabledExtensions = ['third-party/NVWA-Liquid-Glass'];
    settings.oai_settings = { ...settings.oai_settings, openai_model: 'gpt-4-turbo', stream_openai: true, openai_max_tokens: 2048, openai_max_context: 128000 };
    assert.equal((await api('/api/settings/save', settings, current.settings_revision)).status, 200);
    return { avatar_url: avatar, file_name: chat };
}

async function exercise({ reply, ticks, interval, burst, history, scroll, thought, smooth }) {
    const app = await import('/script.js');
    const { oai_settings } = await import('/scripts/openai.js');
    app.setOnlineStatus('Local fixture');
    oai_settings.stream_openai = true;
    const chat = document.querySelector('#chat');
    const count = chat.querySelectorAll('.mes').length;
    if (count < history) throw new Error(`Only ${count} messages rendered`);
    const original = window.fetch;
    const frames = [], tokenTimes = [], paints = [], longTasks = [], slowFrames = [];
    let start, end, raf, requests = 0, lastToken, formatted, changes = 0, last, observer;
    let sent, displayed, pendingChars;
    let readingTop = null, readingDrift = 0, removed = 0;
    const raw = thought ? `<think>${thought}</think>\n\n${reply}` : reply;
    let exact = true, thoughtDone = 0, swapped = false, replacedAtFinish = false;
    const stages = {};
    if (thought) {
        const { MessageFormatter } = await import('/scripts/message-formatter.js');
        app.eventSource.on(app.event_types.STREAM_REASONING_DONE, (value, duration, id, state) => {
            thoughtDone++;
            const row = chat.querySelector(`.mes[mesid="${id}"]`);
            const replacement = row.cloneNode(true);
            row.replaceWith(replacement);
            setTimeout(() => {
                replacedAtFinish = replacement.dataset.reasoningState === state
                    && replacement.querySelector('.mes_reasoning').textContent.includes('THOUGHT_END');
            }, 0);
        });
        for (const stage of Object.values(MessageFormatter.stage)) {
            MessageFormatter.addHook((text, ctx) => {
                if (ctx.isReasoning || !text.includes('END_STREAM_TEST')) return text;
                stages[stage] = text.includes('The old city');
                return stage === 'afterMarkdown' ? text.replace('END_STREAM_TEST', '<mark>END_STREAM_TEST</mark>') : text;
            }, { stage });
        }
    }
    const frame = now => {
        if (last) frames.push(now - last);
        if (last && now - last > 50.5) slowFrames.push({ at: Math.round(last - start), ms: Math.round(now - last), tokens: tokenTimes.length });
        last = now;
        if (readingTop !== null) readingDrift = Math.max(readingDrift, Math.abs(chat.scrollTop - readingTop));
        raf = requestAnimationFrame(frame);
    };
    const tasks = new PerformanceObserver(list => {
        for (const task of list.getEntries()) if (task.startTime > start) longTasks.push(task.duration);
    });
    tasks.observe({ type: 'longtask' });
    const onToken = text => {
        tokenTimes.push(performance.now());
        if (thought && !swapped && text.length > thought.length / 2) {
            const row = chat.querySelector('.mes.last_mes');
            if (row?.querySelector('.mes_reasoning')?.textContent) {
                row.replaceWith(row.cloneNode(true));
                swapped = true;
            }
        }
        const length = smooth ? text.length : Math.floor(raw.length * tokenTimes.length / ticks);
        const offset = lastToken?.length ?? 0;
        if (text.length !== length || length < offset || text.slice(offset) !== raw.slice(offset, length)) exact = false;
        lastToken = text;
    };
    app.eventSource.on(app.event_types.STREAM_TOKEN_RECEIVED, onToken);
    window.fetch = async function (input, init) {
        const url = new URL(input?.url || input, location.href);
        if (url.pathname !== '/api/backends/chat-completions/generate') return original.call(this, input, init);
        requests++;
        const encoder = new TextEncoder();
        const body = new ReadableStream({
            start(controller) {
                let i = 0;
                const emit = data => controller.enqueue(encoder.encode(`data: ${data}\n\n`));
                const send = () => {
                    const before = i;
                    const batchEnd = Math.min(ticks, i + burst);
                    do {
                        const content = raw.slice(Math.floor(raw.length * i / ticks), Math.floor(raw.length * (i + 1) / ticks));
                        emit(JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] }));
                        i++;
                    } while (i < batchEnd);
                    if (i === ticks) {
                        emit('[DONE]');
                        sent = performance.now();
                        pendingChars = raw.length - (lastToken?.length ?? 0);
                        controller.close();
                        return;
                    }
                    if (before < ticks / 3 && i >= ticks / 3 && scroll !== 'follow') {
                        chat.scrollTop = Math.max(0, chat.scrollHeight - chat.clientHeight - 1200);
                        readingTop = chat.scrollTop;
                    }
                    if (before < 2 * ticks / 3 && i >= 2 * ticks / 3 && scroll === 'resume') {
                        readingTop = null;
                        chat.scrollTop = chat.scrollHeight;
                    }
                    setTimeout(send, Math.max(1, start + i / burst * interval - performance.now()));
                };
                start = performance.now();
                raf = requestAnimationFrame(frame);
                observer = new MutationObserver(records => {
                    if (records.some(record => (record.target.parentElement?.closest('.mes_text, .mes_reasoning') || record.target.matches?.('.mes_text, .mes_reasoning')))) {
                        paints.push(performance.now());
                        if (sent && !displayed && lastToken === raw && chat.querySelector('.mes.last_mes .mes_text')?.textContent.includes('END_STREAM_TEST')) {
                            displayed = performance.now();
                        }
                        changes += records.length;
                        for (const record of records) removed += record.removedNodes.length;
                    }
                });
                observer.observe(chat, { childList: true, subtree: true, characterData: true });
                send();
            },
        });
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
    };
    try {
        document.querySelector('#send_textarea').value = 'Please continue.';
        await app.Generate('normal');
        end = performance.now();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        cancelAnimationFrame(raf);
        await new Promise(resolve => setTimeout(resolve, 350));
        const node = chat.querySelector('.mes.last_mes .mes_text') || chat.querySelector('.mes:last-child .mes_text');
        formatted = node?.innerText ?? '';
        const msg = app.chat.at(-1);
        const streamStages = { ...stages };
        const reference = document.createElement('div');
        reference.innerHTML = app.messageFormatting(reply, msg.name, msg.is_system, msg.is_user, app.chat.length - 1);
        const sorted = frames.slice().sort((a, b) => a - b);
        const round = n => Math.round(n * 10) / 10;
        return {
            count, requests, tokens: tokenTimes.length, updates: paints.length, changes, removed, readingDrift, slowFrames,
            upstream: round(sent - start), pendingChars, tokenTail: round(tokenTimes.at(-1) - sent),
            displayTail: round(displayed - sent), finishTail: round(end - sent),
            time: round(end - start), frames: frames.length, p95: round(sorted[Math.floor(sorted.length * .95)] || 0),
            worst: round(Math.max(...frames)), stalls: frames.filter(x => x > 50.5).length, longTasks: longTasks.length,
            overrun: Math.round(frames.reduce((sum, n) => sum + Math.max(0, n - 25), 0)),
            maxGap: Math.round(Math.max(0, ...paints.slice(1).map((v, i) => v - paints[i]))),
            intact: msg.mes === reply && lastToken === raw && formatted.includes('END_STREAM_TEST') && exact,
            textEqual: node.textContent === reference.textContent, swipe: msg.swipes?.[msg.swipe_id] === reply,
            ...(thought ? { swapped, replacedAtFinish, stages: streamStages, marked: !!node.querySelector('mark'), thoughtDone, thoughtEqual: msg.extra?.reasoning === thought
                && node.closest('.mes').querySelector('.mes_reasoning').textContent.includes('THOUGHT_END') } : {}),
            last: app.chat.at(-1)?.mes?.slice(-36), bottom: Math.round(chat.scrollHeight - chat.scrollTop - chat.clientHeight),
            nvwa: !!window.__ilgLoaded, prose: node.querySelectorAll('.ilg-prose').length,
            fade: node.querySelectorAll('.text_segment').length,
        };
    } finally {
        window.fetch = original;
        cancelAnimationFrame(raf);
        observer?.disconnect();
        tasks.disconnect();
        app.eventSource.removeListener(app.event_types.STREAM_TOKEN_RECEIVED, onToken);
    }
}

async function checkSmoothStream() {
    const { getEventSourceStream } = await import('/scripts/sse-stream.js');
    const { power_user } = await import('/scripts/power-user.js');
    if (!power_user.smooth_streaming || !document.hasFocus()) throw new Error('Smooth streaming inactive');
    const encoder = new TextEncoder();
    const delta = content => ({ choices: [{ index: 0, delta: { content } }] });
    const tool = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'fixture' } }] } }] };
    const secondary = { choices: [{ index: 1, delta: { content: 'secondary' } }] };
    const thought = { choices: [{ index: 0, delta: { reasoning_content: 'reasoning', content: 'answer' } }] };
    const text = '!!' + 'test'.repeat(30);
    for (const done of [true, false]) {
        const stream = getEventSourceStream();
        const writer = stream.writable.getWriter();
        const reader = stream.readable.getReader();
        const send = data => writer.write(encoder.encode(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`));
        const received = [];
        const consume = (async () => {
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                received.push(value.data === '[DONE]' ? value.data : JSON.parse(value.data));
            }
        })();
        await send(delta(text));
        await new Promise(resolve => setTimeout(resolve, 30));
        const prefix = received.map(x => x.choices[0].delta.content).join('');
        if (!prefix || prefix.length >= text.length) throw new Error('Missing live smoothing');
        const start = performance.now();
        if (done) {
            await send(thought);
            await send(tool);
            await send(secondary);
            await send('[DONE]');
        }
        await writer.close();
        await consume;
        if (performance.now() - start > 250) throw new Error(`Delayed ${done ? 'DONE' : 'EOF'}`);
        if (done) {
            if (received.pop() !== '[DONE]' || JSON.stringify(received.pop()) !== JSON.stringify(secondary)
                || JSON.stringify(received.pop()) !== JSON.stringify(tool)) throw new Error('Control events changed');
        }
        const deltas = received.map(x => x.choices[0].delta);
        if (deltas.map(x => x.content).join('') !== text + (done ? 'answer' : '')
            || deltas.map(x => x.reasoning_content).join('') !== (done ? 'reasoning' : '')) throw new Error('Lost or repeated stream text');
    }
    return true;
}

async function checkStreamContracts() {
    const { default: EventSourceStream } = await import('/scripts/sse-stream.js');
    const { countOccurrences } = await import('/scripts/utils.js');
    const { fixMarkdown } = await import('/scripts/power-user.js');
    const { EventEmitter } = await import('/lib/eventemitter.js');
    const check = (ok, name) => { if (!ok) throw Error(name); };
    check(countOccurrences('````', '```') === 2 && countOccurrences('~~~x~~~~~', '~~~') === 4, 'overlapping fences');
    check(fixMarkdown('** one ** and _ two _\n"open', true) === '**one** and _two_\n"open"', 'Markdown display');
    check(fixMarkdown('** one ** and _ two _\n"open', false) === '**one** and _two_\n"open', 'Markdown cleanup');

    const packet = 'id: 42\r\nevent: custom\r\ndata: first\r\ndata: second\r\n\r\n'
        + 'data:  \u4e2d\u6587\u{1f4bb}\n\ndata:no-space\r\r: ping\n\ndata:\n\ndata: [DONE]\n\n';
    const bytes = new TextEncoder().encode(packet);
    for (const width of [1, 3, 19, bytes.length]) {
        const stream = new EventSourceStream();
        const writer = stream.writable.getWriter();
        const reader = stream.readable.getReader();
        const write = (async () => {
            for (let n = 0; n < bytes.length; n += width) await writer.write(bytes.slice(n, n + width));
            await writer.close();
        })();
        const events = [];
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            check(value.lastEventId === '42', 'event id');
            events.push([value.type, value.data]);
        }
        await write;
        check(JSON.stringify(events) === JSON.stringify([['custom', 'first\nsecond'], ['message', ' \u4e2d\u6587\u{1f4bb}'],
            ['message', 'no-space'], ['message', ''], ['message', '[DONE]']]), `SSE framing at ${width}`);
    }

    // A failed upstream clears the transform's queue. Keep the ordinary
    // stream backpressured while a plugin awaits each individual event.
    const interrupted = new EventSourceStream();
    const writer = interrupted.writable.getWriter();
    const reader = interrupted.readable.getReader();
    const disconnect = new Error('test disconnect');
    const send = (async () => {
        const encoder = new TextEncoder();
        for (let i = 0; i < 8; i++) await writer.write(encoder.encode(`data: ${i}\n\n`));
        await writer.abort(disconnect);
    })();
    const received = [];
    let failure;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            received.push(value.data);
            await new Promise(resolve => setTimeout(resolve, 8));
        }
    } catch (error) { failure = error; }
    await send;
    check(failure === disconnect && received.join() === '0,1,2,3,4,5,6,7', `SSE disconnect: ${received}`);

    const emitter = new EventEmitter([], ['token']);
    const calls = [];
    const second = value => calls.push(`after:${value}`);
    emitter.on('token', async function (value) {
        check(this === emitter, 'listener binding');
        this.removeListener('token', second);
        await new Promise(resolve => setTimeout(resolve, 1));
        calls.push(`before:${value}`);
    });
    emitter.on('token', second);
    await emitter.emit('token', 'a');
    await emitter.emit('token', 'ab');
    check(calls.join(',') === 'before:a,after:a,before:ab', 'async listener order or listener snapshot');
    return true;
}

async function checkCompatibility() {
    const keyboard = await import('/scripts/keyboard.js');
    const { StreamRenderer } = await import('/scripts/util/stream-fadein.js');
    const host = document.createElement('section');
    host.style.cssText = 'position:fixed;left:-10000px;top:0';
    document.body.append(host);
    const settle = () => new Promise(resolve => setTimeout(resolve, 15));
    const check = (ok, part) => { if (!ok) throw new Error(part); };
    try {
        keyboard.registerInteractableType('.extension-panel .sample-item, .another-item');
        host.innerHTML = '<div class="extension-panel"><div class="sample-item" tabindex="3">test</div></div>';
        const button = host.firstChild.firstChild;
        await settle();
        check(button.classList.contains('interactable') && button.tabIndex === 3, 'extension focus');
        host.classList.add('disabled');
        await settle();
        check(!button.hasAttribute('tabindex'), 'disabled ancestor');
        host.classList.remove('disabled');
        await settle();
        check(button.tabIndex === 3, 'tabindex restored');
        let clicks = 0;
        button.addEventListener('click', () => clicks++);
        button.focus({ preventScroll: true });
        check(document.activeElement === button, 'keyboard focus');
        button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        check(clicks === 1, 'keyboard activation');
        for (const fade of [false, true]) {
            const renderer = new StreamRenderer();
            const target = document.createElement('div');
            const render = (html, final = false) => {
                renderer.render(target, html, fade, final);
                const normalized = target.cloneNode(true);
                normalized.querySelectorAll('.text_segment').forEach(span => span.replaceWith(span.textContent));
                check(normalized.innerHTML === html, `render mismatch ${normalized.innerHTML}`);
            };
            render('<p>one</p>\n<p>two</p>');
            const first = target.firstChild;
            render('<p>one</p>\n<p>two <strong>three</strong></p>');
            check(first === target.firstChild, 'stable paragraph replaced');
            render('<p>rewritten</p>\n<pre><code>abc</code></pre>');
            check(!target.querySelector('code span'), 'segmented code');
            const prose = '<p>paragraph <strong>abc</strong> &amp; xyz</p>\n'.repeat(60);
            render(prose + '<p>tail</p>');
            const stable = target.firstChild;
            const changed = stable.nextElementSibling;
            stable.classList.add('from-extension');
            changed.replaceWith(changed.cloneNode(true));
            renderer.render(target, prose + '<p>tail 2</p>', fade, false);
            check(target.firstChild === stable && stable.classList.contains('from-extension'), 'lost live annotation');
            stable.removeAttribute('class');
            render(prose + '<p>tail 3</p>');
            render(prose.replace('abc', 'replacement') + '<p>tail 4</p>');
            render(prose.replaceAll('\n', '\n\n') + '<p>tail 5</p>');
            render('<p>updated</p>');
            render('<p>updated</p><details><summary>title</summary>body</details>');
            render('<p>after card</p>');
            render('<p>final <em>content</em></p>', true);
            if (fade) {
                for (const [base, suffix] of [['e', '\u0301'], ['\u2764', '\ufe0f'], ['\u{1f469}', '\u200d\u{1f4bb}']]) {
                    render(`<p>${base}</p>`);
                    render(`<p>${base}${suffix}</p>`);
                    check(target.querySelectorAll('.text_segment').length === 1, 'split grapheme');
                    render(`<p>${base}${suffix}</p>`, true);
                    check(target.querySelectorAll('.text_segment').length === 1, 'split final grapheme');
                }
            }
        }
        return true;
    } finally { host.remove(); }
}

async function main() {
    await fs.mkdir(out, { recursive: true });
    const temp = await fs.mkdtemp(path.join(out, 'fixture-'));
    const root = path.join(temp, 'data');
    const config = path.join(temp, 'config.yaml');
    const local = await port();
    const origin = `http://127.0.0.1:${local}`;
    await fs.writeFile(config, JSON.stringify({ port: local, listen: false, protocol: { ipv4: true, ipv6: false },
        browserLaunch: { enabled: false }, extensions: { enabled: true, autoUpdate: false, models: { autoDownload: false } },
        enableServerPlugins: false, enableDownloadableTokenizers: false }));
    const child = spawn(process.execPath, ['--preserve-symlinks', '--require', path.join(__dirname, 'sillytavern-r6-loopback.cjs'),
        'server.js', '--browserLaunchEnabled=false', '--configPath', config, '--dataRoot', root], {
        cwd: candidate, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, SILLYTAVERN_STARTUP_PACK: '1' },
    });
    let browser;
    let logs = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', block => { logs = (logs + block).slice(-1200); });
    try {
        let api;
        for (let i = 0; i < 120 && child.exitCode === null; i++) {
            api = await connect(origin).catch(() => null);
            if (api) break;
            await wait(250);
        }
        assert.ok(api, logs);
        const savedChat = await setup(api, root);
        browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-background-networking'] });
        const context = await browser.newContext({ serviceWorkers: 'block', locale: 'zh-CN', reducedMotion: 'reduce',
            viewport: mobile ? { width: 390, height: 844 } : { width: 1365, height: 860 }, isMobile: mobile, hasTouch: mobile });
        await context.route('**/*', route => {
            const url = new URL(route.request().url());
            if (url.origin === origin && url.pathname === '/api/sd/comfy/workflows') return route.fulfill({ json: [] });
            return url.origin !== origin || /^\/api\/(?:backends|openai|sd)\//.test(url.pathname) ? route.abort() : route.continue();
        });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', error => errors.push((error.stack || error.message).slice(0, 420)));
        page.on('console', msg => { if (msg.type() === 'error' && !msg.text().includes('resource')) console.error(msg.text().slice(0, 180)); });
        await page.goto(origin, { waitUntil: 'commit' });
        await page.waitForFunction(() => document.documentElement.dataset.stSendReady === 'true', null, { timeout: 60000 });
        await wait(650);
        const reply = paragraph.repeat(Math.ceil(size / paragraph.length)).slice(0, size).trimEnd() + '\n\nEND_STREAM_TEST';
        const cdp = await context.newCDPSession(page);
        await cdp.send('Performance.enable');
        const read = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(x => [x.name, x.value]));
        const before = await read();
        if (profile) {
            await cdp.send('Profiler.enable');
            await cdp.send('Profiler.start');
        }
        const thought = compat ? 'Testing reasoning. '.repeat(65) + 'THOUGHT_END' : '';
        const metrics = await page.evaluate(exercise, { reply, ticks, interval, burst, history, scroll, thought, smooth });
        const after = await read();
        for (const key of ['LayoutDuration', 'RecalcStyleDuration', 'ScriptDuration', 'TaskDuration']) {
            metrics[key] = Math.round(1000 * (after[key] - before[key]));
        }
        if (profile) {
            const { profile: data } = await cdp.send('Profiler.stop');
            await fs.writeFile(path.join(out, `${label}.cpuprofile`), JSON.stringify(data));
            console.table(data.nodes.sort((a, b) => b.hitCount - a.hitCount).slice(0, 20)
                .map(({ hitCount, callFrame: f }) => [hitCount, f.functionName, f.url.split('/').pop().slice(0, 32), f.lineNumber]));
        }
        const saved = (await api('/api/chats/get', savedChat)).data;
        metrics.persisted = saved.at(-1)?.mes === reply && saved.length === history + 3 && (!thought || saved.at(-1).extra?.reasoning === thought);
        if (compat) {
            metrics.widgets = await page.evaluate(checkCompatibility);
            metrics.contracts = await page.evaluate(checkStreamContracts);
        }
        await page.screenshot({ path: path.join(out, `${label}.png`) });
        console.log(JSON.stringify({ label, history, size, ...metrics, errors }));
        await fs.writeFile(path.join(out, `${label}.json`), JSON.stringify({ label, history, size, ticks, interval, burst, mobile, scroll, fade, smooth, metrics, errors }, null, 2));
        assert.ok(Number.isFinite(metrics.displayTail) && metrics.displayTail <= maxTail, `Display trailed the stream by ${metrics.displayTail}ms`);
        if (smooth) await page.evaluate(checkSmoothStream);
        assert.deepEqual(errors, []);
        assert.equal(metrics.requests, 1);
        if (smooth) assert.ok(metrics.tokens >= ticks);
        else assert.equal(metrics.tokens, ticks);
        assert.equal(metrics.intact, true);
        assert.equal(metrics.textEqual, true);
        assert.equal(metrics.swipe, true);
        assert.equal(metrics.persisted, true);
        if (compat) {
            assert.deepEqual(metrics.stages, { beforeRegex: true, afterRegex: true, afterMarkdown: true });
            assert.equal(metrics.marked, true);
            assert.equal(metrics.swapped, true);
            assert.equal(metrics.replacedAtFinish, true);
            assert.equal(metrics.thoughtDone, 1);
            assert.equal(metrics.thoughtEqual, true);
        }
        assert.equal(metrics.nvwa, !plain);
        if (fade) assert.ok(metrics.fade > 0);
        if (!plain && !fade) assert.ok(metrics.prose > 0);
        assert.ok(metrics.readingDrift <= 5, `Lost reading position by ${metrics.readingDrift}px`);
        if (scroll === 'follow' || scroll === 'resume') assert.ok(Math.abs(metrics.bottom) <= 5, `Missed bottom by ${metrics.bottom}px`);
        else assert.ok(metrics.bottom >= 1100);
        assert.ok(metrics.updates >= Math.min(20, ticks / burst / 4) && metrics.maxGap < 250, 'Insufficient live updates');
        assert.ok(metrics.p95 <= 35 && metrics.stalls <= 3, `Dropped frames: p95=${metrics.p95}ms, stalls=${metrics.stalls}`);
    } finally {
        await browser?.close();
        if (child.exitCode === null) {
            const exited = once(child, 'exit');
            child.kill();
            await exited;
        }
        const real = await fs.realpath(temp);
        assert.equal(path.dirname(real), await fs.realpath(out));
        assert.ok(path.basename(real).startsWith('fixture-'));
        await fs.rm(real, { recursive: true, force: true, maxRetries: 4 });
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
