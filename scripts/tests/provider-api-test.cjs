'use strict';

/**
 * Behavioral test for the provider API transport error contract.
 *
 * `sendViaAPI` returns null on every engine failure so the caller can decide whether
 * to fall back to DOM. Some failures are not safe to fall back from (a gpt-6 request
 * that would be silently served by the legacy model lane). The engine prefixes those
 * with TERMINAL: and provider-api must preserve that fact, not just the message.
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const providerAPI = require(path.join(__dirname, '..', '..', 'electron', 'provider-api.cjs'));

function fakeWebContents(resultOrError) {
    return {
        executeJavaScript: async (script) => {
            if (script.indexOf('typeof window.__proximaChatGPT') !== -1) return true;
            if (resultOrError instanceof Error) throw resultOrError;
            return resultOrError;
        }
    };
}

test('a TERMINAL engine error is recorded as terminal and returns null', async () => {
    const result = await providerAPI.sendViaAPI(
        'chatgpt',
        fakeWebContents(new Error('TERMINAL: refusing to downgrade gpt-6')),
        'hello',
        {}
    );
    assert.strictEqual(result, null);
    assert.strictEqual(providerAPI.lastError('chatgpt'),
        'TERMINAL: refusing to downgrade gpt-6');
    assert.strictEqual(providerAPI.isTerminalError('chatgpt'), true);
});

test('a successful send clears the previous error state', async () => {
    const result = await providerAPI.sendViaAPI(
        'chatgpt',
        fakeWebContents('PONG'),
        'hello',
        {}
    );
    assert.strictEqual(result, 'PONG');
    assert.strictEqual(providerAPI.lastError('chatgpt'), null);
    assert.strictEqual(providerAPI.isTerminalError('chatgpt'), false);
});

test('an ordinary error is not terminal', async () => {
    const result = await providerAPI.sendViaAPI(
        'chatgpt',
        fakeWebContents(new Error('network error')),
        'hello',
        {}
    );
    assert.strictEqual(result, null);
    assert.strictEqual(providerAPI.lastError('chatgpt'), 'network error');
    assert.strictEqual(providerAPI.isTerminalError('chatgpt'), false);
});
