import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import text from 'png-chunk-text';
import encode from '../src/png/encode.js';
import { chatEngine, loadChatCore, useChatCore } from '../src/chat-engine.js';
import { parse, read } from '../src/character-card-parser.js';
import { setConfigFilePath } from '../src/util.js';

process.env.SILLYTAVERN_PERFORMANCE_USEDISKCACHE = 'true';
setConfigFilePath('default/config.yaml');
const { getChatInfo } = await import('../src/endpoints/chats.js');
const { router: characters, diskCache } = await import('../src/endpoints/characters.js');
const { router: worlds, readWorldInfoFile } = await import('../src/endpoints/worldinfo.js');

function png(...chunks) {
    return Buffer.from(encode([
        { name: 'IHDR', data: Buffer.alloc(13) },
        { name: 'IDAT', data: Buffer.alloc(80 * 1024, 17) },
        ...chunks,
        { name: 'IEND', data: Buffer.alloc(0) },
    ]));
}
const card = (type, name) => text.encode(type, Buffer.from(JSON.stringify({
    spec: 'chara_card_v2', spec_version: '2.0', chat: 'fixture',
    data: {
        name, description: 'test', personality: '', scenario: '', first_mes: '', mes_example: '',
        tags: [], extensions: { world: 'world', plugin: { values: [null, true, '中文'] } },
    },
})).toString('base64'));

test('catalog dispatch is bounded and legacy/js never select Wasm', () => {
    for (const op of ['card', 'summary', 'world']) {
        assert.equal(useChatCore(op, 65535, 'auto'), false);
        assert.equal(useChatCore(op, 65536, 'auto'), true);
        assert.equal(useChatCore(op, 8 * 1024 * 1024, 'auto'), true);
        assert.equal(useChatCore(op, 8 * 1024 * 1024 + 1, 'rust'), false);
        for (const mode of ['legacy', 'js']) assert.equal(useChatCore(op, 80000, mode), false);
    }
});

test('Wasm returns original PNG text and raw world fields without changing input', async () => {
    const core = await loadChatCore();
    const image = png(card('chara', 'A'), card('CcV3', 'B'), card('ccv3', 'C'));
    const original = Buffer.from(image);
    assert.equal(core.card(image), read(image));
    assert.equal(JSON.parse(core.card(image)).data.name, 'B');
    assert.deepEqual(image, original);
    const damaged = Buffer.from(image);
    damaged[200] ^= 1;
    assert.equal(core.card(damaged), null);
    assert.throws(() => read(damaged), /CRC/);
    assert.equal(core.card(png(card('ccv3', 'OK'), { name: 'tEXt', data: Buffer.from('x\0a\0b') })), null);
    const fields = ['{"number":9007199254740993,"__proto__":1,"s":"\\ud800"}', '[1,[true,null]]', 'null', 'false', '"foo"'];
    for (const extensions of fields) {
        const input = `{"entries":{"name":"inner","extensions":{}},"na\\u006de":"世界","extensions":${extensions}}`;
        assert.deepEqual(core.world(Buffer.from(input)), { name: '世界', extensions: JSON.parse(extensions) });
    }
    for (const malformed of ['{"name":"bad","entries":[1,]}', '{"name":1,"name":2}', '["wrong",{"a":1}]', '{"name":"x"} trailing']) {
        assert.equal(core.world(Buffer.from(malformed)), null);
    }
});

