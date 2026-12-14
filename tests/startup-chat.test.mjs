import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath('default/config.yaml');
const { router } = await import('../src/endpoints/chats.js');

test('startup distinguishes missing history from unreadable or malformed character and group chats', async t => {
    const root = await mkdtemp(path.resolve('tests/r6-chat-'));
    const directories = { chats: root, groupChats: path.join(root, 'groups') };
    await mkdir(directories.groupChats);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { profile: { handle: 'test' }, directories };
        next();
    });
    app.use('/api/chats', router);
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await rm(root, { recursive: true, force: true });
    });
    const read = (name, group = false) => fetch(`http://127.0.0.1:${server.address().port}/api/chats/${group ? 'group/' : ''}get`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(group ? { id: name } : { avatar_url: 'test.png', file_name: name }),
    });
    assert.deepEqual(await (await read('first')).json(), []);
    assert.deepEqual(await (await read(undefined)).json(), []);
    for (const group of [false, true]) {
        const folder = group ? directories.groupChats : path.join(root, 'test');
        await mkdir(path.join(folder, 'unreadable.jsonl'));
        await writeFile(path.join(folder, 'broken.jsonl'), '{"chat_metadata":{}}\n{"mes":');
        await writeFile(path.join(folder, 'empty.jsonl'), '');
        await writeFile(path.join(folder, 'valid.jsonl'), '\uFEFF{"chat_metadata":{}}\r\n{"mes":"ok"}\r\n');
        assert.equal((await read('unreadable', group)).status, 500);
        assert.equal((await read('broken', group)).status, 500);
        assert.deepEqual(await (await read('missing', group)).json(), []);
        assert.deepEqual(await (await read('empty', group)).json(), []);
        assert.deepEqual(await (await read('valid', group)).json(), [{ chat_metadata: {} }, { mes: 'ok' }]);
    }
});
