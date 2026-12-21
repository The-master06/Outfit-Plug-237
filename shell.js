/**
 * Outfit Plug 237 — installable PWA shell (v0.8.0).
 *
 * Runs BEFORE the admin client (app.js) on the GitHub Pages build. It:
 *   1. refuses to run inside a frame (GitHub Pages cannot send
 *      frame-ancestors / X-Frame-Options, so this is the clickjacking guard);
 *   2. signs the admin in with Google Identity Services and keeps the
 *      Google ID token IN MEMORY ONLY (never localStorage / sessionStorage /
 *      Cache Storage), so an injected script cannot lift a stored token;
 *   3. installs window.OP237_TRANSPORT, which app.js's GS.call uses instead
 *      of google.script.run, POSTing { action, payload, idToken } to the
 *      Apps Script doPost endpoint;
 *   4. loads app.js only after a token exists, so the app's auth-gated
 *      bootstrap never races the sign-in;
 *   5. shows an online/offline banner and a "new version" banner driven by
 *      the service worker.
 *
 * The client is NOT a security boundary: the server re-verifies the token
 * (audience, issuer, expiry, verified email) and the admin allowlist on
 * every request. Decoding the token here is only for UX (expiry, name).
 *
 * Plain script (no modules) so it runs from a static host without a
 * bundler; built to ES2019 by scripts/build-pwa.ts.
 */
