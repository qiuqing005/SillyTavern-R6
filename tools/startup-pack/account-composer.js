(() => {
    const state = window.stAccountStartup;
    if (!state) return;
    const root = document.documentElement;
    const input = document.getElementById('send_textarea');
    const { powerUser: power, background, extension } = state.profile;
    const bodyClasses = { fast_ui_mode: 'no-blur', waifuMode: 'waifuMode', noShadows: 'noShadows', reduced_motion: 'reduced-motion' };
    for (const [key, css] of Object.entries(bodyClasses)) {
        if (Object.hasOwn(power, key)) document.body.classList.toggle(css, power[key]);
    }
    document.body.classList.toggle('bubblechat', power.chat_display === 1);
    document.body.classList.toggle('documentstyle', power.chat_display === 2);
    for (const [i, name] of ['big-avatars', 'square-avatars', 'rounded-avatars'].entries()) {
        document.body.classList.toggle(name, power.avatar_style === i + 1);
    }
    document.getElementById('send_form').classList.toggle('compact', !!power.compact_input_area);
    if (power.custom_css) {
        const customStyle = document.createElement('style');
        customStyle.id = 'custom-style';
        customStyle.textContent = power.custom_css;
        document.head.append(customStyle);
    }
    if (background) {
        const bg = document.getElementById('bg1');
        bg.style.backgroundImage = `url("${background.url}")`;
        if (background.fitting !== 'classic') bg.classList.add(background.fitting);
    }
    const listeners = new AbortController();
    const capture = { capture: true, signal: listeners.signal };
    for (const name of ['beforeinput', 'input', 'compositionstart']) {
        input.addEventListener(name, event => {
            if (event.isTrusted || event.type === 'compositionstart') state.edited = true;
            if (event.type === 'compositionstart') state.composing = true;
        }, capture);
    }
    input.addEventListener('compositionend', () => { state.composing = false; }, capture);
    for (const name of ['keydown', 'keypress', 'keyup']) {
        window.addEventListener(name, event => {
            if (event.target !== input) return;
            event.stopImmediatePropagation();
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !state.composing && event.keyCode !== 229) event.preventDefault();
        }, capture);
    }
    // Includes controls created later by third-party extensions.
    for (const name of ['click', 'submit', 'pointerdown']) {
        window.addEventListener(name, event => {
            if (event.target === input || !event.target.closest?.('#send_form, #top-bar, #top-settings-holder')) return;
            event.preventDefault();
            event.stopImmediatePropagation();
        }, capture);
    }
    state.reveal = () => {
        root.removeAttribute('data-startup-appearance-loading');
        root.dataset.stEarlyInput = 'true';
    };
    state.finish = () => {
        state.complete = true;
        state.reveal();
        listeners.abort();
        root.dataset.stSendReady = 'true';
    };
    (async () => {
        const [sheet, decoded] = await Promise.all([state.sheetReady, state.backgroundReady, window.stStartupStyles]);
        if (!sheet || !decoded || state.complete || !root.hasAttribute('data-startup-appearance-loading')) return;
        if (extension && extension.nvwaEnabled !== false && !await window.stApplyStartupGlass(state.profile)) return;
        if (!state.complete) state.reveal();
    })().catch(error => console.warn('Account appearance deferred to normal startup', error));
})();
