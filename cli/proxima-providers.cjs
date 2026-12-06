#!/usr/bin/env node
'use strict';

/**
 * proxima-providers - load/unload provider tabs to reclaim RAM.
 *
 * A provider tab is a full Chromium renderer running that vendor's app. Auth lives in
 * the persist: session partition, not in the renderer, so unloading one frees the
 * memory WITHOUT logging out; the next message loads it again by itself.
 *
 * usage:
 *   node cli/proxima-providers.cjs list
 *   node cli/proxima-providers.cjs load chatgpt
 *   node cli/proxima-providers.cjs unload claude qwen
 *   node cli/proxima-providers.cjs lean chatgpt     # unload everything except chatgpt
 *   node cli/proxima-providers.cjs lean             # unload every loaded provider
 *
 * npm:
 *   npm run providers -- list
 *   npm run providers -- unload claude qwen
 *   npm run lean -- chatgpt
 *
 * --json prints one machine-readable object for scripts/agents.
 */

const net = require('net');
const proximaPort = require('../scripts/lib/proxima-port.cjs');

const PROVIDERS = ['chatgpt', 'claude', 'gemini', 'perplexity', 'qwen'];
const EXIT = { OK: 0, ERROR: 1, USAGE: 2 };

function usage() {
    return [
        'proxima-providers - load/unload provider tabs to reclaim RAM',
        '',
        'USAGE',
        '  proxima-providers list',
        '  proxima-providers load <provider...>|all',
        '  proxima-providers unload <provider...>',
        '  proxima-providers lean [keep...]',
        '',
        'PROVIDERS  ' + PROVIDERS.join(', '),
        '',
        'Unloading does not log out. A provider loads again on its next message.',
        'lean <keep> unloads every loaded provider except the named one.',
        '',
        'OPTIONS',
        '  --json    machine-readable output',
        '  --port N  override IPC port discovery',
        '',
        'EXAMPLES (PowerShell)',
        '  .\\proxima-providers.ps1 list',
        '  .\\proxima-providers.ps1 lean chatgpt',
        '  .\\proxima-providers.ps1 unload claude qwen',
        '  npm run providers -- list',
        '  npm run lean -- chatgpt',
    ].join('\n');
}

function fail(msg, code = EXIT.ERROR) {
    process.stderr.write(String(msg) + '\n');
    return code;
}

function ipc(port, action, provider, data, timeoutMs = 30000) {
    return new Promise((resolve) => {
        const socket = net.createConnection({ port, host: '127.0.0.1' });
        let buffer = '';
        let settled = false;
        const done = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { socket.destroy(); } catch (e) { /* ignore */ }
            resolve(result);
        };
        const timer = setTimeout(() => {
            done({ success: false, error: `Timed out after ${timeoutMs}ms talking to port ${port}` });
        }, timeoutMs);
        socket.on('connect', () => {
            socket.write(JSON.stringify({ requestId: 1, action, provider, data }) + '\n');
        });
        socket.on('data', (chunk) => {
            buffer += chunk.toString('utf8');
            const line = buffer.split('\n').find((l) => l.trim());
            if (!line) return;
            try { done(JSON.parse(line)); }
            catch (e) { done({ success: false, error: 'Invalid IPC reply: ' + line.slice(0, 200) }); }
        });
        socket.on('error', (e) => done({ success: false, error: e.message }));
    });
}

async function connect() {
    const found = await proximaPort.discover(null, 4000);
    return found.port;
}

function validate(names) {
    const bad = names.filter((n) => PROVIDERS.indexOf(n) === -1);
    if (bad.length) {
        return `Unknown provider${bad.length > 1 ? 's' : ''}: ${bad.join(', ')}. Known: ${PROVIDERS.join(', ')}`;
    }
    return null;
}

function memoryLine(mem) {
    if (!mem || typeof mem !== 'object') return 'Memory: unavailable';
    const by = mem.byType || {};
    const parts = Object.keys(by).map((k) => `${k} ${by[k]} MB`);
    return `Memory: ${mem.totalMB} MB across ${mem.processes || '?'} process(es)` +
        (parts.length ? `\n  ${parts.join(' | ')}` : '') +
        `\n  loaded: ${(mem.loadedProviders || []).join(', ') || 'none'}`;
}

