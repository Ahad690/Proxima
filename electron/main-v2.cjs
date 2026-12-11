// Proxima main process — embedded browser + anti-detection + IPC server

// electronNet, not net: Node's net is already required below for the IPC server.
// Electron's net is needed because it can carry a BrowserView session's cookies.
const { app, BrowserWindow, ipcMain, shell, session, clipboard, net: electronNet, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const BrowserManager = require('./browser-manager.cjs');
const { initRestAPI, startRestAPI, stopRestAPI, isRestAPIRunning } = require('./rest-api.cjs');
const providerAPI = require('./provider-api.cjs');
const qwenUpload = require('./providers/qwen-upload.cjs');
const claudeUpload = require('./providers/claude-upload.cjs');
const chatgptUpload = require('./providers/chatgpt-upload.cjs');
const { createResolver: createClaudeModelResolver } = require('./claude-models.cjs');
const { createRegistry: createModelRegistry } = require('./model-registry.cjs');

// Add timestamps to console logs
const originalLog = console.log;
const originalError = console.error;
const getTimestamp = () => new Date().toLocaleTimeString('en-US', { hour12: false });
console.log = (...args) => originalLog(`[${getTimestamp()}]`, ...args);
console.error = (...args) => originalError(`[${getTimestamp()}]`, ...args);

// Cache for API responses — when API captures response, DOM scraping is skipped
const _apiResponseCache = {};

// When this main process loaded. Reported by getStatus so a preflight can compare it
// against the mtime of the source files and tell whether Proxima is running code older
// than what is on disk. Half the 'verified' failures in this project's history were
// actually an un-restarted main process, which looks identical to a broken feature.
const PROCESS_STARTED_AT = new Date().toISOString();

// Anti-detection: must run before any Electron APIs
// These MUST be set before app is ready or any windows are created

// Clean Chrome UA matching Electron 33's Chromium 130
const CHROME_VERSION = '130.0.6723.191';
const CHROME_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_VERSION} Safari/537.36`;

// 1. Set user agent at Chromium level
//    Ensures consistent sec-ch-ua brand generation
app.commandLine.appendSwitch('user-agent', CHROME_UA);

// 2. Disable automation flags for proper page rendering
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');

// 3. Disable unnecessary Electron features
app.commandLine.appendSwitch('disable-features', 'ElectronSerialChooser,OutOfBlinkCors');

// GPU switches are set further down, once loadSettings() is reachable — see the
// "GPU process" block. They cannot go here because settingsPath is not defined yet.

// 4. Set the app-wide fallback user agent
app.userAgentFallback = CHROME_UA;

// 5. Apply user agent to all sessions on ready
app.on('ready', () => {

    session.defaultSession.setUserAgent(CHROME_UA);
});


// Store user settings
const userDataPath = app.getPath('userData');
const settingsPath = path.join(userDataPath, 'settings.json');
const enabledProvidersPath = path.join(userDataPath, 'enabled-providers.json');

// Claude model chain: the claude section of models.json, plus the official Anthropic Models API when
// ANTHROPIC_API_KEY is present. Refresh runs in the background so a slow or missing key
// never delays startup; getChain() is synchronous and falls back to the config.
const claudeModels = createClaudeModelResolver({
    userDataPath: userDataPath,
    repoRoot: path.join(__dirname, '..'),
    env: process.env,
    logger: console
});
claudeModels.refresh().catch((e) => {
    console.error('[claude-models] refresh failed: ' + e.message);
});
// Keep a long-running app current without adding a network call to any send path.
setInterval(() => {
    claudeModels.refresh().catch((e) => {
        console.error('[claude-models] refresh failed: ' + e.message);
    });
}, 6 * 60 * 60 * 1000).unref();

// Universal provider chains. Claude also uses the Anthropic Models API resolver above;
// this registry adds version ordering and the last-working fallback for every provider
// whose engine accepts a model id (Claude, ChatGPT, Qwen).
const modelRegistry = createModelRegistry({
    userDataPath: userDataPath,
    repoRoot: path.join(__dirname, '..'),
    env: process.env,
    logger: console
});
const modelChains = modelRegistry.describe().providers;
console.log('[model-registry] ' + Object.keys(modelChains).map((p) => {
    const chain = modelChains[p].chain;
    return p + ': ' + (chain.length ? chain.join(' -> ') : '(engine default)');
}).join(' | '));
setInterval(() => {
    modelRegistry.reload();
}, 6 * 60 * 60 * 1000).unref();

// Build the Claude chain from the Settings selections. "auto" follows models.json and
// the Anthropic resolver; "none" means no fallback. Explicit ids win over auto.
function buildClaudeChain(prefs) {
    const primary = prefs && prefs.primary && prefs.primary !== 'auto' ? prefs.primary : null;
    const fallbackMode = prefs && prefs.fallback ? prefs.fallback : 'none';
    const fallback = fallbackMode !== 'none' && fallbackMode !== 'auto' ? fallbackMode : null;
    const auto = claudeModels.getChain();
    const chain = [];
    const add = (id) => { if (id && chain.indexOf(id) === -1) chain.push(id); };

    if (primary) add(primary);
    if (!primary) {
        for (const id of auto) add(id);
    }
    if (fallback) add(fallback);
    if (primary && fallbackMode === 'auto') {
        for (const id of auto) add(id);
    }
    return chain;
}

// Shared by sendMessage and the older sendMessageWithFile route. An explicit caller
// model wins; otherwise the provider's ordered chain and effort apply.
function applyProviderModelOptions(provider, options, data) {
    options = options || {};

    if (provider === 'claude') {
        if (data && data.model) {
            options.model = data.model;
        } else {
            const prefs = loadSettings().claudeModels;
            const chain = buildClaudeChain(prefs);
            // An explicit Settings choice is honored exactly; the last-working
            // fallback only augments the automatic (Auto / None) chain.
            const explicit = !!(prefs && (
                (prefs.primary && prefs.primary !== 'auto') ||
                (prefs.fallback && prefs.fallback !== 'none' && prefs.fallback !== 'auto')
            ));
            const finalChain = explicit ? chain : modelRegistry.mergeChain('claude', chain);
            if (finalChain.length) options.modelChain = finalChain;
        }
        if (!options.effort) {
            options.effort = (data && data.effort) || claudeModels.getEffort();
        }
        return options;
    }

    if (provider === 'chatgpt' || provider === 'qwen') {
        // Qwen's preflight checks the model against the attachment type. A text-only
        // fallback would accept the upload and then ignore the file, so media calls
        // use the first model only and skip the chain.
        if (provider === 'qwen' && data &&
            (data.attachments || data.filePath ||
                (Array.isArray(data.files) && data.files.length))) {
            if (data.model) {
                options.model = data.model;
            } else {
                const chain = modelRegistry.getChain('qwen');
                if (chain.length) options.model = chain[0];
            }
            const thinking = modelRegistry.getThinking(provider);
            if (options.thinking === undefined && typeof thinking === 'boolean') {
                options.thinking = thinking;
            }
            return options;
        }

        if (data && data.model) {
            options.model = data.model;
        } else {
            const chain = modelRegistry.getChain(provider);
            if (chain.length) options.modelChain = chain;
        }
        const effort = modelRegistry.getEffort(provider);
        if (provider === 'chatgpt' && !options.thinkingEffort && effort) {
            options.thinkingEffort = effort;
        }
        if (provider === 'qwen' && options.thinking === undefined) {
            const thinking = modelRegistry.getThinking(provider);
            if (typeof thinking === 'boolean') options.thinking = thinking;
        }
    }
    return options;
}

let mainWindow;
let browserManager;
let ipcServer; // For MCP server communication
let cookieBackupInterval; // For clearing on shutdown

// State tracking for response change detection
const responseState = {
    perplexity: { fingerprint: '', blockCount: 0 },
    chatgpt: { fingerprint: '' },
    claude: { fingerprint: '' },
    gemini: { fingerprint: '' },
    qwen: { fingerprint: '' }
};

// Default settings
const defaultSettings = {
    providers: {
        perplexity: { enabled: true, loggedIn: false },
        chatgpt: { enabled: true, loggedIn: false },
        claude: { enabled: false, loggedIn: false },
        gemini: { enabled: true, loggedIn: false },
        qwen: { enabled: false, loggedIn: false }
    },
    // Settings-page selection for the Claude chain. "auto" follows models.json and
    // the Anthropic resolver; "none" disables the fallback. An explicit id wins.
    claudeModels: {
        primary: 'claude-mythos-5-2',
        fallback: 'claude-opus-5-5'
    },
    ipcPort: 19222, // Port for MCP server IPC communication
    theme: 'dark',
    headlessMode: false, // When true, runs in background without visible window.
                         // Window visibility ONLY — it reclaims no memory, because a
                         // hidden BrowserView keeps its renderer process. For memory,
                         // see disableGpu below and the unloadProvider IPC action.
    disableGpu: false,   // Drops the GPU process (~105MB) in exchange for software
                         // rendering. Independent of headlessMode. Also settable per
                         // launch with --no-gpu.
    startMinimized: false // Start minimized to system tray
};

function loadSettings() {
    try {
        if (fs.existsSync(settingsPath)) {
            const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
            // Spread is SHALLOW: `saved.providers` would replace the defaults
            // wholesale, so a provider added in a later version never appears in
            // an existing install and the UI toggle throws on undefined. Merge the
            // providers map key-by-key so new providers arrive with their defaults
            // while the user's existing choices win.
            const merged = { ...defaultSettings, ...saved };
            merged.providers = { ...defaultSettings.providers, ...(saved.providers || {}) };
            return merged;
        }
    } catch (e) {
        console.error('Error loading settings:', e);
    }
    return defaultSettings;
}

// ─── GPU process ─────────────────────────────────
// Worth ~105MB, and INDEPENDENT of whether the window is visible.
//
// An earlier version gated this on --headless, which was wrong twice over. Hiding the
// window and disabling hardware compositing are unrelated decisions, so coupling them
// meant you could not keep a visible window without paying for the GPU process, nor run
// headless without losing compositing. It also made "headless saves no memory" and "run
// headless to save memory" both true at once, which is a confusing thing to tell anyone.
// Electron's own headless mode only sets show:false; the GPU saving is this switch and
// nothing else.
//
// Rendering falls back to software while this is on — fine for an automation host, and
// the thing to turn off first if the UI ever feels sluggish.
//
// Must be set before app ready, so it runs at module level; it sits here rather than with
// the other appendSwitch calls because settingsPath is not defined until further up.
if (process.argv.includes('--no-gpu') || loadSettings().disableGpu === true) {
    app.commandLine.appendSwitch('disable-gpu');
    app.commandLine.appendSwitch('disable-software-rasterizer');
    app.commandLine.appendSwitch('disable-gpu-compositing');
    console.log('[Agent Hub] GPU process disabled — software rendering');
}

function saveSettings(settings) {
    try {
        fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    } catch (e) {
        console.error('Error saving settings:', e);
    }
}

function saveEnabledProviders(settings) {
    try {
        const enabled = Object.entries(settings.providers)
            .filter(([_, config]) => config.enabled)
            .map(([name]) => name);

        // Primary: Save to user data folder (AppData) — this ALWAYS works
        // The MCP server reads from here first
        fs.writeFileSync(enabledProvidersPath, JSON.stringify({ enabled }, null, 2));

        // Secondary: Also try to save to the app's src folder for MCP server fallback
        // This may fail in packaged app if installed in Program Files (needs admin)
        // That's OK — MCP server reads from AppData first anyway
        try {
            const isDev = !app.isPackaged;
            const resourcesPath = process.resourcesPath || path.join(__dirname, '..');
            const mcpConfigPath = isDev
                ? path.join(__dirname, '..', 'src', 'enabled-providers.json')
                : path.join(resourcesPath, 'app.asar.unpacked', 'src', 'enabled-providers.json');

            fs.writeFileSync(mcpConfigPath, JSON.stringify({ enabled }, null, 2));
        } catch (e2) {
            // Not critical — AppData version is the primary source of truth
            console.log('[Settings] Could not write to app directory (normal in installed mode)');
        }
    } catch (e) {
        console.error('Error saving enabled providers:', e);
    }
}

// Cookie backup/restore — survive app restarts
const cookieBackupDir = path.join(userDataPath, 'cookie-backups');

// Cloudflare challenge cookies are bound to the browser session/IP that created them.
// Replaying an old cf_clearance / __cf_bm after a restart makes chatgpt.com reset the
// connection (chrome-error), and __cf_bm was also being counted as an "auth" cookie for
// ChatGPT and Claude — so a logged-out tab looked logged-in and the real session token
// was never restored. Never persist, restore, or import these; let the page mint fresh
// ones. `_dd_s` is a Datadog session cookie with the same replay problem.
const VOLATILE_COOKIE_RE = /^(?:__cf_bm|__cflb|cf_clearance|_cfuvid|__oailb|_dd_s)/i;
const isVolatileCookie = (name) => VOLATILE_COOKIE_RE.test(String(name || ''));

// Domains a provider's own login flow actually uses. Cookie import is destructive (it
// replaces the partition's jar), so a mixed export must not be able to write cookies
// for unrelated sites into the provider's partition - and must not clear them either.
const PROVIDER_COOKIE_DOMAINS = {
    perplexity: ['perplexity.ai'],
    chatgpt: ['openai.com', 'chatgpt.com', 'oaistatic.com', 'oaiusercontent.com'],
    claude: ['claude.ai', 'anthropic.com'],
    gemini: ['google.com', 'googleusercontent.com', 'gstatic.com'],
    qwen: ['qwen.ai', 'aliyun.com', 'aliyuncs.com', 'alibaba.com', 'taobao.com']
};

function providerAllowsCookieDomain(provider, domain) {
    const allowed = PROVIDER_COOKIE_DOMAINS[provider] || [];
    const d = String(domain || '').replace(/^\./, '').toLowerCase();
    if (!d) return false;
    return allowed.some((suffix) =>
        d === suffix || d.slice(-(suffix.length + 1)) === '.' + suffix);
}

function cookieUrl(cookie) {
    const domain = String(cookie.domain || '').replace(/^\./, '');
    return `http${cookie.secure !== false ? 's' : ''}://${domain}${cookie.path || '/'}`;
}

async function clearVolatileCookies(ses) {
    try {
        const existing = await ses.cookies.get({});
        for (const cookie of existing) {
            if (!isVolatileCookie(cookie.name)) continue;
            try {
                const domain = cookie.domain.startsWith('.') ? cookie.domain.substring(1) : cookie.domain;
                const url = `http${cookie.secure ? 's' : ''}://${domain}${cookie.path || '/'}`;
                await ses.cookies.remove(url, cookie.name);
            } catch (e) {
                // Individual failures are harmless; the page can still mint a new one.
            }
        }
    } catch (e) {
        console.error('[Cookie] clearVolatileCookies failed:', e.message);
    }
}

function cookieBackupPath(provider) {
    return path.join(cookieBackupDir, `${provider}.json`);
}

/**
 * Cookie backups hold session credentials. Store them encrypted when the OS keychain is
 * available; fall back to the legacy plaintext shape only when it is not, so an install
 * without a keyring still works. Existing plaintext backups are still readable.
 */
function writeCookieBackup(provider, backup) {
    const backupPath = cookieBackupPath(provider);
    const json = JSON.stringify(backup, null, 2);
    try {
        if (safeStorage && safeStorage.isEncryptionAvailable()) {
            const sealed = safeStorage.encryptString(json).toString('base64');
            fs.writeFileSync(backupPath, JSON.stringify({
                version: 2,
                encrypted: true,
                data: sealed
            }, null, 2));
            return;
        }
    } catch (e) {
        // A keychain that is present but unusable must not lose the backup entirely.
        console.error(`[Cookie Backup] encryption unavailable for ${provider}:`, e.message);
    }
    fs.writeFileSync(backupPath, json);
}

function readCookieBackup(provider) {
    const backupPath = cookieBackupPath(provider);
    if (!fs.existsSync(backupPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    if (parsed && parsed.encrypted && parsed.data) {
        try {
            return JSON.parse(safeStorage.decryptString(Buffer.from(parsed.data, 'base64')));
        } catch (e) {
            // Do not delete the file: the OS key may be recoverable, and a plaintext
            // fallback would be worse. Restoration simply does not happen this run.
            console.error(`[Cookie Restore] could not decrypt ${provider} backup:`, e.message);
            return null;
        }
    }
    return parsed;
}

async function backupCookies(provider, ses) {
    try {
        // Ensure backup directory exists
        if (!fs.existsSync(cookieBackupDir)) {
            fs.mkdirSync(cookieBackupDir, { recursive: true });
        }

        // Get all cookies from the session. Volatile Cloudflare/Datadog cookies are
        // deliberately excluded; see VOLATILE_COOKIE_RE above.
        const allCookies = (await ses.cookies.get({})).filter(c => !isVolatileCookie(c.name));

        // Save them with metadata
        const backup = {
            provider,
            timestamp: Date.now(),
            cookies: allCookies.map(c => ({
                name: c.name,
                value: c.value,
                domain: c.domain,
                path: c.path,
                secure: c.secure,
                httpOnly: c.httpOnly,
                sameSite: c.sameSite || 'no_restriction',
                // Use 1 year expiry for session cookies - prevents premature logout
                expirationDate: c.expirationDate || (Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60)
            }))
        };

        writeCookieBackup(provider, backup);

    } catch (e) {
        console.error(`[Cookie Backup] Error backing up ${provider}:`, e.message);
    }
}

async function restoreCookies(provider, ses) {
    try {
        const backupPath = cookieBackupPath(provider);
        if (!fs.existsSync(backupPath)) {
            return false;
        }

        const backup = readCookieBackup(provider);
        if (!backup) return false;
        // Older backups may still contain volatile cookies; drop them on read too.
        backup.cookies = (backup.cookies || []).filter(c => !isVolatileCookie(c.name));

        // Check if backup is too old (> 90 days)
        const maxAge = 90 * 24 * 60 * 60 * 1000; // 90 days in ms
        if (Date.now() - backup.timestamp > maxAge) {
            console.log(`[Cookie Restore] Backup too old for ${provider}, deleting`);
            fs.unlinkSync(backupPath);
            return false;
        }

        // Check if there are already valid AUTH cookies in the session
        // Don't just count all cookies — Google sets many tracking/consent cookies
        // that don't indicate login status
        const providerAuthDomains = {
            perplexity: { domain: 'perplexity.ai', authCookies: ['__Secure-next-auth.session-token', 'pplx_'] },
            chatgpt: { domain: 'openai.com', authCookies: ['__Secure-next-auth.session-token'] },
            claude: { domain: 'claude.ai', authCookies: ['sessionKey'] },
            gemini: { domain: 'google.com', authCookies: ['SID', 'HSID', 'SSID', '__Secure-1PSID', '__Secure-3PSID'] },
            // Qwen's session cookie is httpOnly and not JS-visible; ssxmod_itna is the
            // Alibaba session marker that actually rides along with an authed session.
            qwen: { domain: 'qwen.ai', authCookies: ['token', 'ssxmod_itna', 'cna', 'x5sec'] }
        };
        const authConfig = providerAuthDomains[provider];
        if (authConfig) {
            const existing = await ses.cookies.get({});
            const domainCookies = existing.filter(c => c.domain.includes(authConfig.domain));
            const hasAuth = authConfig.authCookies.some(name =>
                domainCookies.some(c => c.name.startsWith(name) || c.name === name)
            );
            if (hasAuth) {
                console.log(`[Cookie Restore] ${provider} already has valid auth cookies, skipping restore`);
                return true;
            }
        }

        // Restore cookies with refreshed expiration (1 year)
        // Drop replayed Cloudflare/Datadog cookies only when we are actually about to
        // restore. A working session must keep its live Cloudflare jar: clearing it on
        // every startup/tab show is what forces a fresh challenge. __cf_bm is not in the
        // auth list, so the auth check above no longer needs this to run first.
        await clearVolatileCookies(ses);
        const oneYearFromNow = Math.floor(Date.now() / 1000) + (365 * 24 * 60 * 60);
        let restored = 0;

        for (const cookie of backup.cookies) {
            try {
                if (isVolatileCookie(cookie.name)) continue;
                const domain = cookie.domain.startsWith('.') ? cookie.domain.substring(1) : cookie.domain;
                const url = `http${cookie.secure !== false ? 's' : ''}://${domain}${cookie.path || '/'}`;

                await ses.cookies.set({
                    url,
                    name: cookie.name,
                    value: cookie.value,
                    domain: cookie.domain,
                    path: cookie.path || '/',
                    secure: cookie.secure !== false,
                    httpOnly: cookie.httpOnly === true,
                    sameSite: cookie.sameSite || 'no_restriction',
                    // Refresh expiration on restore — 1 year
                    expirationDate: Math.max(cookie.expirationDate || 0, oneYearFromNow)
                });
                restored++;
            } catch (e) {
                // Skip individual failures silently
            }
        }

        // Flush to disk
        await ses.cookies.flushStore();

        // Refresh backup timestamp so it doesn't expire for active users
        if (restored > 0) {
            backup.timestamp = Date.now();
            writeCookieBackup(provider, backup);
        }

        console.log(`[Cookie Restore] Restored ${restored}/${backup.cookies.length} cookies for ${provider}`);
        return restored > 0;
    } catch (e) {
        console.error(`[Cookie Restore] Error restoring ${provider}:`, e.message);
        return false;
    }
}


function createWindow() {
    const settings = loadSettings();
    const isHeadless = settings.headlessMode || process.argv.includes('--headless');
    const startMinimized = settings.startMinimized || process.argv.includes('--minimized');

    mainWindow = new BrowserWindow({
        width: 1200,
        height: 850,
        minWidth: 900,
        minHeight: 700,
        show: !isHeadless && !startMinimized, // Don't show if headless or minimized
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            preload: path.join(__dirname, 'preload.cjs')
        },
        autoHideMenuBar: true,
        titleBarStyle: 'hidden',
        titleBarOverlay: {
            color: '#0f0f1a',
            symbolColor: '#ffffff',
            height: 38
        },
        backgroundColor: '#0f0f23',
        icon: path.join(__dirname, '../assets/proxima-icon.png')
    });
    mainWindow.setMaxListeners(50); // Electron BrowserView add/remove ops add internal 'closed' listeners

    // Initialize browser manager
    browserManager = new BrowserManager(mainWindow);

    mainWindow.loadFile(path.join(__dirname, 'index-v2.html'));

    // Show window when ready (if not headless)
    mainWindow.once('ready-to-show', async () => {
        if (!isHeadless && !startMinimized) {
            mainWindow.show();
        }
        console.log(`[Agent Hub] Running in ${isHeadless ? 'HEADLESS' : 'VISIBLE'} mode`);
        console.log('[Agent Hub] MCP server can connect on port', settings.ipcPort || 19222);

        // Auto-initialize ALL enabled providers on startup
        const enabledProviders = Object.entries(settings.providers)
            .filter(([_, config]) => config.enabled)
            .map(([name]) => name);

        console.log('[Agent Hub] Auto-loading enabled providers:', enabledProviders);

        // Wait a bit for the UI to be ready
        await sleep(1000);

        // Get the browser area bounds
        const bounds = { x: 0, y: 170, width: 1200, height: 680 };
        const offScreenBounds = { x: -10000, y: 0, width: 1200, height: 680 };

        // Initialize all enabled providers (create views, add to window, navigate)
        for (let i = 0; i < enabledProviders.length; i++) {
            const provider = enabledProviders[i];
            try {
                console.log(`[Agent Hub] Initializing ${provider}...`);

                // Restore backed up cookies before loading
                const providerConfig = browserManager.providers[provider];
                if (providerConfig) {
                    const ses = session.fromPartition(providerConfig.partition, { cache: true });
                    const restored = await restoreCookies(provider, ses);
                    if (restored) {
                        console.log(`[${provider}] Cookies restored from backup`);
                    }
                }

                const view = browserManager.createView(provider);

                if (view) {
                    // Add view to window (REQUIRED for it to render!)
                    mainWindow.addBrowserView(view);

                    // Set bounds (first one visible, others off-screen)
                    if (i === 0) {
                        view.setBounds(bounds);
                    } else {
                        view.setBounds(offScreenBounds);
                    }
                }

                // Setup auto-inject BEFORE the 1.5s wait. A cached page can finish
                // loading inside that window, and the did-finish-load listener attached
                // afterwards never fires. That left the engine uninjected until the
                // first send; the first preflight then reported a false "engine build
                // missing" on a perfectly good build.
                //
                // Use the webContents from the view we just created. The registry lookup
                // could return null while the view was still being attached, which made
                // ChatGPT (the first provider in the loop) the one that missed injection.
                const wc = (view && view.webContents) || browserManager.getWebContents(provider);
                if (wc) {
                    providerAPI.setupAutoInject(provider, wc);
                    const ensure = () => {
                        if (String(wc.getURL() || '').indexOf('chrome-error://') === 0) return;
                        providerAPI.ensureAPI(provider, wc).catch((e) => {
                            console.error(`[ProviderAPI] immediate inject failed for ${provider}:`, e.message);
                        });
                    };
                    const pending = view && view._proximaLoadPending;
                    if (!wc.isLoading() && !pending) ensure();
                    else wc.once('did-finish-load', ensure);
                }

                await sleep(1500); // Give time for page to start loading
            } catch (err) {
                console.error(`[Agent Hub] Error initializing ${provider}:`, err.message);
            }
        }

        // Set the first provider as active
        if (enabledProviders.length > 0) {
            browserManager.activeProvider = enabledProviders[0];
            console.log(`[Agent Hub] ${enabledProviders[0]} set as default (already visible)`);

            // Notify renderer which provider to highlight
            mainWindow.webContents.send('set-active-provider', enabledProviders[0]);
        }

        console.log('[Agent Hub] All providers initialized and ready!');

        // Periodically backup cookies every 10 minutes
        cookieBackupInterval = setInterval(async () => {
            if (!browserManager || browserManager.isDestroyed) return;
            for (const provider of browserManager.getInitializedProviders()) {
                try {
                    const config = browserManager.providers[provider];
                    if (config) {
                        const ses = session.fromPartition(config.partition, { cache: true });
                        const cookies = await ses.cookies.get({});
                        if (cookies.length > 5) {
                            await backupCookies(provider, ses);
                        }
                    }
                } catch (e) { }
            }
        }, 10 * 60 * 1000); // Every 10 minutes
    });

    mainWindow.on('closed', () => {
        if (cookieBackupInterval) {
            clearInterval(cookieBackupInterval);
            cookieBackupInterval = null;
        }
        if (browserManager) {
            browserManager.destroy();
        }
        mainWindow = null;
    });

    // Save enabled providers on startup
    saveEnabledProviders(loadSettings());

    // Start IPC server for MCP communication
    startIPCServer();

    // Start REST API server (only if enabled in settings)
    try {
        const currentSettings = loadSettings();
        initRestAPI({
            handleMCPRequest,
            getEnabledProviders: () => {
                const s = loadSettings();
                return Object.entries(s.providers)
                    .filter(([_, c]) => c.enabled).map(([n]) => n);
            }
        });
        // Only start if enabled (default: false — user must enable it)
        if (currentSettings.restApiEnabled) {
            startRestAPI();
        } else {
            console.log('[REST API] Disabled in settings. Enable via UI toggle.');
        }
    } catch (e) {
        console.error('[REST API] Failed to start:', e.message);
    }
}

// IPC Server for MCP Communication

function startIPCServer() {
    const DEFAULT_IPC_PORT = 19222;

    ipcServer = net.createServer((socket) => {
        const clientAddr = socket.remoteAddress + ':' + socket.remotePort;
        console.log(`[IPC] Client connected: ${clientAddr}`);

        let buffer = '';

        socket.on('data', async (data) => {
            buffer += data.toString();


            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
                if (line.trim()) {
                    try {

                        const request = JSON.parse(line);
                        const response = await handleMCPRequest(request);

                        response.requestId = request.requestId;
                        const responseStr = JSON.stringify(response) + '\n';

                        socket.write(responseStr);
                    } catch (e) {
                        console.error('[IPC] Error:', e.message);
                        const request = (() => { try { return JSON.parse(line); } catch { return {}; } })();
                        socket.write(JSON.stringify({ error: e.message, requestId: request.requestId }) + '\n');
                    }
                }
            }
        });

        socket.on('error', (err) => {
            console.error('[IPC] Socket error:', err);
        });
    });


    // Write down the port we ACTUALLY bound, wherever we end up. Only the primary
    // path used to do this, so after a fallback settings.json confidently named a
    // port nothing was listening on — and every tool that trusted it reported
    // "Proxima is not running" about an app that was running fine.
    function recordIpcPort(port) {
        try {
            const s = loadSettings();
            if (s.ipcPort !== port) { s.ipcPort = port; saveSettings(s); }
        } catch (e) { console.error('[IPC] could not update settings: ' + e.message); }
        // Separate from settings on purpose: settings.ipcPort is a PREFERENCE a user
        // may have typed, this file is a FACT about the running process. Tools that
        // need to reach us prefer the fact.
        try {
            fs.writeFileSync(path.join(userDataPath, 'ipc-port.json'), JSON.stringify({
                port: port, pid: process.pid, startedAt: PROCESS_STARTED_AT
            }, null, 2));
        } catch (e) { console.error('[IPC] could not write ipc-port.json: ' + e.message); }
    }

    ipcServer.listen(DEFAULT_IPC_PORT, '127.0.0.1', () => {
        console.log(`[IPC] Server listening on port ${DEFAULT_IPC_PORT}`);
        recordIpcPort(DEFAULT_IPC_PORT);
    });

    ipcServer.on('error', (err) => {
        console.error('[IPC] Server error:', err);

        if (err.code === 'EADDRINUSE') {
            console.log(`[IPC] Port ${DEFAULT_IPC_PORT} in use, trying ${DEFAULT_IPC_PORT + 1}...`);
            setTimeout(() => {
                ipcServer.close();
                ipcServer.listen(DEFAULT_IPC_PORT + 1, '127.0.0.1', () => {
                    console.log(`[IPC] Server listening on fallback port ${DEFAULT_IPC_PORT + 1}`);
                    // THE line that was missing. Without it nothing outside this
                    // process could discover the fallback.
                    recordIpcPort(DEFAULT_IPC_PORT + 1);
                });
            }, 1000);
        }
    });
}

