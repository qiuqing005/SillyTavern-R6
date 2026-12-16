import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import compression from 'compression';
import { cacheChat, canIndex, indexChat, prepareChat } from '../src/chat-index.js';
import { chatEngine, loadChatCore } from '../src/chat-engine.js';
import { chatRevision, readChatWindow } from '../public/scripts/chat-window.js';
import { setConfigFilePath } from '../src/util.js';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'true';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
setConfigFilePath('default/config.yaml');
const { router, getChatData } = await import('../src/endpoints/chats.js');
const legacy = chatEngine === 'legacy';
const active = () => true;
const lines = rows => rows.map(row => JSON.stringify(row));
const encode = rows => lines(rows).join('\n');
const meta = { chat_metadata: { integrity: 'original' }, user_name: 'User' };
const history = [meta, ...Array.from({ length: 1111 }, (_, i) => ({
    name: 'User', mes: `第 ${i} 行\n测试 "内容" ${'字'.repeat(22)}`, extra: { plugin: [i, false, null] },
}))];
const parse = source => source.split('\n').map(row => JSON.parse(row));
const revisionHeader = 'X-ST-Chat-Revision';

test('loss of a revision header never downgrades a guarded save to an unconditional write', async () => {
    const session = chatRevision({ id: 'test' }, new Response('', { headers: { [revisionHeader]: 'expected' } }));
    await session.save(() => new Response(''));
    await session.save(headers => {
        assert.equal(headers[revisionHeader], 'expected');
        return new Response('');
    });
});

test('simultaneous reads share one published immutable response for each path and digest', { skip: legacy }, async () => {
    const bytes = Buffer.from(encode(history));
    const entries = await Promise.all(Array.from({ length: 8 }, () => indexChat('shared', bytes, parse)));
    assert.ok(entries.every(entry => entry === entries[0]));
    assert.notEqual(await indexChat('other', bytes, parse), entries[0]);
});

test('Wasm reports noncanonical rows and preserves UTF-8 byte offsets', async () => {
    const core = await loadChatCore();
    const first = '{"name":"测试","text":"\\n"}';
    const mixed = ['{"f":1.25}', '{"2":1,"1":2}', '{"n":-0}', '{"key":1,"key":2}', '{"a":}', '{"s":"\\u0061"}'];
    const data = Buffer.from([first, ...mixed, first].join('\n'));
    const positions = [0];
    for (let i = 0; i < data.length; i++) if (data[i] === 10) positions.push(i + 1);
    assert.deepEqual([...core.index(data)], positions);
    assert.deepEqual([...core.checkedIndex(data)], positions.map((v, i) => i && i <= mixed.length ? v + 2 ** 31 : v));
    assert.equal(core.checkedIndex(Buffer.from('{}\r\n{}')), null);
});

test('pre-generated response remains immutable across edits, inserts, deletes and resized headers', { skip: legacy }, async () => {
    const key = 'fixture-edits';
    const rows = structuredClone(history);
    let previous;
    for (const edit of [
        () => {}, () => rows.push({ mes: 'new' }), () => rows[0].chat_metadata.new = '增长',
        () => rows[560].mes = 'edited', () => rows.splice(24, 12), () => rows.splice(31, 0, { mes: 'new' }),
        () => rows.pop(), () => rows[1].mes = 'changed first', () => rows.at(-1).mes = 'changed last',
    ]) {
        edit();
        const source = encode(rows);
        const entry = await cacheChat(key, prepareChat(lines(rows), source), rows.length);
        const hit = await indexChat(key, Buffer.from(source), () => assert.fail('miss'));
        assert.equal(entry, hit);
        assert.equal(hit.body.toString(), JSON.stringify(rows));
        assert.equal(hit.offsets.length, rows.length);
        if (previous) assert.equal(previous.entry.body.toString(), previous.snapshot);
        previous = { entry, snapshot: JSON.stringify(rows) };
    }
});

test('entry limit and byte budget evict older snapshots without changing in-flight responses', { skip: legacy }, async () => {
    assert.equal(canIndex(65535), false);
    assert.equal(canIndex(8 * 1024 * 1024 + 1), false);
    for (const [length, count] of [[65536, 33], [5 * 1024 * 1024, 5]]) {
        const bytes = Buffer.from(encode([meta, { mes: 'x'.repeat(length) }]));
        const first = await indexChat('oldest', bytes, parse);
        for (let i = 1; i < count; i++) await indexChat(`newer-${i}`, bytes, parse);
        const fresh = await indexChat('oldest', bytes, parse);
        assert.notEqual(fresh, first);
        assert.ok(fresh.body.equals(first.body));
    }
});