async function list(port, asJson) {
    const status = await ipc(port, 'getStatus', null, {}, 15000);
    if (!status.success) return fail(status.error || 'getStatus failed');
    const mem = await ipc(port, 'memory', null, {}, 15000);
    const loaded = status.providers || [];

    if (asJson) {
        console.log(JSON.stringify({
            success: true,
            activeProvider: status.activeProvider,
            loaded,
            memory: mem.memory || null
        }, null, 2));
        return EXIT.OK;
    }

    console.log('Proxima providers');
    for (const p of PROVIDERS) {
        console.log(`  ${loaded.indexOf(p) === -1 ? '[ ]' : '[x]'} ${p}`);
    }
    console.log('');
    console.log(memoryLine(mem.memory));
    return EXIT.OK;
}

async function load(port, names, asJson) {
    if (!names.length) return fail('load needs at least one provider (or "all")', EXIT.USAGE);
    if (names.length === 1 && names[0] === 'all') names = PROVIDERS.slice();
    const bad = validate(names);
    if (bad) return fail(bad, EXIT.USAGE);

    const results = [];
    for (const p of names) {
        const r = await ipc(port, 'initProvider', p, {}, 60000);
        results.push({ provider: p, success: !!r.success, error: r.error || null });
    }
    const mem = await ipc(port, 'memory', null, {}, 15000);
    const failed = results.filter((r) => !r.success);

    if (asJson) {
        console.log(JSON.stringify({ success: failed.length === 0, results, memory: mem.memory || null }, null, 2));
        return failed.length ? EXIT.ERROR : EXIT.OK;
    }
    for (const r of results) {
        console.log(`  ${r.success ? 'loaded  ' : 'FAILED  '} ${r.provider}${r.error ? ' - ' + r.error : ''}`);
    }
    console.log('');
    console.log(memoryLine(mem.memory));
    return failed.length ? EXIT.ERROR : EXIT.OK;
}

async function unload(port, names, asJson) {
    if (!names.length) return fail('unload needs at least one provider', EXIT.USAGE);
    const bad = validate(names);
    if (bad) return fail(bad, EXIT.USAGE);

    const r = await ipc(port, 'unloadProvider', null, { providers: names }, 60000);
    if (!r.success) return fail(r.error || 'unloadProvider failed');
    const mem = await ipc(port, 'memory', null, {}, 15000);

    if (asJson) {
        console.log(JSON.stringify({ success: true, unloaded: r.unloaded || [], reports: r.reports || [], memory: mem.memory || null }, null, 2));
        return EXIT.OK;
    }
    for (const report of (r.reports || [])) {
        console.log(`  unloaded  ${report.provider} (${(report.steps || []).join(', ')})`);
    }
    if (!(r.reports || []).length) console.log('  nothing was loaded');
    console.log('');
    console.log(memoryLine(mem.memory));
    return EXIT.OK;
}

async function lean(port, keep, asJson) {
    const bad = validate(keep);
    if (bad) return fail(bad, EXIT.USAGE);

    const status = await ipc(port, 'getStatus', null, {}, 15000);
    if (!status.success) return fail(status.error || 'getStatus failed');
    const keepSet = new Set(keep);
    const targets = (status.providers || []).filter((p) => !keepSet.has(p));
    if (!targets.length) {
        const mem = await ipc(port, 'memory', null, {}, 15000);
        if (asJson) {
            console.log(JSON.stringify({ success: true, unloaded: [], memory: mem.memory || null }, null, 2));
        } else {
            console.log('Already lean; nothing to unload.');
            console.log('');
            console.log(memoryLine(mem.memory));
        }
        return EXIT.OK;
    }
    return unload(port, targets, asJson);
}

(async () => {
    const argv = process.argv.slice(2);
    const asJson = argv.includes('--json');
    const portFlag = argv.indexOf('--port');
    const explicitPort = portFlag === -1 ? null : Number(argv[portFlag + 1]);
    const words = argv.filter((a, i) => {
        if (a.startsWith('--')) return false;
        if (portFlag !== -1 && i === portFlag + 1) return false;
        return true;
    });
    const cmd = (words.shift() || 'list').toLowerCase();

    if (cmd === 'help' || cmd === '-h') {
        console.log(usage());
        process.exit(EXIT.OK);
    }

    let port;
    try {
        port = explicitPort || await connect();
    } catch (e) {
        process.exit(fail('Proxima is not reachable: ' + e.message));
    }

    let code;
    try {
        if (cmd === 'list' || cmd === 'status') code = await list(port, asJson);
        else if (cmd === 'load') code = await load(port, words, asJson);
        else if (cmd === 'unload') code = await unload(port, words, asJson);
        else if (cmd === 'lean') code = await lean(port, words, asJson);
        else {
            console.error(`Unknown command "${cmd}".\n`);
            console.log(usage());
            code = EXIT.USAGE;
        }
    } catch (e) {
        code = fail(e && e.message ? e.message : String(e));
    }
    process.exit(code);
})();
