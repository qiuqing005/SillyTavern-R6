(() => {
    const profile = JSON.parse(document.getElementById('st-account-appearance').textContent);
    const root = document.documentElement;
    const power = profile.powerUser;
    const properties = {
        main_text_color: 'SmartThemeBodyColor', italics_text_color: 'SmartThemeEmColor',
        underline_text_color: 'SmartThemeUnderlineColor', quote_text_color: 'SmartThemeQuoteColor',
        blur_tint_color: 'SmartThemeBlurTintColor', chat_tint_color: 'SmartThemeChatTintColor',
        user_mes_blur_tint_color: 'SmartThemeUserMesBlurTintColor', bot_mes_blur_tint_color: 'SmartThemeBotMesBlurTintColor',
        shadow_color: 'SmartThemeShadowColor', border_color: 'SmartThemeBorderColor',
        blur_strength: 'blurStrength', shadow_width: 'shadowWidth', font_scale: 'fontScale',
    };
    for (const [key, name] of Object.entries(properties)) {
        if (Object.hasOwn(power, key)) root.style.setProperty('--' + name, String(power[key]));
    }
    if (Object.hasOwn(power, 'chat_width')) root.style.setProperty('--sheldWidth', power.chat_width + 'vw');

    const extension = profile.extension;
    let sheetReady = Promise.resolve(true);
    if (extension?.nvwaEnabled && extension.css) {
        if (extension.startupModule) {
            const hint = document.createElement('link');
            hint.rel = 'modulepreload';
            hint.fetchPriority = 'high';
            hint.href = extension.startupModule;
            document.head.append(hint);
        }
        const link = document.createElement('link');
        link.dataset.stAppearanceSheet = 'true';
        link.fetchPriority = 'high';
        link.dataset.originalCss = extension.css;
        link.href = extension.startupCss || extension.css;
        // A preload does not block the HTML parser on a cold connection.
        link.rel = 'preload';
        link.as = 'style';
        sheetReady = new Promise(resolve => {
            link.onload = () => {
                if (link.rel === 'stylesheet') return resolve(true);
                link.rel = 'stylesheet';
            };
            link.onerror = () => { link.remove(); resolve(false); };
        });
        document.head.append(link);
    }
    let backgroundReady = Promise.resolve(true);
    if (profile.background) {
        const image = new Image();
        image.fetchPriority = 'high';
        const selected = profile.background;
        const versioned = selected.url;
        image.src = versioned;
        backgroundReady = image.decode().then(() => true, async () => {
            // The account may replace the file after the server has rendered this navigation.
            const original = '/backgrounds/' + encodeURIComponent(selected.name);
            if (!versioned.startsWith(original + '?st-content=')) return false;
            image.src = original;
            try { await image.decode(); } catch { return false; }
            if (selected.url !== versioned) return false;
            selected.url = original;
            const bg = document.getElementById('bg1');
            if (bg?.style.backgroundImage === `url("${versioned}")`) bg.style.backgroundImage = `url("${original}")`;
            return true;
        });
    }
    const glassSettings = extension?.supported && extension.nvwaEnabled
        ? fetch('/api/startup/appearance-settings', { priority: 'high', cache: 'no-store' })
            .then(response => response.ok ? response.json() : null).catch(() => null)
        : null;
    window.stAccountStartup = { profile, sheetReady, backgroundReady, glassSettings, edited: false, composing: false, complete: false };
})();
