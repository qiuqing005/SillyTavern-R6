/* Isolated, loopback-only acceptance test using the real NVWA extension. */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

const workspace = path.resolve(__dirname, '../..');
const candidate = workspace;
const extension = path.join(workspace, 'fixtures/NVWA-Liquid-Glass');
const output = path.join(workspace, 'test-results/nvwa');
const revision = '20261214-r6';
const { chromium } = require('playwright-core');

async function port() {
    const socket = net.createServer();
    await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
    const value = socket.address().port;
    await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
    return value;
}

async function connect(origin) {
    const response = await fetch(origin + '/csrf-token', { signal: AbortSignal.timeout(1000) });
    assert.equal(response.status, 200);
    const cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
    const { token } = await response.json();
    return async (url, body, revision) => {
        const res = await fetch(origin + url, {
            method: 'POST', headers: { cookie, 'x-csrf-token': token, 'content-type': 'application/json',
                ...(revision ? { 'x-settings-revision': revision } : {}) },
            body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
        });
        const text = await res.text();
        const data = res.headers.get('content-type')?.includes('application/json') && text ? JSON.parse(text) : text || null;
        return { status: res.status, data };
    };
}

async function seed(api, root, companion = true) {
    const destination = path.join(root, 'default-user/extensions/NVWA-Liquid-Glass');
    if (companion) await fs.cp(extension, destination, { recursive: true, filter: file => path.basename(file) !== '.git' });
    const result = await api('/api/settings/get', { view: 'startup' });
    assert.equal(result.status, 200);
    assert.ok(result.data.settings_revision);
    const settings = JSON.parse(result.data.settings);
    settings.firstRun = false;
    settings.main_api = 'openai';
    settings.power_user = { ...settings.power_user, restore_user_input: true };
    if (companion) {
        const install = path.join(extension, 'install');
        const file = (await fs.readdir(install)).find(name => name.endsWith('美化主题.json'));
        const { name, ...theme } = JSON.parse(await fs.readFile(path.join(install, file), 'utf8'));
        await fs.copyFile(path.join(install, file), path.join(root, 'default-user/themes', `${name}.json`));
        Object.assign(settings.power_user, theme, { theme: name, restore_user_input: true });
    }
    if (companion) {
        await fs.copyFile(path.join(extension, 'walls/liquid glass ink.png'), path.join(root, 'default-user/backgrounds/liquid glass ink.png'));
        settings.background = { name: 'liquid glass ink.png', url: 'url("/backgrounds/liquid%20glass%20ink.png")', fitting: 'cover' };
    }
    settings.extension_settings = { ...settings.extension_settings, autoConnect: false,
        iosLiquidGlass: { enabled: true, v: 9, tone: 'dark', glassStyle: 'liquid-web', composerLayout: 'split',
            refract: true, home: true, floatBall: true, typography: null, iosMaterial: true, iosSvgTrial: false } };
    const characters = await api('/api/characters/all', {});
    assert.equal(characters.status, 200);
    assert.ok(characters.data.length);
    settings.active_character = characters.data[0].avatar;
    const saved = await api('/api/settings/save', settings, result.data.settings_revision);
    assert.equal(saved.status, 200);
}

async function newContext(browser, origin, mobile, hold = false) {
    const context = await browser.newContext({
        viewport: mobile ? { width: 390, height: 844 } : { width: 1365, height: 860 },
        isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce', serviceWorkers: 'block',
    });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let markGate;
    const gateReached = new Promise(resolve => { markGate = resolve; });
    const blocked = [];
    await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin || /^\/api\/(?:backends|openai|sd)\//.test(url.pathname) || url.pathname === '/api/chats/save') {
            blocked.push(url.pathname);
            return route.abort('blockedbyclient');
        }
        if (hold && url.pathname === '/api/settings/get' && route.request().postDataJSON()?.view === 'startup') {
            markGate();
            await gate;
        }
        return route.continue();
    });
    return { context, release, blocked, gateReached };
}