/**
 * Per-process memory, so "Proxima is using too much RAM" can be answered with
 * numbers. Renderers are listed separately because they are where the weight is:
 * each provider is a vendor SPA, and hiding the window does not reclaim any of it.
 */
function processMemoryReport() {
    let metrics = [];
    try { metrics = app.getAppMetrics(); } catch (e) { return null; }
    const byType = {};
    let total = 0;
    for (const m of metrics) {
        const mb = Math.round(((m.memory && m.memory.workingSetSize) || 0) / 1024);
        const t = m.type || 'unknown';
        byType[t] = (byType[t] || 0) + mb;
        total += mb;
    }
    return {
        totalMB: total,
        byType,
        processes: metrics.length,
        loadedProviders: browserManager ? browserManager.getInitializedProviders() : []
    };
}

async function handleMCPRequest(request) {
    const { action, provider, data } = request;

    try {
        switch (action) {
            case 'ping':
                return { success: true, message: 'pong' };

            case 'getStatus': {
                // Enabled is a settings decision; initialized is only "a renderer exists".
                // The MCP layer rejects a disabled provider even when its tab is still
                // loaded, so preflight needs the same fact to avoid reporting readiness
                // for a provider that every call will refuse.
                const s = loadSettings();
                const enabled = Object.entries(s.providers || {})
                    .filter(([, c]) => c && c.enabled)
                    .map(([n]) => n);
                return {
                    success: true,
                    providers: browserManager.getInitializedProviders(),
                    enabledProviders: enabled,
                    activeProvider: browserManager.activeProvider,
                    startedAt: PROCESS_STARTED_AT,
                    pid: process.pid,
                    fileReferenceEnabled
                };
            }

            // ─── Memory control ──────────────────────────
            // A provider is a full Chromium renderer running that vendor app.
            // Auth lives in the persist: session partition, not in the renderer, so
            // unloading one frees its memory WITHOUT logging out, and the next call
            // to that provider loads it again by itself.
            case 'unloadProvider': {
                const targets = Array.isArray(data && data.providers)
                    ? data.providers
                    : (provider ? [provider] : []);
                if (!targets.length) {
                    return { success: false, error: 'name a provider, or pass data.providers' };
                }
                // unloadProvider is async (it blanks the page before killing the
                // renderer). Without the await this pushed a pending Promise, which is
                // truthy, so every provider was reported unloaded whether it was or not.
                const reports = [];
                for (const p of targets) {
                    reports.push(await browserManager.unloadProvider(p));
                }
                // Chromium reaps the process a moment after the crash, so a memory report
                // taken immediately would understate the saving and read as a failure.
                await sleep(1500);
                return {
                    success: true,
                    unloaded: reports.filter((r) => r.unloaded).map((r) => r.provider),
                    reports,
                    stillLoaded: browserManager.getInitializedProviders(),
                    memory: processMemoryReport()
                };
            }

            case 'purgeProvider': {
                const targets = Array.isArray(data && data.providers)
                    ? data.providers
                    : (provider ? [provider] : browserManager.getInitializedProviders());
                const results = [];
                for (const p of targets) {
                    const r = await browserManager.purgeProvider(p).catch(() => null);
                    if (r) results.push(r);
                }
                return { success: true, purged: results, memory: processMemoryReport() };
            }

            case 'memory':
                return { success: true, memory: processMemoryReport() };

            case 'initProvider': {
                // createView only builds and navigates the view; it does not attach it.
                // Attach here so a provider loaded through MCP is a real renderer, not a
                // detached one that the next send finds and returns without fixing.
                const view = browserManager.createView(provider);
                if (!view) {
                    return { success: false, provider, error: 'provider view could not be created' };
                }
                browserManager.attachView(view);
                return { success: true, provider };
            }

            case 'isLoggedIn':
                const loggedIn = await browserManager.isLoggedIn(provider);
                return { success: true, provider, loggedIn };

            // Import cookies into a provider partition from the automation layer. The
            // renderer already has the one implementation; calling it keeps the domain
            // filtering, backup, flush and reload in one place. Needed when a stored
            // session has expired but a valid export is available.
            case 'setCookies': {
                if (!data || !Array.isArray(data.cookies)) {
                    return { success: false, error: 'setCookies requires data.cookies[]' };
                }
                if (!mainWindow || mainWindow.webContents.isDestroyed()) {
                    return { success: false, error: 'main window is not available' };
                }
                const payload = JSON.stringify(data.cookies);
                const res = await mainWindow.webContents.executeJavaScript(
                    'window.agentHub.setCookies(' + JSON.stringify(provider) + ', ' +
                    JSON.stringify(payload) + ')'
                );
                return { success: !!(res && res.success), provider, result: res };
            }

            case 'sendMessage':
                // Extract options — Perplexity uses modelPreference, ChatGPT uses model,
                // Claude uses model + effort, and modelChain when no explicit model was
                // given (the models.json fallback chain).
                // This is an ALLOWLIST — anything not named here is silently dropped
                // before it reaches the engine. Add new per-provider options here or
                // they will appear to be ignored with no error anywhere.
                // qwen: autoSearch -> feature_config.auto_search, thinking -> thinking_enabled,
                //       files -> messages[0].files (OSS descriptors, see uploadAttachmentsToQwen)
                const sendOptions = { modelPreference: data.modelPreference, model: data.model, thinkingEffort: data.thinkingEffort, thinkingMode: data.thinkingMode, autoSearch: data.autoSearch, thinking: data.thinking, chatType: data.chatType, researchMode: data.researchMode, files: data.files, conversationId: data.conversationId, newChat: data.newChat, session: data.session, effort: data.effort, renderingMode: data.renderingMode };
                applyProviderModelOptions(provider, sendOptions, data);
                console.error('[MCP] sendMessage options:', JSON.stringify(sendOptions));

                // Stamp every outgoing prompt with the wall-clock time, for every
                // provider. These models have no clock and no idea how long they have
                // been idle, which matters most in an unattended loop: a supervisor
                // resuming a thread after six hours otherwise reasons as though the
                // previous turn just happened.
                //
                // Applied HERE rather than in the MCP layer on purpose. Every route into
                // Proxima funnels through this action — the MCP tools, the review CLI,
                // the repair loop, the REST gateway and the orchestrator — so one place
                // covers all of them with no chance of a double stamp. It is also after
                // the response cache has already keyed on the caller's original text,
                // so a per-second-unique suffix cannot silently disable caching.
                if (data.timestamp !== false && typeof data.message === 'string') {
                    data.message += '\n\nCurrent time: ' + new Date().toISOString();
                }

                // Claude attachments: upload first, then reference the results in the
                // completion body. Uploading is a separate request that must complete
                // before the send, so a failure here must NOT fall through to a
                // text-only turn pretending the file was included.
                if (provider === 'claude') {
                    // Mark every message Proxima sends to claude.ai, so a human reading
                    // the thread later can tell orchestrated turns from ones they typed
                    // themselves. Applied HERE rather than in the engine on purpose: the
                    // engine is shared, and this must never leak into the other four
                    // providers. A newline follows the tag, which is what shift+enter
                    // produces in the real composer. Opt out with tag:false.
                    if (data.tag !== false && typeof data.message === 'string' &&
                        data.message.indexOf('[PROXIMA]') !== 0) {
                        data.message = '[PROXIMA]\n' + data.message;
                    }
                    const wantedCl = qwenAttachmentPaths(data);
                    if (wantedCl.length) {
                        if (!fileReferenceEnabled) {
                            return { success: false, error: 'File reference is disabled. Enable it in Agent Hub settings.' };
                        }
                        const up = await uploadAttachmentsToClaude(wantedCl, data.message);
                        if (up) {
                            // These two are the completion-body slots, not file paths.
                            // Which upload goes in which is the server's file_kind call.
                            sendOptions.files = up.files;
                            sendOptions.attachments = up.attachments;
                            _claudeUploadSummary = up.summary;
                        }
                    }
                }

                // Qwen: real attachments, uploaded to OSS and named in the request body.
                // Deliberately NOT routed through uploadFileToProvider — see the comment
                // on uploadAttachmentsToQwen.
                // ChatGPT keeps _conversationId in the engine across calls, so without this
                // a review fired by a git push lands as extra turns inside whatever thread
                // the engine last used. That is not hypothetical: a batch audit was found
                // as the second user turn of a conversation titled "Reply PONG", which is
                // why the reviews looked like they had never reached chatgpt.com at all.
                // Upload before the send. A failed upload must fail the CALL rather than
                // fall through to a text-only turn that silently pretends the file went.
                // qwenAttachmentPaths is the shared reader for data.attachments/filePath
                // despite its name — claude uses it too.
                if (provider === 'chatgpt') {
                    const wantedCg = qwenAttachmentPaths(data);
                    if (wantedCg.length) {
                        if (!fileReferenceEnabled) {
                            return { success: false, error: 'File reference is disabled. Enable it in Agent Hub settings.' };
                        }
                        // Uploads request library storage (store_in_library: true), so a
                        // later 404 on the pinned conversation would leave the file behind
                        // after the call already failed. Validate the thread first; this
                        // is the same lookup send() performs, without pinning the engine.
                        if (data.conversationId) {
                            await browserManager.executeScript('chatgpt',
                                '(async function(){' +
                                '  if (!window.__proximaChatGPT || !window.__proximaChatGPT.conversationInfo) {' +
                                '    throw new Error("ChatGPT engine is not injected");' +
                                '  }' +
                                '  return JSON.stringify(await window.__proximaChatGPT.conversationInfo(' +
                                JSON.stringify(data.conversationId) + '));' +
                                '})()');
                        }
                        sendOptions.attachments = await uploadAttachmentsToChatGPT(wantedCg);
                    }
                }

                if (provider === 'chatgpt' && data.newChat) {
                    await browserManager.executeScript('chatgpt',
                        'window.__proximaChatGPT ? (window.__proximaChatGPT.newConversation(), true) : false');
                    console.log('[ChatGPT] newChat requested — conversation state cleared');
                }

                if (provider === 'qwen') {
                    // Qwen persists its conversation in the page's localStorage for 2h, so
                    // consecutive calls chain onto the same chat and keep context. That is
                    // usually what you want; newChat forces a clean one for callers that need
                    // an independent answer (a QA verdict must not inherit a previous run).
                    if (data.newChat) {
                        await browserManager.executeScript('qwen',
                            `window.__proximaQwen ? window.__proximaQwen.newConversation(${JSON.stringify(data.session || null)}) : null`);
                        console.log('[Qwen] newChat requested — conversation state cleared');
                    }
                    const wanted = qwenAttachmentPaths(data);
                    if (wanted.length && !fileReferenceEnabled) {
                        return { success: false, error: 'File reference is disabled. Enable it in Agent Hub settings.' };
                    }
                    // Drain anything staged by an earlier `uploadFile` call.
                    const staged = _qwenPendingAttachments.splice(0, _qwenPendingAttachments.length);
                    let uploaded = [];
                    if (wanted.length) uploaded = await uploadAttachmentsToQwen(wanted, sendOptions.model);
                    const attached = staged.concat(uploaded);
                    // An explicit attachment that failed to upload must not turn into a
                    // silent text-only turn: uploadAttachmentsToQwen throws and we let it.
                    if (attached.length) sendOptions.files = (sendOptions.files || []).concat(attached);
                    // forceDOM is still honoured so it keeps raising the explicit
                    // "Qwen has no DOM fallback" error instead of being ignored here.
                    const result = await sendMessageToProvider(provider, data.message, data.forceDOM || false, sendOptions);
                    // See readQwenMeta: the reply carries the proof that it reasoned, so
                    // callers that require thinking can verify rather than hope. Reading
                    // meta must never fail the send — the answer is already in hand.
                    const qMeta = await readQwenMeta(sendOptions.session);
                    // Pull generated assets to disk while their signature is still
                    // valid. No-op on an ordinary text turn.
                    const qMedia = await saveQwenMedia(
                        qMeta && qMeta.media,
                        await browserManager.executeScript('qwen',
                            'window.__proximaQwen.getConversation(' +
                            JSON.stringify(sendOptions.session || null) + ')').catch(() => null)
                    ).catch((e) => {
                        console.error('[QwenMedia] save failed: ' + e.message);
                        return [];
                    });
                    return {
                        success: true, provider, result,
                        media: qMedia,
                        meta: qMeta,
                        thinkingRequested: !!sendOptions.thinking,
                        thinkingUsed: qwenDidThink(qMeta),
                        attachments: attached.map((d) => ({ name: d.name, id: d.id, type: d.showType, size: d.size }))
                    };
                }

                // Check if file should be uploaded
                if (data.filePath && fileReferenceEnabled) {
                    try {

                        const uploadResult = await uploadFileToProvider(provider, data.filePath);
                        await sleep(1000); // Wait for file to attach
                        const result = await sendMessageToProvider(provider, data.message, data.forceDOM || false, sendOptions);
                        return { success: true, provider, result, fileUploaded: uploadResult };
                    } catch (fileErr) {
                        console.error('[MCP] File upload failed:', fileErr.message);
                        // Still send message even if file upload fails
                        const result = await sendMessageToProvider(provider, data.message, data.forceDOM || false, sendOptions);
                        return { success: true, provider, result, fileError: fileErr.message };
                    }
                } else {
                    // Fingerprint the sandbox BEFORE sending, so afterwards we can tell which
                    // files this turn touched rather than which files exist. Skipped for a new
                    // chat (nothing to compare against) and for non-claude providers.
                    let claudePre = null;
                    if (provider === 'claude' && !data.newChat) {
                        const preCid = data.conversationId ||
                            await browserManager.executeScript('claude',
                                'window.__proximaClaude && window.__proximaClaude.getConversation ? window.__proximaClaude.getConversation() : null')
                                .catch(() => null);
                        if (preCid) {
                            // Raw entries, not a fingerprint: the predicted-size logic needs the
                            // baseline BYTE COUNT of each file, not just whether it moved.
                            //
                            // Retries on EMPTY (which is all listArtifacts' attempts argument
                            // does), because a baseline that is merely late is indistinguishable
                            // from one that is genuinely empty — and getting that wrong costs the
                            // size prediction its starting point, which drops the whole
                            // reconciliation onto the weak path. A file created by the PREVIOUS
                            // turn and served straight from the stream is exactly this case:
                            // nothing ever made the listing catch up. Costs nothing on a
                            // conversation that already has outputs.
                            claudePre = await claudeListOutputs(preCid, 3);
                            if (!claudePre.length) {
                                console.log('[Artifacts] baseline for ' + preCid + ' is empty — ' +
                                    'either a conversation with no outputs yet, or a listing still ' +
                                    'catching up. Size prediction has no previous size to work from.');
                            }
                        }
                    }
                    const result = await sendMessageToProvider(provider, data.message, data.forceDOM || false, sendOptions);
                    // Claude threads are addressable by uuid, and the caller cannot resume
                    // one it was never told about — so hand it back every time.
                    if (provider === 'claude') {
                        const meta = await browserManager.executeScript('claude',
                            'window.__proximaClaude && window.__proximaClaude.lastMeta ? JSON.stringify(window.__proximaClaude.lastMeta()) : null')
                            .catch(() => null);
                        let parsedMeta = null;
                        try { parsedMeta = meta ? JSON.parse(meta) : null; } catch (e) { parsedMeta = null; }
                        if (parsedMeta && parsedMeta.model) {
                            modelRegistry.rememberWorking('claude', parsedMeta.model);
                        }
                        const conversationId = (parsedMeta && parsedMeta.conversationId) ||
                            await browserManager.executeScript('claude',
                                'window.__proximaClaude && window.__proximaClaude.getConversation ? window.__proximaClaude.getConversation() : null')
                                .catch(() => null);
                        // The stream only ever reports create_file. Ask the sandbox what
                        // actually changed, and pull just those files. See
                        // reconcileClaudeArtifacts for why this is a diff and not a bulk pull.
                        const streamArtifacts = (parsedMeta && parsedMeta.artifacts) || [];
                        const toolCalls = (parsedMeta && parsedMeta.toolCalls) || [];
                        const recovered = await reconcileClaudeArtifacts(
                            conversationId, claudePre, streamArtifacts, toolCalls);
                        const artifacts = saveClaudeArtifacts(
                            streamArtifacts.concat(recovered), conversationId);
                        const attachedNow = _claudeUploadSummary;
                        _claudeUploadSummary = null;
                        return {
                            success: true, provider, result, conversationId, artifacts,
                            toolCalls: toolCalls.map((t) => t.name),
                            artifactsRecovered: recovered.length,
                            attachments: attachedNow,
                            model: parsedMeta && parsedMeta.model,
                            stopReason: parsedMeta && parsedMeta.stopReason
                        };
                    }
                    // ChatGPT returns a generated image as a pointer on a tool-role
                    // message, and the signed URL it resolves to dies in under three
                    // minutes — so it is fetched here, immediately, never stored.
                    if (provider === 'chatgpt') {
                        // The engine id is authoritative only when this turn actually went
                        // through the API. A DOM send typed into the visible thread, which
                        // may not be the engine's _conversationId; reporting that stale id
                        // would make the supervisor resume the wrong thread next turn.
                        // For DOM, read the id from the URL the send actually used.
                        const viaAPI = !!(result && result.viaAPI);
                        const cgConv = viaAPI
                            ? await browserManager.executeScript('chatgpt',
                                'window.__proximaChatGPT && window.__proximaChatGPT.conversationId ? ' +
                                'window.__proximaChatGPT.conversationId() : null').catch(() => null)
                            : await browserManager.executeScript('chatgpt',
                                '(function(){var p=String(location.pathname||"");' +
                                'var i=p.indexOf("/c/");return i>=0?p.slice(i+3).split("/")[0]:null;})()')
                                .catch(() => null);
                        const images = await saveChatGPTImages(cgConv).catch((e) => {
                            console.error('[ChatGPTMedia] save failed: ' + e.message);
                            return [];
                        });
                        // The conversation id is what makes a ChatGPT thread resumable.
                        // Hand it back every time for the same reason Claude does: a
                        // caller that is never told the id can never return to the
                        // thread, and a tab reload loses it forever.
                        if (images.length) {
                            return {
                                success: true, provider, result, media: images,
                                conversationId: cgConv || undefined
                            };
                        }
                        return { success: true, provider, result, conversationId: cgConv || undefined };
                    }
                    return { success: true, provider, result };
                }

            case 'uploadFile':
                // Upload file only (without sending message)
                if (!fileReferenceEnabled) {
                    return { success: false, error: 'File reference is disabled. Enable it in Agent Hub settings.' };
                }
                try {
                    if (provider === 'qwen') {
                        // Nothing to park in a composer, so the descriptors are staged
                        // here and drained by the next sendMessage to qwen.
                        const descs = await uploadAttachmentsToQwen(qwenAttachmentPaths(data), data.model);
                        _qwenPendingAttachments.push(...descs);
                        return {
                            success: true, provider,
                            fileAttached: descs.length > 0,
                            method: 'oss-sts',
                            pending: _qwenPendingAttachments.length,
                            files: descs.map((d) => ({ name: d.name, id: d.id, type: d.showType, size: d.size }))
                        };
                    }
                    const uploadResult = await uploadFileToProvider(provider, data.filePath);

                    return { success: true, provider, ...uploadResult };
                } catch (uploadErr) {
                    return { success: false, error: uploadErr.message };
                }

            case 'sendMessageWithFile':
                // Explicitly send message with file
                if (!fileReferenceEnabled) {
                    return { success: false, error: 'File reference is disabled. Enable it in Agent Hub settings.' };
                }
                try {
                    if (provider === 'qwen') {
                        // No composer to wait on and no attachment chip to poll for:
                        // the OSS PUT either completed or threw, so the retry/verify
                        // loop the DOM path needs below has nothing to do here.
                        const staged = _qwenPendingAttachments.splice(0, _qwenPendingAttachments.length);
                        const uploaded = await uploadAttachmentsToQwen(qwenAttachmentPaths(data),
                            msgOptions.model || data.model);
                        const attached = staged.concat(uploaded);
                        // Second allowlist, same trap as the one in sendMessage: an option
                        // missing here is dropped with no error. session in particular —
                        // without it this route silently sends into the shared 'default'
                        // conversation, whatever the caller asked for.
                        const qOptions = {
                            chatType: data.chatType,
                            thinking: msgOptions.thinking !== undefined ? msgOptions.thinking : data.thinking,
                            model: msgOptions.model || data.model,
                            session: data.session, conversationId: data.conversationId,
                            autoSearch: data.autoSearch, researchMode: data.researchMode
                        };
                        if (attached.length) qOptions.files = attached;
                        const qResult = await sendMessageToProvider(provider, data.message, false, qOptions);
                        const qMeta = await readQwenMeta(qOptions.session);
                        return {
                            success: true, provider,
                            // Same evidence sendMessage returns. Omitted here at first, which
                            // meant a caller on this route could not tell a reasoned answer
                            // from an unreasoned one — the exact gap the phase tally exists to
                            // close. Found in code review of e7743ae4.
                            meta: qMeta,
                            thinkingRequested: !!qOptions.thinking,
                            thinkingUsed: qwenDidThink(qMeta),
                            fileUploaded: attached.map((d) => ({ name: d.name, id: d.id, type: d.showType, size: d.size })),
                            response: (qResult && qResult.response) || ''
                        };
                    }
                    let fileResult = null;
                    if (data.filePath && fileReferenceEnabled) {

                        fileResult = await uploadFileToProvider(provider, data.filePath);



                        // Wait longer and verify file is attached

                        await sleep(3000);

                        // Retry check for file attachment (up to 3 times)
                        let retries = 0;
                        while (!fileResult.fileAttached && retries < 3) {

                            await sleep(2000);

                            // Re-check for attachment indicators
                            const attached = await checkFileAttachment(provider);
                            if (attached) {
                                fileResult.fileAttached = true;

                                break;
                            }
                            retries++;
                        }

                        if (!fileResult.fileAttached) {

                        }

                        // Wait for send button to be ready (file upload complete)

                        await waitForSendButtonReady(provider);
                    }


                    const msgOptions = applyProviderModelOptions(provider, {}, data);
                    const msgResult = await sendMessageToProvider(provider, data.message, false, msgOptions);
                    // Use engine response if available, only DOM-poll when engine didn't return content
                    let finalResponse = '';
                    if (msgResult && msgResult.response && msgResult.response.length > 0) {
                        finalResponse = msgResult.response;
                    } else {
                        const responseData = await getResponseWithTypingStatus(provider);
                        finalResponse = responseData.response;
                    }
                    return {
                        success: true,
                        provider,
                        fileUploaded: fileResult,
                        messageSent: msgResult,
                        response: finalResponse
                    };
                } catch (err) {
                    return { success: false, error: err.message };
                }

            case 'claudeArtifacts': {
                // Cold retrieval: list the conversation's sandbox files, pull each one
                // and save it locally. Works for conversations this process never
                // streamed, including ones whose transcript only ever held the
                // 'not supported on your current device' placeholder.
                if (provider !== 'claude') {
                    return { success: false, error: 'claudeArtifacts is claude-only' };
                }
                const cid = data.conversationId ||
                    await browserManager.executeScript('claude',
                        'window.__proximaClaude ? window.__proximaClaude.getConversation() : null').catch(() => null);
                if (!cid) return { success: false, error: 'no conversation id' };
                const listed = await browserManager.executeScript('claude',
                    `window.__proximaClaude.listArtifacts(${JSON.stringify(cid)}, 3).then(function(x){return JSON.stringify(x);})`);
                let files = [];
                try { files = JSON.parse(listed) || []; } catch (e) { files = []; }
                // Generated outputs ONLY by default. The same listing also carries
                // everything the user ever uploaded to the conversation — one real
                // thread here has ~180 uploads against 49 outputs — and silently
                // downloading those would be both useless and destructive.
                const wantUploads = data.includeUploads === true;
                const all = files;
                files = files.filter((f) => f.kind === 'output' || (wantUploads && f.kind === 'upload'));
                // A hard cap, because this fans out into one download per file.
                const MAX_PULL = typeof data.limit === 'number' ? data.limit : 25;
                const truncated = files.length > MAX_PULL;
                if (truncated) files = files.slice(0, MAX_PULL);
                const fetched = [];
                for (const f of files) {
                    const text = await browserManager.executeScript('claude',
                        `window.__proximaClaude.downloadArtifact(${JSON.stringify(f.path)}, ${JSON.stringify(cid)})`)
                        .catch(() => null);
                    if (typeof text === 'string') {
                        fetched.push({ path: f.path, fileText: text, description: f.contentType });
                    }
                }
                const saved = saveClaudeArtifacts(fetched, cid);
                return {
                    success: true, provider, conversationId: cid, artifacts: saved,
                    counts: {
                        outputs: all.filter((f) => f.kind === 'output').length,
                        uploads: all.filter((f) => f.kind === 'upload').length,
                        other: all.filter((f) => f.kind === 'other').length
                    },
                    truncated: truncated, limit: MAX_PULL, includedUploads: wantUploads
                };
            }

            case 'getResponse':
                const response = await getProviderResponse(provider, data.selector);
                return { success: true, provider, response };

            case 'getTypingStatus':
                // Check if AI is currently typing/generating
                const typingStatus = await isAITyping(provider);
                return { success: true, provider, ...typingStatus };

            case 'getResponseWithTyping':
                // Smart response capture - waits for typing to start and stop
                const smartResponse = await getResponseWithTypingStatus(provider);
                return {
                    success: true,
                    provider,
                    typingStarted: smartResponse.typingStarted,
                    typingStopped: smartResponse.typingStopped,
                    response: smartResponse.response
                };

            case 'waitForSendButton':
                // Wait for send button to be visible and enabled
                const buttonReady = await waitForSendButtonReady(provider);
                return { success: true, provider, ready: buttonReady };

            case 'executeScript':
                const scriptResult = await browserManager.executeScript(provider, data.script);
                return { success: true, provider, result: scriptResult };

            case 'navigate':
                await browserManager.navigate(provider, data.url);
                return { success: true, provider };

            case 'newConversation':
                await startNewConversation(provider);
                return { success: true, provider };

            case 'debugDOM':
                // Debug: Inspect DOM structure to find correct selectors
                const debugInfo = await browserManager.executeScript(provider, `
                    (function() {
                        const info = {
                            url: window.location.href,
                            host: window.location.host,
                            articles: document.querySelectorAll('article').length,
                            proseElements: document.querySelectorAll('.prose').length,
                            markdownElements: document.querySelectorAll('.markdown').length,
                            divs: document.querySelectorAll('div').length
                        };
                        
                        // Get sample of article contents
                        const articles = document.querySelectorAll('article');
                        info.articleSamples = [];
                        for (let i = 0; i < Math.min(3, articles.length); i++) {
                            const art = articles[i];
                            info.articleSamples.push({
                                classes: art.className,
                                dataAttrs: art.dataset,
                                hasProseChild: !!art.querySelector('.prose'),
                                hasMarkdownChild: !!art.querySelector('.markdown'),
                                textPreview: art.innerText.substring(0, 100)
                            });
                        }
                        
                        // Get sample of prose elements
                        const proseEls = document.querySelectorAll('.prose');
                        info.proseSamples = [];
                        for (let i = 0; i < Math.min(3, proseEls.length); i++) {
                            info.proseSamples.push({
                                tag: proseEls[i].tagName,
                                classes: proseEls[i].className,
                                textPreview: proseEls[i].innerText.substring(0, 150)
                            });
                        }
                        
                        return info;
                    })()
                `);

                return { success: true, provider, debugInfo };

            // Window visibility controls (for headless mode)
            case 'showWindow':
                if (mainWindow) {
                    mainWindow.show();
                    mainWindow.focus();
                }
                return { success: true, visible: true };

            case 'hideWindow':
                if (mainWindow) {
                    mainWindow.hide();
                }
                return { success: true, visible: false };

            case 'toggleWindow':
                if (mainWindow) {
                    if (mainWindow.isVisible()) {
                        mainWindow.hide();
                    } else {
                        mainWindow.show();
                        mainWindow.focus();
                    }
                }
                return { success: true, visible: mainWindow?.isVisible() };

            case 'isWindowVisible':
                return { success: true, visible: mainWindow?.isVisible() || false };

            case 'getSettings':
                return { success: true, settings: loadSettings() };

            case 'setHeadlessMode':
                const settings = loadSettings();
                settings.headlessMode = data.enabled;
                saveSettings(settings);
                if (data.enabled && mainWindow) {
                    mainWindow.hide();
                } else if (!data.enabled && mainWindow) {
                    mainWindow.show();
                }
                return { success: true, headlessMode: data.enabled };

            default:
                return { success: false, error: `Unknown action: ${action}` };
        }
    } catch (error) {
        return { success: false, error: error.message };
    }
}

