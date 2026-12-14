import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readStartupPresets, readStartupSettings, warmStartupCatalog } from '../src/startup-catalog.js';
import { getStartupAppearance } from '../src/startup-appearance.js';

test('prewarmed catalog follows exact disk contents and isolates accounts', async () => {
    const root = fs.mkdtempSync(path.resolve('tests/startup-catalog-'));
    const account = name => {
        const directories = { root: path.join(root, name), openAI_Settings: path.join(root, name, 'presets') };
        fs.mkdirSync(directories.openAI_Settings, { recursive: true });
        return directories;
    };
    const alice = account('alice');
    const bob = account('bob');
    const settingsPath = dirs => path.join(dirs.root, 'settings.json');
    const presetPath = (dirs, name) => path.join(dirs.openAI_Settings, `${name}.json`);
    const initialSettings = JSON.stringify({ oai_settings: { preset_settings_openai: 'Active' }, power_user: { font_scale: 1 } });
    const newSettings = JSON.stringify({ oai_settings: { preset_settings_openai: 'Active' }, power_user: { font_scale: 2 } });
    const active = '{"value":"alice"}';
    const replacement = '{"value":"other"}';
    fs.writeFileSync(settingsPath(alice), initialSettings);
    fs.writeFileSync(settingsPath(bob), JSON.stringify({ marker: 'bob' }));
    fs.writeFileSync(presetPath(alice, 'Active'), active);
    fs.writeFileSync(presetPath(alice, 'Broken'), '{');
    fs.writeFileSync(presetPath(alice, 'Empty'), '');
    fs.writeFileSync(presetPath(alice, 'Unused'), '{"value":0}');
    fs.writeFileSync(presetPath(bob, 'Active'), '{"value":"bob"}');

    try {
        let parses = 0;
        const originalParse = JSON.parse;
        JSON.parse = function (text, ...args) {
            if (text === initialSettings || text === active) parses++;
            return originalParse.call(this, text, ...args);
        };
        try {
            await warmStartupCatalog(alice);
            assert.equal(parses, 2);
            assert.equal(readStartupSettings(alice).content, initialSettings);
            assert.deepEqual(readStartupPresets(alice, 'Active').fileContents, [active, null, null, null]);
            assert.equal((await getStartupAppearance(alice, '', false)).powerUser.font_scale, 1);
            assert.equal(parses, 2, 'repeated reads reuse prewarmed parsing');
        } finally {
            JSON.parse = originalParse;
        }

        assert.equal(readStartupSettings(alice).revision, createHash('sha256').update(initialSettings).digest('hex'));
        assert.deepEqual(readStartupPresets(bob, 'Active').fileContents, ['{"value":"bob"}']);
        const originalStat = fs.statSync(presetPath(alice, 'Active'));
        assert.equal(Buffer.byteLength(active), Buffer.byteLength(replacement));
        fs.writeFileSync(presetPath(alice, 'Active'), replacement);
        fs.utimesSync(presetPath(alice, 'Active'), originalStat.atime, originalStat.mtime);
        assert.equal(readStartupPresets(alice, 'Active').fileContents[0], replacement);
        const staged = path.join(alice.openAI_Settings, 'staged');
        fs.writeFileSync(staged, active);
        fs.renameSync(staged, presetPath(alice, 'Active'));
        assert.equal(readStartupPresets(alice, 'Active').fileContents[0], active);
        fs.unlinkSync(presetPath(alice, 'Active'));
        fs.writeFileSync(presetPath(alice, 'Added'), '{"added":true}');
        assert.deepEqual(readStartupPresets(alice, 'Active').fileNames, ['Added', 'Broken', 'Empty', 'Unused']);
        assert.deepEqual(readStartupPresets(alice, 'Active').fileContents, [null, null, null, null]);
        const warnings = console.warn;
        console.warn = () => {};
        try {
            const full = readStartupPresets(alice);
            assert.deepEqual(full.fileNames, ['Added', 'Unused']);
            assert.deepEqual(full.fileContents, ['{"added":true}', '{"value":0}']);
        } finally {
            console.warn = warnings;
        }
        fs.writeFileSync(settingsPath(alice), newSettings);
        assert.equal(readStartupSettings(alice).content, newSettings);
        assert.notEqual(readStartupSettings(alice).revision, createHash('sha256').update(initialSettings).digest('hex'));
        assert.equal((await getStartupAppearance(alice, '', false)).powerUser.font_scale, 2);
        assert.equal(readStartupSettings(bob).parsed.marker, 'bob');

        fs.writeFileSync(settingsPath(alice), '{');
        assert.equal(readStartupSettings(alice).valid, false);
        assert.deepEqual((await getStartupAppearance(alice, '', false)).powerUser, {});
        fs.unlinkSync(settingsPath(alice));
        assert.throws(() => readStartupSettings(alice), { code: 'ENOENT' });
        assert.deepEqual((await getStartupAppearance(alice, '', false)).powerUser, {});
        fs.rmSync(alice.openAI_Settings, { recursive: true });
        assert.throws(() => readStartupPresets(alice), { code: 'ENOENT' });
        await warmStartupCatalog(alice);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
