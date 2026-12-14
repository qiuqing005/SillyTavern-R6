import assert from 'node:assert/strict';
import test from 'node:test';
import { SettingsSaveGuard } from '../public/scripts/settings-save-guard.js';

function response(status, data = {}) {
    return { status, ok: status >= 200 && status < 300, json: async () => data };
}

test('serial saves send the revision returned by the previous save', async () => {
    const seen = [];
    const guard = new SettingsSaveGuard({
        post: async (body, revision) => {
            seen.push([body, revision]);
            await new Promise(resolve => setTimeout(resolve, 5));
            return response(200, { result: 'ok', settings_revision: `revision-${seen.length + 1}` });
        },
        read: async () => { throw new Error('unexpected verification'); },
        onBlocked: () => assert.fail('unexpected block'),
    });
    guard.initialize('revision-1');
    assert.deepEqual(await Promise.all([guard.save('{"value":1}'), guard.save('{"value":2}')]), [{ ok: true }, { ok: true }]);
    assert.deepEqual(seen, [['{"value":1}', 'revision-1'], ['{"value":2}', 'revision-2']]);
});

for (const [status, reason] of [[409, 'conflict'], [428, 'upgrade']]) {
    test(`${status} blocks queued saves without overwriting them`, async () => {
        let writes = 0;
        const notices = [];
        const guard = new SettingsSaveGuard({
            post: async () => { writes++; return response(status); },
            read: async () => { throw new Error('unexpected verification'); },
            onBlocked: value => notices.push(value),
        });
        guard.initialize('revision-1');
        assert.deepEqual(await Promise.all([guard.save('{"value":1}'), guard.save('{"value":2}')]), [
            { ok: false, reason }, { ok: false, reason: 'blocked' },
        ]);
        assert.equal(writes, 1);
        assert.deepEqual(notices, [reason]);
    });
}

test('a lost response is recovered only if the server has the submitted snapshot', async () => {
    const seen = [];
    const guard = new SettingsSaveGuard({
        post: async (body, revision) => {
            seen.push([body, revision]);
            if (seen.length === 1) throw new Error('response lost');
            return response(200, { result: 'ok', settings_revision: 'revision-3' });
        },
        read: async () => ({ settings: '{\n  "value": 1\n}', settings_revision: 'revision-2' }),
        onBlocked: () => assert.fail('unexpected block'),
    });
    guard.initialize('revision-1');
    assert.deepEqual(await Promise.all([guard.save('{"value":1}'), guard.save('{"value":2}')]), [
        { ok: true, recovered: true }, { ok: true },
    ]);
    assert.equal(seen[1][1], 'revision-2');
});

test('an unconfirmed save preserves subsequent queued edits and blocks writes', async () => {
    let writes = 0;
    const notices = [];
    const guard = new SettingsSaveGuard({
        post: async () => { writes++; throw new Error('response lost'); },
        read: async () => ({ settings: '{"value":"other device"}', settings_revision: 'revision-2' }),
        onBlocked: value => notices.push(value),
    });
    guard.initialize('revision-1');
    assert.deepEqual(await Promise.all([guard.save('{"value":1}'), guard.save('{"value":2}')]), [
        { ok: false, reason: 'unconfirmed' }, { ok: false, reason: 'blocked' },
    ]);
    assert.equal(writes, 1);
    assert.deepEqual(notices, ['unconfirmed']);
});

test('legacy server saves work but ambiguous responses are never blindly retried', async () => {
    let writes = 0;
    const guard = new SettingsSaveGuard({
        post: async (_body, revision) => {
            assert.equal(revision, null);
            writes++;
            if (writes === 2) throw new Error('response lost');
            return response(200, { result: 'ok' });
        },
        read: async () => assert.fail('legacy server cannot verify a revision'),
        onBlocked: () => {},
    });
    guard.initialize(null);
    assert.deepEqual(await guard.save('{"value":1}'), { ok: true });
    assert.deepEqual(await guard.save('{"value":2}'), { ok: false, reason: 'unconfirmed' });
    assert.equal(writes, 2);
});