// Provider-Specific Interaction Functions

async function sendMessageToProvider(provider, message, forceDOM = false, options = {}) {
    // Loads the provider if it was unloaded to reclaim memory. Auth survives in the
    // persist: partition, so this costs a page load and nothing else.
    const webContents = await browserManager.ensureProvider(provider);
    if (!webContents) {
        throw new Error(`Provider ${provider} could not be loaded`);
    }

    // API-first approach — direct fetch + SSE, skip when forceDOM=true
    if (!forceDOM) {
        try {
            // Claude's engine owns its chain. ChatGPT and Qwen accept one model per
            // call, so their chain is walked here, before the DOM fallback. A model
            // error advances the chain; a session/network error keeps the old DOM path.
            const chain = (provider === 'chatgpt' || provider === 'qwen') &&
                Array.isArray(options.modelChain) && options.modelChain.length
                ? options.modelChain
                : null;
            const attempts = chain || [null];
            let apiResponse = null;

            for (let i = 0; i < attempts.length; i++) {
                const model = attempts[i];
                const attemptOptions = chain
                    ? Object.assign({}, options, { model: model, modelChain: null })
                    : options;
                console.log(`[${provider}] Trying API-first approach...options: ${JSON.stringify(attemptOptions)}`);
                apiResponse = await providerAPI.sendViaAPI(provider, webContents, message, attemptOptions);

                // A terminal engine failure means the fallback would change the model or
                // the thread. Stop here and surface the reason instead of typing into the
                // page. See provider-api.cjs / the ChatGPT prepare path.
                const attemptError = providerAPI.lastError(provider) || '';
                if (!apiResponse && attemptError && providerAPI.isTerminalError(provider)) {
                    throw new Error(attemptError.replace(/^TERMINAL:\s*/, ''));
                }

                if (apiResponse && apiResponse.length > 0) {
                    console.log(`[${provider}] ✔ API response captured (${apiResponse.length} chars)`);
                    if (chain) modelRegistry.rememberWorking(provider, model);
                    _apiResponseCache[provider] = apiResponse;
                    return chain
                        ? { response: apiResponse, model: model, viaAPI: true }
                        : { response: apiResponse, viaAPI: true };
                }

                const lastError = providerAPI.lastError(provider) || '';
                if (modelRegistry.isModelUnavailableError(lastError)) {
                    if (chain && i < attempts.length - 1) {
                        console.log(`[${provider}] model ${model} unavailable — trying ${attempts[i + 1]}`);
                        continue;
                    }
                    throw new Error(lastError || ('No configured ' + provider + ' model is available'));
                }

                // Not a model problem: preserve the existing empty/pending handling.
                break;
            }

            // ChatGPT sometimes starts generation but returns an early empty API body.
            // In this case, be patient and let getResponseWithTyping capture the response
            // instead of re-sending via DOM (which can duplicate prompts).
            if (provider === 'chatgpt' && apiResponse === '') {
                if (options.conversationId || options.newChat) {
                    // The DOM capture path reads whichever thread the tab currently shows.
                    // setConversation() only loads the pinned thread through the API; it
                    // does not navigate the view, so the DOM content can be another
                    // conversation entirely. A missing answer is better than the wrong one.
                    throw new Error(
                        'ChatGPT returned an early empty body for a pinned conversation (' +
                        (options.conversationId || 'new_chat') + '). Refusing to capture DOM ' +
                        'content, which may belong to a different thread. The generation may ' +
                        'still be running - re-check the conversation before resending.'
                    );
                }
                console.log(`[${provider}] API returned empty early - waiting via response capture (no DOM re-send)`);
                delete _apiResponseCache[provider];
                return { response: '', apiPending: true, viaAPI: true };
            }
            console.log(`[${provider}] API returned empty — falling back to DOM`);
            delete _apiResponseCache[provider];
        } catch (apiErr) {
            // A model-unavailable error is terminal: typing into the page would use
            // whatever model the UI happens to have selected, not the requested one.
            if (modelRegistry.isModelUnavailableError(apiErr.message)) throw apiErr;
            console.log(`[${provider}] API failed: ${apiErr.message} — falling back to DOM`);
            delete _apiResponseCache[provider];
        }
    } else {
        console.log(`[${provider}] forceDOM=true — skipping API, typing into open conversation`);
    }

    // DOM fallback: types into currently open conversation

    // ...which is precisely why it is refused when the caller named a thread. Typing
    // cannot target a conversation: it goes to whichever one the tab happens to be
    // showing. Observed before this guard existed: a send pinned to a dead uuid fell
    // through to DOM and was answered in an unrelated conversation, and the caller was
    // told it succeeded. A wrong-thread success is worse than any failure.
    if ((provider === 'claude' || provider === 'chatgpt') &&
        (options.conversationId || options.newChat)) {
        const why = providerAPI.lastError(provider);
        throw new Error(
            (provider === 'claude' ? 'Claude' : 'ChatGPT') +
            ': the API send failed while a specific conversation was pinned (' +
            (options.conversationId || 'new_chat') + '). Refusing to fall back to DOM ' +
            'typing, which would deliver this message to whichever conversation the tab ' +
            'currently has open.' + (why ? ' Engine error: ' + why : ''));
    }

    switch (provider) {
        case 'perplexity':
            return await sendToPerplexity(webContents, message, options);
        case 'chatgpt': {
            const domResult = await sendToChatGPT(webContents, message);
            // Record which path produced this turn. The handler must not report the
            // engine's previous API conversation id after a DOM send typed into
            // whichever thread the tab was showing.
            return Object.assign({}, domResult || {}, { viaAPI: false });
        }
        case 'claude':
            return await sendToClaude(webContents, message);
        case 'gemini':
            return await sendToGemini(webContents, message);
        case 'qwen':
            // API-only by design: there is no DOM fallback for Qwen. Reaching here
            // means the engine failed, and typing into the page would not help —
            // the failure is almost always a flagged session (Aliyun WAF) or a
            // logged-out cookie jar, neither of which the DOM path can fix.
            throw new Error(
                'Qwen: API request failed and Qwen has no DOM fallback. ' +
                'Open the Qwen tab and check you are logged in / solve any "Access Verification" slider.'
            );
        default:
            throw new Error(`Unknown provider: ${provider}`);
    }
}

async function sendToPerplexity(webContents, message, options = {}) {
    console.log('[Perplexity] Sending message...');

    // Only navigate to home if NOT on Perplexity at all - STAY in same conversation
    const currentUrl = await webContents.executeJavaScript('window.location.href');
    if (!currentUrl.includes('perplexity.ai')) {
        await webContents.loadURL('https://www.perplexity.ai/');
        await sleep(2000);
    }

    // Handle Deep Research toggle if requested
    console.log('[Perplexity] Options:', JSON.stringify(options));
    // Handle Deep Research toggle
    if (options.deepSearch === true) {
        console.log('[Perplexity] Deep search requested, toggling Deep Research ON...');
        try {
            const toggleResult = await webContents.executeJavaScript(`
                (async () => {
                  // Visual indicator for debugging
                  const originalBg = document.body.style.backgroundColor;
                  document.body.style.backgroundColor = '#1a1a2e'; // Dark blue flash
                  setTimeout(() => { document.body.style.backgroundColor = originalBg; }, 500);

                  console.log("🔍 Checking if Deep Research is already enabled...");

                  // 1. Pre-check: Look for the active "Deep research" chip in the UI
                  const activeChips = Array.from(document.querySelectorAll('.chip-label, [role="button"], .inline-flex'));
                  const isAlreadyEnabled = activeChips.some(el => 
                    el.textContent.trim().toLowerCase() === 'deep research'
                  );

                  if (isAlreadyEnabled) {
                    console.log("✨ Deep Research is already enabled. Skipping...");
                    return { success: true, alreadyActive: true, method: "chip" };
                  }

                  // 2. Find the trigger button
                  const triggerBtn = document.querySelector('button[aria-label="Add files or tools"]') || 
                                    document.querySelector('button:has(svg[data-icon="plus"])');
                  if (!triggerBtn) {
                    console.error("❌ Trigger button not found.");
                    return { success: false, error: "Trigger button not found" };
                  }

                  // 3. Open the menu using PointerEvents
                  console.log("⚙️ Opening menu...");
                  triggerBtn.focus();
                  triggerBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse', buttons: 1 }));
                  triggerBtn.click();

                  // 4. Wait for the menu to appear
                  await new Promise(r => setTimeout(r, 800));

                  // 5. Find the menu item
                  const items = Array.from(document.querySelectorAll('[role="menuitemradio"]'));
                  const target = items.find(el => el.textContent.includes('Deep research'));

                  if (!target) {
                    console.error("❌ 'Deep research' menu item not found.");
                    document.body.click();
                    return { success: false, error: "Deep research item not found" };
                  }

                  // 6. Double check aria-checked just in case UI chip wasn't found
                  if (target.getAttribute('aria-checked') === 'true') {
                    console.log("✅ Deep Research is already ON. Closing menu...");
                    document.body.click(); 
                    return { success: true, alreadyActive: true, method: "aria-checked" };
                  }

                  // 7. Activate
                  console.log("🚀 Activating Deep Research...");
                  target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse', buttons: 1 }));
                  target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerType: 'mouse' }));
                  target.click();

                  console.log("✅ Deep Research enabled!");
                  return { success: true, toggled: true };
                })();
            `);
            console.log('[Perplexity] Deep Search Toggle ON Result:', JSON.stringify(toggleResult));
            await sleep(1500); 
        } catch (e) {
            console.error('[Perplexity] Deep Search toggle ON failed:', e.message);
        }
    } else if (options.deepSearch === false) {
        console.log('[Perplexity] Deep search NOT requested, ensuring Deep Research is OFF...');
        try {
            const toggleResult = await webContents.executeJavaScript(`
                (async () => {
                  console.log("🔍 Checking if Deep Research is enabled for removal...");

                  // 1. Find the "Deep research" chip
                  const chips = Array.from(document.querySelectorAll('.chip-label'));
                  const deepResearchChip = chips.find(el => 
                    el.textContent.trim().toLowerCase() === 'deep research'
                  );

                  if (deepResearchChip) {
                    console.log("🗑️ Found Deep Research chip. Removing...");
                    
                    // 2. Find the removal ("X") button within that chip
                    const container = deepResearchChip.closest('.inline-flex');
                    const removeBtn = container ? container.querySelector('button') : null;

                    if (removeBtn) {
                      removeBtn.click();
                      console.log("✅ Deep Research disabled via chip removal.");
                      return { success: true, disabled: true, method: "chip-removal" };
                    } else {
                      // Fallback: Click the chip itself if no specific remove button is found
                      deepResearchChip.click();
                      console.log("✅ Deep Research disabled via chip click.");
                      return { success: true, disabled: true, method: "chip-click" };
                    }
                  }

                  // 3. Fallback: If no chip is found, check the menu state just in case
                  const triggerBtn = document.querySelector('button[aria-label="Add files or tools"]') || 
                                    document.querySelector('button:has(svg[data-icon="plus"])');
                  if (triggerBtn) {
                    console.log("📂 Chip not found. Checking menu state...");
                    
                    triggerBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse', buttons: 1 }));
                    triggerBtn.click();

                    await new Promise(r => setTimeout(r, 600));

                    const item = Array.from(document.querySelectorAll('[role="menuitemradio"]'))
                      .find(el => el.textContent.includes('Deep research'));

                    if (item && item.getAttribute('aria-checked') === 'true') {
                      console.log("⚙️ Toggling Deep Research OFF via menu...");
                      item.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse', buttons: 1 }));
                      item.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerType: 'mouse' }));
                      item.click();
                      console.log("✅ Deep Research disabled via menu.");
                      return { success: true, disabled: true, method: "menu-toggle" };
                    } else {
                      console.log("ℹ️ Deep Research was already disabled.");
                      document.body.click();
                      return { success: true, alreadyDisabled: true };
                    }
                  }
                  return { success: true, noActionNeeded: true };
                })();
            `);
            console.log('[Perplexity] Deep Search Toggle OFF Result:', JSON.stringify(toggleResult));
            await sleep(1000);
        } catch (e) {
            console.error('[Perplexity] Deep Search toggle OFF failed:', e.message);
        }
    }

    // IMPORTANT: Capture the OLD response fingerprint BEFORE sending new message
    const oldResponseData = await webContents.executeJavaScript(`
        (function() {
            const proseBlocks = Array.from(document.querySelectorAll('[class*="prose"]:not(.prose-sm)'))
                .filter(block => {
                    const text = block.textContent.trim();
                    return text.length > 3 && 
                           !text.toLowerCase().includes('perplexity pro') &&
                           !text.includes('Ask anything') &&
                           !text.includes('Ask a follow-up') &&
                           !text.includes('Attach');
                });
            
            if (proseBlocks.length > 0) {
                const lastBlock = proseBlocks[proseBlocks.length - 1];
                return {
                    count: proseBlocks.length,
                    fingerprint: lastBlock.textContent.substring(0, 200).trim()
                };
            }
            return { count: 0, fingerprint: '' };
        })()
    `).catch(() => ({ count: 0, fingerprint: '' }));

    responseState.perplexity.fingerprint = oldResponseData.fingerprint;
    responseState.perplexity.blockCount = oldResponseData.count;
    console.log('[Perplexity] Old response data:', { count: oldResponseData.count, fingerprint: oldResponseData.fingerprint.substring(0, 50) + '...' });

    // Step 1: Focus the input area
    for (let focusAttempt = 0; focusAttempt < 3; focusAttempt++) {
        await webContents.executeJavaScript(`
            (function() {
                const followUp = document.querySelector('textarea[placeholder*="follow"]') ||
                                document.querySelector('textarea[placeholder*="Ask"]');
                if (followUp) {
                    followUp.click();
                    followUp.focus();
                    return 'followUp';
                }
                const inputArea = document.querySelector('[contenteditable="true"]') ||
                                 document.querySelector('textarea');
                if (inputArea) {
                    inputArea.click();
                    inputArea.focus();
                    return 'input';
                }
                return 'none';
            })()
        `);
        await sleep(300);
    }

    await sleep(500);

    // Step 2: Insert message using clipboard paste (ALWAYS - works with or without file)
    const oldClipboard = clipboard.readText();
    clipboard.writeText(message);

    // Paste with Ctrl+V
    await webContents.sendInputEvent({ type: 'keyDown', keyCode: 'V', modifiers: ['control'] });
    await webContents.sendInputEvent({ type: 'keyUp', keyCode: 'V', modifiers: ['control'] });

    await sleep(500); // Wait for paste to complete

    // Restore clipboard
    clipboard.writeText(oldClipboard);
    console.log('[Perplexity] Message pasted via clipboard');

    // Step 3: Verify message was typed before sending
    const messageInInput = await webContents.executeJavaScript(`
        (function() {
            const input = document.activeElement;
            if (!input) return '';
            return (input.value || input.textContent || '').trim();
        })()
    `).catch(() => '');

    if (!messageInInput.includes(message.substring(0, 20))) {
        console.log('[Perplexity] WARNING: Message not found in input, retrying paste...');
        clipboard.writeText(message);
        await webContents.sendInputEvent({ type: 'keyDown', keyCode: 'V', modifiers: ['control'] });
        await webContents.sendInputEvent({ type: 'keyUp', keyCode: 'V', modifiers: ['control'] });
        await sleep(500);
        clipboard.writeText(oldClipboard);
    }

    await sleep(300);

    // Step 4: Submit with Enter key
    await webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    await webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });

    console.log('[Perplexity] Enter key sent');
    await sleep(500);

    return { sent: true, oldFingerprint: oldResponseData.fingerprint };
}

