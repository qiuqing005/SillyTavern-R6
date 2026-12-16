import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('./', import.meta.url);
const target = 'wasm32-unknown-unknown';
execFileSync('cargo', [
    'rustc', '--locked', '--release', '--target', target, '--target-dir', 'target',
    '--', '-C', 'link-arg=--max-memory=33554432',
], { cwd: fileURLToPath(root), stdio: 'inherit', windowsHide: true });

const bytes = await readFile(new URL(`target/${target}/release/chat_core.wasm`, root));
const output = new URL('../../src/chat-core.wasm', root);
const digest = createHash('sha256').update(bytes).digest('hex');
await writeFile(output, bytes);
await writeFile(new URL(`${output.href}.sha256`), `${digest}\n`);
console.log('chat-core.wasm', bytes.length, digest);