test('segmented reader rejects truncation, reordered frames, invalid types, UTF-8 and stale reads', async () => {
    const start = [1111, meta, ...history.slice(-30)];
    const frames = [start, [1, ...history.slice(1, 513)], [513, ...history.slice(513, 1025)], [1025, ...history.slice(1025, -30)]];
    const message = encode(frames) + '\n';
    const bytes = Buffer.from(message);
    const stream = new ReadableStream({
        start(controller) {
            for (let i = 0; i < bytes.length; i += 97) controller.enqueue(bytes.subarray(i, i + 97));
            controller.close();
        },
    });
    let seen = 0;
    assert.deepEqual(await readChatWindow(new Response(stream), active, (tail, total) => {
        assert.equal(total, 1111);
        assert.deepEqual(tail, history.slice(-30));
        seen++;
    }), history);
    assert.equal(seen, 1);
    for (const body of [
        '', message.slice(0, -1), message.slice(0, -80), message + '[]\n',
        encode([start, frames[2], frames[1], frames[3]]) + '\n',
        encode([start, frames[1], frames[1], frames[3]]) + '\n',
        message.replace('1111,', '131072,'), message.replace('1111,', '1111,null,'),
        Buffer.concat([bytes, Buffer.from([255])]),
    ]) await assert.rejects(readChatWindow(new Response(body), active, () => {}));
    let canceled = false;
    const stale = new ReadableStream({
        start(controller) { controller.enqueue(bytes); },
        cancel() { canceled = true; },
    });
    assert.equal(await readChatWindow(new Response(stale), () => false, () => assert.fail('stale preview')), null);
    assert.ok(canceled);
});