async function sendToChatGPT(webContents, message) {
    // IMPORTANT: Capture current response fingerprint BEFORE sending new message
    // This helps us detect when the NEW response appears
    const oldResponseFingerprint = await webContents.executeJavaScript(`
        (function() {
            // Get all assistant messages
            const assistantMsgs = document.querySelectorAll('[data-message-author-role="assistant"]');
            if (assistantMsgs.length > 0) {
                const lastMsg = assistantMsgs[assistantMsgs.length - 1];
                const text = (lastMsg.innerText || lastMsg.textContent || '').trim();
                // Return first 200 chars as fingerprint
                return text.substring(0, 200);
            }
            // Fallback to article > .prose
            const articles = document.querySelectorAll('article');
            if (articles.length > 0) {
                const lastArticle = articles[articles.length - 1];
                const text = (lastArticle.innerText || lastArticle.textContent || '').trim();
                return text.substring(0, 200);
            }
            return '';
        })()
    `).catch(() => '');

    // Store fingerprint globally for response capture
    responseState.chatgpt.fingerprint = oldResponseFingerprint;
    console.log('[ChatGPT] Captured old response fingerprint:', oldResponseFingerprint.substring(0, 50) + '...');

    // Focus input field
    await webContents.executeJavaScript(`
        (function() {
            const input = document.querySelector('#prompt-textarea') || 
                          document.querySelector('textarea[data-id="root"]') ||
                          document.querySelector('textarea') ||
                          document.querySelector('[contenteditable="true"]');
            if (input) {
                input.focus();
                if (input.value !== undefined) input.value = '';
                return true;
            }
            return false;
        })()
    `);

    await typeIntoPage(webContents, message);
    await sleep(300);

    // Ensure focus is on input before pressing Enter
    await webContents.executeJavaScript(`
        (function() {
            const input = document.querySelector('#prompt-textarea') || 
                          document.querySelector('textarea') ||
                          document.querySelector('[contenteditable="true"]');
            if (input) input.focus();
        })()
    `);

    await sleep(100);

    // Try button click first (more reliable for ChatGPT's new UI)
    const clicked = await webContents.executeJavaScript(`
        (function() {
            const btn = document.querySelector('[data-testid="send-button"]') ||
                        document.querySelector('button[aria-label*="Send"]');
            if (btn && !btn.disabled) {
                btn.click();
                return true;
            }
            return false;
        })()
    `);

    // If button click failed, try Enter key
    if (!clicked) {
        await webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
        await webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
    }

    return { sent: true };
}

async function sendToClaude(webContents, message) {
    // IMPORTANT: Capture current response fingerprint BEFORE sending new message
    // This helps us detect when the NEW response appears
    const oldResponseFingerprint = await webContents.executeJavaScript(`
        (function() {
            // Get all prose/response blocks
            const responses = document.querySelectorAll('.prose, [class*="prose"], [class*="message-content"]');
            if (responses.length > 0) {
                const lastResponse = responses[responses.length - 1];
                const text = (lastResponse.innerText || lastResponse.textContent || '').trim();
                // Return first 200 chars as fingerprint
                return text.substring(0, 200);
            }
            return '';
        })()
    `).catch(() => '');

    // Store fingerprint globally for response capture
    responseState.claude.fingerprint = oldResponseFingerprint;
    console.log('[Claude] Captured old response fingerprint:', oldResponseFingerprint.substring(0, 50) + '...');

    await webContents.executeJavaScript(`
        (function() {
            const input = document.querySelector('[contenteditable="true"]') ||
                          document.querySelector('div[data-placeholder*="Reply"]');
            if (input) {
                input.focus();
                input.innerHTML = '';
                return true;
            }
            return false;
        })()
    `);

    await typeIntoPage(webContents, message);
    await sleep(200);

    // Simple & reliable: Press Enter key
    await webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    await webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });

    return { sent: true };
}

async function sendToGemini(webContents, message) {
    console.log('[Gemini] Sending message...');

    // IMPORTANT: Capture current response fingerprint BEFORE sending new message
    // This helps us detect when the NEW response appears
    const oldResponseFingerprint = await webContents.executeJavaScript(`
        (function() {
            // Try multiple selectors for Gemini responses
            const selectors = [
                'message-content',
                '.message-content',
                '[class*="response-content"]',
                '.model-response',
                '[class*="model-response"]',
                '[class*="markdown"]'
            ];
            
            for (const selector of selectors) {
                const elements = document.querySelectorAll(selector);
                if (elements.length > 0) {
                    const lastEl = elements[elements.length - 1];
                    const text = (lastEl.innerText || lastEl.textContent || '').trim();
                    if (text.length > 10) {
                        return text.substring(0, 200);
                    }
                }
            }
            return '';
        })()
    `).catch(() => '');

    // Store fingerprint globally for response capture
    responseState.gemini.fingerprint = oldResponseFingerprint;
    console.log('[Gemini] Captured old response fingerprint:', oldResponseFingerprint.substring(0, 50) + '...');

    // Wait a bit for page to be fully ready
    await sleep(500);


    // Step 1: Find and focus the input
    const inputFound = await webContents.executeJavaScript(`
        (function() {
            // Try multiple input selectors for Gemini
            const selectors = [
                'rich-textarea .ql-editor',
                '.ql-editor',
                'rich-textarea [contenteditable="true"]', 
                '[contenteditable="true"][aria-label*="message"]',
                '[contenteditable="true"]',
                'textarea[aria-label*="message"]',
                'textarea',
                'input[type="text"]'
            ];
            
            for (const selector of selectors) {
                const input = document.querySelector(selector);
                if (input) {
                    input.focus();
                    input.click();
                    console.log('[Gemini] Found input:', selector);
                    return { found: true, selector: selector };
                }
            }
            return { found: false };
        })()
    `);

    console.log('[Gemini] Input search result:', inputFound);

    if (!inputFound.found) {
        console.log('[Gemini] No input found!');
        return { sent: false, error: 'No input field found' };
    }

    await sleep(300);

    // Step 2: Type the message using keyboard simulation (Trusted Types compatible)
    const typeResult = await webContents.executeJavaScript(`
        (function() {
            const text = ${JSON.stringify(message)};
            const active = document.activeElement;
            
            if (active) {
                if (active.contentEditable === 'true' || active.isContentEditable) {
                    // DON'T clear - just append to preserve file attachments
                    // Create paragraph with textContent (Trusted Types safe)
                    const p = document.createElement('p');
                    p.textContent = text;
                    active.appendChild(p);
                    
                    // Trigger input events
                    active.dispatchEvent(new Event('input', { bubbles: true }));
                    active.dispatchEvent(new Event('change', { bubbles: true }));
                    return { success: true, method: 'contenteditable' };
                } else if (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') {
                    active.value = text;
                    active.dispatchEvent(new Event('input', { bubbles: true }));
                    return { success: true, method: 'input' };
                }
            }
            
            // Fallback: Try ql-editor directly
            const qlEditor = document.querySelector('.ql-editor, rich-textarea .ql-editor');
            if (qlEditor) {
                // DON'T clear - just append
                const p = document.createElement('p');
                p.textContent = text;
                qlEditor.appendChild(p);
                qlEditor.dispatchEvent(new Event('input', { bubbles: true }));
                return { success: true, method: 'ql-editor-fallback' };
            }
            
            return { success: false };
        })()
    `);

    console.log('[Gemini] Type result:', typeResult);
    await sleep(300);

    // Re-focus input area to ensure Enter works
    await webContents.executeJavaScript(`
        (function() {
            const input = document.querySelector('rich-textarea .ql-editor, .ql-editor, [contenteditable="true"]');
            if (input) {
                input.focus();
            }
        })()
    `);
    await sleep(100);

    // Send with Enter key only
    await webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    await webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });

    return { sent: true };
}

// Wait for send button to be visible and enabled (after file upload)
async function waitForSendButtonReady(provider) {
    const webContents = browserManager.getWebContents(provider);
    if (!webContents) return false;

    // Gemini already handles file upload wait in uploadFileToProvider, skip here
    if (provider === 'gemini') {
        console.log(`[waitForSendButton] Gemini: Skipping (handled in file upload)`);
        return true;
    }

    console.log(`[waitForSendButton] Waiting for ${provider} send button...`);

    const maxWait = 10000; // 10 seconds max (reduced from 30)
    const checkInterval = 200; // faster checks
    let waited = 0;

    while (waited < maxWait) {
        const isReady = await webContents.executeJavaScript(`
            (function() {
                const host = window.location.host;
                let sendBtn = null;
                
                if (host.includes('chatgpt') || host.includes('openai')) {
                    sendBtn = document.querySelector('[data-testid="send-button"]') ||
                              document.querySelector('button[aria-label*="Send"]');
                } else if (host.includes('claude')) {
                    sendBtn = document.querySelector('button[aria-label*="Send"]') ||
                              document.querySelector('button:has(svg)');
                } else if (host.includes('gemini')) {
                    sendBtn = document.querySelector('button[aria-label*="Send"]') ||
                              document.querySelector('button.send-button');
                } else if (host.includes('perplexity')) {
                    sendBtn = document.querySelector('button[aria-label*="Submit"]') ||
                              document.querySelector('button[type="submit"]');
                }
                
                if (sendBtn) {
                    const isDisabled = sendBtn.disabled || sendBtn.hasAttribute('disabled');
                    const isVisible = sendBtn.offsetParent !== null || sendBtn.offsetWidth > 0;
                    return !isDisabled && isVisible;
                }
                
                // No button found - might be ready for Enter key
                return true;
            })()
        `).catch(() => true);

        if (isReady) {
            console.log(`[waitForSendButton] ${provider}: Send button ready!`);
            return true;
        }

        await sleep(checkInterval);
        waited += checkInterval;
    }

    console.log(`[waitForSendButton] ${provider}: Timeout waiting for send button`);
    return false;
}

async function typeIntoPage(webContents, text) {
    // SIMPLE & RELIABLE: Directly set value via JavaScript
    // No clipboard permissions needed, works instantly

    await webContents.executeJavaScript(`
        (function() {
            const text = ${JSON.stringify(text)};
            const active = document.activeElement;
            
            if (active) {
                if (active.contentEditable === 'true') {
                    // ContentEditable (Claude, Gemini)
                    active.innerText = text;
                    active.dispatchEvent(new Event('input', { bubbles: true }));
                } else if (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') {
                    // Textarea/Input (ChatGPT, Perplexity)
                    active.value = text;
                    active.dispatchEvent(new Event('input', { bubbles: true }));
                }
            }
            
            // Also try by selector as backup
            const textarea = document.querySelector('#prompt-textarea') || 
                           document.querySelector('textarea[placeholder*="Ask"]') ||
                           document.querySelector('textarea');
            if (textarea && !textarea.value) {
                textarea.value = text;
                textarea.dispatchEvent(new Event('input', { bubbles: true }));
            }
            
            const contentEditable = document.querySelector('[contenteditable="true"]');
            if (contentEditable && !contentEditable.innerText.trim()) {
                contentEditable.innerText = text;
                contentEditable.dispatchEvent(new Event('input', { bubbles: true }));
            }
        })()
    `);

    // Small delay for UI to update
    await sleep(100);
}

async function getResponseWithTypingStatus(provider) {
    console.log(`[getResponseWithTyping] Starting for ${provider}...`);

    // CHECK API CACHE FIRST — if API already captured the response, skip DOM scraping entirely
    if (_apiResponseCache[provider]) {
        const cached = _apiResponseCache[provider];
        delete _apiResponseCache[provider]; // Clear after use
        console.log(`[getResponseWithTyping] \u2714 Using API-cached response for ${provider} (${cached.length} chars) — DOM scraping SKIPPED`);
        return {
            typingStarted: true,
            typingStopped: true,
            response: cached
        };
    }

    // Loads the provider if it was unloaded to reclaim memory. Auth survives in the
    // persist: partition, so this costs a page load and nothing else.
    const webContents = await browserManager.ensureProvider(provider);
    if (!webContents) {
        throw new Error(`Provider ${provider} could not be loaded`);
    }

    // Capture OLD fingerprint BEFORE getting response (for detecting new vs old responses)
    try {
        if (provider === 'perplexity') {
            const oldData = await webContents.executeJavaScript(`
                (function() {
                    const proseBlocks = Array.from(document.querySelectorAll('[class*="prose"]:not(.prose-sm)'))
                        .filter(block => {
                            const text = block.textContent.trim();
                            return text.length > 3 && 
                                   !text.toLowerCase().includes('perplexity pro') &&
                                   !text.includes('Ask anything') &&
                                   !text.includes('Ask a follow-up') &&
                                   !text.includes('Attach');
                        });
                    if (proseBlocks.length > 0) {
                        const lastBlock = proseBlocks[proseBlocks.length - 1];
                        return {
                            count: proseBlocks.length,
                            fingerprint: lastBlock.textContent.substring(0, 200).trim()
                        };
                    }
                    return { count: 0, fingerprint: '' };
                })()
            `).catch(() => ({ count: 0, fingerprint: '' }));
            responseState.perplexity.fingerprint = oldData.fingerprint;
            responseState.perplexity.blockCount = oldData.count;
            console.log(`[Perplexity] Old response data: { count: ${oldData.count}, fingerprint: '${oldData.fingerprint.substring(0, 50)}...' }`);
        } else if (provider === 'claude') {
            const oldFp = await webContents.executeJavaScript(`
                (function() {
                    const selectors = [
                        '[data-is-streaming]', '.font-claude-message',
                        '[class*="claude"][class*="message"]',
                        '[class*="response"][class*="content"]',
                        '[class*="assistant"][class*="message"]'
                    ];
                    for (const sel of selectors) {
                        const els = document.querySelectorAll(sel);
                        if (els.length > 0) {
                            return els[els.length - 1].textContent.substring(0, 200).trim();
                        }
                    }
                    const proseBlocks = document.querySelectorAll('.prose, [class*="prose"]');
                    if (proseBlocks.length > 0) {
                        return proseBlocks[proseBlocks.length - 1].textContent.substring(0, 200).trim();
                    }
                    return '';
                })()
            `).catch(() => '');
            responseState.claude.fingerprint = oldFp;
            console.log(`[Claude] Captured old response fingerprint: ${oldFp.substring(0, 50)}...`);
        } else if (provider === 'chatgpt') {
            const oldFp = await webContents.executeJavaScript(`
                (function() {
                    const msgs = document.querySelectorAll('[data-message-author-role="assistant"]');
                    if (msgs.length > 0) {
                        return msgs[msgs.length - 1].textContent.substring(0, 200).trim();
                    }
                    return '';
                })()
            `).catch(() => '');
            responseState.chatgpt.fingerprint = oldFp;
            console.log(`[ChatGPT] Captured old response fingerprint: ${oldFp.substring(0, 50)}...`);
        } else if (provider === 'gemini') {
            const oldFp = await webContents.executeJavaScript(`
                (function() {
                    const msgs = document.querySelectorAll('message-content, .message-content, [class*="response-content"]');
                    if (msgs.length > 0) {
                        return msgs[msgs.length - 1].textContent.substring(0, 200).trim();
                    }
                    return '';
                })()
            `).catch(() => '');
            responseState.gemini.fingerprint = oldFp;
            console.log(`[Gemini] Captured old response fingerprint: ${oldFp.substring(0, 50)}...`);
        }
    } catch (e) {
        console.error(`[getResponseWithTyping] Error capturing old fingerprint for ${provider}:`, e.message);
    }

    // Now get the actual response
    let response = await getProviderResponse(provider);

    // Clean Perplexity-specific noise (query heading echo, trailing UI elements)
    if (provider === 'perplexity' && response) {
        response = cleanPerplexityResponse(response);
    }

    return {
        typingStarted: response && response.length > 0,
        typingStopped: true,
        response
    };
}