async function earlyStage(browser, origin, mobile, scenario) {
    const { context, release, blocked, gateReached } = await newContext(browser, origin, mobile, true);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.stack || error.message));
    const backgroundRequests = [];
    page.on('request', req => {
        const url = new URL(req.url());
        if (url.pathname === '/backgrounds/liquid%20glass%20ink.png') backgroundRequests.push(url.pathname + url.search);
    });
    try {
        await page.addInitScript(() => localStorage.setItem('default-user_userInput', 'Old persisted draft'));
        await page.goto(origin, { waitUntil: 'commit', timeout: 85000 });
        await Promise.race([gateReached, wait(30000, null, { ref: false }).then(() => { throw new Error('Settings request was not held'); })]);
        await page.waitForFunction(() => document.documentElement.dataset.stEarlyInput === 'true'
            && window.stNvwaTakeover?.entryStarted && !window.stAccountStartup?.regularGlassStarted, null, { timeout: 30000 });
        assert.notEqual(await page.locator('html').getAttribute('data-st-send-ready'), 'true');
        const details = await page.evaluate(() => {
            const input = document.querySelector('#send_textarea');
            const plus = document.querySelector('#ilg-composer-plus-glass');
            const glass = document.querySelector('#ilg-composer-input-glass');
            const rect = input.getBoundingClientRect();
            const wand = document.getElementById('extensionsMenuButton');
            window.__testEarly = { input, plus, glass, fold: document.querySelector('#ilg-fold-button') };
            const style = glass && getComputedStyle(glass);
            return { loaded: window.__ilgLoaded, root: document.documentElement.className,
                layout: document.documentElement.dataset.ilgComposerLayout,
                merged: document.documentElement.classList.contains('ilg-merged-tools'),
                inputRect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                wandVisible: !!wand?.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
                inputGlass: !!glass?.classList.contains('ilg-glass'), plusGlass: !!plus?.classList.contains('ilg-glass'),
                fold: !!window.__testEarly.fold, backdrop: style?.backdropFilter, background: style?.backgroundImage,
                takeover: !!window.stNvwaTakeover, entryStarted: !!window.stNvwaTakeover?.entryStarted,
                regularGlassStarted: !!window.stAccountStartup?.regularGlassStarted,
                extension: window.stAccountStartup?.profile?.extension };
        });
        assert.equal(details.loaded, '/scripts/extensions/third-party/NVWA-Liquid-Glass/');
        assert.equal(details.layout, 'split');
        assert.equal(details.inputGlass, true);
        assert.equal(details.plusGlass, true);
        assert.equal(details.fold, true);
        assert.equal(details.entryStarted, true);
        assert.equal(details.regularGlassStarted, false);
        assert.equal(details.extension.nvwa.tone, 'dark');
        assert.equal(details.extension.nvwa.glassStyle, 'liquid-web');
        assert.equal(details.extension.nvwa.refract, true);
        const sheets = await page.evaluate(() => ({
            core: window.stAccountStartup.profile.coreSheet,
            nvwa: document.querySelector('link[data-st-appearance-sheet]')?.getAttribute('href'),
            background: window.stAccountStartup.profile.background.url,
        }));
        assert.match(sheets.core, /st-startup-[a-f0-9]{64}\.css$/);
        assert.equal(sheets.nvwa, details.extension.startupCss);
        assert.match(sheets.nvwa, /st-startup-[a-f0-9]{64}\.css$/);
        assert.match(details.extension.startupModule, /st-startup-[a-f0-9]{64}\.mjs$/);
        assert.match(sheets.background, /\?st-content=[a-f0-9]{64}&st-webp=[a-f0-9]{64}$/);
        const input = page.locator('#send_textarea');
        assert.ok(await input.isEditable());
        await input.click();
        await page.keyboard.type('Early draft');
        if (scenario === 'selection') await input.evaluate(el => el.setSelectionRange(1, 5));
        if (scenario === 'composition') {
            const session = await context.newCDPSession(page);
            await session.send('Input.imeSetComposition', { text: '你好', selectionStart: 2, selectionEnd: 2 });
            assert.equal(await page.evaluate(() => window.stAccountStartup.composing), true);
        } else if (scenario === 'enter') {
            await page.keyboard.press('Enter');
            assert.equal(await input.inputValue(), 'Early draft');
        }
        const before = await input.evaluate(el => ({ value: el.value, start: el.selectionStart, end: el.selectionEnd }));
        const screenshot = path.join(output, `real-nvwa-${mobile ? 'mobile' : 'desktop'}-${scenario}-early-${revision}.png`);
        await page.screenshot({ path: screenshot, animations: 'disabled' });
        assert.equal(details.merged, true, 'Early composer controls are not merged');
        assert.equal(details.wandVisible, false, 'Early composer shows a separate extension button');
        release();
        await page.waitForFunction(() => document.documentElement.dataset.stSendReady === 'true', null, { timeout: 85000 });
        const after = await input.evaluate(el => ({ value: el.value, start: el.selectionStart, end: el.selectionEnd }));
        assert.deepEqual(after, before, `${scenario}: draft or selection changed during takeover`);
        const identity = await page.evaluate(() => ({
            input: window.__testEarly.input === document.querySelector('#send_textarea'),
            plus: window.__testEarly.plus === document.querySelector('#ilg-composer-plus-glass'),
            glass: window.__testEarly.glass === document.querySelector('#ilg-composer-input-glass'),
            fold: window.__testEarly.fold === document.querySelector('#ilg-fold-button'),
            inputRect: (() => { const rect = document.querySelector('#send_textarea').getBoundingClientRect();
                return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }; })(),
            wandVisible: !!document.getElementById('extensionsMenuButton')?.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
            controls: Object.fromEntries(['#send_textarea', '#ilg-composer-plus-glass', '#ilg-composer-input-glass', '#ilg-fold-button', '#ilg-tone-button', '#ilg-qr-toggle']
                .map(selector => [selector, document.querySelectorAll(selector).length])),
        }));
        assert.equal(identity.input, true);
        assert.equal(identity.plus, true);
        assert.equal(identity.glass, true);
        assert.equal(identity.fold, true);
        assert.equal(identity.wandVisible, false);
        for (const dimension of ['x', 'y', 'width', 'height']) {
            assert.ok(Math.abs(identity.inputRect[dimension] - details.inputRect[dimension]) <= 2,
                `Composer ${dimension} changed: ${details.inputRect[dimension]} -> ${identity.inputRect[dimension]}`);
        }
        for (const [name, count] of Object.entries(identity.controls)) assert.ok(count <= 1, `${name} is duplicated`);
        if (scenario === 'composition') {
            const session = await context.newCDPSession(page);
            await session.send('Input.insertText', { text: '你好' });
            assert.equal(await input.inputValue(), 'Early draft你好');
        }
        const afterScreenshot = path.join(output, `real-nvwa-${mobile ? 'mobile' : 'desktop'}-${scenario}-ready-${revision}.png`);
        await page.screenshot({ path: afterScreenshot, animations: 'disabled' });
        assert.equal(await page.evaluate(() => !!window.stAccountStartup.regularGlassStarted), true);
        const fold = page.locator('#ilg-fold-button .ilg-fold-icon');
        await fold.click();
        await page.locator('#ilg-fold-menu').waitFor({ state: 'visible' });
        await fold.click();
        await page.locator('#ilg-fold-menu').waitFor({ state: 'hidden' });
        await page.locator('#options_button').click();
        await page.locator('#options').waitFor({ state: 'visible' });
        await page.locator('#options_button').click();
        await page.locator('#options').waitFor({ state: 'hidden' });
        if (errors.length) throw new Error(`Browser page error:\n${errors.join('\n')}`);
        assert.ok(!blocked.some(url => url === '/api/chats/save' || url.includes('/generate')), 'Startup attempted to send a message or generate');
        assert.deepEqual(backgroundRequests, [sheets.background]);
        return { mobile, scenario, earlyGlass: details, identity, sheets, backgroundRequests, screenshot, afterScreenshot, blockedRequests: blocked };
    } finally {
        release();
        await context.close();
    }
}