test('chat summaries, card revisions, and world file contracts', async t => {
    const root = await mkdtemp(path.resolve('tests/catalog-'));
    global.DATA_ROOT = root;
    const users = {};
    for (const handle of ['one', 'two']) {
        const dirs = Object.fromEntries(['worlds', 'characters', 'chats'].map(key => [key, path.join(root, handle, key)]));
        for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
        users[handle] = dirs;
    }
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use((req, _res, next) => {
        const handle = req.headers['x-user'] === 'two' ? 'two' : 'one';
        req.user = { profile: { handle }, directories: users[handle] };
        next();
    });
    app.use('/characters', characters);
    app.use('/worldinfo', worlds);
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        diskCache.dispose();
        await rm(root, { recursive: true, force: true });
    });
    const post = async (route, body = {}, user = 'one') => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/${route}`, {
            method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', 'x-user': user },
        });
        assert.equal(res.status, 200);
        return route === 'worldinfo/delete' ? res.text() : res.json();
    };

    await t.test('summary matches readline for CR, CRLF, empty tails, large plugin fields and replacement', async () => {
        const file = path.join(root, 'chat.jsonl');
        const header = JSON.stringify({ chat_metadata: { nested: ['a', 2], plugin: 'x'.repeat(66000) } });
        const message = JSON.stringify({ name: 'User', mes: 'Hello 世界', send_date: 'fixed' });
        for (const separator of ['\n', '\r\n', '\r']) {
            for (const tail of ['', separator, separator.repeat(2), `${separator}{"mes":`]) {
                await writeFile(file, [header, message, '', message].join(separator) + tail);
                const result = await getChatInfo(file, { custom: 'kept' }, true);
                const reference = await getChatInfo(file, { custom: 'kept' }, true, () => true);
                assert.deepEqual(result, reference);
                assert.equal(result.chat_metadata.plugin.length, 66000);
                assert.equal(result.custom, 'kept');
            }
        }
        await writeFile(file, `${header}\n${message}\n${message}`);
        const seen = [];
        await getChatInfo(file, {}, true, items => { seen.push([...items]); return false; });
        assert.deepEqual(seen, [['Hello 世界'], ['Hello 世界', 'Hello 世界']]);
        await writeFile(file, `${header}\n${message.replace('Hello', 'Other')}`);
        assert.equal((await getChatInfo(file)).mes, 'Other 世界');
    });

    await t.test('concurrent cold requests share valid cache data across reads and isolate users', async () => {
        const avatar = { avatar_url: 'a.png' };
        const file = path.join(users.one.characters, avatar.avatar_url);
        const at = new Date('2025-02-01T10:00:00Z');
        const first = png(card('chara', 'Alice'));
        const second = png(card('chara', 'Betty'));
        assert.equal(first.length, second.length);
        await writeFile(file, first);
        await utimes(file, at, at);
        await writeFile(path.join(users.two.characters, avatar.avatar_url), second);
        const requests = Array.from({ length: 12 }, () => post('characters/get', avatar));
        for (const response of await Promise.all(requests)) {
            assert.equal(response.name, 'Alice');
            assert.deepEqual(response.data.extensions.plugin.values, [null, true, '中文']);
        }
        assert.equal((await post('characters/get', avatar, 'two')).name, 'Betty');
        assert.deepEqual(await readFile(file), first);
        const files = await readdir(diskCache.cachePath);
        assert.equal(files.length, 2);
        for (const cached of files) {
            const item = JSON.parse(await readFile(path.join(diskCache.cachePath, cached), 'utf8'));
            assert.ok(['Alice', 'Betty'].includes(JSON.parse(item.value).data.name));
        }
        const replacement = path.join(root, 'other.png');
        await writeFile(replacement, second);
        await utimes(replacement, at, at);
        await rename(replacement, file);
        if (chatEngine !== 'legacy') assert.equal((await post('characters/get', avatar)).name, 'Betty');
        const cache = await diskCache.instance();
        const expired = `${file}-1234`;
        const unrelated = `${path.join(users.two.characters, 'a.png')}-1234`;
        await cache.setItem(expired, 'expired');
        await cache.setItem(unrelated, 'unrelated');
        await diskCache.verify([users.one]);
        assert.equal(await cache.getItem(expired), undefined);
        assert.equal(await cache.getItem(unrelated), 'unrelated');
        assert.equal((await readdir(diskCache.cachePath)).length, 3);
        const malformed = png(card('chara', 'Bad'));
        malformed[42] ^= 1;
        await writeFile(file, malformed);
        await assert.rejects(parse(file), /CRC/);
        await writeFile(file, png(text.encode('chara', 'e30')));
        assert.equal(await parse(file), '{}');
        await assert.rejects(parse(file, 'unsupported'), /Unsupported/);
    });

    await t.test('list, sync read, update and full response preserve extension values and isolation', async () => {
        const pad = '中'.repeat(30000);
        const name = 'book';
        const file = path.join(users.one.worlds, `${name}.json`);
        const data = { name: 'World', entries: { 0: { key: ['A'], content: pad } }, extensions: { plugin: { enabled: true } } };
        assert.deepEqual(await post('worldinfo/edit', { name, data }), { ok: true });
        assert.deepEqual(await post('worldinfo/list'), [{ file_id: name, name: data.name, extensions: data.extensions }]);
        assert.deepEqual(readWorldInfoFile(users.one, name, false), data);
        assert.deepEqual(await post('worldinfo/get', { name }), data);
        assert.deepEqual(await post('worldinfo/list', {}, 'two'), []);
        for (const [source, expectedName, extensions] of [
            [`{"name":"First","entries":["${pad}"],"name":"Last","extensions":[1,2]}`, 'Last', [1, 2]],
            [`{"name":"Bad","entries":["${pad}",]}`, name, {}],
            [`{"name":false,"entries":["${pad}"],"extensions":"text"}`, name, {}],
            [`{"name":"Good","entries":["${pad}"],"extensions":{"p":"\\ud800"}}`, 'Good', { p: '\ud800' }],
        ]) {
            await writeFile(file, source);
            assert.deepEqual(await post('worldinfo/list'), [{ file_id: name, name: expectedName, extensions }]);
        }
        assert.equal(await post('worldinfo/delete', { name }), 'OK');
        assert.deepEqual(await post('worldinfo/list'), []);
    });
});