async function getProviderResponse(provider, customSelector = null) {
    // Loads the provider if it was unloaded to reclaim memory. Auth survives in the
    // persist: partition, so this costs a page load and nothing else.
    const webContents = await browserManager.ensureProvider(provider);
    if (!webContents) {
        throw new Error(`Provider ${provider} could not be loaded`);
    }

    // Qwen is API-only and this path is actively DESTRUCTIVE for it: the DOM
    // capture navigates/reloads the view, which tears down the injected engine
    // while a generation may still be running server-side. That is how an
    // 11m57s deep_research run that SUCCEEDED in the UI came back as
    // "No response captured". The engine recovers dropped streams itself by
    // re-reading GET /api/v2/chats/{id}; let it, and never type into the page.
    if (provider === 'qwen') {
        throw new Error(
            'Qwen has no DOM fallback — the API engine owns the conversation and ' +
            'recovers dropped streams by re-reading it. Reaching the DOM path would ' +
            'reload the view and destroy an in-flight generation.'
        );
    }

    console.log(`[getProviderResponse] ${provider}: Using DOM fallback path...`);

    // Get old fingerprint for detecting new responses
    let oldFingerprint = '';
    let oldBlockCount = 0;
    if (provider === 'perplexity') {
        oldFingerprint = responseState.perplexity.fingerprint || '';
        oldBlockCount = responseState.perplexity.blockCount || 0;
    } else if (provider === 'claude') {
        oldFingerprint = responseState.claude.fingerprint || '';
    } else if (provider === 'chatgpt') {
        oldFingerprint = responseState.chatgpt.fingerprint || '';
    } else if (provider === 'gemini') {
        oldFingerprint = responseState.gemini.fingerprint || '';
    }

        // Smart typing wait — check if AI is currently typing, wait only if needed
        try {
            // Perplexity needs extra initial wait — it takes 2-4s to even START generating
            if (provider === 'perplexity') {
                await sleep(3000);
            }
            // Gemini thinking models take time before response starts
            if (provider === 'gemini') {
                await sleep(2000);
            }

            let typingDetected = false;
            const typingNow = await isAITyping(provider);
            if (typingNow.isTyping) {
                typingDetected = true;
            } else if (provider === 'perplexity' || provider === 'gemini') {
                // May not have started typing yet — retry a few times
                for (let retry = 0; retry < 6; retry++) {
                    await sleep(500);
                    const recheck = await isAITyping(provider);
                    if (recheck.isTyping) {
                        typingDetected = true;
                        break;
                    }
                }
            }

            if (typingDetected) {
                console.log(`[getProviderResponse] ${provider}: AI still typing, waiting...`);
                const maxTypingWait = (provider === 'claude' || provider === 'perplexity') ? 600 : 120;
                let lastResponseSnap = '';
                let stableResponseCount = 0;
                for (let i = 0; i < maxTypingWait; i++) {
                    const ts = await isAITyping(provider);
                    if (!ts.isTyping) break;
                    
                    // Perplexity false positive fix: check if response text is stable
                    // If response hasn't changed for 5 checks (2.5s) while "typing", it's done
                    if (provider === 'perplexity' && i > 10) {
                        try {
                            const snap = await webContents.executeJavaScript(`
                                (function() {
                                    const blocks = document.querySelectorAll('[class*="prose"]:not(.prose-sm)');
                                    if (blocks.length > 0) return blocks[blocks.length-1].textContent.length.toString();
                                    return '0';
                                })()
                            `);
                            if (snap === lastResponseSnap && snap !== '0') {
                                stableResponseCount++;
                                if (stableResponseCount >= 5) {
                                    console.log(`[getProviderResponse] ${provider}: Response stable for 2.5s, breaking typing wait`);
                                    break;
                                }
                            } else {
                                stableResponseCount = 0;
                                lastResponseSnap = snap;
                            }
                        } catch(e) {}
                    }
                    
                    if (i % 20 === 0 && i > 0) {
                        console.log(`[getProviderResponse] ${provider}: Still typing (${i * 0.5}s)...`);
                    }
                    await sleep(500);
                }
            } else if (provider === 'perplexity') {
                // Even if no typing detected, Perplexity may have finished very fast
                await sleep(3000);
            }
        } catch (e) { }

        // Small delay for DOM to settle (Perplexity needs more time for math/LaTeX rendering)
        await sleep((provider === 'claude' || provider === 'perplexity') ? 1500 : 500);

    // STEP 4: DOM polling for response text
    let lastText = '';
        let stableCount = 0;
        // Perplexity math/LaTeX renders in stages — need more stability checks
        const STABLE_THRESHOLD = provider === 'perplexity' ? 5 : 3;
        const MAX_POLLS = (provider === 'claude' || provider === 'perplexity') ? 600 : 40;
        let foundNewResponse = false;


        // Poll for stable response
        for (let i = 0; i < MAX_POLLS; i++) {
            const text = await webContents.executeJavaScript(`
            (function() {
                const host = window.location.host;
                
                // AUTO-EXPAND: For Perplexity Deep Research reports
                if (host.includes('perplexity')) {
                    const expandBtns = Array.from(document.querySelectorAll('button'))
                        .filter(b => b.textContent.includes('Show full report') || b.textContent.includes('Expand report'));
                    if (expandBtns.length > 0) {
                        expandBtns[expandBtns.length - 1].click();
                        console.log('[Proxima] Clicking Expand Report');
                    }
                }
                const NL = String.fromCharCode(10);  // Actual newline character
                
                function domToMarkdown(element) {
                    if (!element) return '';
                    
                    let markdown = '';
                    const children = element.childNodes;
                    
                    for (let i = 0; i < children.length; i++) {
                        const node = children[i];
                        
                        // Text node
                        if (node.nodeType === 3) {
                            markdown += node.textContent;
                            continue;
                        }
                        
                        // Element node
                        if (node.nodeType === 1) {
                            const tag = node.tagName.toLowerCase();
                            
                            // Skip hidden elements
                            if (node.style && node.style.display === 'none') continue;
                            if (node.classList && node.classList.contains('sr-only')) continue;
                            
                            // Code blocks (pre > code)
                            if (tag === 'pre') {
                                const codeEl = node.querySelector('code');
                                // Use innerText to preserve visual line breaks (especially for ChatGPT)
                                // textContent doesn't preserve newlines when lines are in separate elements
                                const codeText = codeEl ? codeEl.innerText : node.innerText;
                                // Try to detect language from class
                                let lang = '';
                                const langClass = node.className.match(/language-(\\w+)/) || 
                                                 (codeEl && codeEl.className.match(/language-(\\w+)/));
                                if (langClass) lang = langClass[1];
                                // Also check for common language indicators
                                const langSpan = node.querySelector('[class*="lang"], [class*="language"]');
                                if (!lang && langSpan) {
                                    lang = langSpan.textContent.trim().toLowerCase();
                                }
                                // Check parent for language hint
                                const parentLang = node.closest('[class*="language-"]');
                                if (!lang && parentLang) {
                                    const match = parentLang.className.match(/language-(\\w+)/);
                                    if (match) lang = match[1];
                                }
                                // Use actual newlines
                                markdown += NL + NL + '\`\`\`' + lang + NL + codeText.trim() + NL + '\`\`\`' + NL + NL;
                                continue;
                            }
                            
                            // Inline code
                            if (tag === 'code' && !node.closest('pre')) {
                                markdown += '\`' + node.textContent + '\`';
                                continue;
                            }
                            
                            // Headers
                            if (tag === 'h1') {
                                markdown += NL + NL + '# ' + domToMarkdown(node) + NL + NL;
                                continue;
                            }
                            if (tag === 'h2') {
                                markdown += NL + NL + '## ' + domToMarkdown(node) + NL + NL;
                                continue;
                            }
                            if (tag === 'h3') {
                                markdown += NL + NL + '### ' + domToMarkdown(node) + NL + NL;
                                continue;
                            }
                            if (tag === 'h4') {
                                markdown += NL + NL + '#### ' + domToMarkdown(node) + NL + NL;
                                continue;
                            }
                            
                            // Paragraphs
                            if (tag === 'p') {
                                markdown += NL + NL + domToMarkdown(node) + NL + NL;
                                continue;
                            }
                            
                            // Bold
                            if (tag === 'strong' || tag === 'b') {
                                markdown += '**' + domToMarkdown(node) + '**';
                                continue;
                            }
                            
                            // Italic
                            if (tag === 'em' || tag === 'i') {
                                markdown += '*' + domToMarkdown(node) + '*';
                                continue;
                            }
                            
                            // Links
                            if (tag === 'a') {
                                const href = node.getAttribute('href');
                                const text = domToMarkdown(node);
                                if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
                                    markdown += '[' + text + '](' + href + ')';
                                } else {
                                    markdown += text;
                                }
                                continue;
                            }
                            
                            // Lists
                            if (tag === 'ul' || tag === 'ol') {
                                markdown += NL;
                                const items = node.querySelectorAll(':scope > li');
                                items.forEach((li, idx) => {
                                    const prefix = tag === 'ol' ? (idx + 1) + '. ' : '- ';
                                    markdown += prefix + domToMarkdown(li).trim() + NL;
                                });
                                markdown += NL;
                                continue;
                            }
                            
                            // Skip list items if already processed by parent
                            if (tag === 'li') {
                                markdown += domToMarkdown(node);
                                continue;
                            }
                            
                            // Line breaks
                            if (tag === 'br') {
                                markdown += NL;
                                continue;
                            }
                            
                            // Horizontal rule
                            if (tag === 'hr') {
                                markdown += NL + NL + '---' + NL + NL;
                                continue;
                            }
                            
                            // Blockquote
                            if (tag === 'blockquote') {
                                const lines = domToMarkdown(node).split(NL);
                                markdown += NL + lines.map(l => '> ' + l).join(NL) + NL;
                                continue;
                            }
                            
                            // Tables (basic support)
                            if (tag === 'table') {
                                const rows = node.querySelectorAll('tr');
                                rows.forEach((row, rowIdx) => {
                                    const cells = row.querySelectorAll('th, td');
                                    const cellTexts = Array.from(cells).map(c => c.textContent.trim());
                                    markdown += '| ' + cellTexts.join(' | ') + ' |' + NL;
                                    if (rowIdx === 0 && row.querySelector('th')) {
                                        markdown += '| ' + cellTexts.map(() => '---').join(' | ') + ' |' + NL;
                                    }
                                });
                                markdown += NL;
                                continue;
                            }
                            
                            // Div and other containers - recurse
                            if (tag === 'div' || tag === 'span' || tag === 'section' || tag === 'article') {
                                markdown += domToMarkdown(node);
                                continue;
                            }
                            
                            // Default: just get text content for unknown elements
                            markdown += domToMarkdown(node);
                        }
                    }
                    
                    return markdown;
                }
                
                // Clean up markdown (remove excessive newlines)
                function cleanMarkdown(md) {
                    // Use RegExp with the actual NL character
                    const excessiveNL = new RegExp(NL + '{4,}', 'g');
                    return md
                        .replace(excessiveNL, NL + NL + NL)  // Max 3 newlines
                        .replace(/^\\s+/, '')                // Trim start
                        .replace(/\\s+$/, '')                // Trim end
                        .trim();
                }
                
                // ChatGPT specific - use [data-message-author-role="assistant"]
                if (host.includes('chatgpt') || host.includes('openai')) {
                    const assistantMsgs = document.querySelectorAll('[data-message-author-role="assistant"]');
                    if (assistantMsgs.length > 0) {
                        const lastMsg = assistantMsgs[assistantMsgs.length - 1];
                        const markdown = cleanMarkdown(domToMarkdown(lastMsg));
                        if (markdown && markdown.length > 0) return markdown;
                    }
                    // Fallback to article > .prose
                    const articles = document.querySelectorAll('article');
                    for (let j = articles.length - 1; j >= 0; j--) {
                        const article = articles[j];
                        const content = article.querySelector('.prose, .markdown, [class*="markdown"]');
                        if (content) {
                            const markdown = cleanMarkdown(domToMarkdown(content));
                            if (markdown && markdown.length > 0 && !markdown.includes('__oai_')) return markdown;
                        }
                    }
                }
                
                // Perplexity specific - Capture the FULL last turn (User prompt -> Assistant Report -> Summary)
                if (host.includes('perplexity')) {
                    const articles = Array.from(document.querySelectorAll('article'));
                    let lastTurnIndex = -1;
                    
                    // Find the last article that looks like a USER message
                    // (User messages usually don't have .prose or have specific alignment/icons)
                    for (let i = articles.length - 1; i >= 0; i--) {
                        const isUser = articles[i].querySelector('[data-testid="user-message"]') || 
                                       articles[i].innerText.includes('Ask a follow-up') === false && 
                                       articles[i].querySelector('img[src*="user"], .user-icon');
                        // Simple fallback: look for the last article that DOES NOT contain the "Answer" header/icon
                        const isAssistant = articles[i].innerText.includes('Answer') || 
                                            articles[i].querySelector('svg[data-testid="logo"]') ||
                                            articles[i].querySelector('.prose');
                        
                        for (let i = 0; i < 10 && parent; i++) {
                            // Stop conditions — only stop at true page boundaries
                            if (parent.tagName === 'MAIN' || parent.tagName === 'BODY' || parent.tagName === 'HTML') break;
                            if (parent.querySelector('textarea, input[type="text"]')) break;
                            
                            const parentLength = parent.textContent.length;
                            
                            // Use this parent if it has more content but isn't too big
                            if (parentLength > bestLength && parentLength < 50000) {
                                bestContainer = parent;
                                bestLength = parentLength;
                            }
                            
                            parent = parent.parentElement;
                        }
                    }

                    // If we found a user message, capture everything from that point forward
                    if (lastTurnIndex !== -1) {
                        let fullTurnMarkdown = '';
                        for (let i = lastTurnIndex + 1; i < articles.length; i++) {
                            fullTurnMarkdown += domToMarkdown(articles[i]) + NL + NL + '---' + NL + NL;
                        }
                        
                        // Also check for any standalone report containers that might not be in an <article>
                        const reports = document.querySelectorAll('[class*="report"], [class*="document"], [class*="file-block"]');
                        reports.forEach(r => {
                            const md = domToMarkdown(r);
                            if (md.length > 500 && !fullTurnMarkdown.includes(md.substring(0, 50))) {
                                fullTurnMarkdown += '# Deep Research Report' + NL + NL + md + NL + NL + '---' + NL + NL;
                            }
                        });

                        if (fullTurnMarkdown.length > 100) return cleanMarkdown(fullTurnMarkdown);
                    }

                    // Fallback to the previous "last article + report" logic if turn detection failed
                    const lastArticle = articles[articles.length - 1];
                    let articleMarkdown = lastArticle ? cleanMarkdown(domToMarkdown(lastArticle)) : '';
                    
                    const reportContainers = document.querySelectorAll('[class*="report"], [class*="document"], [class*="file-block"]');
                    let reportMarkdown = '';
                    if (reportContainers.length > 0) {
                        let bestReport = null;
                        let maxLen = 0;
                        reportContainers.forEach(c => {
                            const len = c.textContent.length;
                            if (len > maxLen) { maxLen = len; bestReport = c; }
                        });
                        if (bestReport) reportMarkdown = cleanMarkdown(domToMarkdown(bestReport));
                    }

                    if (reportMarkdown && articleMarkdown && !articleMarkdown.includes(reportMarkdown.substring(0, 50))) {
                         return articleMarkdown + NL + NL + '---' + NL + NL + '# Deep Research Report' + NL + NL + reportMarkdown;
                    }
                    return articleMarkdown || reportMarkdown || '';
                }
                
                // Claude specific - handles normal text AND artifact/code responses
                // Claude has TWO panels: left=chat text, right=artifact code panel
                if (host.includes('claude')) {
                    let chatResponse = '';
                    let artifactCode = '';
                    
                    // === PART A: Capture chat text (left panel) ===
                    
                    // A0: Try to find individual turn/message containers first
                    // Claude 2026 uses individual turn containers for each message
                    const turnSelectors = [
                        '[data-testid="chat-message-turn"]',
                        '[data-testid="assistant-turn"]',
                        '[data-testid="ai-message"]',
                        'div[data-turn-role="assistant"]',
                        'div[data-role="assistant"]',
                        'div[data-message-role="assistant"]'
                    ];
                    
                    for (const sel of turnSelectors) {
                        const turns = document.querySelectorAll(sel);
                        if (turns.length > 0) {
                            const lastTurn = turns[turns.length - 1];
                            const md = cleanMarkdown(domToMarkdown(lastTurn));
                            if (md && md.length > chatResponse.length) {
                                chatResponse = md;
                            }
                        }
                    }
                    
                    // A1: Try modern Claude UI selectors for chat messages
                    if (chatResponse.length < 50) {
                        const chatSelectors = [
                            '[data-is-streaming]',
                            '.font-claude-message',
                            '[class*="claude"][class*="message"]',
                            '[class*="response"][class*="content"]',
                            '[class*="assistant"][class*="message"]'
                        ];
                        
                        for (const sel of chatSelectors) {
                            const elements = document.querySelectorAll(sel);
                            if (elements.length > 0) {
                                const lastEl = elements[elements.length - 1];
                                const md = cleanMarkdown(domToMarkdown(lastEl));
                                if (md && md.length > chatResponse.length) {
                                    chatResponse = md;
                                }
                            }
                        }
                    }
                    
                    // A2: Try prose blocks for chat
                    if (chatResponse.length < 50) {
                        const proseBlocks = document.querySelectorAll('.prose, [class*="prose"]');
                        if (proseBlocks.length > 0) {
                            const lastBlock = proseBlocks[proseBlocks.length - 1];
                            const md = cleanMarkdown(domToMarkdown(lastBlock));
                            if (md && md.length > chatResponse.length) {
                                chatResponse = md;
                            }
                        }
                    }

                    // A3: Fallback for chat - find message-like containers
                    // IMPORTANT: Never grab the full conversation container
                    if (chatResponse.length < 50) {
                        const allDivs = document.querySelectorAll('div[class]');
                        let candidates = [];
                        for (const div of allDivs) {
                            const text = div.innerText || '';
                            if (text.length < 100) continue;
                            
                            // Skip sidebar/navigation content
                            const sidebarKeywords = ['New chat', 'Chats', 'Projects', 'Recents', 'All chats', 'Free plan', 'Artifacts', 'Hide', 'Code'];
                            let sidebarScore = 0;
                            for (const kw of sidebarKeywords) {
                                if (text.includes(kw)) sidebarScore++;
                            }
                            if (sidebarScore >= 3) continue;
                            
                            if (div.closest('nav, header, footer, aside, [class*="sidebar"], [class*="nav"], [class*="menu"], [class*="drawer"], [class*="panel"][class*="left"]')) continue;
                            const className = div.className || '';
                            if (className.includes('sidebar') || className.includes('nav') || className.includes('menu') || className.includes('drawer') || className.includes('conversation-list')) continue;
                            if (div.querySelector('textarea, input[type="text"]')) continue;
                            if (text.includes('Claude can make mistakes') && text.length < 200) continue;
                            
                            candidates.push({ el: div, text: text, len: text.length });
                        }
                        
                        // Sort by length, pick a reasonable-sized candidate (not the mega-container)
                        candidates.sort((a, b) => a.len - b.len);
                        // Pick the SMALLEST candidate that is > 100 chars - more likely to be a single message
                        for (const c of candidates) {
                            if (c.len > 100 && c.len < 5000) {
                                chatResponse = cleanMarkdown(c.text);
                                break;
                            }
                        }
                        // If nothing small found, use last candidate but clean it
                        if (chatResponse.length < 50 && candidates.length > 0) {
                            chatResponse = candidates[candidates.length - 1].text;
                            chatResponse = cleanMarkdown(chatResponse);
                        }
                    }
                    
                    // A4: POST-PROCESSING - Detect and clean full conversation captures
                    // If response includes timestamps like "4:43 AM" or "10:30 PM", 
                    // it means we grabbed the full conversation. Extract only the last response.
                    if (chatResponse.length > 0) {
                        const tsPattern = new RegExp('\\d{1,2}:\\d{2}\\s*(AM|PM)', 'gi');
                        const hasTimestamps = tsPattern.test(chatResponse);
                        
                        if (hasTimestamps) {
                            // Split by timestamp pattern to get individual messages
                            const splitPattern = new RegExp('\\d{1,2}:\\d{2}\\s*(AM|PM)', 'gi');
                            const parts = chatResponse.split(splitPattern);
                            
                            // Filter out short parts (user messages are typically short)
                            // and take the LAST substantial part (the latest AI response)
                            let lastResponse = '';
                            for (let i = parts.length - 1; i >= 0; i--) {
                                const part = (parts[i] || '').trim();
                                // Skip empty, very short (user msgs), and AM/PM artifacts
                                if (!part || part.length < 20) continue;
                                if (part === 'AM' || part === 'PM') continue;
                                lastResponse = part;
                                break;
                            }
                            
                            if (lastResponse.length > 20) {
                                chatResponse = cleanMarkdown(lastResponse);
                            }
                        }
                    }
                    
                    // === PART B: Capture artifact code (right side panel) ===
                    // Claude opens artifacts in a side panel with code/preview
                    
                    // B1: Look for the artifact viewer panel
                    // Artifact panel selectors - it's a separate panel from the chat
                    const artifactSelectors = [
                        '[data-testid="artifact-view"]',
                        '[class*="artifact-renderer"]', 
                        '[class*="artifact-content"]',
                        '[class*="artifact"][class*="panel"]',
                        '[class*="artifact"][class*="viewer"]',
                        '[class*="code-editor"]',
                        '[class*="artifact"]'
                    ];
                    
                    let artifactPanel = null;
                    let artifactTitle = '';
                    
                    for (const sel of artifactSelectors) {
                        const panels = document.querySelectorAll(sel);
                        if (panels.length > 0) {
                            // Use the last/most recent artifact panel
                            artifactPanel = panels[panels.length - 1];
                            // Try to get artifact title
                            const titleEl = artifactPanel.querySelector('[class*="title"], [class*="name"], [class*="header"] span, h1, h2, h3');
                            if (titleEl) artifactTitle = titleEl.textContent.trim();
                            break;
                        }
                    }
                    
                    // B2: Extract code from artifact panel
                    if (artifactPanel) {
                        // Look for code elements in the artifact panel
                        const codeElements = artifactPanel.querySelectorAll('pre code, pre, code, [class*="code-block"], [class*="CodeMirror"], [class*="monaco"]');
                        for (const codeEl of codeElements) {
                            const codeText = codeEl.innerText || codeEl.textContent || '';
                            if (codeText.trim().length > artifactCode.length) {
                                artifactCode = codeText.trim();
                            }
                        }
                        
                        // If no code elements found, try innerText of the whole panel
                        if (artifactCode.length < 10) {
                            const panelText = artifactPanel.innerText || '';
                            if (panelText.length > 50) {
                                artifactCode = panelText;
                            }
                        }
                    }
                    
                    // B3: If no artifact panel found, search ENTIRE page for big code blocks
                    // that aren't in the chat area
                    if (artifactCode.length < 10) {
                        const allPres = document.querySelectorAll('pre, code');
                        let biggestCode = '';
                        for (const pre of allPres) {
                            const text = pre.innerText || '';
                            // Only grab substantial code blocks (likely artifacts)
                            if (text.length > 100 && text.length > biggestCode.length) {
                                biggestCode = text;
                            }
                        }
                        if (biggestCode.length > 100) {
                            artifactCode = biggestCode;
                        }
                    }
                    
                    // B4: Also try to find ALL artifact cards/buttons in the chat
                    // and extract their titles (even if code is in side panel)
                    const artifactButtons = document.querySelectorAll('button[class*="artifact"], [class*="artifact-block"], [data-component-name*="Artifact"]');
                    let artifactTitles = [];
                    artifactButtons.forEach(btn => {
                        const title = btn.textContent.trim();
                        if (title && title.length > 2 && title.length < 200) {
                            artifactTitles.push(title);
                        }
                    });
                    
                    // === PART C: Combine chat text + artifact code ===
                    let fullResponse = chatResponse;
                    
                    if (artifactCode && artifactCode.length > 10) {
                        // Detect language from title
                        let lang = '';
                        const titleLower = (artifactTitle || '').toLowerCase();
                        if (titleLower.includes('.jsx') || titleLower.includes('.tsx') || titleLower.includes('react')) lang = 'jsx';
                        else if (titleLower.includes('.js')) lang = 'javascript';
                        else if (titleLower.includes('.ts')) lang = 'typescript';
                        else if (titleLower.includes('.py')) lang = 'python';
                        else if (titleLower.includes('.html')) lang = 'html';
                        else if (titleLower.includes('.css')) lang = 'css';
                        else if (titleLower.includes('.json')) lang = 'json';
                        else if (titleLower.includes('.md')) lang = 'markdown';
                        
                        // Add artifact code to response
                        if (artifactTitle) {
                            fullResponse += NL + NL + '**Artifact: ' + artifactTitle + '**' + NL;
                        }
                        fullResponse += NL + '\`\`\`' + lang + NL + artifactCode + NL + '\`\`\`' + NL;
                    }
                    
                    // Add artifact title list if we found buttons but no code
                    if (artifactTitles.length > 0 && artifactCode.length < 10) {
                        fullResponse += NL + NL + '**Artifacts created:**' + NL;
                        artifactTitles.forEach(t => {
                            fullResponse += '- ' + t + NL;
                        });
                    }
                    
                    if (fullResponse && fullResponse.length > 0) return cleanMarkdown(fullResponse);
                }
                
                // Gemini specific - updated selectors
                if (host.includes('gemini') || host.includes('google')) {
                    // 1. Try message-content elements (Gemini's main container)
                    const msgContent = document.querySelectorAll('message-content, .message-content, [class*="response-content"]');
                    if (msgContent.length > 0) {
                        const lastMsg = msgContent[msgContent.length - 1];
                        const markdown = cleanMarkdown(domToMarkdown(lastMsg));
                        if (markdown && markdown.length > 0) return markdown;
                    }
                    
                    // 2. Try model response containers
                    const modelResponses = document.querySelectorAll('.model-response, [class*="model-response"], [class*="response-container"]');
                    if (modelResponses.length > 0) {
                        const lastResponse = modelResponses[modelResponses.length - 1];
                        const markdown = cleanMarkdown(domToMarkdown(lastResponse));
                        if (markdown && markdown.length > 0) return markdown;
                    }
                    
                    // 3. Try markdown containers
                    const markdownContainers = document.querySelectorAll('[class*="markdown"], .markdown-content');
                    if (markdownContainers.length > 0) {
                        const lastMd = markdownContainers[markdownContainers.length - 1];
                        const markdown = cleanMarkdown(domToMarkdown(lastMd));
                        if (markdown && markdown.length > 0) return markdown;
                    }
                    
                    // 4. Try response-container-content (newer Gemini)
                    const responseContent = document.querySelectorAll('[class*="response"][class*="content"]');
                    if (responseContent.length > 0) {
                        const lastResp = responseContent[responseContent.length - 1];
                        const markdown = cleanMarkdown(domToMarkdown(lastResp));
                        if (markdown && markdown.length > 0) return markdown;
                    }
                }
                
                return '';
            })()
        `);


            if (text && text.length > 0) {
                // For Perplexity: Check if this is actually a NEW response (not the old one)
                if (provider === 'perplexity' && !foundNewResponse) {
                    // Get current block count and fingerprint
                    const currentData = await webContents.executeJavaScript(`
                    (function() {
                        const proseBlocks = Array.from(document.querySelectorAll('[class*="prose"]:not(.prose-sm)'))
                            .filter(block => {
                                const text = block.textContent.trim();
                                return text.length > 3 && 
                                       !text.toLowerCase().includes('perplexity pro') &&
                                       !text.includes('Ask anything') &&
                                       !text.includes('Ask a follow-up') &&
                                       !text.includes('Attach');
                            });
                        if (proseBlocks.length > 0) {
                            const lastBlock = proseBlocks[proseBlocks.length - 1];
                            return {
                                count: proseBlocks.length,
                                fingerprint: lastBlock.textContent.substring(0, 200).trim()
                            };
                        }
                        return { count: 0, fingerprint: '' };
                    })()
                `).catch(() => ({ count: 0, fingerprint: '' }));

                    const currentBlockCount = currentData.count;
                    const currentFingerprint = currentData.fingerprint;

                    // NEW response detected if block count increased OR fingerprint changed
                    const blockCountIncreased = oldBlockCount > 0 && currentBlockCount > oldBlockCount;
                    const fingerprintChanged = oldFingerprint &&
                        currentFingerprint !== oldFingerprint &&
                        !oldFingerprint.startsWith(currentFingerprint.substring(0, 100)) &&
                        !currentFingerprint.startsWith(oldFingerprint.substring(0, 100));

                    if (blockCountIncreased || fingerprintChanged) {

                        foundNewResponse = true;
                    } else if (oldFingerprint || oldBlockCount > 0) {

                        await sleep(500);
                        continue;
                    } else {
                        // No old fingerprint/count means this is first response
                        foundNewResponse = true;
                    }
                }

                // For Claude: Check if this is actually a NEW response (not the old one)
                if (provider === 'claude' && oldFingerprint && !foundNewResponse) {
                    const currentFingerprint = text.substring(0, 200).trim();
                    if (currentFingerprint === oldFingerprint ||
                        oldFingerprint.startsWith(currentFingerprint.substring(0, 100)) ||
                        currentFingerprint.startsWith(oldFingerprint.substring(0, 100))) {

                        await sleep(500);
                        continue;
                    } else {

                        foundNewResponse = true;
                    }
                }

                if (text === lastText) {
                    stableCount++;
                    if (stableCount >= STABLE_THRESHOLD) {
                        console.log('[getProviderResponse] ✓ Captured (' + text.length + ' chars)');
                        // Clear the old fingerprint after successful capture
                        if (provider === 'perplexity') {
                            responseState.perplexity.fingerprint = '';
                            responseState.perplexity.blockCount = 0;
                        }
                        if (provider === 'claude') {
                            responseState.claude.fingerprint = '';
                        }
                        return text;
                    }
                } else {
                    stableCount = 0;
                    lastText = text;
                }
            }

            await sleep(500);
        }

        return lastText || 'No response captured';
}

