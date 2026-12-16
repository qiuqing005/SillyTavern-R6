import test from 'node:test';
import assert from 'node:assert/strict';
import { createTokenizerBatcher } from '../public/scripts/tokenizer-batch.js';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath('./default/config.yaml');
const { router } = await import('../src/endpoints/tokenizers.js');
const route = path => router.stack.find(layer => layer.route?.path === path).route.stack[0].handle;
const count = route('/openai/count');
const batch = route('/openai/count-batch');

async function invoke(handler, body, model) {
    let value;
    let status = 200;
    await handler({ body, query: { model } }, {
        send(data) { value = data; return data; },
        sendStatus(code) { status = code; return code; },
    });
    return { value, status };
}

test('batch results match separate requests for local models and padding', async () => {
    const items = [
        [{ role: 'user', content: 'Hello, 世界!' }],
        [{ role: 'assistant', name: 'alice', content: 'Hello again.' }],
        [{ role: 'system', content: '' }],
    ];
    for (const model of ['gpt-4', 'gpt-3.5-turbo-0301', 'llama3']) {
        const expected = [];
        for (const item of items) expected.push((await invoke(count, item, model)).value);
        const actual = await invoke(batch, { items }, model);
        assert.equal(actual.status, 200);
        assert.deepEqual(actual.value.results, expected);
    }
});

test('batch endpoint enforces item and payload bounds', async () => {
    for (const items of [[], Array(65).fill([{}]), [{}], [[{}, {}]], [[{ content: 'x'.repeat(128 * 1024) }]]]) {
        assert.equal((await invoke(batch, { items }, 'gpt-4')).status, 400);
    }
});

test('coalesces 240 requests, respects model and size bounds, and preserves order', async () => {
    const requests = [];
    const request = createTokenizerBatcher(async (url, data) => {
        requests.push({ url, data });
        const { items } = JSON.parse(data);
        return { results: items.map(item => ({ token_count: item[0].n ?? 0 })) };
    });
    const results = await Promise.all(Array.from({ length: 240 }, (_, n) =>
        request('/api/tokenizers/openai/count?model=gpt-4', JSON.stringify([{ n }]))));
    assert.deepEqual(results.map(result => result.token_count), Array.from({ length: 240 }, (_, n) => n));
    assert.equal(requests.length, 4);
    assert.deepEqual(requests.map(r => JSON.parse(r.data).items.length), [64, 64, 64, 48]);
    requests.length = 0;
    await Promise.all(['a', 'b', 'a'].map(model => request(`/api/tokenizers/openai/count?model=${model}`, '[{}]')));
    assert.equal(requests.length, 2);
    requests.length = 0;
    await Promise.all(Array.from({ length: 8 }, () => request('/api/tokenizers/openai/count?model=a', JSON.stringify([{ content: '中'.repeat(30000) }]))));
    assert.equal(requests.length, 2);
    for (const r of requests) assert.ok(Buffer.byteLength(r.data) <= 512 * 1024);
});

test('unsupported batch and individual bad entries fall back independently', async () => {
    const calls = [];
    const request = createTokenizerBatcher(async (url, data) => {
        calls.push({ url, data });
        if (url.includes('count-batch')) throw new Error('404');
        const n = JSON.parse(data)[0].n;
        if (n === 2) throw new Error('individual failure');
        return { token_count: n };
    });
    const results = await Promise.allSettled([1, 2, 3].map(n => request('/api/tokenizers/openai/count?model=a', JSON.stringify([{ n }]))));
    assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected', 'fulfilled']);
    assert.equal(calls.length, 4);

    const partialCalls = [];
    const partial = createTokenizerBatcher(async (url, data) => {
        partialCalls.push(url);
        return url.includes('count-batch') ? { results: [{ token_count: 7 }, null] } : { token_count: 8 };
    });
    assert.deepEqual(await Promise.all([partial('/api/tokenizers/openai/count?model=a', '[{}]'), partial('/api/tokenizers/openai/count?model=a', '[{}]')]), [{ token_count: 7 }, { token_count: 8 }]);
    assert.equal(partialCalls.length, 2);
});

test('oversized individual requests bypass batching', async () => {
    const calls = [];
    const request = createTokenizerBatcher(async (url, data) => { calls.push({ url, data }); return { token_count: 1 }; });
    await request('/api/tokenizers/openai/count?model=a', JSON.stringify([{ content: 'x'.repeat(128 * 1024) }]));
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/count\?/);
});

test('synchronous transport failures reject every affected request', async () => {
    const request = createTokenizerBatcher(() => { throw new Error('transport failed'); });
    const results = await Promise.allSettled([
        request('/api/tokenizers/openai/count?model=a', '[{}]'),
        request('/api/tokenizers/openai/count?model=a', '[{}]'),
    ]);
    assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected']);
});

test('in-flight startup requests are shared only in the same cache and only until completion', async () => {
    const calls = [];
    const request = createTokenizerBatcher(async (url, data, timeout) => {
        calls.push(url);
        if (!url.includes('count-batch')) return { token_count: 3 };
        assert.equal(timeout, 10000);
        return { results: JSON.parse(data).items.map((_, i) => ({ token_count: i })) };
    });
    const cache = {};
    const url = '/api/tokenizers/openai/count?model=test';
    const first = request(url, '[{}]', cache);
    assert.equal(request(url, '[{}]', cache, false), first);
    const other = request(url, '[{}]', {});
    assert.deepEqual(await Promise.all([first, other]), [{ token_count: 0 }, { token_count: 1 }]);
    assert.deepEqual(await request(url, '[{}]', cache, false), { token_count: 3 });
    assert.equal(calls.length, 2);
});

test('a batch transport timeout retries the old single endpoint with no timeout override', async () => {
    const calls = [];
    const request = createTokenizerBatcher(async (url, data, timeout) => {
        calls.push(timeout);
        if (timeout) throw new Error('timeout');
        return { token_count: 6 };
    });
    assert.equal((await request('/api/tokenizers/openai/count?model=test', '[{}]')).token_count, 6);
    assert.deepEqual(calls, [10000, undefined]);
});

test('late concurrent requests share transport but individual interactive calls keep the original endpoint', async () => {
    const calls = [];
    const request = createTokenizerBatcher(async (url, data) => {
        calls.push(url);
        return url.includes('count-batch') ? { results: JSON.parse(data).items.map(([m]) => ({ token_count: m.n })) } : { token_count: 1 };
    });
    const cache = {};
    const url = '/api/tokenizers/openai/count?model=test';
    const fetchCount = n => request(url, JSON.stringify([{ n }]), cache, false);
    assert.deepEqual((await Promise.all([fetchCount(3), fetchCount(4)])).map(r => r.token_count), [3, 4]);
    await fetchCount(3);
    assert.deepEqual(calls, ['/api/tokenizers/openai/count-batch?model=test', url]);
});