async function conflict(browser, origin, api) {
    const first = await newContext(browser, origin, false);
    const second = await newContext(browser, origin, false);
    const a = await first.context.newPage();
    const b = await second.context.newPage();
    try {
        for (const page of [a, b]) {
            await page.goto(origin, { waitUntil: 'commit', timeout: 85000 });
            await page.waitForFunction(() => document.documentElement.dataset.stSendReady === 'true', null, { timeout: 85000 });
            await wait(4000);
        }
        // Refresh the first page to ensure it and the second share the latest settled baseline.
        await a.reload({ waitUntil: 'commit' });
        await a.waitForFunction(() => document.documentElement.dataset.stSendReady === 'true', null, { timeout: 85000 });
        await wait(4000);
        const save = async (page, value) => page.evaluate(async value => {
            const app = await import('/script.js');
            window.SillyTavern.getContext().extensionSettings.fixtureConflictValue = value;
            await app.saveSettings();
        }, value);
        const [aResponse] = await Promise.all([
            a.waitForResponse(response => response.url().endsWith('/api/settings/save'), { timeout: 15000 }),
            save(a, 'first page change'),
        ]);
        assert.equal(aResponse.status(), 200);
        const [bResponse] = await Promise.all([
            b.waitForResponse(response => response.url().endsWith('/api/settings/save'), { timeout: 15000 }),
            save(b, 'second page unsaved'),
        ]);
        assert.equal(bResponse.status(), 409);
        await b.locator('#toast-container .toast-error').last().waitFor({ state: 'visible' });
        const toast = await b.locator('#toast-container .toast-error').last().innerText();
        assert.match(toast, /设置|settings/i);
        const loaded = await api('/api/settings/get', { view: 'startup' });
        assert.equal(JSON.parse(loaded.data.settings).extension_settings.fixtureConflictValue, 'first page change');
        assert.equal(await b.evaluate(() => window.SillyTavern.getContext().extensionSettings.fixtureConflictValue), 'second page unsaved');
        const screenshot = path.join(output, `real-nvwa-settings-conflict-${revision}.png`);
        await b.screenshot({ path: screenshot, animations: 'disabled' });
        return { firstStatus: 200, secondStatus: 409, unsavedRetained: true, toast, screenshot };
    } finally {
        first.release(); second.release();
        await Promise.all([first.context.close(), second.context.close()]);
    }
}

