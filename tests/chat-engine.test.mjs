import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createMessageMatcher, loadChatCore, readSearchSnapshot, useChatCore } from '../src/chat-engine.js';

test('auto limits the Rust working set and keeps small reads on JS', () => {
    assert.equal(useChatCore('search', 42, 'auto'), false);
    assert.equal(useChatCore('search', 128 * 1024, 'auto'), true);
    assert.equal(useChatCore('read', 128 * 1024, 'auto'), false);
    assert.equal(useChatCore('read', 1024 * 1024, 'auto'), false);
    assert.equal(useChatCore('read', 1024 * 1024, 'rust'), true);
    for (const mode of ['legacy', 'js', 'other']) {
        assert.equal(useChatCore('search', 1024 * 1024, mode), false);
    }
    assert.equal(useChatCore('search', 42, 'rust'), true);
    assert.equal(useChatCore('read', 9 * 1024 * 1024, 'rust'), false);
});

test('a search falls back to streaming when a file changes size after stat', async t => {
    const dir = await mkdtemp(path.resolve('tests/chat-snapshot-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'chat.jsonl');
    await writeFile(file, '{}\n{}');
    assert.equal((await readSearchSnapshot(file, 5)).toString(), '{}\n{}');
    assert.equal(await readSearchSnapshot(file, 10), null);
    await writeFile(file, Buffer.alloc(9 * 1024 * 1024, 32));
    assert.equal(await readSearchSnapshot(file, 5), null);
    assert.equal(await readSearchSnapshot(file, 9 * 1024 * 1024), null);
});

test('snapshot budget covers asynchronous fallback and releases on failure', async t => {
    const dir = await mkdtemp(path.resolve('tests/chat-budget-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'large.jsonl');
    const size = 8 * 1024 * 1024;
    await writeFile(file, Buffer.alloc(size, 32));
    await assert.rejects(readSearchSnapshot(file, size, async () => {
        await readSearchSnapshot(file, size, async () => {
            assert.equal(await readSearchSnapshot(file, size), null);
        });
        throw new Error('synthetic failure');
    }), /synthetic failure/);
    assert.equal(await readSearchSnapshot(file, size, data => data.length), size);
});

test('built-in search remembers only outstanding terms for a single file', () => {
    const terms = ['first', 'second', 'first'];
    const matches = createMessageMatcher(terms);
    assert.equal(matches('FIRST'), false);
    assert.equal(matches('sec'), false);
    assert.equal(matches('ond'), false);
    assert.equal(matches('Second'), true);
    assert.equal(createMessageMatcher(terms)('Second'), false);
    assert.equal(createMessageMatcher(['123'])(123), true);
    assert.equal(createMessageMatcher(['οσ'])('ΟΣ'), false);
    assert.equal(createMessageMatcher(['ος'])('ΟΣ'), true);
});

test('compiled Rust handles full records and requests JS for unsupported inputs', async () => {
    const core = await loadChatCore();
    assert.ok(core);
    const text = '{"chat_metadata":{}}\r\n{"mes":"Test\\nFIRST","extra":{"n":9007199254740993}}\r\n{"mes":"第二"}\r\n';
    const data = Buffer.from(text);
    assert.deepEqual(core.records(data), text.trim().split('\r\n').map(line => JSON.parse(line)));
    assert.deepEqual(core.search(data, ['first', '第二']), { itemCounter: 3, hasAnyMatch: true, lastLine: '{"mes":"第二"}' });
    assert.equal(core.search(data, ['extra']).hasAnyMatch, false);
    assert.equal(core.search(Buffer.from('{}\n{"mes":"ΟΣ"}'), ['ος']), null);
    assert.equal(core.records(Buffer.from('{}\n{"mes":')), null);
    assert.equal(core.records(Buffer.from('{},{}')), null);
    assert.equal(data.toString(), text);
    const larger = Buffer.from(`{}\n${JSON.stringify({ mes: '全文'.repeat(130_000) })}\n{"mes":"tail"}`);
    assert.equal(core.records(larger)[1].mes.length, 260_000);
    assert.equal(core.search(larger, ['全文', 'tail']).hasAnyMatch, true);
    assert.equal(core.search(data, ['tail']).hasAnyMatch, false);
    assert.equal(core.records(Buffer.alloc(8 * 1024 * 1024 + 1)), null);
});

test('missing or corrupted modules do not prevent a JS-only installation from running', async t => {
    const dir = await mkdtemp(path.resolve('tests/chat-module-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'chat-engine.js');
    await copyFile('src/chat-engine.js', file);
    const absent = await import(pathToFileURL(file).href);
    assert.equal(await absent.loadChatCore(), null);
    await copyFile('src/chat-core.wasm', path.join(dir, 'chat-core.wasm'));
    await writeFile(path.join(dir, 'chat-core.wasm.sha256'), 'invalid');
    const corrupt = await import(`${pathToFileURL(file).href}?corrupt`);
    assert.equal(await corrupt.loadChatCore(), null);
    assert.equal(corrupt.createMessageMatcher(['ok'])('OK'), true);
});