// Clean Perplexity response — strip query heading echo and trailing UI noise
function cleanPerplexityResponse(text) {
    if (!text || text.length === 0) return text;
    
    // First: strip inline trailing noise (DOM often concatenates without newlines)
    // Pattern: "15 sourcesFollow-ups..." or "10 sourcesDeep research..."
    text = text.replace(/\d+\s*sources?(?:Follow-up|Deep research|Related|Who |What |How |Why |When |Where |Which |Can |Is |Are |Do |Does |Should ).*/si, '').trim();
    
    // Strip inline citation markers like "wikipedia+2", "geeksforgeeks+1", "docs.docker+2"
    text = text.replace(/[a-z0-9._-]+\+\d+/gi, '').trim();
    
    const lines = text.split('\n');
    
    // Strip leading lines that are query echoes:
    // 1. Lines starting with # (markdown heading)
    // 2. Lines ending with ? (question echo without #)
    // 3. Empty lines
    while (lines.length > 0) {
        const trimmed = lines[0].trim();
        if (trimmed === '' || trimmed.startsWith('#')) {
            lines.shift();
        } else if (trimmed.endsWith('?') && trimmed.length < 200) {
            // Looks like a question echo — strip it
            lines.shift();
        } else {
            break;
        }
    }
    
    // Strip trailing UI noise (line-separated patterns)
    while (lines.length > 0) {
        const lastLine = lines[lines.length - 1].trim().toLowerCase();
        if (lastLine === '' || 
            /^\d+\s*sources?$/i.test(lastLine) ||
            lastLine.startsWith('follow-up') ||
            lastLine.startsWith('follow up') ||
            lastLine.startsWith('deep research') ||
            lastLine.startsWith('related')) {
            lines.pop();
        } else {
            break;
        }
    }
    
    return lines.join('\n').trim();
}
async function startNewConversation(provider) {
    // Reset API-level conversation state (clears stored conversation IDs in inject scripts)
    const webContents = browserManager.getWebContents(provider);
    if (webContents) {
        try {
            await providerAPI.resetConversation(provider, () => webContents);
        } catch (e) {
            console.error(`[startNewConversation] API reset failed for ${provider}:`, e.message);
        }
    }

    // Navigate to provider home page to start fresh UI
    const config = browserManager.providers[provider];
    if (config) {
        await browserManager.navigate(provider, config.url);
    }
}

// Typing Detection for All Providers

async function isAITyping(provider) {
    const webContents = browserManager.getWebContents(provider);
    if (!webContents) {
        return { isTyping: false, error: 'Provider not initialized' };
    }

    try {
        const result = await webContents.executeJavaScript(`
            (function() {
                const host = window.location.host;
                
                // ChatGPT typing detection
                if (host.includes('chatgpt') || host.includes('openai')) {
                    // Check for streaming indicator, stop button, or thinking indicator
                    const stopButton = document.querySelector('button[aria-label*="Stop"]');
                    const streamingDots = document.querySelector('[class*="streaming"]');
                    const thinkingIndicator = document.querySelector('[class*="typing"], [class*="thinking"]');
                    const resultStreaming = document.querySelector('[data-message-author-role="assistant"] [class*="result-streaming"]');
                    
                    if (stopButton || streamingDots || thinkingIndicator || resultStreaming) {
                        return { isTyping: true, provider: 'chatgpt' };
                    }
                }
                
                // Claude typing detection - must detect ALL generation states
                // including artifact creation which can take 2-5 minutes
                if (host.includes('claude')) {
                    // Check for stop button (appears during ALL generation)
                    const stopButton = document.querySelector('button[aria-label="Stop generating"], button[aria-label="Stop Response"], button[aria-label="Stop"]');
                    
                    // Check for streaming indicator attribute
                    const streamingIndicator = document.querySelector('[data-is-streaming="true"]');
                    
                    // Check for the orange loading spinner (claude's thinking indicator)
                    const loadingSpinner = document.querySelector('.animate-spin, [class*="loading-spinner"], [class*="animate-pulse"]');
                    
                    // Check for artifact creation in progress - the dotted orange circle
                    const artifactProgress = document.querySelector('[class*="artifact"][class*="loading"], [class*="artifact"][class*="progress"], [class*="generating"]');
                    
                    // Check for "thinking" or "writing" status text
                    const statusText = document.querySelector('[class*="status"], [class*="thinking"]');
                    const isThinking = statusText && (statusText.textContent.includes('thinking') || statusText.textContent.includes('writing') || statusText.textContent.includes('Generating'));
                    
                    if (stopButton && stopButton.offsetParent !== null) {
                        return { isTyping: true, provider: 'claude' };
                    }
                    if (streamingIndicator) {
                        return { isTyping: true, provider: 'claude' };
                    }
                    if (loadingSpinner && loadingSpinner.offsetParent !== null) {
                        return { isTyping: true, provider: 'claude' };
                    }
                    if (artifactProgress) {
                        return { isTyping: true, provider: 'claude' };
                    }
                    if (isThinking) {
                        return { isTyping: true, provider: 'claude' };
                    }
                }
                
                // Perplexity typing detection
                if (host.includes('perplexity')) {
                    // 1. Stop button (most reliable — only appears during generation)
                    const stopButton = document.querySelector('button[aria-label="Stop"]');
                    if (stopButton && stopButton.offsetParent !== null) {
                        return { isTyping: true, provider: 'perplexity' };
                    }
                    
                    // 2. "Searching" text/indicator
                    const searchingIndicator = document.querySelector('[data-testid*="searching"]');
                    if (searchingIndicator && searchingIndicator.offsetParent !== null) {
                        return { isTyping: true, provider: 'perplexity' };
                    }
                    
                    // 3. Active spinners ONLY inside the answer area (not sidebar/nav/ads)
                    const answerArea = document.querySelector('[class*="prose"], [class*="answer"], main');
                    if (answerArea) {
                        const spinners = answerArea.querySelectorAll('.animate-spin, [class*="animate-pulse"]');
                        for (const sp of spinners) {
                            if (sp.offsetParent !== null) {
                                return { isTyping: true, provider: 'perplexity' };
                            }
                        }
                    }
                    
                    // 4. Streaming/thinking dots (tight selectors only)
                    const thinkingDots = document.querySelector('[class*="thinking"], [class*="generating"], [class*="streaming"]');
                    if (thinkingDots && thinkingDots.offsetParent !== null && !thinkingDots.closest('nav, header, [class*="sidebar"]')) {
                        return { isTyping: true, provider: 'perplexity' };
                    }
                    
                    // 5. Step counter — only match active "Searching/Reading/Analyzing" text
                    //    (NOT [class*="source"] which matches the permanent Sources section)
                    const stepIndicators = document.querySelectorAll('[class*="step"]');
                    for (const si of stepIndicators) {
                        const text = si.textContent || '';
                        if ((text.includes('Searching') || text.includes('Reading') || text.includes('Analyzing') || text.includes('Thinking')) && si.offsetParent !== null) {
                            return { isTyping: true, provider: 'perplexity' };
                        }
                    }

                    // 5. Deep Research specific indicators
                    // We check for text that indicates active research or report generation
                    const bodyText = document.body.innerText;
                    const isResearching = bodyText.includes('Deep research in progress') || 
                                          bodyText.includes('Researching...') ||
                                          bodyText.includes('Thinking...') ||
                                          bodyText.includes('Sourcing...') ||
                                          bodyText.includes('Generating report');
                    
                    // 6. SVG animation inside answer area only
                    if (answerArea) {
                        const animatedSvg = answerArea.querySelector('svg[class*="animate"], circle[class*="animate"], svg.animate-spin');
                        if (animatedSvg && animatedSvg.offsetParent !== null) {
                            return { isTyping: true, provider: 'perplexity' };
                        }
                    }
                }

                
                // Gemini typing detection — check response completion via action buttons
                if (host.includes('gemini') || host.includes('google')) {
                    // APPROACH: Gemini shows action buttons (👍👎🔄📋) ONLY when response is DONE
                    // If we find a response area WITHOUT these buttons → still generating
                    
                    // 1. Check for stop button (visible during generation)
                    const allButtons = document.querySelectorAll('button');
                    for (const btn of allButtons) {
                        const label = (btn.getAttribute('aria-label') || '').toLowerCase();
                        if ((label.includes('stop') || label.includes('cancel')) && btn.offsetParent !== null) {
                            return { isTyping: true, provider: 'gemini' };
                        }
                    }
                    
                    // 2. Check for mat-spinner
                    const matSpinner = document.querySelector('mat-spinner');
                    if (matSpinner && matSpinner.offsetParent !== null) {
                        return { isTyping: true, provider: 'gemini' };
                    }
                    
                    // 3. Check for "Answer now" text (only present during thinking phase)
                    for (const btn of allButtons) {
                        const text = btn.textContent.trim();
                        if (text === 'Answer now' && btn.offsetParent !== null) {
                            return { isTyping: true, provider: 'gemini' };
                        }
                    }
                    
                    // 4. Check for active thinking/streaming indicators  
                    const thinkLabels = document.querySelectorAll('[class*="thinking"], [class*="Thinking"]');
                    for (const el of thinkLabels) {
                        if (el.offsetParent !== null && el.textContent.includes('hinking')) {
                            return { isTyping: true, provider: 'gemini' };
                        }
                    }
                    
                    // 5. Response completion check: find last response container
                    //    If it exists but has NO action buttons (👍👎) → still generating
                    const responseContainers = document.querySelectorAll(
                        'model-response, .model-response-text, [class*="response-container"], message-content, .message-content'
                    );
                    if (responseContainers.length > 0) {
                        const lastResp = responseContainers[responseContainers.length - 1];
                        // Action buttons have thumbs up/down icons — check for them
                        const actionBtns = lastResp.parentElement ?
                            lastResp.parentElement.querySelectorAll('button[aria-label*="ood"], button[aria-label*="ad"], button[aria-label*="opy"], button[aria-label*="hare"], button[aria-label*="odify"], button[aria-label*="etry"]') :
                            lastResp.querySelectorAll('button');
                        // If we have the response container but < 2 action buttons → still generating
                        if (actionBtns.length < 2) {
                            // Double-check: make sure this isn't an old completed response
                            // by checking if the text is very short (thinking placeholder)
                            const text = lastResp.textContent.trim();
                            if (text.length < 100 || text.includes('Answer now') || text.includes('Refining') || text.includes('Analyzing')) {
                                return { isTyping: true, provider: 'gemini' };
                            }
                        }
                    }
                }
                
                return { isTyping: false };
            })()
        `);

        return result;
    } catch (e) {
        return { isTyping: false, error: e.message };
    }
}

// NOTE: getResponseWithTypingStatus is defined above (near line 1193)
// with full fingerprint capture logic. Do NOT redefine it here.


function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// IPC Handlers for UI

ipcMain.handle('get-settings', () => {
    return loadSettings();
});

ipcMain.handle('save-settings', (event, settings) => {
    saveSettings(settings);
    return { success: true };
});

ipcMain.handle('save-enabled-providers', () => {
    const settings = loadSettings();
    saveEnabledProviders(settings);
    return { success: true };
});

