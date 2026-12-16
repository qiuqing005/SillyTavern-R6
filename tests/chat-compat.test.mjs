import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { setConfigFilePath } from '../src/util.js';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
setConfigFilePath('default/config.yaml');
const { router, getChatData, getChatInfo } = await import('../src/endpoints/chats.js');

const jsonl = records => records.map(record => JSON.stringify(record)).join('\n');
const meta = { user_name: 'User', character_name: 'Character', chat_metadata: { plugin: { value: 7 } } };
const message = mes => ({ name: 'Character', mes, send_date: '2026-01-02T00:00:00.000Z' });

test('chat reading and search preserve the existing public contract', async t => {
    const root = await mkdtemp(path.resolve('tests/chat-compat-'));
    const users = Object.fromEntries(['alice', 'bob'].map(name => [name, {
        chats: path.join(root, name, 'chats'),
        groupChats: path.join(root, name, 'group-chats'),
        groups: path.join(root, name, 'groups'),
        backups: path.join(root, name, 'backups'),
    }]));
    for (const dirs of Object.values(users)) {
        await Promise.all(Object.values(dirs).map(dir => mkdir(dir, { recursive: true })));
        await mkdir(path.join(dirs.chats, 'test'));
    }
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use((req, _res, next) => {
        const handle = req.headers['x-test-user'] === 'bob' ? 'bob' : 'alice';
        req.user = { profile: { handle }, directories: users[handle] };
        next();
    });
    app.use('/api/chats', router);
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await rm(root, { recursive: true, force: true });
    });
    const post = (endpoint, body, user = 'alice') => fetch(`http://127.0.0.1:${server.address().port}/api/chats/${endpoint}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-user': user }, body: JSON.stringify(body),
    });
    const character = (user, name) => path.join(users[user].chats, 'test', `${name}.jsonl`);
    const group = (user, name) => path.join(users[user].groupChats, `${name}.jsonl`);
    const search = async (query, options = {}, user = 'alice') => {
        const response = await post('search', { avatar_url: 'test.png', query, ...options }, user);
        assert.equal(response.status, 200);
        return (await response.json()).map(item => item.file_name).sort();
    };

    await t.test('character and group search use cumulative message matching and isolated filenames', async () => {
        await writeFile(character('alice', 'cross'), jsonl([meta, message('Alpha'), message('BETA')]));
        await writeFile(character('alice', 'alpha-only'), jsonl([meta, message('beta')]));
        await writeFile(character('alice', 'alpha-beta-title'), jsonl([meta, message('other')]));
        await writeFile(character('alice', 'escaped'), jsonl([meta, message('引号 "Quoted" 和反斜杠 \\ 路径')]));
        await writeFile(character('alice', 'broken'), `${jsonl([meta, message('intact needle')])}\n{"mes":`);
        await writeFile(character('alice', 'odd'), jsonl([meta, { name: 'Character', mes: 12345 }, { name: 'Character', mes: { plugin: true } }, message('end')]));
        await writeFile(character('alice', 'large'), jsonl([meta, message(`${'x'.repeat(1024 * 1024)} LargeNeedle`)]));
        await writeFile(character('bob', 'private'), jsonl([meta, message('Alpha BETA')]));
        await writeFile(group('alice', 'group-one'), jsonl([meta, message('Alpha'), message('beta')]));
        await writeFile(group('alice', 'group-two'), jsonl([meta, message('other')]));
        await writeFile(group('bob', 'group-secret'), jsonl([meta, message('Alpha beta')]));
        await writeFile(path.join(users.alice.groups, 'team.json'), JSON.stringify({ id: 'team', chats: ['group-one', 'missing'] }));
        await writeFile(path.join(users.bob.groups, 'team.json'), JSON.stringify({ id: 'team', chats: ['group-secret'] }));

        assert.deepEqual(await search(' ALPHA \t bEtA '), ['alpha-beta-title', 'cross']);
        assert.deepEqual(await search('"quoted" 路径'), ['escaped']);
        assert.deepEqual(await search('\\'), ['escaped']);
        assert.deepEqual(await search('12345'), ['odd']);
        assert.deepEqual(await search('[object object]'), ['odd']);
        assert.deepEqual(await search('intact needle'), ['broken']);
        assert.deepEqual(await search('largeneedle'), ['large']);
        assert.deepEqual(await search('alpha beta', {}, 'bob'), ['private']);
        assert.deepEqual(await search('alpha beta', { group_id: 'team' }), ['group-one']);
        assert.deepEqual(await search('alpha beta', { group_id: 'team' }, 'bob'), ['group-secret']);
        assert.deepEqual(await search('', { group_id: 'unknown' }), []);
        assert.deepEqual(await search('  ', { group_id: 'team' }), ['group-one']);
        assert.equal((await post('search', { avatar_url: 'test.png', query: { text: 'alpha' } })).status, 500);
    });

    await t.test('get preserves arbitrary records, reports read errors, and stays synchronous', async () => {
        const records = [
            { chat_metadata: { plugin: { nested: [1, null, { active: true }] } }, extra: '元数据' },
            { name: 'Character', mes: 'line\n"quoted" \\', extra: { plugin: ['a', 2] } },
            { arbitrary_extension_field: { value: false } },
        ];
        await writeFile(character('alice', 'plugin'), `\uFEFF${jsonl(records).replaceAll('\n', '\r\n')}\r\n`);
        await writeFile(group('alice', 'plugin'), jsonl(records));
        assert.deepEqual(getChatData(character('alice', 'plugin')), records);
        assert.deepEqual(getChatData(character('alice', 'missing')), []);
        assert.deepEqual(await (await post('get', { avatar_url: 'test.png', file_name: 'plugin' })).json(), records);
        assert.deepEqual(await (await post('group/get', { id: 'plugin' })).json(), records);
        assert.deepEqual(await (await post('get', { avatar_url: 'test.png', file_name: 'plugin' }, 'bob')).json(), []);
        assert.deepEqual(await (await post('group/get', { id: 'plugin' }, 'bob')).json(), []);
        assert.equal((await post('get', { avatar_url: 'test.png', file_name: 'broken' })).status, 500);
        await writeFile(group('alice', 'broken'), '{"chat_metadata":{}}\n{"mes":');
        assert.equal((await post('group/get', { id: 'broken' })).status, 500);
        assert.equal((await post('group/get', {})).status, 400);
        assert.throws(() => getChatData(character('alice', 'broken')));
        await writeFile(character('alice', 'invalid-record'), '{"chat_metadata":{}}\n42');
        assert.throws(() => getChatData(character('alice', 'invalid-record')));
    });

    await t.test('save and overwrite retain plugin data for character and group chats', async () => {
        const first = [meta, { ...message('save-before'), plugin_data: { choices: [1, '二'] } }];
        const second = [meta, { ...message('save-after'), plugin_data: { choices: [false, null] } }];
        for (const [endpoint, body, getEndpoint, getBody] of [
            ['save', { avatar_url: 'test.png', file_name: 'saved' }, 'get', { avatar_url: 'test.png', file_name: 'saved' }],
            ['group/save', { id: 'group-saved' }, 'group/get', { id: 'group-saved' }],
        ]) {
            for (const chat of [first, second]) {
                const saved = await post(endpoint, { ...body, chat });
                assert.equal(saved.status, 200);
                assert.deepEqual(await saved.json(), { ok: true });
                assert.deepEqual(await (await post(getEndpoint, getBody)).json(), chat);
            }
        }
        assert.deepEqual(await search('save-before'), []);
        assert.deepEqual(await search('save-after'), ['saved']);
        await writeFile(path.join(users.alice.groups, 'saved-team.json'), JSON.stringify({ id: 'saved-team', chats: ['group-saved'] }));
        assert.deepEqual(await search('save-before', { group_id: 'saved-team' }), []);
        assert.deepEqual(await search('save-after', { group_id: 'saved-team' }), ['group-saved']);
    });

    await t.test('matcher receives accumulated values and file replacement is immediately visible', async () => {
        const file = character('alice', 'replace');
        await writeFile(file, jsonl([meta, message('first-token'), message('second-token')]));
        const seen = [];
        const info = await getChatInfo(file, { extension: 'kept' }, true, values => {
            seen.push([...values]);
            return values.includes('first-token') && values.includes('second-token');
        });
        assert.deepEqual(seen, [['first-token'], ['first-token', 'second-token']]);
        assert.equal(info.match, true);
        assert.equal(info.extension, 'kept');
        assert.deepEqual(info.chat_metadata, meta.chat_metadata);
        assert.equal(info.chat_items, 2);
        assert.equal(info.mes, 'second-token');
        assert.deepEqual(await search('first-token second-token'), ['replace']);
        await writeFile(file, jsonl([meta, message('replacement-token')]));
        assert.deepEqual(await search('first-token'), []);
        assert.deepEqual(await search('replacement-token'), ['replace']);
        assert.equal(getChatData(file)[1].mes, 'replacement-token');
    });
});
