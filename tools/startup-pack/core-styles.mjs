import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { build } = require('esbuild');

export async function buildCoreStyles(publicDir, destination, sheets) {
    const output = await build({
        absWorkingDir: publicDir, stdin: { contents: sheets.map(name => `@import "./${name}";`).join('\n'),
            resolveDir: publicDir, loader: 'css' }, bundle: true, write: false, metafile: true,
        minifyWhitespace: true, legalComments: 'inline', logLevel: 'silent',
        plugins: [{ name: 'original-asset-urls', setup(builder) {
            builder.onResolve({ filter: /.*/ }, args => {
                if (args.kind !== 'url-token' || /^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(args.path)) return;
                const base = '/' + path.relative(publicDir, args.resolveDir).split(path.sep).join('/') + '/';
                const url = new URL(args.path, 'https://static.invalid' + base.replace(/^\/+/, '/'));
                return { path: url.pathname + url.search + url.hash, external: true };
            });
            builder.onResolve({ filter: /^(?:\/|#|data:|https?:)/ }, args => ({ path: args.path, external: true }));
        } }],
    });
    const bytes = output.outputFiles[0].contents;
    const digest = data => createHash('sha256').update(data).digest('hex');
    const inputs = {};
    for (const name of Object.keys(output.metafile.inputs).filter(file => file !== '<stdin>')) {
        inputs[name] = digest(await readFile(path.join(publicDir, name)));
    }
    await writeFile(path.join(destination, 'core.css'), bytes);
    await writeFile(path.join(destination, 'core-styles.json'), JSON.stringify({ sha256: digest(bytes), inputs }));
}
