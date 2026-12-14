window.stApplyStartupGlass = async function stApplyStartupGlass(profile) {
    const extension = profile?.extension;
    const startup = window.stAccountStartup;
    const prefix = '/scripts/extensions/third-party/NVWA-Liquid-Glass/';
    const interrupted = () => startup?.regularGlassStarted || window.__ilgLoaded;
    if (!startup || interrupted() || extension?.name !== 'third-party/NVWA-Liquid-Glass'
        || extension.nvwaEnabled !== true || !extension.supported || !extension.adapterVersion
        || extension.css !== `${prefix}style.css` || !startup.glassSettings) return false;

    const response = await startup.glassSettings;
    const saved = response?.glass;
    const powerUser = profile.powerUser;
    if (!saved || typeof saved !== 'object' || Array.isArray(saved) || saved.enabled === false) return false;
    if (interrupted()) return false;

    const initial = JSON.stringify(saved);
    const extensionSettings = { iosLiquidGlass: saved };
    const events = [];
    const deferred = [];
    let actual = null;
    let settings = null;
    let refresh = null;
    let savePending = false;
    let bound = false;
    const context = new Proxy({}, {
        get(_target, key) {
            if (key === 'extensionSettings') return extensionSettings;
            if (key === 'eventTypes') return actual?.eventTypes ?? new Proxy({}, { get: (_object, type) => type });
            if (key === 'eventSource') return actual?.eventSource ?? { on: (type, listener) => events.push([type, listener]) };
            if (key === 'saveSettingsDebounced') return (...args) => actual ? actual.saveSettingsDebounced(...args) : (savePending = true);
            if (key === 'getCurrentChatId') return (...args) => actual?.getCurrentChatId(...args);
            if (key === 'powerUserSettings') return actual?.powerUserSettings ?? powerUser;
            return actual?.[key];
        },
    });
    const takeover = {
        context,
        liveContext: () => actual ? window.SillyTavern.getContext() : null,
        defer(callback) { deferred.push(callback); },
        entryReady(value, callback) { settings = value; refresh = callback; },
        async bind(host) {
            try {
                await takeover.promise;
            } catch (error) {
                if (!takeover.entryStarted) return false;
                throw error;
            }
            if (bound) return true;
            if (!settings || !host?.extensionSettings || !host.eventSource || !host.eventTypes) throw new Error('NVWA early instance cannot bind');
            const current = host.extensionSettings.iosLiquidGlass ?? {};
            const unchanged = JSON.stringify(current) === initial;
            if (!unchanged) Object.assign(settings, current);
            host.extensionSettings.iosLiquidGlass = settings;
            actual = host;
            for (const [type, listener] of events) {
                if (host.eventTypes[type]) host.eventSource.on(host.eventTypes[type], listener);
            }
            for (const callback of deferred) callback();
            refresh();
            if (savePending && unchanged) host.saveSettingsDebounced();
            bound = true;
            return true;
        },
    };
    window.stNvwaTakeover = takeover;
    const bundle = typeof extension.startupModule === 'string'
        && new RegExp(`^${prefix}st-startup-[a-f0-9]{64}\\.mjs$`).test(extension.startupModule)
        ? extension.startupModule : `${prefix}index.js?st-startup-sha256=${encodeURIComponent(extension.adapterVersion)}`;
    takeover.promise = import(bundle);
    try {
        await takeover.promise;
    } catch (error) {
        // A failed module may already have registered listeners; never execute it a second time.
        console.warn('Early NVWA initialization failed', error);
        return false;
    }
    if (startup.regularGlassStarted || window.__ilgLoaded !== prefix || !settings || !document.documentElement.classList.contains('ilg')) return false;
    await new Promise(resolve => requestAnimationFrame(resolve));
    if (startup.regularGlassStarted || window.__ilgLoaded !== prefix) return false;
    const visible = element => {
        if (!element?.isConnected) return false;
        const bounds = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return bounds.width > 0 && bounds.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const fold = document.getElementById('ilg-fold-button');
    const islands = [...document.querySelectorAll('#top-bar > .ilg-island.ilg-glass')];
    const composer = document.querySelector('#nonQRFormItems.ilg-glass, #nonQRFormItems > .ilg-composer-glass.ilg-glass');
    return visible(fold) && islands.length > 0 && islands.every(visible) && visible(composer);
};