ipcMain.handle('init-provider', async (event, provider) => {
    try {
        // Restore backed up cookies before creating the view
        const config = browserManager.providers[provider];
        if (config) {
            const ses = session.fromPartition(config.partition, { cache: true });
            const restored = await restoreCookies(provider, ses);
            if (restored) {
                console.log(`[${provider}] Cookies restored from backup`);
            }
        }

        const view = browserManager.createView(provider);
        // Same reason as the IPC initProvider action: createView does not attach.
        browserManager.attachView(view);
        return { success: true, provider };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

ipcMain.handle('show-provider', async (event, provider) => {
    try {
        const bounds = await mainWindow.webContents.executeJavaScript(`
            (function() {
                const container = document.getElementById('browser-container');
                if (container) {
                    const rect = container.getBoundingClientRect();
                    return {
                        x: Math.round(rect.left),
                        y: Math.round(rect.top),
                        width: Math.round(rect.width),
                        height: Math.round(rect.height)
                    };
                }
                return { x: 0, y: 100, width: 1200, height: 700 };
            })()
        `);

        browserManager.showProvider(provider, bounds);
        return { success: true, provider };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

ipcMain.handle('hide-browser', () => {
    browserManager.hideCurrentView();
    return { success: true };
});

ipcMain.handle('check-login-status', async (event, provider) => {
    try {
        const loggedIn = await browserManager.isLoggedIn(provider);
        return { success: true, provider, loggedIn };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

ipcMain.handle('reload-provider', async (event, provider) => {
    try {
        await browserManager.reload(provider);
        return { success: true, provider };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

ipcMain.handle('get-mcp-config', () => {
    const resourcesPath = process.resourcesPath || path.join(__dirname, '..');
    const unpackedPath = path.join(resourcesPath, 'app.asar.unpacked', 'src', 'mcp-server-v3.js');

    const isDev = !app.isPackaged;
    const serverPath = isDev
        ? path.join(__dirname, '..', 'src', 'mcp-server-v3.js')
        : unpackedPath;

    return {
        mcpServers: {
            'proxima': {
                command: 'node',
                args: [serverPath.replace(/\\/g, '/')]
            }
        }
    };
});

ipcMain.handle('copy-to-clipboard', (event, text) => {
    clipboard.writeText(text);
    return { success: true };
});

ipcMain.handle('open-external', (event, url) => {
    shell.openExternal(url);
    return { success: true };
});

ipcMain.handle('get-ipc-port', () => {
    const settings = loadSettings();
    return settings.ipcPort || 19222;
});

// Open provider in system browser (for login when embedded browser is blocked)
ipcMain.handle('open-in-system-browser', (event, provider) => {
    const urls = {
        perplexity: 'https://www.perplexity.ai/',
        chatgpt: 'https://chat.openai.com/',
        claude: 'https://claude.ai/',
        gemini: 'https://gemini.google.com/'
    };
    if (urls[provider]) {
        shell.openExternal(urls[provider]);
        return { success: true, provider };
    }
    return { success: false, error: 'Unknown provider' };
});

// Cookie-based Authentication for Gemini etc.

ipcMain.handle('set-cookies', async (event, provider, cookiesJson) => {
    try {
        const config = browserManager.providers[provider];
        if (!config) {
            return { success: false, error: 'Unknown provider' };
        }

        // Parse cookies from JSON (exported from cookie extensions)
        let cookies;
        try {
            cookies = JSON.parse(cookiesJson);
        } catch (e) {
            return { success: false, error: 'Invalid JSON format. Please paste valid cookie JSON.' };
        }

        if (!Array.isArray(cookies)) {
            return { success: false, error: 'Cookies should be an array. Try exporting from EditThisCookie or Cookie-Editor extension.' };
        }

        // Get the session for this provider
        const ses = session.fromPartition(config.partition, { cache: true });

        // An empty array is an explicit "clear this provider's jar", which is the
        // documented recovery for a poisoned partition. A non-empty import is validated
        // BEFORE anything is removed.
        const explicitClear = cookies.length === 0;
        const valid = [];
        let rejected = 0;
        if (!explicitClear) {
            for (const cookie of cookies) {
                if (!cookie || typeof cookie !== 'object') { rejected++; continue; }
                const name = String(cookie.name || '').trim();
                const domain = String(cookie.domain || '').trim();
                if (!name || typeof cookie.value !== 'string' || !domain) { rejected++; continue; }
                // Volatile Cloudflare/Datadog cookies are bound to the browser session
                // that created them; replaying one poisons the provider view.
                if (isVolatileCookie(name)) { rejected++; continue; }
                // A mixed export must not write cookies for unrelated sites into this
                // partition, and must not be able to clear them either.
                if (!providerAllowsCookieDomain(provider, domain)) { rejected++; continue; }
                valid.push(cookie);
            }
            if (!valid.length) {
                return {
                    success: false,
                    error: 'No valid ' + provider + ' cookies in the import. Nothing was changed. ' +
                        'Expected domains: ' + (PROVIDER_COOKIE_DOMAINS[provider] || []).join(', ') + '.',
                    rejected
                };
            }
        }

        // Replace only this provider's cookies, not every cookie in the partition.
        const removable = (await ses.cookies.get({}))
            .filter((c) => providerAllowsCookieDomain(provider, c.domain));
        // Snapshot so a set that fails for every cookie can restore the old session
        // instead of leaving the provider logged out.
        const snapshot = removable.map((c) => ({
            name: c.name, value: c.value, domain: c.domain, path: c.path,
            secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite,
            expirationDate: c.expirationDate
        }));
        for (const cookie of removable) {
            try {
                await ses.cookies.remove(cookieUrl(cookie), cookie.name);
            } catch (e) {
                // Ignore individual cookie removal errors.
            }
        }

        // Calculate default expiration: 1 year from now (in seconds since epoch)
        // Short expiry (like 2 days) causes random logouts - use long expiry
        const oneYearFromNow = Math.floor(Date.now() / 1000) + (365 * 24 * 60 * 60);

        let setCount = 0;
        let errorCount = 0;
        for (const cookie of valid) {
            try {
                const cookieDetails = {
                    url: cookieUrl(cookie),
                    name: cookie.name,
                    value: cookie.value,
                    domain: cookie.domain,
                    path: cookie.path || '/',
                    secure: cookie.secure !== false,
                    httpOnly: cookie.httpOnly === true,
                    sameSite: cookie.sameSite || 'no_restriction',
                    // IMPORTANT: Always set an expirationDate! Without it, cookies
                    // become session cookies and get deleted on app close.
                    expirationDate: (cookie.expirationDate && cookie.expirationDate > Date.now() / 1000)
                        ? cookie.expirationDate
                        : oneYearFromNow
                };
                await ses.cookies.set(cookieDetails);
                setCount++;
            } catch (e) {
                console.error(`[Cookie] Failed to set cookie ${cookie.name}:`, e.message);
                errorCount++;
            }
        }

        if (!explicitClear && setCount === 0) {
            for (const c of snapshot) {
                try {
                    await ses.cookies.set({
                        url: cookieUrl(c), name: c.name, value: c.value, domain: c.domain,
                        path: c.path || '/', secure: c.secure !== false,
                        httpOnly: c.httpOnly === true, sameSite: c.sameSite || 'no_restriction',
                        ...(c.expirationDate ? { expirationDate: c.expirationDate } : {})
                    });
                } catch (e) { /* best effort */ }
            }
            await ses.cookies.flushStore();
            return {
                success: false,
                error: 'No cookies could be imported; the previous ' + provider + ' session was restored.',
                setCount, errorCount, rejected
            };
        }

        console.log(`[Cookie] ${explicitClear ? 'Cleared' : 'Set'} ${explicitClear ? removable.length : setCount} ` +
            `cookies for ${provider}, ${errorCount} failed, ${rejected} rejected`);

        // Backup cookies to file for restoration on next app start
        await backupCookies(provider, ses);

        // Flush cookies to disk immediately
        await ses.cookies.flushStore();

        // Reload the provider view to apply cookies
        const view = browserManager.views.get(provider);
        if (view && !view.webContents.isDestroyed()) {
            await view.webContents.loadURL(config.url);
        }

        return {
            success: true,
            message: explicitClear
                ? `Cleared ${removable.length} ${provider} cookies. Reloading...`
                : `Successfully set ${setCount} cookies.` +
                    (errorCount > 0 ? ` (${errorCount} failed)` : '') +
                    (rejected > 0 ? ` (${rejected} irrelevant cookie(s) skipped)` : '') +
                    ' Reloading...',
            setCount: explicitClear ? 0 : setCount,
            cleared: explicitClear ? removable.length : 0,
            errorCount,
            rejected
        };
    } catch (e) {
        console.error('[Cookie] Error:', e);
        return { success: false, error: e.message };
    }
});

ipcMain.handle('get-cookies', async (event, provider) => {
    try {
        const config = browserManager.providers[provider];
        if (!config) {
            return { success: false, error: 'Unknown provider' };
        }

        const ses = session.fromPartition(config.partition, { cache: true });
        const cookies = await ses.cookies.get({});

        // Suffix match, not includes(): "evil-openai.com" contains "openai.com" but is
        // not the provider's domain.
        const filteredCookies = cookies.filter((c) => providerAllowsCookieDomain(provider, c.domain));

        return {
            success: true,
            cookies: filteredCookies,
            count: filteredCookies.length
        };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// File Reference Feature

let fileReferenceEnabled = true;

ipcMain.handle('set-file-reference-enabled', (event, enabled) => {
    fileReferenceEnabled = enabled;
    console.log('[FileReference] File reference:', enabled ? 'ENABLED' : 'DISABLED');
    return { success: true, enabled };
});

ipcMain.handle('get-file-reference-enabled', () => {
    return { success: true, enabled: fileReferenceEnabled };
});

// REST API Server Toggle

ipcMain.handle('set-rest-api-enabled', (event, enabled) => {
    const settings = loadSettings();
    settings.restApiEnabled = enabled;
    saveSettings(settings);

    if (enabled) {
        if (!isRestAPIRunning()) {
            startRestAPI();
        }
        console.log('[REST API] ⚡ REST API ENABLED — http://localhost:3210');
    } else {
        stopRestAPI();
        console.log('[REST API] ⏹ REST API DISABLED');
    }
    return { success: true, enabled, running: isRestAPIRunning() };
});

ipcMain.handle('get-rest-api-enabled', () => {
    const settings = loadSettings();
    return { success: true, enabled: !!settings.restApiEnabled, running: isRestAPIRunning() };
});

ipcMain.handle('install-cli', async () => {
    try {
        const { exec } = require('child_process');

        // CLI path: works in both dev (npm start) and installed (.exe) mode
        const asarPath = path.join(app.getAppPath() + '.unpacked', 'cli', 'proxima-cli.cjs');
        const devPath = path.join(app.getAppPath(), 'cli', 'proxima-cli.cjs');
        const cliSource = fs.existsSync(asarPath) ? asarPath : devPath;

        // Bin directory in user's AppData
        const binDir = path.join(app.getPath('userData'), 'bin');
        fs.mkdirSync(binDir, { recursive: true });

        // Create proxima.cmd wrapper
        fs.writeFileSync(path.join(binDir, 'proxima.cmd'), `@echo off\r\nnode "${cliSource}" %*`);

        // Add to user PATH via PowerShell
        const escaped = binDir.replace(/\\/g, '\\\\');
        const ps = `$p=[Environment]::GetEnvironmentVariable('Path','User');if($p -notlike '*${escaped}*'){[Environment]::SetEnvironmentVariable('Path',$p+';${escaped}','User')}`;
        await new Promise((resolve) => {
            exec(`powershell -NoProfile -Command "${ps}"`, { windowsHide: true }, () => resolve());
        });

        return { success: true, path: binDir };
    } catch (err) {
        console.error('[CLI Install]', err.message);
        return { success: false, error: err.message };
    }
});

ipcMain.handle('is-cli-installed', () => {
    const binDir = path.join(app.getPath('userData'), 'bin');
    const cmdPath = path.join(binDir, 'proxima.cmd');
    return fs.existsSync(cmdPath);
});

ipcMain.handle('uninstall-cli', async () => {
    try {
        const { exec } = require('child_process');
        const binDir = path.join(app.getPath('userData'), 'bin');
        const cmdPath = path.join(binDir, 'proxima.cmd');

        // Delete proxima.cmd
        if (fs.existsSync(cmdPath)) fs.unlinkSync(cmdPath);

        // Remove from user PATH via PowerShell
        const escaped = binDir.replace(/\\/g, '\\\\');
        const ps = `$p=[Environment]::GetEnvironmentVariable('Path','User');$p=($p -split ';'|Where-Object{$_ -ne '${escaped}'})-join';';[Environment]::SetEnvironmentVariable('Path',$p,'User')`;
        await new Promise((resolve) => {
            exec(`powershell -NoProfile -Command "${ps}"`, { windowsHide: true }, () => resolve());
        });

        return { success: true };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

// ─── Qwen attachments (API path, not DOM) ────────────
// uploadFileToProvider below drives the page's composer: find the hidden
// input[type=file], hand it a DataTransfer, let the site's own JS upload it. That
// cannot work for Qwen. The Qwen engine builds its request body itself and posts it
// with fetch, so a file sitting in the composer is invisible to it — the upload
// would appear to succeed and the model would never see the file.
//
// The real path is getstsToken -> PUT to Alibaba OSS -> name the object in
// messages[0].files. See providers/qwen-upload.cjs for why the PUT is done from
// Node rather than in-page.
const _qwenPendingAttachments = [];
// What the last claude send attached, so the IPC reply can report it.
let _claudeUploadSummary = null;


/**
 * Upload local files to ChatGPT and return descriptors for the send.
 *
 * Four steps per file, three of which must be issued from the page (cookie + bearer
 * auth); only the byte PUT escapes, straight from disk to Azure. See
 * providers/chatgpt-upload.cjs for the captured flow and why the app's
 * upload_reservations call is deliberately skipped.
 *
 * Every file is validated before any byte goes out, for the same reason as the Qwen
 * path: failing on file 2 after file 1 has uploaded leaves a half-attached turn with
 * no way for the caller to tell which part landed.
 */
async function uploadAttachmentsToChatGPT(filePaths) {
    const webContents = browserManager.getWebContents('chatgpt');
    if (!webContents) throw new Error('Provider chatgpt not initialized');

    const paths = (Array.isArray(filePaths) ? filePaths : [filePaths]).filter(Boolean);
    if (!paths.length) return [];

    const kinds = paths.map((p) => chatgptUpload.classify(p));
    const stats = paths.map((p) => chatgptUpload.validate(p));

    const out = [];
    for (let i = 0; i < paths.length; i++) {
        const name = path.basename(paths[i]);
        const size = stats[i].size;
        const kind = kinds[i];

        const created = await webContents.executeJavaScript(
            `window.__proximaChatGPT.createUpload(${JSON.stringify({ name, size, mime: kind.mime })})`);
        if (!created || !created.uploadUrl || !created.fileId) {
            throw new Error(`ChatGPT: no upload URL returned for ${name}`);
        }

        const t0 = Date.now();
        await chatgptUpload.putToBlob(created.uploadUrl, paths[i], size, kind.mime);
        await webContents.executeJavaScript(
            `window.__proximaChatGPT.finalizeUpload(${JSON.stringify({ fileId: created.fileId, name, mime: kind.mime })})`);

        // Informational only — a turn can reference the file without it, so a failure
        // here must not discard an upload that already succeeded.
        const info = await webContents.executeJavaScript(
            `window.__proximaChatGPT.uploadedFileInfo(${JSON.stringify(created.fileId)})`).catch(() => null);

        // Dimensions are read locally because /simple does not return them and the
        // captured client sends them in both the pointer and the descriptor.
        const dims = kind.isImage ? chatgptUpload.imageSize(paths[i], kind.mime) : null;
        if (kind.isImage && !dims) {
            console.log(`[ChatGPT] ${name}: could not read image dimensions — omitting them`);
        }

        console.log(`[ChatGPT] attached ${name} — ${kind.mime}, ` +
            `${(size / 1024 / 1024).toFixed(2)}MB, ${Date.now() - t0}ms`);

        out.push({
            fileId: created.fileId,
            name, size,
            mime: kind.mime,
            isImage: kind.isImage,
            width: dims ? dims.width : null,
            height: dims ? dims.height : null,
            libraryFileId: (info && info.library_file_id) || null
        });
    }
    return out;
}

async function uploadAttachmentsToQwen(filePaths, model) {
    const webContents = browserManager.getWebContents('qwen');
    if (!webContents) throw new Error('Provider qwen not initialized');

    const paths = (Array.isArray(filePaths) ? filePaths : [filePaths]).filter(Boolean);
    if (!paths.length) return [];

    // Classify and size-check the whole batch before a single byte goes out. Failing
    // on file 2 after file 1 has already uploaded would leave a half-attached turn
    // with no way for the caller to tell which part landed.
    const kinds = paths.map((p) => qwenUpload.classify(p));
    const stats = paths.map((p, i) => qwenUpload.validate(p, kinds[i]));
    qwenUpload.validateBatch(kinds);

    // Pre-flight the model against the media types. A text-only model
    // (qwen3.7-max declares modality ["text"]) accepts the upload, accepts the send,
    // and never looks at the file — no error on any layer. Checking here rather than
    // at send time means a 226MB video is not pushed before we find out.
    const support = await webContents.executeJavaScript(
        `window.__proximaQwen.checkAttachmentSupport(${JSON.stringify(model || null)}, ${JSON.stringify(kinds.map((k) => k.fileClass))})`
    );
    if (support && support.unverified) {
        console.log(`[Qwen] model "${support.model}" not in the local roster — sending anyway, letting the server judge`);
    }

    const descriptors = [];
    for (let i = 0; i < paths.length; i++) {
        const name = path.basename(paths[i]);
        const meta = { filename: name, filesize: String(stats[i].size), filetype: kinds[i].stsType };
        // Issued from the page: baxia-signed path, cookie-authed session.
        const sts = await webContents.executeJavaScript(
            `window.__proximaQwen.getUploadToken(${JSON.stringify(meta)})`
        );
        if (!sts || !sts.accessKeyId) {
            throw new Error(`Qwen: no upload token returned for ${name}`);
        }
        const t0 = Date.now();
        await qwenUpload.putToOss(sts, paths[i], stats[i].size, kinds[i].mime);
        console.log(`[Qwen] attached ${name} — ${kinds[i].fileClass}, ` +
            `${(stats[i].size / 1024 / 1024).toFixed(2)}MB, ${Date.now() - t0}ms`);
        // One token, one PUT. The web app fires getstsToken and the upload TWICE per
        // file (a double-firing effect in its uploader) and then references only the
        // second file_id, orphaning the first. Not protocol — do not copy it.
        descriptors.push(qwenUpload.buildDescriptor(
            sts, paths[i], stats[i].size, kinds[i], stats[i].mtimeMs));
    }
    return descriptors;
}

/** Paths the caller wants attached, from either the new or the legacy field. */
function qwenAttachmentPaths(data) {
    const out = [];
    if (Array.isArray(data.attachments)) out.push(...data.attachments);
    else if (data.attachments) out.push(data.attachments);
    if (data.filePath) out.push(data.filePath);
    return out.filter(Boolean);
}

// ─── ChatGPT generated images ────────────────────
// ChatGPT returns a generated image as a POINTER, on a message whose author.role is
// "tool" rather than "assistant" — which is why these were silently dropped: the
// extractor's role filter excluded the whole message before any content parsing ran.
//
// Resolving a pointer is a two-hop affair, and the hops have different auth needs:
//   hop 1  GET /backend-api/files/download/{id}?conversation_id=…  needs the session
//          bearer (cookies alone return 404) — done in the page by the engine, so the
//          token never leaves it.
//   hop 2  GET the returned download_url — needs NO auth at all; it is self-signed.
// Hop 2 is therefore done here, streaming to disk, exactly as the Qwen media path does.
//
// THE SIGNED URL EXPIRES IN UNDER THREE MINUTES. Measured: fetched fine twice
// immediately, then 403 "File stream access denied" 173 seconds later. So this runs
// immediately after the send returns and never stores a link for later.
const chatgptMediaDir = path.join(userDataPath, 'chatgpt-media');

async function saveChatGPTImages(conversationId) {
    let raw = null;
    try {
        raw = await browserManager.executeScript('chatgpt',
            'window.__proximaChatGPT && window.__proximaChatGPT.lastImages ? ' +
            'JSON.stringify(window.__proximaChatGPT.lastImages()) : "[]"');
    } catch (e) {
        console.error('[ChatGPTMedia] could not read image list: ' + e.message);
        return [];
    }
    let list = [];
    try { list = JSON.parse(raw) || []; } catch (e) { list = []; }
    if (!list.length) return [];

    const dir = path.join(chatgptMediaDir, conversationId || 'unknown');
    try {
        fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
        console.error('[ChatGPTMedia] cannot create ' + dir + ': ' + e.message +
            ' — ' + list.length + ' generated image(s) NOT saved');
        return list.map((m) => ({ id: m.id, error: 'directory not writable: ' + e.message }));
    }

    const out = [];
    for (let i = 0; i < list.length; i++) {
        const img = list[i];
        // The engine already failed to resolve this one; carry the reason rather than
        // dropping the entry, so a missing image is never silently absent.
        if (img.error || !img.base64) {
            out.push({ id: img.id, error: img.error || 'no image bytes returned' });
            continue;
        }
        const ext = (String(img.mimeType || 'image/png').split('/')[1] || 'png')
            .replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'png';
        const dest = path.join(dir, 'gen-' + Date.now() + '-' + (i + 1) + '.' + ext);
        try {
            // The bytes already came back from the page, base64, because the asset URL
            // is only fetchable from there — no download happens here at all.
            const buf = Buffer.from(img.base64, 'base64');
            fs.writeFileSync(dest, buf);
            out.push({
                id: img.id, localPath: dest, bytes: buf.length,
                width: img.width, height: img.height, kind: ext, genId: img.genId
            });
            console.log('[ChatGPTMedia] saved ' + path.basename(dest) + ' (' + buf.length + ' bytes)');
        } catch (e) {
            // A 403 here almost certainly means the signature aged out between resolve
            // and fetch. Say that, rather than leaving a bare HTTP code.
            console.error('[ChatGPTMedia] FAILED to save ' + img.id + ': ' + e.message);
            out.push({ id: img.id, error: e.message });
        }
    }
    return out;
}

// ─── Qwen generated media ────────────────────────
// Generated images and video come back as SIGNED cdn.qwenlm.ai URLs carrying 400+ chars
// of signature, and qwenprotocol.md §14.2 records that the signature EXPIRES. A URL is
// therefore not a deliverable: an agent that comes back to it later gets nothing, and the
// path cannot be reconstructed without the query. So the asset is pulled to disk while
// the link is still good, exactly as Claude artifacts are, and the caller is handed a
// local path.
//
// Fetched with net.request from the main process rather than through the page: the URL is
// self-authenticating, so no cookies are needed, and this streams to disk instead of
// pushing a multi-megabyte body through executeJavaScript as base64 — the same reason
// uploads avoid that route.
const qwenMediaDir = path.join(userDataPath, 'qwen-media');

/**
 * Download one asset to disk.
 *
 * `partition` matters for ChatGPT and is the difference between 200 and 403. Its
 * signed asset URLs are served from chatgpt.com behind Cloudflare, which refuses
 * requests that do not look like a browser. Measured on one URL seconds apart:
 *   in-page fetch WITH cookies   200
 *   in-page fetch WITHOUT cookies 200   <- so it is not the cookies
 *   plain node https              403
 *   plain node + UA + Referer     403   <- and not the headers either
 * Electron's net IS Chromium's network stack, so issuing the request on the
 * provider's own session passes where Node cannot. Qwen's CDN does not care and
 * passes either way, which is why this only surfaced with ChatGPT.
 */
function downloadQwenMedia(url, destPath, partition) {
    return new Promise((resolve, reject) => {
        let req;
        // electronNet, NOT net. This file imports Node's socket module as `net` and
        // Electron's HTTP client as `electronNet` (see the destructure at the top), so
        // `net.request` here would be a TypeError at the first generated image.
        try {
            const opts = { method: 'GET', url: url };
            if (partition) opts.session = session.fromPartition(partition);
            req = electronNet.request(opts);
        }
        catch (e) { return reject(e); }
        const chunks = [];
        let bytes = 0;
        req.on('response', (res) => {
            if (res.statusCode !== 200) {
                // Drain, or the socket is left half-open.
                res.on('data', () => { });
                res.on('end', () => reject(new Error('HTTP ' + res.statusCode)));
                return;
            }
            res.on('data', (c) => { chunks.push(c); bytes += c.length; });
            res.on('end', () => {
                try {
                    fs.writeFileSync(destPath, Buffer.concat(chunks));
                    resolve(bytes);
                } catch (e) { reject(e); }
            });
        });
        req.on('error', reject);
        req.end();
    });
}

/**
 * Save whatever a generation turn produced. Returns [] when the turn generated nothing,
 * which is the common case — this runs on every Qwen send.
 *
 * Never throws: a download failure must not fail a send whose image already exists
 * server-side. The failure is reported per-file instead, because "no media" and "media we
 * could not fetch" are different facts and collapsing them is how a generated asset
 * would go missing silently.
 */
async function saveQwenMedia(media, chatId) {
    if (!Array.isArray(media) || !media.length) return [];
    const wanted = media.filter((m) => m && m.primary && m.url);
    if (!wanted.length) return [];
    const dir = path.join(qwenMediaDir, chatId || 'unknown');
    try {
        fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
        console.error('[QwenMedia] cannot create ' + dir + ': ' + e.message +
            ' — ' + wanted.length + ' generated file(s) NOT saved');
        return wanted.map((m) => ({ url: m.url, error: 'directory not writable: ' + e.message }));
    }
    const out = [];
    for (let i = 0; i < wanted.length; i++) {
        const m = wanted[i];
        // The signed URL's basename is a server-side id, so a readable local name is
        // composed instead. Extension comes from the path, never the query string.
        const ext = (m.ext || 'bin').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'bin';
        const base = 'gen-' + String(Date.now()) + '-' + (i + 1) + '.' + ext;
        const dest = path.join(dir, base);
        try {
            const bytes = await downloadQwenMedia(m.url, dest);
            out.push({ url: m.url, localPath: dest, bytes: bytes, kind: ext, from: m.from });
            console.log('[QwenMedia] saved ' + base + ' (' + bytes + ' bytes) from ' + m.from);
        } catch (e) {
            console.error('[QwenMedia] FAILED to fetch ' + m.url.slice(0, 80) + '…: ' + e.message);
            out.push({ url: m.url, error: e.message, from: m.from });
        }
    }
    return out;
}

// ─── Qwen response evidence ──────────────────────
// Qwen reasons ONLY when feature_config.thinking_enabled is set, and the engine does
// `!!o.thinking` — so a payload that simply omits the flag runs qwen3.8-max unreasoned
// and looks, from out here, exactly like one that did think. That is not a theory: the
// automation review loop, the repair loop and the QA video reviewer each shipped in that
// state and nobody could tell, because the answers still arrived and still read fine.
//
// The cure is evidence rather than trust. `phases` is a tally of every SSE phase the
// stream carried, and `thinking_summary` appears there if and only if the model actually
// produced reasoning. So the answer comes back with proof attached and a caller can
// ASSERT it reasoned instead of assuming its own request took effect.
//
// Compacted on the way out: phases carry up to three 600-char raw frame samples each,
// which are for debugging at the engine, not for every consumer of every reply.
async function readQwenMeta(session) {
    const raw = await browserManager.executeScript('qwen',
        `window.__proximaQwen && window.__proximaQwen.lastMeta ? JSON.stringify(window.__proximaQwen.lastMeta(${JSON.stringify(session || null)}) || null) : null`)
        .catch(() => null);
    let m = null;
    try { m = raw ? JSON.parse(raw) : null; } catch (e) { m = null; }
    if (!m) return null;
    const phases = {};
    if (m.phases && typeof m.phases === 'object') {
        for (const k of Object.keys(m.phases)) {
            phases[k] = (m.phases[k] && m.phases[k].n) || 0;
        }
    }
    return {
        responseId: m.responseId || null,
        model: m.model || null,
        chatType: m.chatType || null,
        finished: !!m.finished,
        usage: m.usage || null,
        phases,
        // Titles plus a bounded excerpt. The full thought is a summary already, but an
        // unbounded field on every reply is how a response payload quietly turns into
        // a megabyte.
        thinking: Array.isArray(m.thinking) ? m.thinking.map((t) => ({
            title: (t && t.title) || '',
            thought: String((t && t.thought) || '').slice(0, 2000)
        })) : [],
        // Generated images/video. Kept whole rather than summarised — these are
        // signed URLs with an expiry, and truncating one makes it unusable.
        media: Array.isArray(m.media) ? m.media : [],
        dropped: m.dropped || 0,
        dupChunks: m.dupChunks || 0,
        restartFromStart: m.restartFromStart || 0,
        turns: m.turns || 1
    };
}

/** True only when the stream actually carried reasoning frames. */
function qwenDidThink(meta) {
    return !!(meta && meta.phases && meta.phases.thinking_summary > 0);
}


// ─── Claude attachments ──────────────────────────
// Files are uploaded at ATTACH time, not send time: the file goes up first and the
// completion request only references what is already on the server. That is why this
// has to materialise the conversation before uploading — the upload URL contains the
// conversation uuid.
//
// Deliberately NOT routed through uploadFileToProvider. That helper drives the page
// composer, and Claude sends by API, so a file parked in the composer is invisible to
// the request — the same silent drop Qwen had.
async function uploadAttachmentsToClaude(filePaths, promptPreview) {
    const webContents = browserManager.getWebContents('claude');
    if (!webContents) throw new Error('Provider claude not initialized');

    const paths = (Array.isArray(filePaths) ? filePaths : [filePaths]).filter(Boolean);
    if (!paths.length) return null;

    // Validate everything before a single byte goes out.
    paths.forEach((f) => claudeUpload.validate(f));

    const orgId = await webContents.executeJavaScript('window.__proximaClaude.getOrgId()');
    const convId = await webContents.executeJavaScript(
        `window.__proximaClaude.ensureConversation(${JSON.stringify(String(promptPreview || 'proxima').slice(0, 50))})`);
    if (!orgId || !convId) throw new Error('Claude: could not resolve org/conversation for upload');

    const ses = session.fromPartition('persist:claude', { cache: true });
    const uploads = [];
    for (const f of paths) {
        const t0 = Date.now();
        const u = await claudeUpload.uploadOne(electronNet.request, ses, orgId, convId, f);
        console.log(`[Claude] uploaded ${u.name} — file_kind=${u.fileKind}, ` +
            `${(u.bytes / 1024).toFixed(1)}KB, ${Date.now() - t0}ms`);
        uploads.push(u);
    }
    const slots = claudeUpload.toCompletionSlots(uploads);
    return { conversationId: convId, files: slots.files, attachments: slots.attachments, summary: slots.summary };
}

// ─── Claude sandbox reconciliation ───────────────
// THE GAP THIS CLOSES. The stream announces a file only when the model calls
// `create_file`. A file the model EDITS instead is written by a different sandbox tool,
// emits no create_file block, and so the send path reports zero artifacts while the file
// sits in the sandbox fully intact. Measured: create a file, then edit it in the next
// turn — turn 2 reported 0 artifacts and the edit was simply never transported.
//
// wiggle/list-files does see it. An edit bumps BOTH size and created_at (12 -> 24 bytes,
// created_at moved 09:39:35 -> 09:39:48 on the probe), so a before/after diff identifies
// exactly which files a turn touched without trusting any clock: we compare the
// conversation's own listing against itself.
//
// Deliberately a DIFF and not a bulk pull. The obvious workaround — download every
// output — does work, and it is what a caller is reduced to today, but a real
// conversation here holds 60+ outputs, so it means dozens of downloads and dozens of
// local rewrites to catch one edited file. This pulls only what changed.
//
// The listing is EVENTUALLY CONSISTENT: immediately after the turn it still showed the
// pre-edit size, and caught up a few seconds later. So it polls, and stops the moment it
// sees a change rather than always waiting out the deadline.
const CLAUDE_RECONCILE_MS = 25000;      // ceiling; the observed lag was ~6s
const CLAUDE_RECONCILE_EVERY = 1500;
// Only used when the expected size cannot be predicted: refuse to trust a "settled"
// listing until this much of the window has elapsed. Stability alone was reached in
// under 3s on a file that was still stale, while the real lag ran to ~13s.
const CLAUDE_RECONCILE_FLOOR_MS = 10000;
// Tools that only READ. A turn using nothing else wrote nothing, so it can skip the
// listing entirely and pay no latency at all. Anything not on this list is treated as a
// possible write, because guessing wrong in that direction only costs one HTTP call,
// while guessing wrong the other way loses a file silently.
// Every one of these was observed on the wire in this session, not guessed:
//   [create_file]  [str_replace]  [view,str_replace,create_file]  [memory_read,create_file]
// `view` reads a file, `memory_read` reads memory, `present_files` surfaces something
// already written. None of them can change a file's bytes, so none should trigger a
// reconciliation or veto a size prediction. Anything NOT listed here is still treated as
// a possible write, because being wrong that way costs one listing call while being wrong
// the other way loses a file silently.
//
// A short list here has a real cost: an unlisted non-writing tool makes an ordinary turn
// pay the full reconciliation window. So if you see an unfamiliar name in the `toolCalls`
// field of a send response, it belongs in this list or in the writing set below.
const CLAUDE_READ_ONLY_TOOLS = ['view', 'memory_read', 'present_files'];
// Hard ceiling on files pulled per turn. The reconciliation normally narrows to the paths
// the tool calls named, but a writing tool that names NO path falls back to a full
// before/after diff — and with no baseline to diff against, "everything changed". One
// real conversation here holds 60+ outputs, and quietly downloading all of them is the
// exact behaviour this whole feature exists to avoid. Truncation is reported, never
// silent.
const CLAUDE_RECONCILE_MAX_FILES = 5;

async function claudeListOutputs(cid, attempts) {
    const raw = await browserManager.executeScript('claude',
        `window.__proximaClaude.listArtifacts(${JSON.stringify(cid)}, ${attempts || 1})` +
        `.then(function(x){return JSON.stringify(x);}).catch(function(){return "[]";})`)
        .catch(() => '[]');
    let files = [];
    try { files = JSON.parse(raw) || []; } catch (e) { files = []; }
    return files.filter((f) => f && f.kind === 'output');
}

/** path -> fingerprint, so "changed" needs no clock and no server cooperation. */
function claudeFingerprint(files) {
    const m = {};
    for (const f of files) m[f.path] = String(f.bytes) + '|' + String(f.createdAt);
    return m;
}

/**
 * Sandbox paths named by this turn's tool calls. `str_replace` — the tool that performs
 * an edit, confirmed on the wire as {path, description, old_str, new_str} — names the
 * file outright, so the changed file is usually known without inferring it from the
 * listing. Used to NARROW the download set: a conversation here holds 60+ outputs, and
 * pulling files this turn never touched is the waste that made the bulk-download
 * workaround unpleasant in the first place.
 *
 * Never the sole signal. A tool that writes without naming a path — a raw shell write —
 * would go invisible again, which is this same bug in a new costume.
 */
function claudeToolPaths(toolCalls) {
    const out = {};
    for (const t of (toolCalls || [])) {
        const p = t && t.input && t.input.path;
        if (typeof p === 'string' && p) out[p] = true;
    }
    return out;
}

/** One file's contents out of a conversation's sandbox, or null. */
async function downloadClaudeFile(cid, filePath) {
    return browserManager.executeScript('claude',
        'window.__proximaClaude.downloadArtifact(' + JSON.stringify(filePath) + ', ' +
        JSON.stringify(cid) + ')')
        .catch(() => null);
}

/** True when the turn used a tool that might have written to the sandbox. */
function claudeTouchedFiles(toolCalls) {
    if (!Array.isArray(toolCalls) || !toolCalls.length) return false;
    return toolCalls.some((t) => t && CLAUDE_READ_ONLY_TOOLS.indexOf(t.name) === -1);
}

/**
 * The size a file MUST end up at, derived from the tool calls themselves, or null when it
 * cannot be derived.
 *
 * This exists because every observational signal lies for a while. After an edit the
 * sandbox listing bumped created_at but kept reporting the OLD size, the download endpoint
 * served the OLD body, and — the part that defeated the first two attempts — the listing
 * then sat perfectly STABLE on that old size across consecutive polls. Detection said
 * "changed", stability said "settled", byte-matching said "consistent", and all three were
 * describing a stale file. Two stale sources corroborate each other; three do too.
 *
 * So stop observing and start predicting. str_replace swaps old_str for new_str, so the
 * result is exactly previous + (new_str - old_str) bytes. create_file sets an absolute
 * size. Both are known from the stream, before the sandbox is asked anything. Polling to a
 * number the tool call itself dictates cannot be fooled by a lagging endpoint.
 */
function claudeExpectedBytes(filePath, baselineBytes, toolCalls) {
    let size = typeof baselineBytes === 'number' ? baselineBytes : null;
    let sawAny = false;
    for (const t of (toolCalls || [])) {
        if (!t || !t.input || t.input.path !== filePath) continue;
        const b = t.inputBytes || {};
        if (t.name === 'create_file') {
            if (typeof b.file_text !== 'number') return null;
            size = b.file_text;
            sawAny = true;
        } else if (t.name === 'str_replace') {
            if (size === null) return null;
            if (typeof b.old_str !== 'number' || typeof b.new_str !== 'number') return null;
            size = size + (b.new_str - b.old_str);
            sawAny = true;
        } else if (CLAUDE_READ_ONLY_TOOLS.indexOf(t.name) !== -1) {
            // A read cannot change the size, so it must not veto the prediction. This is
            // not a corner case: `view` carries the SAME `path` as the edit, and the model
            // views a file before editing it as a matter of course. Treating a read as
            // unpredictable therefore disabled prediction on virtually every real edit —
            // measured on a live run whose tools were ["view","str_replace","create_file"],
            // where the prediction bailed and the weak fallback happened to be slow enough
            // to get the right answer anyway. Right answer, wrong mechanism.
            continue;
        } else {
            // An unrecognised tool may have written anything. Refuse to predict rather
            // than predict wrongly — the caller falls back to waiting it out.
            return null;
        }
    }
    return sawAny ? size : null;
}

/**
 * Files this turn created or modified that the stream never announced. Returns entries
 * shaped like stream artifacts so they merge straight into saveClaudeArtifacts.
 *
 * Never throws: a reconciliation failure must not fail a send whose answer is already in
 * hand — it degrades to the old behaviour and says so in the log.
 */
async function reconcileClaudeArtifacts(cid, before, streamArtifacts, toolCalls) {
    if (!cid) return [];
    if (!claudeTouchedFiles(toolCalls)) return [];

    // What the stream delivered, and how big it was. The size matters: a turn can
    // create_file a path and then str_replace the SAME path, in which case the stream
    // holds the file as it was before the edit. Treating "the stream mentioned it" as
    // "the stream delivered it" would then hand over the pre-edit body and call it done.
    const streamBytes = {};
    for (const a of (streamArtifacts || [])) {
        if (a && a.path) streamBytes[a.path] = Buffer.byteLength(a.fileText || '', 'utf8');
    }

    const baseFiles = Array.isArray(before) ? before : [];
    const baseFp = claudeFingerprint(baseFiles);
    const baseSize = {};
    for (const f of baseFiles) baseSize[f.path] = f.bytes;
    const hadBaseline = baseFiles.length > 0;

    // What we are waiting FOR, per path, computed before the sandbox is consulted.
    const named = claudeToolPaths(toolCalls);
    const expected = {};
    for (const p of Object.keys(named)) {
        expected[p] = claudeExpectedBytes(p, baseSize[p], toolCalls);
    }
    // A path counts as already delivered only when the stream's copy is the size the tool
    // calls say the file should now be. Same size, nothing to do; different size, the
    // stream's copy is out of date and the sandbox has the real one.
    const done = (p) => streamBytes[p] !== undefined &&
        (typeof expected[p] !== 'number' || streamBytes[p] === expected[p]);
    const targets = Object.keys(expected).filter((p) =>
        typeof expected[p] === 'number' && !done(p));

    const deadline = Date.now() + CLAUDE_RECONCILE_MS;
    let changed = [];
    let met = false;
    try {
        let prev = null;
        for (;;) {
            const now = await claudeListOutputs(cid, 1);
            const fp = claudeFingerprint(now);
            const size = {};
            for (const f of now) size[f.path] = f.bytes;

            if (targets.length) {
                // The strong path: wait for the exact predicted size on every target.
                met = targets.every((p) => size[p] === expected[p]);
                changed = now.filter((f) => targets.indexOf(f.path) !== -1);
            } else {
                // No prediction available. Fall back to the weaker signal, but require a
                // real elapsed floor first — the measured lag ran to ~13s, and stability
                // alone was reached in under 3s while the file was still stale.
                //
                // `|| !hadBaseline` used to sit on the end of this, and it was wrong: an
                // empty baseline is NOT a licence to trust the first read, because a
                // listing that has not caught up looks exactly like one with nothing in
                // it. Measured — turn 1 created an 18B file and was served from the
                // stream, so nothing ever waited for the listing; turn 2's baseline
                // snapshot therefore came back empty, the prediction had no previous size
                // to work from, this branch accepted the first read, and the 18B PRE-EDIT
                // body was handed over at 8.1s and NOT flagged, because the stale listing
                // and the stale download agreed with each other again.
                changed = now.filter((f) => baseFp[f.path] !== fp[f.path]);
                const waitedEnough = Date.now() >= deadline - CLAUDE_RECONCILE_FLOOR_MS;
                const stable = !!prev && changed.every((f) => prev[f.path] === fp[f.path]);
                // Settled means settled either way: files changed and stopped moving, or
                // the floor passed and nothing changed at all. The second case is what
                // keeps a tool that wrote nothing from burning the whole window.
                met = waitedEnough && (changed.length ? stable : true);
            }
            if (met || Date.now() >= deadline) break;
            prev = fp;
            await sleep(CLAUDE_RECONCILE_EVERY);
        }
        if (!met && (changed.length || targets.length)) {
            console.error('[Artifacts] sandbox never reached the expected state for ' + cid +
                ' within ' + (CLAUDE_RECONCILE_MS / 1000) + 's' +
                (targets.length ? ' (wanted ' + targets.map((p) =>
                    p.split('/').pop() + '=' + expected[p] + 'B').join(', ') + ')' : '') +
                ' — a recovered copy may lag the real file');
        }
    } catch (e) {
        console.error('[Artifacts] reconciliation could not list ' + cid + ': ' + e.message +
            ' — falling back to stream-captured artifacts only');
        return [];
    }

    let missing = changed.filter((f) => !done(f.path));
    if (Object.keys(named).length) {
        const narrowed = missing.filter((f) => named[f.path]);
        // Narrow only if it leaves something. A tool naming a path we cannot match must
        // not suppress a file the diff genuinely found.
        if (narrowed.length) missing = narrowed;
    }
    if (!missing.length) return [];
    // Cap, and SAY SO when it bites. Newest first, so if a turn somehow implicates more
    // files than a turn plausibly touches, the ones it most likely just wrote are kept.
    if (missing.length > CLAUDE_RECONCILE_MAX_FILES) {
        missing.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        const dropped = missing.slice(CLAUDE_RECONCILE_MAX_FILES);
        missing = missing.slice(0, CLAUDE_RECONCILE_MAX_FILES);
        console.error('[Artifacts] ' + (dropped.length + missing.length) + ' files looked changed, ' +
            'which is more than a single turn plausibly writes — capped at ' +
            CLAUDE_RECONCILE_MAX_FILES + '. NOT fetched: ' +
            dropped.map((f) => f.name).join(', ') +
            '. Use the claude_artifacts tool if one of those is the file you wanted.');
    }
    console.log('[Artifacts] ' + missing.length + ' file(s) changed in the sandbox that the ' +
        'stream never announced (' + missing.map((f) => f.name).join(', ') + ') — tools used: ' +
        (toolCalls || []).map((t) => t.name).join(', '));

    const out = [];
    for (const f of missing) {
        // Prefer the predicted size; fall back to whatever the listing now claims.
        const want = typeof expected[f.path] === 'number' ? expected[f.path] : f.bytes;
        let text = null;
        for (let attempt = 0; attempt < 4; attempt++) {
            text = await downloadClaudeFile(cid, f.path);
            if (typeof text !== 'string') break;
            if (typeof want !== 'number') break;
            if (Buffer.byteLength(text, 'utf8') === want) break;
            console.error('[Artifacts] ' + f.path + ' downloaded ' +
                Buffer.byteLength(text, 'utf8') + 'B, expected ' + want +
                'B — download is behind, retrying');
            await sleep(CLAUDE_RECONCILE_EVERY);
        }
        if (typeof text === 'string') {
            const stale = typeof want === 'number' && Buffer.byteLength(text, 'utf8') !== want;
            if (stale) {
                console.error('[Artifacts] ' + f.path + ' is still ' +
                    Buffer.byteLength(text, 'utf8') + 'B against an expected ' + want +
                    'B after retries — saved anyway, and flagged stale');
            }
            out.push({
                path: f.path, fileText: text, description: f.contentType,
                viaListing: true, stale: stale
            });
        } else {
            console.error('[Artifacts] ' + f.path + ' changed but could not be downloaded');
        }
    }
    return out;
}

// ─── Claude artifacts ────────────────────────────
// An artifact is a file the model wrote in its sandbox; the content arrives inside
// the completion stream (see providers/claude-engine.js). Returning it as a string
// through the MCP layer would be useless for anything sizeable, so it is written to
// disk and the caller is handed real paths it can open, diff and edit with ordinary
// tools. That is also what makes an artifact usable by an agent rather than just
// readable by a human.
const claudeArtifactDir = path.join(userDataPath, 'claude-artifacts');

function saveClaudeArtifacts(artifacts, conversationId) {
    if (!Array.isArray(artifacts) || !artifacts.length) return [];
    const dir = path.join(claudeArtifactDir, conversationId || 'unknown');
    // A failed mkdir used to return [] — indistinguishable from "the model produced
    // no artifacts". So a disk-full or permission problem would report the turn as
    // having generated nothing, and the caller would believe it. This function exists
    // because files nobody is told about are the same as files that were lost; failing
    // silently here is that same bug with a different cause. Found in code review of
    // 5702d3a9.
    try {
        fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
        console.error('[Artifacts] cannot create ' + dir + ': ' + e.message +
            ' — ' + artifacts.length + ' artifact(s) from this turn were NOT saved');
        return [{ error: 'artifact directory not writable: ' + e.message,
                  dir: dir, unsaved: artifacts.length }];
    }
    const saved = [];
    for (const a of artifacts) {
        try {
            // The model picks a virtual sandbox path (/mnt/user-data/outputs/x.html).
            // Only the basename is used, so a path it invents can never escape the
            // artifact directory.
            const base = path.basename(String(a.path || 'artifact')).replace(/[^\w.\-]/g, '_');
            const local = path.join(dir, base || 'artifact');
            fs.writeFileSync(local, a.fileText || '', 'utf8');
            saved.push({
                path: a.path, localPath: local, bytes: (a.fileText || '').length,
                description: a.description || null,
                // How it was found. A file recovered from the sandbox listing is one the
                // stream never mentioned — worth surfacing, because that is the class of
                // file that used to go missing entirely.
                via: a.viaListing ? 'listing' : 'stream'
            });
        } catch (e) {
            console.error('[Claude] failed to save artifact ' + a.path + ': ' + e.message);
        }
    }
    if (saved.length) {
        console.log('[Claude] saved ' + saved.length + ' artifact(s) to ' + dir);
    }
    return saved;
}

// Check if file is attached in chat
async function checkFileAttachment(provider) {
    const webContents = browserManager.getWebContents(provider);
    if (!webContents) return false;

    return await webContents.executeJavaScript(`
        (function() {
            const indicators = [
                '[data-testid*="attachment"]',
                '[data-testid*="file"]',
                '[aria-label*="attachment"]',
                '[aria-label*="file"]',
                '[aria-label*="Remove"]',
                '.attachment',
                '.file-chip',
                'button[aria-label*="Remove"]',
                '[data-filename]',
                '.uploaded-file',
                '[data-testid="file-thumbnail"]',
                '[data-testid="composer-attachment"]',
                '.file-preview-container'
            ];
            
            for (const sel of indicators) {
                if (document.querySelector(sel)) {
                    console.log('[FileCheck] Found:', sel);
                    return true;
                }
            }
            return false;
        })()
    `);
}

// Upload file to AI provider chat using file input manipulation
async function uploadFileToProvider(provider, filePath) {
    // Loads the provider if it was unloaded to reclaim memory. Auth survives in the
    // persist: partition, so this costs a page load and nothing else.
    const webContents = await browserManager.ensureProvider(provider);
    if (!webContents) {
        throw new Error(`Provider ${provider} could not be loaded`);
    }



    if (!fs.existsSync(filePath)) {
        throw new Error(`File not found: ${filePath}`);
    }

    // Check file size limit (25MB max to avoid memory issues with base64)
    const fileStats = fs.statSync(filePath);
    const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25MB
    if (fileStats.size > MAX_FILE_SIZE) {
        throw new Error(`File too large: ${(fileStats.size / 1024 / 1024).toFixed(1)}MB. Maximum is 25MB.`);
    }

    const fileName = path.basename(filePath);
    const fileBuffer = fs.readFileSync(filePath);
    const fileBase64 = fileBuffer.toString('base64');
    const fileMimeType = getMimeType(filePath);

    console.log(`[FileReference] Uploading ${fileName} via file input method...`);

    // Method 1: Find and click attach button, then set file input
    const uploadResult = await webContents.executeJavaScript(`
        (async function() {
            const fileName = ${JSON.stringify(fileName)};
            const fileBase64 = ${JSON.stringify(fileBase64)};
            const fileMimeType = ${JSON.stringify(fileMimeType)};
            

            
            // Convert base64 to File
            function base64ToFile(base64, filename, mimeType) {
                const byteCharacters = atob(base64);
                const byteNumbers = new Array(byteCharacters.length);
                for (let i = 0; i < byteCharacters.length; i++) {
                    byteNumbers[i] = byteCharacters.charCodeAt(i);
                }
                const byteArray = new Uint8Array(byteNumbers);
                const blob = new Blob([byteArray], { type: mimeType });
                return new File([blob], filename, { type: mimeType });
            }
            
            const file = base64ToFile(fileBase64, fileName, fileMimeType);

            
            // Create DataTransfer with file
            const dataTransfer = new DataTransfer();
            dataTransfer.items.add(file);
            
            const host = window.location.host;
            let fileInput = null;
            let attachButton = null;
            
            // Find file input or attach button based on provider
            if (host.includes('claude')) {
                // Claude: Look for attach button first
                attachButton = document.querySelector('button[aria-label*="Attach"], button[aria-label*="attach"], button[aria-label*="Add"]');
                if (attachButton) {

                    attachButton.click();
                    await new Promise(r => setTimeout(r, 500));
                }
                fileInput = document.querySelector('input[type="file"]');
            } else if (host.includes('chatgpt')) {
                attachButton = document.querySelector('button[aria-label*="Attach"], button[data-testid*="attach"]');
                if (attachButton) {

                    attachButton.click();
                    await new Promise(r => setTimeout(r, 500));
                }
                fileInput = document.querySelector('input[type="file"]');
            } else if (host.includes('gemini')) {
                // Gemini: Use clipboard paste (Ctrl+V) since no hidden file input exists

                
                // Focus the input area first
                const inputArea = document.querySelector('rich-textarea, .ql-editor, [contenteditable="true"], textarea');
                if (inputArea) {
                    inputArea.focus();
                    inputArea.click();

                    
                    // Create clipboard data with file
                    const clipboardData = new DataTransfer();
                    clipboardData.items.add(file);
                    
                    // Create and dispatch paste event
                    const pasteEvent = new ClipboardEvent('paste', {
                        bubbles: true,
                        cancelable: true,
                        clipboardData: clipboardData
                    });
                    
                    inputArea.dispatchEvent(pasteEvent);

                    
                    // Wait 2 seconds for file to be ready (simple and reliable)
                    await new Promise(r => setTimeout(r, 2000));
                    
                    // Re-focus input
                    inputArea.focus();
                    inputArea.click();
                    
                    return {
                        success: true,
                        fileName,
                        mimeType: fileMimeType,
                        fileAttached: true,
                        method: 'clipboard-paste'
                    };
                } else {

                    return { success: false, error: 'Input area not found', fileAttached: false };
                }
            } else if (host.includes('perplexity')) {
                // Perplexity: Click attach button first, then find file input
                attachButton = document.querySelector('button[aria-label*="Attach"], button[aria-label*="attach"], button[aria-label*="Upload"], button[aria-label*="Add file"], [data-testid*="attach"]');
                if (attachButton) {

                    attachButton.click();
                    await new Promise(r => setTimeout(r, 500));
                }
                fileInput = document.querySelector('input[type="file"]');
            }
            
            // If no file input found, search all inputs
            if (!fileInput) {

                const allInputs = document.querySelectorAll('input[type="file"]');

                fileInput = allInputs[0];
            }
            
            if (!fileInput) {

                return { success: false, error: 'No file input found', fileAttached: false };
            }
            

            
            // Set files on input
            fileInput.files = dataTransfer.files;
            
            // Dispatch events
            fileInput.dispatchEvent(new Event('input', { bubbles: true }));
            fileInput.dispatchEvent(new Event('change', { bubbles: true }));
            

            
            // Wait for upload
            await new Promise(r => setTimeout(r, 2000));
            
            // Check if attached
            const indicators = [
                '[data-testid*="attachment"]',
                '[data-testid*="file"]',
                '[aria-label*="Remove"]',
                '.attachment',
                '.file-chip',
                '[data-filename]',
                '.uploaded-file',
                '[data-testid="file-thumbnail"]',
                '[data-testid="composer-attachment"]'
            ];
            
            let fileAttached = false;
            for (const sel of indicators) {
                if (document.querySelector(sel)) {

                    fileAttached = true;
                    break;
                }
            }
            
            return {
                success: true,
                fileName,
                mimeType: fileMimeType,
                fileAttached,
                method: 'file-input'
            };
        })()
    `);


    return uploadResult;
}

function getMimeType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
        '.txt': 'text/plain',
        '.js': 'text/javascript',
        '.ts': 'text/typescript',
        '.jsx': 'text/javascript',
        '.tsx': 'text/typescript',
        '.py': 'text/x-python',
        '.html': 'text/html',
        '.css': 'text/css',
        '.json': 'application/json',
        '.md': 'text/markdown',
        '.xml': 'text/xml',
        '.yaml': 'text/yaml',
        '.yml': 'text/yaml',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.pdf': 'application/pdf',
        '.doc': 'application/msword',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.xls': 'application/vnd.ms-excel',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.csv': 'text/csv',
        '.zip': 'application/zip'
    };
    return mimeTypes[ext] || 'application/octet-stream';
}

// App Lifecycle

app.whenReady().then(createWindow);

// Backup all cookies before quitting
app.on('before-quit', async (event) => {
    if (browserManager && !browserManager.isDestroyed) {
        for (const provider of browserManager.getInitializedProviders()) {
            try {
                const config = browserManager.providers[provider];
                if (config) {
                    const ses = session.fromPartition(config.partition, { cache: true });
                    await ses.cookies.flushStore();
                    await backupCookies(provider, ses);
                }
            } catch (e) {
                console.error(`[Quit] Cookie backup failed for ${provider}:`, e.message);
            }
        }
        console.log('[Quit] All cookies backed up');
    }
});

app.on('window-all-closed', () => {
    if (ipcServer) {
        ipcServer.close();
    }
    stopRestAPI();
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

app.on('activate', () => {
    if (mainWindow === null) {
        createWindow();
    }
});

// Handle certificate errors for some AI sites
app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
    // Allow certificate for known AI provider domains
    const trustedDomains = ['perplexity.ai', 'openai.com', 'chatgpt.com', 'claude.ai', 'anthropic.com', 'gemini.google.com', 'accounts.google.com'];
    const urlObj = new URL(url);
    if (trustedDomains.some(domain => urlObj.hostname.includes(domain))) {
        event.preventDefault();
        callback(true);
    } else {
        callback(false);
    }
});