(function shell() {
    'use strict';
    /** Refresh the token this long before Google's stated expiry. */
    const TOKEN_REFRESH_MARGIN_MS = 60000;
    /** How long a request waits for a silent (One Tap auto-select) re-sign-in. */
    const SILENT_REFRESH_WAIT_MS = 8000;
    /** How long to wait for the Google Identity Services script to appear. */
    const GIS_LOAD_TIMEOUT_MS = 15000;
    const GIS_POLL_MS = 100;
    const APP_SCRIPT_SRC = 'app.js';
    const API_URL_RE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/;
    const CLIENT_ID_RE = /^[0-9]+-[A-Za-z0-9_]+\.apps\.googleusercontent\.com$/;
    // ---- 1. Frame guard -------------------------------------------------------
    if (window.top !== window.self) {
        document.documentElement.innerHTML =
            '<body style="font:16px system-ui;padding:24px">This app cannot run inside a frame.</body>';
        return;
    }
    // ---- Config ---------------------------------------------------------------
    const config = readConfig();
    if (!config) {
        showGate('error', 'This build is not configured. Rebuild it with a valid pwa/config.json (apiUrl and clientId).');
        return;
    }
    const cfg = config;
    function readConfig() {
        const el = document.getElementById('op237-config');
        if (!el || !el.textContent)
            return null;
        let parsed;
        try {
            parsed = JSON.parse(el.textContent);
        }
        catch {
            return null;
        }
        if (!parsed || typeof parsed !== 'object')
            return null;
        const c = parsed;
        if (typeof c.apiUrl !== 'string' || !API_URL_RE.test(c.apiUrl))
            return null;
        if (typeof c.clientId !== 'string' || !CLIENT_ID_RE.test(c.clientId))
            return null;
        if (typeof c.version !== 'string' || !c.version)
            return null;
        return { apiUrl: c.apiUrl, clientId: c.clientId, version: c.version };
    }
    // ---- Token state (memory only) -------------------------------------------
    let idToken = null;
    let tokenExp = 0; // ms since epoch
    let appLoaded = false;
    let gis = null;
    const tokenWaiters = [];
    function decodeClaims(token) {
        const parts = token.split('.');
        if (parts.length !== 3)
            return null;
        try {
            const json = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[1].length / 4) * 4, '='));
            const claims = JSON.parse(json);
            const exp = Number(claims.exp);
            if (!Number.isFinite(exp))
                return null;
            return {
                exp: exp * 1000,
                email: typeof claims.email === 'string' ? claims.email : '',
                name: typeof claims.name === 'string' ? claims.name : ''
            };
        }
        catch {
            return null;
        }
    }
    function tokenUsable() {
        return !!idToken && Date.now() < tokenExp - TOKEN_REFRESH_MARGIN_MS;
    }
    function clearToken() {
        idToken = null;
        tokenExp = 0;
    }
    function onCredential(response) {
        const token = response && typeof response.credential === 'string' ? response.credential : '';
        const claims = token ? decodeClaims(token) : null;
        if (!token || !claims) {
            showGate('signin', 'Google did not return a usable sign-in. Try again.');
            return;
        }
        idToken = token;
        tokenExp = claims.exp;
        hideReauth();
        while (tokenWaiters.length)
            tokenWaiters.shift()(true);
        if (!appLoaded)
            loadApp();
    }
    /** Resolves true once a usable token exists, false after `waitMs`. */
    function waitForToken(waitMs) {
        if (tokenUsable())
            return Promise.resolve(true);
        return new Promise((resolve) => {
            let done = false;
            const waiter = (ok) => {
                if (done)
                    return;
                done = true;
                resolve(ok);
            };
            tokenWaiters.push(waiter);
            setTimeout(() => {
                const i = tokenWaiters.indexOf(waiter);
                if (i >= 0)
                    tokenWaiters.splice(i, 1);
                waiter(tokenUsable());
            }, waitMs);
        });
    }
    /** Ask GIS for a fresh credential without user interaction where possible. */
    function silentRefresh() {
        if (!gis)
            return;
        try {
            gis.prompt((n) => {
                if (n && ((n.isNotDisplayed && n.isNotDisplayed()) || (n.isSkippedMoment && n.isSkippedMoment()))) {
                    showReauth();
                }
            });
        }
        catch {
            showReauth();
        }
    }
    // ---- Transport -------------------------------------------------------------
    function failure(code, message) {
        const err = new Error(message);
        err.code = code;
        return err;
    }
    /** A locally produced, CERTAIN failure: nothing was sent to the server. */
    function notSent(code, message) {
        return { ok: false, error: { code, message } };
    }
    function isEnvelope(v) {
        return !!v && typeof v === 'object' && typeof v.ok === 'boolean';
    }
    async function post(action, payload) {
        let res;
        try {
            // text/plain keeps this a CORS "simple request" (no preflight, which
            // Apps Script cannot answer). Credentials are omitted: identity comes
            // only from the ID token, never from Google cookies.
            res = await fetch(cfg.apiUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                body: JSON.stringify({ action, payload, idToken }),
                credentials: 'omit',
                redirect: 'follow',
                cache: 'no-store'
            });
        }
        catch (e) {
            // The request may or may not have reached the server.
            throw failure('E_NETWORK', e instanceof Error ? e.message : 'network error');
        }
        if (!res.ok)
            throw failure('E_HTTP', 'HTTP ' + res.status);
        let body;
        try {
            body = await res.json();
        }
        catch {
            // Typically a Google sign-in/HTML page: the deployment is not
            // "Anyone" or the URL is wrong. Outcome stays uncertain.
            throw failure('E_HTTP', 'unexpected non-JSON response — check the API deployment URL and access');
        }
        if (!isEnvelope(body))
            throw failure('E_HTTP', 'malformed response');
        return body;
    }
    const transport = {
        async call(action, payload) {
            if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                throw failure('E_OFFLINE', 'offline');
            }
            if (!tokenUsable()) {
                silentRefresh();
                if (!(await waitForToken(SILENT_REFRESH_WAIT_MS))) {
                    showReauth();
                    return notSent('E_TOKEN', 'Your sign-in expired. Sign in again, then retry — nothing was sent.');
                }
            }
            const first = await post(action, payload);
            if (first.ok || !first.error || first.error.code !== 'E_TOKEN')
                return first;
            // The server rejected the token BEFORE running the action (ExternalApi
            // verifies first), so one retry with a fresh token cannot double-apply.
            clearToken();
            silentRefresh();
            if (!(await waitForToken(SILENT_REFRESH_WAIT_MS))) {
                showReauth();
                return first;
            }
            return post(action, payload);
        }
    };
    window.OP237_TRANSPORT = transport;
    // ---- App loading -------------------------------------------------------------
    function loadApp() {
        appLoaded = true;
        showGate('loading', 'Connecting…');
        const s = document.createElement('script');
        s.src = APP_SCRIPT_SRC;
        s.async = false;
        s.onerror = () => showGate('error', 'The app files could not be loaded. Check your connection and reload.');
        document.body.appendChild(s);
    }
    function signOut() {
        clearToken();
        try {
            if (gis)
                gis.disableAutoSelect();
        }
        catch {
            /* sign-out must still complete locally */
        }
        window.location.reload();
    }
    window.OP237_SHELL = Object.freeze({
        version: cfg.version,
        signOut,
        tokenExpiresAt: () => (idToken ? tokenExp : null)
    });
    // ---- UI: gate, re-auth, network, update -----------------------------------------
    function el(tag, cls, text) {
        const n = document.createElement(tag);
        if (cls)
            n.className = cls;
        if (text !== undefined)
            n.textContent = text;
        return n;
    }
    function showGate(mode, message) {
        const body = document.getElementById('gateBody');
        const actions = document.getElementById('gateActions');
        if (!body || !actions)
            return;
        body.textContent = '';
        actions.textContent = '';
        if (mode === 'loading')
            body.appendChild(el('div', 'spinner'));
        const p = el('p', 'gate-message', message);
        p.id = 'gateMessage';
        body.appendChild(p);
        if (mode === 'signin') {
            const slot = el('div', 'pwa-signin');
            slot.id = 'pwaSignIn';
            actions.appendChild(slot);
            if (gis)
                gis.renderButton(slot, { type: 'standard', theme: 'filled_black', size: 'large', text: 'signin_with', shape: 'pill' });
        }
        if (mode === 'error') {
            const b = el('button', 'btn', 'Reload');
            b.type = 'button';
            b.addEventListener('click', () => window.location.reload());
            actions.appendChild(b);
        }
    }
    let reauthBar = null;
    function showReauth() {
        if (!appLoaded) {
            showGate('signin', 'Sign in with your admin Google account.');
            return;
        }
        if (reauthBar)
            return;
        reauthBar = el('div', 'pwa-bar pwa-bar-warn');
        reauthBar.setAttribute('role', 'alert');
        reauthBar.appendChild(el('span', '', 'Your sign-in expired. Sign in again to keep working.'));
        const slot = el('div', 'pwa-signin');
        reauthBar.appendChild(slot);
        document.body.appendChild(reauthBar);
        if (gis)
            gis.renderButton(slot, { type: 'standard', theme: 'outline', size: 'medium', text: 'signin', shape: 'pill' });
    }
    function hideReauth() {
        if (reauthBar && reauthBar.parentNode)
            reauthBar.parentNode.removeChild(reauthBar);
        reauthBar = null;
    }
    const netBar = el('div', 'pwa-bar pwa-bar-offline', 'You are offline. Data cannot be loaded or changed until you reconnect.');
    netBar.setAttribute('role', 'status');
    netBar.hidden = true;
    document.body.appendChild(netBar);
    function syncOnline() {
        netBar.hidden = navigator.onLine !== false;
    }
    window.addEventListener('online', syncOnline);
    window.addEventListener('offline', syncOnline);
    syncOnline();
    function offerUpdate(worker) {
        if (document.getElementById('pwaUpdate'))
            return;
        const bar = el('div', 'pwa-bar pwa-bar-update');
        bar.id = 'pwaUpdate';
        bar.setAttribute('role', 'status');
        bar.appendChild(el('span', '', 'A new version of Outfit Plug 237 is ready.'));
        const b = el('button', 'btn small', 'Reload to update');
        b.type = 'button';
        // Never auto-reload: the admin may be mid-edit. They choose when.
        b.addEventListener('click', () => worker.postMessage({ type: 'SKIP_WAITING' }));
        bar.appendChild(b);
        document.body.appendChild(bar);
    }
    if ('serviceWorker' in navigator && window.isSecureContext) {
        let reloading = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (reloading)
                return;
            reloading = true;
            window.location.reload();
        });
        navigator.serviceWorker.register('sw.js', { scope: './' }).then((reg) => {
            if (reg.waiting && navigator.serviceWorker.controller)
                offerUpdate(reg.waiting);
            reg.addEventListener('updatefound', () => {
                const nw = reg.installing;
                if (!nw)
                    return;
                nw.addEventListener('statechange', () => {
                    if (nw.state === 'installed' && navigator.serviceWorker.controller)
                        offerUpdate(nw);
                });
            });
        }).catch(() => {
            /* The app works without offline support; nothing to tell the user. */
        });
    }
    // ---- Boot: wait for Google Identity Services -----------------------------------
    showGate('loading', 'Loading sign-in…');
    const started = Date.now();
    (function waitForGis() {
        const id = window.google && window.google.accounts && window.google.accounts.id;
        if (id) {
            gis = id;
            gis.initialize({
                client_id: cfg.clientId,
                callback: onCredential,
                auto_select: true,
                cancel_on_tap_outside: false,
                use_fedcm_for_prompt: true,
                itp_support: true
            });
            showGate('signin', 'Sign in with your admin Google account.');
            gis.prompt();
            return;
        }
        if (Date.now() - started > GIS_LOAD_TIMEOUT_MS) {
            showGate('error', navigator.onLine === false
                ? 'You are offline. Connect to the internet to sign in.'
                : 'Google sign-in could not be loaded. Check your connection or content blockers, then reload.');
            return;
        }
        setTimeout(waitForGis, GIS_POLL_MS);
    })();
})();
