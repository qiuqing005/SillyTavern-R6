module.exports = function nvwaBundleLoader(source) {
    const done = this.async();
    (async () => {
        let text = source.toString();
        const assetHashes = this.getOptions().assetHashes;
        if (this.resourcePath.endsWith('index.js')) {
            const { adaptNvwaEntry } = await import('../../src/startup-nvwa.js');
            text = adaptNvwaEntry(Buffer.from(text), true);
            if (!text) throw new Error('NVWA entry does not match the verified source');
        }
        if (this.resourcePath.endsWith('glass-reflections.js')) {
            // Use NVWA's own pixel-identical overlay worker and its synchronous
            // fallback for large messages entering the viewport during a stream.
            const replaceOnce = (before, after) => {
                if (text.split(before).length !== 2) throw new Error('Unexpected NVWA reflection source');
                text = text.replace(before, after);
            };
            replaceOnce('if(overlay&&width*height>=16000){', `
                const streamSurface = el.matches('.mes') && (document.body.dataset.generating === 'true' || el.classList.contains('last_mes'));
                if ((overlay || streamSurface) && width * height >= 16000) {`);
            // A queued map must not turn the rim back on after a scroll away.
            replaceOnce('if (wanted.get(el) === key && el.style.getPropertyValue', `
                if (!visible && jobs.get(key)?.clients.has(el)) release(el);
                if (wanted.get(el) === key && el.style.getPropertyValue`);
        }
        const prefix = '/scripts/extensions/third-party/NVWA-Liquid-Glass/';
        for (const [file, hash] of Object.entries(assetHashes)) {
            text = text.replaceAll(`new URL('./${file}', import.meta.url)`, `new URL('${prefix}${file}?st-content-sha256=${hash}', location.href)`);
        }
        text = text.replaceAll('import.meta.url', `new URL('${prefix}index.js', location.href).href`);
        text = text.replaceAll("import('/scripts/backgrounds.js')", "import(/* webpackIgnore: true */ '/scripts/backgrounds.js')");
        return text;
    })().then(text => done(null, text), done);
};