test('indexed HTTP reads and writes preserve the JSONL contract', async t => {
    const root = await mkdtemp(path.resolve('tests/chat-index-'));
    const users = {};
    for (const user of ['a', 'b']) {
        const dirs = users[user] = {};
        for (const folder of ['chats', 'groupChats', 'backups']) {
            dirs[folder] = path.join(root, user, folder);
            await mkdir(dirs[folder], { recursive: true });
        }
        await mkdir(path.join(dirs.chats, 'test'));
    }
    const app = express();
    app.use(compression({ filter: (req, res) => res.getHeader('Content-Type') === 'application/x-ndjson' || compression.filter(req, res) }));
    app.use(express.json({ limit: '10mb' }));
    app.use((req, res, next) => {
        const handle = req.get('x-user') === 'b' ? 'b' : 'a';
        req.user = { profile: { handle }, directories: users[handle] };
        next();
    });
    app.use('/api/chats', router);
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await rm(root, { recursive: true, force: true });
    });
    const post = (group, { user = 'a', segmented = false, chat, revision, force = false } = {}) => {
        const name = group ? { id: 'group' } : { avatar_url: 'test.png', file_name: 'same' };
        const url = `http://127.0.0.1:${server.address().port}/api/chats/${group ? 'group/' : ''}${chat ? 'save' : 'get'}`;
        const headers = { 'Content-Type': 'application/json', 'x-user': user, 'Accept-Encoding': 'gzip' };
        if (segmented) headers['X-ST-Chat-Window'] = 'tail-v1';
        if (revision) headers[revisionHeader] = revision;
        return fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...name, chat, force }) });
    };
    async function check(group, expected, options = {}) {
        const res = await post(group, options);
        assert.equal(res.status, 200);
        if (options.segmented && !legacy) {
            assert.match(res.headers.get('content-type'), /x-ndjson/);
            assert.equal(res.headers.get('content-encoding'), 'gzip');
            let seen = false;
            const records = await readChatWindow(res, active, (tail, total) => {
                assert.equal(total, expected.length - 1);
                assert.deepEqual(tail, expected.slice(-30));
                seen = true;
            });
            assert.ok(seen);
            assert.deepEqual(records, expected);
        } else {
            assert.match(res.headers.get('content-type'), /application\/json/);
            assert.equal(await res.text(), JSON.stringify(expected));
        }
    }
    for (const group of [false, true]) {
        const filename = user => group ? path.join(users[user].groupChats, 'group.jsonl') : path.join(users[user].chats, 'test/same.jsonl');
        const file = filename('a');
        const replaced = structuredClone(history);
        replaced[99].mes = replaced[99].mes.replace('第', '新');
        await t.test(`isolated parallel requests, same timestamp replacement and deletion, group=${group}`, async () => {
            await writeFile(file, encode(history));
            await writeFile(filename('b'), encode(replaced));
            const date = new Date(1700000000000);
            await utimes(file, date, date);
            const before = await stat(file);
            await Promise.all(Array.from({ length: 8 }, (_, i) => check(group, i % 2 ? replaced : history,
                { user: i % 2 ? 'b' : 'a', segmented: i > 3 })));
            await writeFile(file, encode(replaced));
            await utimes(file, date, date);
            const after = await stat(file);
            assert.equal(after.mtimeMs, before.mtimeMs);
            assert.equal(after.size, before.size);
            await check(group, replaced, { segmented: true });
            await unlink(file);
            await check(group, []);
        });
        await t.test(`noncanonical JSON, old damaged rows and custom serialization, group=${group}`, async () => {
            const unusual = lines(history);
            unusual[10] = '{"a":1,"a":2,"f":1.25,"s":"\\ud800","4":true,"2":"order","n":-0}';
            for (const text of [unusual.join('\n') + '\n', '\uFEFF' + unusual.join('\r\n\r\n') + '\r\n']) {
                await writeFile(file, text);
                const expected = JSON.parse(JSON.stringify(getChatData(file)));
                await check(group, expected);
                await check(group, expected, { segmented: true });
            }
            app.set('json spaces', 2);
            const res = await post(group, { segmented: true });
            assert.equal(await res.text(), JSON.stringify(getChatData(file), null, 2));
            app.set('json spaces', undefined);
            unusual[1] = '{"broken":}';
            await writeFile(file, unusual.join('\n'));
            const failed = await post(group, { segmented: true });
            assert.equal(failed.status, 500);
            await failed.text();
            await unlink(file);
        });
        await t.test(`atomic save, backup and integrity mismatch, group=${group}`, async () => {
            const saved = await post(group, { chat: history });
            assert.deepEqual(await saved.json(), { ok: true });
            assert.equal(await readFile(file, 'utf8'), encode(history));
            const backups = await readdir(users.a.backups);
            assert.ok(backups.length >= (group ? 2 : 1));
            const current = backups.filter(name => name.includes(group ? 'group' : 'test'));
            assert.ok(current.length);
            for (const backup of current) assert.equal(await readFile(path.join(users.a.backups, backup), 'utf8'), encode(history));
            const stale = [{ chat_metadata: { integrity: 'stale' } }, ...history.slice(1)];
            assert.equal((await post(group, { chat: stale })).status, 400);
            await check(group, history, { segmented: true });
            const partial = await post(group, { segmented: true });
            await partial.body.cancel();
            await check(group, history);
        });
        await t.test(`same-slug concurrent writes and ordered browser saves, group=${group}`, { skip: legacy }, async () => {
            const initial = await post(group, { segmented: true });
            const revision = initial.headers.get(revisionHeader);
            assert.match(revision, /^[a-f0-9]{64}$/);
            await initial.arrayBuffer();
            const variants = ['A', 'B'].map(mes => [...history, { mes }]);
            const writes = await Promise.all(variants.map(chat => post(group, { chat, revision })));
            assert.deepEqual(writes.map(r => r.status).sort(), [200, 400]);
            assert.deepEqual(await writes.find(r => r.status === 400).json(), { error: 'integrity' });
            await check(group, variants[writes.findIndex(r => r.ok)]);
            const target = group ? { id: 'group' } : { file_name: 'same', avatar_url: 'test.png' };
            const session = chatRevision(target, writes.find(r => r.ok));
            assert.ok(session.matches(target));
            assert.ok(!session.matches(group ? { id: 'other' } : { ...target, avatar_url: 'other.png' }));
            const queued = await Promise.all([variants[0], history].map(chat => session.save(headers =>
                post(group, { chat, revision: headers[revisionHeader] }))));
            assert.ok(queued.every(r => r.ok));
            await check(group, history);
            await unlink(file);
            assert.equal((await post(group, { chat: history, revision })).status, 400);
            assert.equal((await post(group, { chat: history, revision, force: true })).status, 200);
            await check(group, history);
        });
        await t.test(`guard survives shrinking below or growing above the cache, group=${group}`, { skip: legacy }, async () => {
            for (const length of [35, 8 * 1024 * 1024]) {
                const initial = await post(group);
                const revision = initial.headers.get(revisionHeader);
                await initial.arrayBuffer();
                const changed = [meta, { mes: 'x'.repeat(length) }];
                const result = await post(group, { chat: changed, revision });
                assert.equal(result.status, 200);
                const next = result.headers.get(revisionHeader);
                assert.match(next, /^[a-f0-9]{64}$/);
                assert.notEqual(next, revision);
                assert.equal((await post(group, { chat: history, revision: next })).status, 200);
                assert.equal((await post(group, { chat: [meta, { mes: 'stale' }], revision: next })).status, 400);
                await check(group, history);
            }
        });
    }
});
