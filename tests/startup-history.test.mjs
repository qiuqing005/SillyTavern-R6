import assert from 'node:assert/strict';
import test from 'node:test';
import { requiresTemplateHistory, startupHistoryPlan } from '../public/scripts/startup-tasks.js';

const settings = { auto_load_chat: true, auto_scroll_chat_to_bottom: true, chat_truncation: 100, progressive_startup_history: true };

test('progressive restore keeps the configured pagination boundary and the most recent 30 messages', () => {
    assert.deepEqual(startupHistoryPlan(240, settings, true), { first: 140, startIndex: 210 });
    assert.deepEqual(startupHistoryPlan(240, { ...settings, chat_truncation: 245 }, true), { first: 0, startIndex: 210 });
    assert.deepEqual(startupHistoryPlan(12, settings, true), { first: 0, startIndex: 0 });
    assert.deepEqual(startupHistoryPlan(240, { ...settings, chat_truncation: 15 }, true), { first: 225, startIndex: 225 });
});

test('existing accounts, explicit all, normal navigation and incompatible views keep native pagination', () => {
    for (const override of [{ progressive_startup_history: undefined }, { progressive_startup_history: false },
        { auto_load_chat: false }, { auto_scroll_chat_to_bottom: false }, { waifuMode: true }]) {
        assert.deepEqual(startupHistoryPlan(240, { ...settings, ...override }, true), { first: 140, startIndex: 140 });
    }
    assert.deepEqual(startupHistoryPlan(240, settings, false), { first: 140, startIndex: 140 });
    assert.deepEqual(startupHistoryPlan(240, { ...settings, chat_truncation: 0 }, true), { first: 0, startIndex: 0 });
});

test('older EJS restores the configured page for Prompt Template, including escaped markup', () => {
    const history = Array.from({ length: 240 }, () => ({ mes: 'ordinary text' }));
    history[139].mes = '<%= 40 + 2 %>';
    history[210].mes = '<%= 40 + 2 %>';
    assert.equal(startupHistoryPlan(240, settings, true, history).startIndex, 210);
    for (const marker of ['<%# comment %>', '&lt;%= 42 %&gt;']) {
        history[140].mes = marker;
        assert.equal(startupHistoryPlan(240, settings, true, history).startIndex, 140);
    }
    assert.equal(startupHistoryPlan(240, settings, true, null).startIndex, 210);
    history[140] = { mes: 'ordinary text', extra: { display_text: '<%= 42 %>' } };
    assert.equal(startupHistoryPlan(240, settings, true, history).startIndex, 140);
});

test('template render hooks and uncertain books keep the full page', async () => {
    let calls = 0;
    const read = async () => {
        calls++;
        return { entries: { 0: { content: 'plain lore' } } };
    };
    assert.equal(await requiresTemplateHistory(['book', '', 'book'], read), false);
    assert.equal(calls, 1);
    for (const entry of [{ content: '@@render_after\ntext' }, { content: '@@render_before' },
        { comment: '[RENDER:BEFORE] prefix' }, { comment: '[RENDER:AFTER]' }]) {
        assert.equal(await requiresTemplateHistory(['book'], () => ({ entries: { 0: entry } })), true);
    }
    assert.equal(await requiresTemplateHistory(['book'], () => null), true);
    assert.equal(await requiresTemplateHistory(['book'], () => Promise.reject(new Error('offline'))), true);
    assert.equal(await requiresTemplateHistory(Array.from({ length: 9 }, (_, i) => `book-${i}`), read), true);
    assert.equal(calls, 1);
});
