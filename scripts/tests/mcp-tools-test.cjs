'use strict';

/**
 * MCP orchestration-surface test.
 *
 * The supervisor CLI is only the outer process: it spawns src/mcp-server-v3.js and calls
 * the MCP tool. This test asserts the tools a real MCP client sees, so a missing
 * chatgpt_conversation / providers tool cannot hide behind a working CLI.
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawn } = require('child_process');

const SERVER = path.join(__dirname, '..', '..', 'src', 'mcp-server-v3.js');

function listTools() {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        let settled = false;
        const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
        const finish = (err, tools) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { child.kill(); } catch (e) { /* ignore */ }
            if (err) reject(err);
            else resolve(tools);
        };
        const timer = setTimeout(() => finish(new Error('MCP tools/list timed out')), 30000);
        child.stdout.on('data', (d) => {
            out += d.toString();
            let i;
            while ((i = out.indexOf('\n')) !== -1) {
                const line = out.slice(0, i).trim();
                out = out.slice(i + 1);
                if (!line) continue;
                let msg;
                try { msg = JSON.parse(line); } catch (e) { continue; }
                if (msg.id === 1 && msg.result) {
                    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
                    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
                } else if (msg.id === 2) {
                    const tools = (msg.result && msg.result.tools) || [];
                    finish(null, tools);
                }
            }
        });
        child.on('error', (e) => finish(e));
        child.on('exit', (code) => {
            if (!settled) finish(new Error('MCP server exited (' + code + ') before tools/list'));
        });
        send({
            jsonrpc: '2.0', id: 1, method: 'initialize',
            params: {
                protocolVersion: '2024-11-05',
                capabilities: {},
                clientInfo: { name: 'proxima-mcp-surface-test', version: '1.0.0' }
            }
        });
    });
}

test('MCP exposes the ChatGPT orchestration surface', async () => {
    const tools = await listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));

    assert.ok(byName.has('ask_chatgpt'), 'ask_chatgpt missing');
    const ask = byName.get('ask_chatgpt').inputSchema.properties || {};
    for (const key of ['message', 'attachments', 'conversation_id', 'new_chat', 'model', 'effort', 'tag']) {
        assert.ok(ask[key], 'ask_chatgpt missing ' + key);
    }

    assert.ok(byName.has('chatgpt_conversation'), 'chatgpt_conversation missing');
    assert.ok(byName.has('ask_claude'), 'ask_claude missing');

    assert.ok(byName.has('providers'), 'providers tool missing');
    const providers = byName.get('providers').inputSchema.properties || {};
    for (const key of ['action', 'providers', 'keep']) {
        assert.ok(providers[key], 'providers tool missing ' + key);
    }
    const action = providers.action || {};
    const actionValues = action.enum || (action.items && action.items.enum) || [];
    for (const value of ['status', 'load', 'unload', 'lean']) {
        assert.ok(actionValues.includes(value), 'providers action missing ' + value);
    }
});