async function main() {
    await fs.mkdir(output, { recursive: true });
    const fixture = await fs.mkdtemp(path.join(output, 'real-nvwa-stage-'));
    const root = path.join(fixture, 'data');
    const config = path.join(fixture, 'config.yaml');
    const servicePort = await port();
    const origin = `http://127.0.0.1:${servicePort}`;
    await fs.writeFile(config, JSON.stringify({ port: servicePort, listen: false, protocol: { ipv4: true, ipv6: false },
        browserLaunch: { enabled: false }, extensions: { enabled: true, autoUpdate: false, models: { autoDownload: false } },
        enableServerPlugins: false, enableDownloadableTokenizers: false }));
    const runtime = ['--preserve-symlinks', '--require', path.join(__dirname, 'sillytavern-r6-loopback.cjs')];
    const child = spawn(process.execPath, [...runtime, 'server.js', '--browserLaunchEnabled=false', '--configPath', config, '--dataRoot', root],
        { cwd: candidate, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, SILLYTAVERN_STARTUP_PACK: '1' } });
    let logs = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', value => { logs = (logs + value).slice(-12000); });
    let browser;
    try {
        let api;
        for (let i = 0; i < 120; i++) {
            if (child.exitCode !== null) break;
            api = await connect(origin).catch(() => null);
            if (api) break;
            await wait(500);
        }
        assert.ok(api, 'Synthetic loopback server did not start');
        await seed(api, root);
        browser = await chromium.launch({ channel: 'chrome', headless: true });
        const stages = [];
        for (const [mobile, scenario] of [[false, 'enter'], [false, 'selection'], [true, 'composition']]) {
            stages.push(await earlyStage(browser, origin, mobile, scenario));
        }
        const manifest = JSON.parse(await fs.readFile(path.join(candidate, 'dist/startup-pack/manifest.json'), 'utf8'));
        const result = { packVersion: manifest.version, stages, conflict: await conflict(browser, origin, api) };
        await fs.writeFile(path.join(output, `real-nvwa-stage-${revision}.json`), JSON.stringify(result, null, 2));
        console.log(JSON.stringify(result));
    } catch (error) {
        console.error(logs.split('\n').filter(line => !line.startsWith('Content file ')).slice(-25).join('\n'));
        throw error;
    } finally {
        if (browser) await browser.close();
        if (child.exitCode === null) {
            const ended = new Promise(resolve => child.once('exit', resolve));
            child.kill();
            await ended;
        }
        const real = await fs.realpath(fixture);
        assert.equal(path.dirname(real), await fs.realpath(output));
        assert.ok(path.basename(real).startsWith('real-nvwa-stage-'));
        await fs.rm(real, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
}

module.exports = { connect, port, seed };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
