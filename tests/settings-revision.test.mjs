import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import _ from 'lodash';
import { setConfigFilePath } from '../src/util.js';
import { USER_DIRECTORY_TEMPLATE } from '../src/constants.js';

setConfigFilePath('default/config.yaml');
const { router } = await import('../src/endpoints/settings.js');

test('settings revisions protect concurrent and legacy saves per account', async t => {
    // Cancel the per-account backup timers before discarding the fixture.
    const throttle = _.throttle;
    const timers = [];
    t.mock.method(_, 'throttle', (...args) => {
        const timer = throttle(...args);
        timers.push(timer);
        return timer;
    });
    const root = fs.mkdtempSync(path.resolve('tests/settings-revision-'));
    globalThis.DATA_ROOT = root;
    const accounts = {};
    for (const handle of ['alice', 'bob']) {
        const dirs = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, handle, value)]));
        for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dirs.root, 'settings.json'), JSON.stringify({ oai_settings: { preset_settings_openai: 'Active' }, marker: handle }));
        fs.writeFileSync(path.join(dirs.openAI_Settings, 'Active.json'), JSON.stringify({ id: 'active' }));
        fs.writeFileSync(path.join(dirs.openAI_Settings, 'Other.json'), JSON.stringify({ id: 'other' }));
        accounts[handle] = dirs;
    }

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        const handle = req.get('X-Test-Account') || 'alice';
        req.user = { profile: { handle }, directories: accounts[handle] };
        next();
    });
    app.use('/api/settings', router);
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/settings`;
    const post = (route, body, headers = {}) => fetch(base + route, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });

    try {
        const legacy = await post('/get', {});
        const full = await legacy.json();
        assert.equal(full.openai_settings.length, 2);
        assert.equal(full.settings_revision, undefined);
        const one = { view: 'openai-preset', name: 'Other' };
        fs.writeFileSync(path.join(accounts.bob.openAI_Settings, 'Other.json'), '{"id":"bob"}');
        const other = await post('/get', one, { 'X-Test-Account': 'bob' });
        assert.equal(other.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(await other.json(), { name: 'Other', preset: '{"id":"bob"}' });
        assert.equal(JSON.parse((await (await post('/get', one)).json()).preset).id, 'other');
        assert.equal((await post('/get', { ...one, name: 'missing' })).status, 404);
        assert.equal((await post('/get', { ...one, name: null })).status, 400);
        assert.equal((await post('/save', { marker: 'legacy' }, { 'X-Test-Account': 'bob' })).status, 428);
        const bob = await (await post('/get', { view: 'startup' }, { 'X-Test-Account': 'bob' })).json();
        assert.equal((await post('/save', { marker: 'bob-new' }, {
            'X-Test-Account': 'bob', 'X-Settings-Revision': bob.settings_revision,
        })).status, 200);

        const filesBefore = fs.readdirSync(accounts.alice.root).sort();
        const settingsBefore = fs.readFileSync(path.join(accounts.alice.root, 'settings.json'));
        const first = await (await post('/get', { view: 'startup' })).json();
        const second = await (await post('/get', { view: 'startup' })).json();
        assert.deepEqual(fs.readdirSync(accounts.alice.root).sort(), filesBefore);
        assert.deepEqual(fs.readFileSync(path.join(accounts.alice.root, 'settings.json')), settingsBefore);
        assert.equal(first.settings_revision, second.settings_revision);
        assert.deepEqual(first.openai_setting_names, ['Active', 'Other']);
        assert.deepEqual(first.openai_settings.map(item => item && JSON.parse(item)), [{ id: 'active' }, null]);
        const catalog = await (await post('/get', { view: 'openai-presets' })).json();
        assert.deepEqual(catalog.openai_settings.map(JSON.parse), [{ id: 'active' }, { id: 'other' }]);
        assert.equal((await post('/save', { marker: 'old' })).status, 428);
        const headers = { 'X-Settings-Revision': first.settings_revision };
        const results = await Promise.all([post('/save', { marker: 'device-a' }, headers), post('/save', { marker: 'device-b' }, headers)]);
        assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
        const winner = results.find(r => r.status === 200);
        const revision = (await winner.json()).settings_revision;
        const saved = fs.readFileSync(path.join(accounts.alice.root, 'settings.json'), 'utf8');
        assert.ok(['device-a', 'device-b'].includes(JSON.parse(saved).marker));
        fs.writeFileSync(path.join(accounts.alice.root, 'settings.json'), JSON.stringify({ marker: 'external' }));
        assert.equal((await post('/save', { marker: 'stale' }, { 'X-Settings-Revision': revision })).status, 409);
        assert.equal(JSON.parse(fs.readFileSync(path.join(accounts.alice.root, 'settings.json'), 'utf8')).marker, 'external');
        const snapshotName = 'settings_alice_test.json';
        fs.writeFileSync(path.join(accounts.alice.backups, snapshotName), JSON.stringify({ marker: 'restored' }));
        assert.equal((await post('/restore-snapshot', { name: snapshotName })).status, 204);
        assert.equal((await post('/save', { marker: 'stale' }, { 'X-Settings-Revision': revision })).status, 409);
        assert.equal(JSON.parse(fs.readFileSync(path.join(accounts.alice.root, 'settings.json'), 'utf8')).marker, 'restored');
        assert.equal((await post('/save', { marker: 'old-again' })).status, 428);
    } finally {
        await new Promise(resolve => server.close(resolve));
        for (const timer of timers) timer.cancel();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
