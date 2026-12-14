import { parse } from 'acorn';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { transform } from 'esbuild';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// Keep separate native modules (including circular references and live exports).
// Files with runtime URL resolution retain their original HTTP base URL.
function requiresOriginalUrl(node) {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'ImportExpression' || node.type === 'MetaProperty') return true;
    return Object.values(node).some(requiresOriginalUrl);
}

function register(sources) {
    if (!HTMLScriptElement.supports?.('importmap') || !URL.createObjectURL) return;
    const imports = { 'st-core/': '/' };
    for (const [name, source] of Object.entries(sources)) {
        const url = URL.createObjectURL(new Blob([source, `\n//# sourceURL=${name}`], { type: 'text/javascript' }));
        imports[name] = imports['st-core' + name] = url;
    }
    const map = document.createElement('script');
    map.type = 'importmap';
    map.textContent = JSON.stringify({ imports });
    document.head.append(map);
    window.stPackedModules = new Set(Object.keys(sources));
}

export async function buildNativeModules(sources, publicDir, destination) {
    const inputs = {};
    const modules = {};
    for (const [url, source] of sources) {
        if (!url.startsWith('/scripts/') || url === '/scripts/i18n.js' || url.startsWith('/scripts/extensions/third-party/')) continue;
        const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
        if (requiresOriginalUrl(ast)) continue;
        let text = source;
        for (const { source: specifier } of ast.body.slice().reverse()) {
            if (!specifier) continue;
            const target = new URL(specifier.value, 'https://app.invalid' + url);
            if (target.origin !== 'https://app.invalid' || target.search || target.hash) throw new Error(`Unexpected import in ${url}`);
            text = text.slice(0, specifier.start) + JSON.stringify('st-core' + target.pathname) + text.slice(specifier.end);
        }
        const result = await transform(text, { loader: 'js', minifyWhitespace: true, legalComments: 'inline' });
        const raw = await readFile(path.join(publicDir, url));
        if (raw.toString().replace(/\r\n/g, '\n') !== source) throw new Error(`Source changed during build: ${url}`);
        inputs[url] = sha(raw);
        modules[url] = result.code;
    }
    const bytes = Buffer.from(`(${register.toString()})(${JSON.stringify(modules)});\n`);
    await writeFile(path.join(destination, 'modules.js'), bytes);
    await writeFile(path.join(destination, 'modules.json'), JSON.stringify({ sha256: sha(bytes), inputs }));
}
