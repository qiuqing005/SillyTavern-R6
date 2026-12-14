import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import webpack from 'webpack';
import { isSupportedNvwa, NVWA_ASSET_SHA256 } from '../../src/startup-nvwa.js';

const app = fileURLToPath(new URL('../../', import.meta.url));
const sourceRoot = path.resolve(process.argv[2] || 'fixtures');
const extension = path.join(sourceRoot, 'NVWA-Liquid-Glass');
const output = path.join(app, 'dist', 'startup-pack', 'nvwa');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const { transform } = createRequire(import.meta.url)('esbuild');
async function compact(bytes, loader) {
    const js = loader === 'js';
    const { code } = await transform(bytes.toString(), {
        loader, charset: 'utf8', minifyWhitespace: true, minifyIdentifiers: js, keepNames: js,
        legalComments: 'inline', target: 'es2022',
    });
    return Buffer.from(code);
}
assert.ok(await isSupportedNvwa(sourceRoot), 'NVWA source does not match the supported installation');
await mkdir(output, { recursive: true });
const assetHashes = {};
for (const file of ['glass-worker.js', 'fonts/fonts.css', 'icons.css']) {
    assetHashes[file] = sha(await readFile(path.join(extension, file)));
}
const compiler = webpack({
    mode: 'production',
    context: extension,
    entry: './index.js',
    devtool: false,
    module: { rules: [{ test: /\.js$/, include: extension, use: [{ loader: fileURLToPath(new URL('./nvwa-bundle-loader.cjs', import.meta.url)), options: { assetHashes } }] }] },
    output: { path: output, filename: 'bundle-build.mjs', module: true, library: { type: 'module' }, clean: false },
    experiments: { outputModule: true },
    optimization: { minimize: false, splitChunks: false, runtimeChunk: false },
    performance: { hints: false },
});
await new Promise((resolve, reject) => compiler.run((error, stats) => {
    if (error || stats.hasErrors()) return reject(error || new Error(stats.toString({ all: false, errors: true })));
    compiler.close(closeError => closeError ? reject(closeError) : resolve());
}));
const bundle = await compact(await readFile(path.join(output, 'bundle-build.mjs')), 'js');
let css = await readFile(path.join(extension, 'style.css'), 'utf8');
for (const file of ['settings-panel.css', 'typography.css', 'composer-icons.css']) {
    const directive = `@import url('./${file}');`;
    assert.equal(css.split(directive).length, 2, `Missing or repeated CSS import: ${file}`);
    css = css.replace(directive, await readFile(path.join(extension, file), 'utf8'));
}
const stylesheet = await compact(css, 'css');
const manifest = { version: 1, source: NVWA_ASSET_SHA256, module: sha(bundle), css: sha(stylesheet) };
const fixedManifest = JSON.parse(await readFile(new URL('./nvwa-artifacts.json', import.meta.url), 'utf8'));
assert.deepEqual(manifest, fixedManifest, 'NVWA build differs from the reviewed source-to-artifact mapping');
await writeFile(path.join(output, `${manifest.module}.mjs`), bundle);
await writeFile(path.join(output, `${manifest.css}.css`), stylesheet);
await writeFile(path.join(output, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify({ ...manifest, moduleBytes: bundle.length, cssBytes: stylesheet.length }));
