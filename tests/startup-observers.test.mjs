import assert from 'node:assert/strict';
import test from 'node:test';
import { adaptMemoryObserver, onlyMessageTextChanged, startupMemoryAdapter } from '../src/startup-memory.js';
import { adaptGlassSurface } from '../src/startup-nvwa.js';

const selector = 'option, li, .world_info_entry, label';
const text = { nodeType: 3 };
const target = { closest: value => value === '#chat .mes' };
const plain = { target, addedNodes: [text], removedNodes: [] };

test('startup can omit a repeat book scan only for isolated chat text changes', () => {
    assert.equal(onlyMessageTextChanged([plain], selector), true);
    assert.equal(onlyMessageTextChanged([], selector), false);
    for (const other of [{}, { closest: () => false }, { closest: () => true }]) {
        assert.equal(onlyMessageTextChanged([plain, { ...plain, target: other }], selector), false);
    }
});

test('adding and removing direct or nested book candidates still invokes the extension', () => {
    for (const list of ['addedNodes', 'removedNodes']) {
        for (const match of ['matches', 'querySelector', 'none']) {
            const node = { nodeType: 1, matches: () => false, querySelector: () => null };
            if (match !== 'none') node[match] = value => value === selector;
            assert.equal(onlyMessageTextChanged([{ ...plain, [list]: [node] }], selector), match === 'none');
        }
    }
});

test('unverified modules never receive startup rewrites', () => {
    const changed = Buffer.from('const observer = new MutationObserver((mutations) => {});');
    assert.equal(adaptMemoryObserver(changed), null);
    for (const file of ['ball-glass.js', 'glass-reflections.js', 'liquid-glass-web.js', 'glass2.js', 'index.js']) {
        assert.equal(adaptGlassSurface(file, changed), null);
        assert.equal(adaptGlassSurface(file, null), null);
    }
});

test('no memory observer rewrite on unscoped, partial or unrelated requests', async () => {
    const middleware = startupMemoryAdapter('unused');
    const request = { path: '/scripts/extensions/third-party/ST-Memory-Context/vector_manager.js',
        method: 'GET', headers: {}, user: { directories: { extensions: 'unused' } } };
    for (const override of [{ user: undefined }, { method: 'POST' }, { path: '/' }, { headers: { range: 'bytes=0-50' } }]) {
        let skipped = 0;
        await middleware({ ...request, ...override }, {}, () => skipped++);
        assert.equal(skipped, 1);
    }
});
