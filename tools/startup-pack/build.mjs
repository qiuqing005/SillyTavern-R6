import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync } from 'node:zlib';
import { parse } from 'acorn';
import { load } from 'cheerio';
import { buildCoreStyles } from './core-styles.mjs';
import { buildNativeModules } from './native-modules.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const publicDir = path.join(app, 'public');
const destination = path.join(app, 'dist', 'startup-pack');
const roots = ['/scripts/i18n.js', '/script.js'];
const fakeOrigin = 'https://startup.invalid';
const sources = new Map();
const lateImports = [
    '/scripts/autocomplete/AutoCompleteSecondaryNameResult.js',
    '/scripts/autocomplete/BlankAutoCompleteOption.js',
    '/scripts/autocomplete/AutoCompleteFuzzyScore.js',
    '/scripts/macros/engine/MacroEngine.js',
    '/scripts/macros/engine/MacroRegistry.js',
    '/scripts/macros/engine/MacroParser.js',
    '/scripts/macros/definitions/core-macros.js',
    '/scripts/macros/definitions/instruct-macros.js',
    '/scripts/macros/definitions/variable-macros.js',
    '/scripts/macros/definitions/chat-macros.js',
    '/scripts/slash-commands/SlashCommandAutoCompleteNameResult.js',
    '/scripts/slash-commands/SlashCommandVariableAutoCompleteOption.js',
];

function readText(file) {
    return readFile(file, 'utf8').then(text => text.replace(/\r\n/g, '\n'));
}

function publicFile(url) {
    assert.match(url, /^\/[A-Za-z0-9_./-]+$/);
    assert.ok(url.split('/').slice(1).every(segment => segment && segment !== '.' && segment !== '..'));
    return path.join(publicDir, url.slice(1));
}

function resolveSpecifier(from, specifier) {
    if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
        throw new Error(`Unexpected bare import ${specifier} in ${from}`);
    }
    const url = new URL(specifier, fakeOrigin + from);
    assert.equal(url.origin, fakeOrigin, `Unexpected external import in ${from}`);
    return url.pathname + url.search + url.hash;
}

function shouldInspect(url) {
    return (roots.includes(url) || url.startsWith('/scripts/')) && url.endsWith('.js')
        && url !== '/scripts/startup-requests.js' && !url.startsWith('/scripts/extensions/third-party/');
}

async function visit(url) {
    if (sources.has(url)) return;
    const text = await readText(publicFile(url));
    sources.set(url, text);
    const ast = parse(text, { ecmaVersion: 'latest', sourceType: 'module' });
    for (const node of ast.body) {
        if (!node.source) continue;
        const resolved = resolveSpecifier(url, node.source.value);
        if (shouldInspect(resolved)) await visit(resolved);
    }
}

async function fixedTemplates() {
    const core = [
        'wandButton', 'wandMenu', 'help', 'hotkeys', 'formatting', 'welcome', 'welcomePrompt', 'welcomePanel', 'assistantNote',
        'promptManagerHeader', 'promptManagerFooter', 'promptManagerListHeader',
    ].map(id => `/scripts/templates/${id}.html`);
    const loader = parse(sources.get('/scripts/extensions.js'), { ecmaVersion: 'latest', sourceType: 'module' });
    const table = loader.body.flatMap(node => node.declarations ?? [])
        .find(node => node.id.name === 'extensionStartupAssets');
    // Include only the already allowlisted built-in dependencies, never extension entries.
    for (const { elements: [name, files] } of table.init.arguments[0].elements) {
        for (const { value: file } of files.elements) {
            if (!file.endsWith('.js')) continue;
            const url = `/scripts/extensions/${name.value}/${file}`;
            if (!sources.has(url)) sources.set(url, await readText(publicFile(url)));
        }
    }
    const extensions = table.init.arguments[0].elements.flatMap(({ elements: [name, files] }) =>
        name.value === 'quick-reply' ? [] : files.elements.map(n => n.value).filter(file => file.endsWith('.html'))
            .map(file => `/scripts/extensions/${name.value}/${file}`));
    const templates = [...new Set([...core, ...extensions])].sort();
    return Object.fromEntries(await Promise.all(templates.map(async url => [url, await readText(publicFile(url))])));
}

