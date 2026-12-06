'use strict';

/**
 * ChatGPT orchestration transport test.
 *
 * The live chatgpt.com session is an external dependency; this test pins the protocol
 * the engine now speaks so a regression is caught without a browser:
 *
 *   /backend-api/sentinel/chat-requirements  -> requirements token
 *   /backend-api/f/conversation/prepare      -> conduit token
 *   /backend-api/f/conversation              -> SSE reply + conversation_id
 *
 * It also checks the two properties the supervisor depends on: the default is
 * gpt-6-pro at ultra, and a pinned conversation is loaded and chained from its
 * current leaf rather than from a random parent.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const ENGINE = path.join(__dirname, '..', '..', 'electron', 'providers', 'chatgpt-engine.js');
const CONV = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function sse(events) {
    const body = events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('') +
        'data: [DONE]\n\n';
    return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
    });
}

function json(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
        status,
        headers: { 'content-type': 'application/json' }
    });
}

function assistant(text, id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') {
    return {
        message: {
            id,
            author: { role: 'assistant' },
            channel: 'final',
            content: { content_type: 'text', parts: [text] }
        }
    };
}

function makeEngine(options = {}) {
    const calls = [];
    const fetch = async (url, opts = {}) => {
        const u = String(url);
        const body = opts.body ? JSON.parse(opts.body) : null;
        calls.push({ url: u, method: opts.method || 'GET', headers: opts.headers || {}, body });
        if (u === '/api/auth/session') {
            return json({ accessToken: 'test-token', account: { id: 'acct-test' } });
        }
        if (u === '/backend-api/sentinel/chat-requirements') {
            return json({ token: 'requirements-token' });
        }
        if (u === '/backend-api/f/conversation/prepare') {
            if (options.prepareStatus) return json({ error: 'no' }, options.prepareStatus);
            if (options.prepareFails) return json({ error: 'no' }, 500);
            if (options.ultraRejected && body && body.thinking_effort === 'ultra') {
                return json({ error: 'unknown thinking_effort' }, 400);
            }
            return json({ status: 'ok', conduit_token: 'conduit-token' });
        }
        if (u === '/backend-api/f/conversation') {
            if (options.delta) {
                var deltaEvents = [
                    { type: 'resume_conversation_token', conversation_id: CONV },
                    {
                        v: {
                            message: {
                                id: 'delta-message',
                                author: { role: 'assistant' },
                                channel: 'final',
                                content: { content_type: 'text', parts: [''] }
                            }
                        },
                        c: 0
                    },
                    { type: 'message_marker', marker: 'final_channel_token' }
                ];
                if (options.deltaReplace) {
                    deltaEvents.push({
                        o: 'patch',
                        v: [{ p: '/message/content/parts/0', o: 'append', v: 'PONG' }]
                    });
                    deltaEvents.push({
                        o: 'patch',
                        v: [{ p: '/message/content/parts/0', o: 'replace', v: options.reply || 'PONG2' }]
                    });
                } else if (options.deltaRemove) {
                    deltaEvents.push({
                        o: 'patch',
                        v: [{ p: '/message/content/parts/0', o: 'append', v: options.reply || 'PONG' }]
                    });
                    deltaEvents.push({
                        o: 'patch',
                        v: [{ p: '/message/content/parts/0', o: 'remove', v: 'DELETE' }]
                    });
                } else {
                    deltaEvents.push({
                        o: 'patch',
                        v: [{ p: '/message/content/parts/0', o: 'append', v: options.reply || 'DELTA' }]
                    });
                }
                deltaEvents.push({ type: 'message_stream_complete' });
                return sse(deltaEvents);
            }
            return sse([
                { conversation_id: CONV },
                assistant(options.reply || 'PONG')
            ]);
        }
        if (u === '/backend-api/conversation') {
            return sse([
                { conversation_id: CONV },
                assistant(options.reply || 'PONG')
            ]);
        }
        if (u.startsWith('/backend-api/conversation/')) {
            if (options.conversationFails) {
                return json({ detail: { code: 'conversation_inaccessible' } }, 404);
            }
            return json({
                current_node: 'leaf-1',
                mapping: {
                    'leaf-1': { message: { id: 'leaf-1', author: { role: 'assistant' } } }
                }
            });
        }
        throw new Error('unexpected fetch: ' + u);
    };

    const sandbox = {
        window: null,
        document: {
            cookie: 'oai-did=device-test; other=x',
            querySelectorAll: () => []
        },
        navigator: {
            userAgent: 'test-agent',
            language: 'en-US',
            languages: ['en-US'],
            hardwareConcurrency: 8
        },
        screen: { width: 1920, height: 1080 },
        performance: { now: () => Date.now(), memory: { jsHeapSizeLimit: 4294705152 } },
        crypto,
        TextEncoder,
        TextDecoder,
        AbortController,
        setTimeout,
        clearTimeout,
        fetch,
        console: { log() {}, warn() {}, error() {} },
        location: { pathname: '/', href: 'https://chatgpt.com/' },
        Intl,
        Date,
        Math,
        JSON,
        Object,
        Array,
        String,
        Number,
        Boolean,
        RegExp,
        Promise,
        Error,
        btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
        atob: (s) => Buffer.from(s, 'base64').toString('binary')
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(ENGINE, 'utf8'), sandbox, { filename: 'chatgpt-engine.js' });
    return { api: sandbox.window.__proximaChatGPT, calls };
}

test('default send uses gpt-6-pro at ultra through the conduit flow', async () => {
    const { api, calls } = makeEngine();
    const reply = await api.send('Reply with PONG only.', {});

    assert.equal(reply, 'PONG');
    assert.equal(api.conversationId(), CONV);

    const prepare = calls.find((c) => c.url === '/backend-api/f/conversation/prepare');
    assert.ok(prepare, 'prepare call missing');
    assert.equal(prepare.body.model, 'gpt-6-pro');
    assert.equal(prepare.body.thinking_effort, 'ultra');
    assert.equal(prepare.body.parent_message_id, 'client-created-root');

    const send = calls.find((c) => c.url === '/backend-api/f/conversation');
    assert.ok(send, 'new endpoint missing');
    assert.equal(send.headers['x-conduit-token'], 'conduit-token');
    assert.equal(send.body.model, 'gpt-6-pro');
    assert.equal(send.body.thinking_effort, 'ultra');
    assert.equal(send.body.parent_message_id, 'client-created-root');
    assert.equal(send.body.messages[0].content.parts[0], 'Reply with PONG only.');
});

test('an account that rejects ultra falls back to max instead of failing', async () => {
    const { api, calls } = makeEngine({ ultraRejected: true, reply: 'FALLBACK' });
    const reply = await api.send('ultra turn', {});
    assert.equal(reply, 'FALLBACK');

    const prepares = calls.filter((c) => c.url === '/backend-api/f/conversation/prepare');
    assert.ok(prepares.length >= 2, 'expected an ultra attempt and a max retry');
    assert.equal(prepares[0].body.thinking_effort, 'ultra');
    assert.equal(prepares[prepares.length - 1].body.thinking_effort, 'max');
});

test('delta-encoded stream yields the final answer, not the reasoning patches', async () => {
    const { api } = makeEngine({ delta: true, reply: 'DELTA' });
    const reply = await api.send('delta turn', {});
    assert.equal(reply, 'DELTA');
    assert.equal(api.conversationId(), CONV);
});

test('a replace patch replaces the part instead of appending to it', async () => {
    const { api } = makeEngine({ delta: true, deltaReplace: true, reply: 'PONG2' });
    const reply = await api.send('replace turn', {});
    assert.equal(reply, 'PONG2');
});

test('a remove patch does not render its value as content', async () => {
    const { api } = makeEngine({ delta: true, deltaRemove: true, reply: 'PONG' });
    const reply = await api.send('remove turn', {});
    assert.equal(reply, 'PONG');
});

test('a pinned conversation is loaded and chained from its current leaf', async () => {
    const { api, calls } = makeEngine({ reply: 'AGAIN' });
    const info = await api.setConversation('https://chatgpt.com/c/' + CONV);
    assert.deepEqual(info, { conversationId: CONV, parentMessageId: 'leaf-1' });

    const reply = await api.send('second turn', { conversationId: CONV });
    assert.equal(reply, 'AGAIN');

    const load = calls.find((c) => c.url.startsWith('/backend-api/conversation/'));
    assert.ok(load, 'conversation load missing');
    assert.equal(load.headers.Authorization, 'Bearer test-token');

    const prepare = calls.filter((c) => c.url === '/backend-api/f/conversation/prepare').pop();
    assert.equal(prepare.body.conversation_id, CONV);
    assert.equal(prepare.body.parent_message_id, 'leaf-1');

    const send = calls.filter((c) => c.url === '/backend-api/f/conversation').pop();
    assert.equal(send.body.conversation_id, CONV);
    assert.equal(send.body.parent_message_id, 'leaf-1');
});

test('a missing conversation fails instead of silently starting a fresh thread', async () => {
    const { api, calls } = makeEngine({ conversationFails: true });
    await assert.rejects(
        () => api.setConversation(CONV),
        /conversation load failed \(404\)/
    );
    assert.ok(
        !calls.some((c) => c.url === '/backend-api/f/conversation'),
        'must not send into a fresh thread when the pinned id is gone'
    );
});

test('prepare failure falls back to the legacy endpoint with the legacy body', async () => {
    const { api, calls } = makeEngine({ prepareFails: true, reply: 'LEGACY' });
    const reply = await api.send('legacy turn', { model: 'gpt-5-6-thinking', thinkingEffort: 'extended' });
    assert.equal(reply, 'LEGACY');
    const legacy = calls.find((c) => c.url === '/backend-api/conversation');
    assert.ok(legacy, 'legacy fallback missing');
    assert.equal(legacy.body.model, 'gpt-5-6-thinking');
    assert.equal(legacy.body.thinking_effort, 'extended');
    assert.ok(!legacy.headers['x-conduit-token'], 'legacy call carried a conduit token');
});

test('gpt-6 prepare failure is terminal instead of silently downgrading to legacy', async () => {
    const { api, calls } = makeEngine({ prepareFails: true });
    await assert.rejects(
        () => api.send('gpt-6 turn', { model: 'gpt-6-2-thinking', thinkingEffort: 'max' }),
        /TERMINAL: ChatGPT prepare failed \(500\)/
    );
    assert.ok(!calls.some((c) => c.url === '/backend-api/conversation'),
        'gpt-6 must not be sent through the legacy endpoint');
});

test('gpt-6 without a conduit token reports model unavailable, not a downgrade', async () => {
    const { api, calls } = makeEngine({ prepareStatus: 404 });
    await assert.rejects(
        () => api.send('gpt-6 turn', { model: 'gpt-6-pro', thinkingEffort: 'max' }),
        /not available on this account/
    );
    assert.ok(!calls.some((c) => c.url === '/backend-api/conversation'),
        'gpt-6 must not be sent through the legacy endpoint');
});

test('setConversation rejects a non-conversation URL', async () => {
    const { api } = makeEngine();
    await assert.rejects(
        () => api.setConversation('https://example.com/not-a-chat'),
        /conversation id required/
    );
});