function renderIndex(html, startupCss, templateJson, headScript, inputScript, glassScript) {
    const $ = load(html, { sourceCodeLocationInfo: true });
    const edits = [];
    const replace = (node, text) => {
        const { startOffset, endOffset } = node.sourceCodeLocation;
        edits.push({ start: startOffset, end: endOffset, text });
    };
    const insert = (start, text) => edits.push({ start, end: start, text });

    insert($('html').get(0).sourceCodeLocation.startTag.endOffset - 1, ' data-startup-styles-loading data-startup-appearance-loading');
    insert($('meta[name="viewport"]').get(0).sourceCodeLocation.endOffset, `
    <meta name="st-startup-release" content="startup-20261215-r63">
    <!--st-account-appearance-->
    <script>${headScript}</script>
    <!--st-core-preload-->
    `);
    for (const url of lateImports) assert.ok(sources.has(url), `Preload is no longer a startup dependency: ${url}`);
    const hostHints = $('head link[rel="modulepreload"]').get();
    const moduleUrls = [...new Set([...hostHints.map(node => new URL(node.attribs.href, fakeOrigin).pathname), ...lateImports])];
    for (const node of hostHints) replace(node, '');

    const sheets = $('head link[rel="stylesheet"]').get();
    const stylesheetHrefs = new Set(sheets.map(node => node.attribs.href));
    $('head link[rel="preload"][as="style"]').each((_, node) => {
        if (stylesheetHrefs.has(node.attribs.href)) replace(node, '');
    });
    for (const node of sheets) {
        const href = node.attribs.href;
        publicFile(`/${href}`);
        replace(node, '');
    }
    insert($('head').get(0).sourceCodeLocation.endTag.startOffset, `
    <style>${startupCss}</style>
    <script>
        const coreSheet = window.stAccountStartup.profile.coreSheet;
        const sheets = coreSheet ? [coreSheet, '/css/user.css'] : ${JSON.stringify(sheets.map(node => node.attribs.href))};
        window.stStartupStyles = Promise.all(sheets.map(href => {
            const link = document.createElement('link');
            link.rel = 'stylesheet';
            link.href = href;
            return new Promise(resolve => {
                link.addEventListener('load', resolve, { once: true });
                link.addEventListener('error', resolve, { once: true });
                document.head.append(link);
            });
        })).then(() => {
            document.documentElement.removeAttribute('data-startup-styles-loading');
        });
        // Reserve the first round trip for the selected appearance. Native module tags still execute in order.
        Promise.race([window.stStartupStyles, new Promise(resolve => setTimeout(resolve, 1400))]).then(() => {
            for (const href of ${JSON.stringify(moduleUrls)}) {
                if (window.stAccountStartup.profile.coreModules && href !== '/lib.js') continue;
                const hint = document.createElement('link');
                hint.rel = 'modulepreload';
                hint.fetchPriority = 'low';
                hint.href = href;
                document.head.append(hint);
            }
        });
    </script>
`);
    replace($('#preloader').get(0),
        '<div id="startup-status" role="status" data-i18n="Initializing&#8230;">Initializing&#8230;</div>');
    for (const node of $('img[src="img/ai4.png"]:not([loading])').get()) {
        insert(node.sourceCodeLocation.startTag.endOffset - 1, ' loading="lazy"');
    }
    const sound = $('#audio_message_sound:not([preload])').get(0);
    if (sound) insert(sound.sourceCodeLocation.startTag.endOffset - 1, ' preload="none"');
    // Keep the path to the real composer interactive. Sibling controls unlock at APP_READY.
    $('body > div:not(#preloader, #bg1, #top-bar, #sheld), #sheld > :not(#form_sheld), #form_sheld > :not(#send_form), #send_form > :not(#nonQRFormItems), #nonQRFormItems > :not(#send_textarea)').each((_, node) => {
        insert(node.sourceCodeLocation.startTag.endOffset - 1, ' inert data-startup-inert');
    });
    const fixed = JSON.parse(templateJson);
    insert($('#leftSendForm').get(0).sourceCodeLocation.endTag.startOffset, fixed['/scripts/templates/wandButton.html']);
    insert($('#sheld').get(0).sourceCodeLocation.startOffset, fixed['/scripts/templates/wandMenu.html']);
    insert($('#sheld').get(0).sourceCodeLocation.endOffset, `\n<script>${glassScript}\n${inputScript}</script>`);
    // Discover the native module graph while these legacy libraries download, without reordering execution.
    $('body script[src]:not([type],[async],[defer])').each((_, node) => {
        publicFile(`/${node.attribs.src}`);
        insert(node.sourceCodeLocation.startTag.endOffset - 1, ' defer');
    });
    insert($('body script[type="module"]').get(0).sourceCodeLocation.startOffset, '<!--st-core-imports-->\n    ');
    const i18n = $('script[type="module"][src="scripts/i18n.js"]').get(0);
    assert.ok(i18n);
    insert(i18n.sourceCodeLocation.startOffset,
        `<script type="application/json" id="startup-template-sources">${templateJson}</script>\n    `);
    for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
        html = html.slice(0, start) + text + html.slice(end);
    }
    return html;
}

for (const root of roots) await visit(root);
const templates = await fixedTemplates();
const templateJson = JSON.stringify(templates).replace(/</g, '\\u003c');
const [baseHtml, startupCss, headScript, inputScript, glassScript] = await Promise.all([
    readText(publicFile('/index.html')),
    readText(new URL('./startup.css', import.meta.url)),
    readText(new URL('./account-head.js', import.meta.url)),
    readText(new URL('./account-composer.js', import.meta.url)),
    readText(new URL('./nvwa-first-paint.js', import.meta.url)),
]);
const index = renderIndex(baseHtml, startupCss, templateJson, headScript, inputScript, glassScript);
const version = createHash('sha256').update(index).digest('hex').slice(0, 24);
const report = {
    version,
    coreModulesInspected: sources.size,
    coreHints: lateImports.length,
    templateCount: Object.keys(templates).length,
    extraHtmlBrotliBytes: brotliCompressSync(index).length - brotliCompressSync(baseHtml).length,
};
await mkdir(destination, { recursive: true });
await buildNativeModules(sources, publicDir, destination);
await buildCoreStyles(publicDir, destination, load(baseHtml)('head link[rel="stylesheet"]').toArray()
    .map(node => node.attribs.href).filter(href => href !== 'css/user.css'));
await writeFile(path.join(destination, 'manifest.json'), `${JSON.stringify(report, null, 2)}\n`);
const temporaryIndex = path.join(destination, `index-${process.pid}.tmp`);
await writeFile(temporaryIndex, index);
await rename(temporaryIndex, path.join(destination, 'index.html'));
console.log(JSON.stringify(report));
