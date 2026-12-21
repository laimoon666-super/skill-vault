import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const MCP_ENTRY = path.join(ROOT_DIR, 'src', 'mcp-server.mjs');
const HTTP_PORT = Number(process.env.BROWSER_BRIDGE_HTTP_PORT) || 18998;
const WS_PORT = Number(process.env.BROWSER_BRIDGE_WS_PORT) || 18999;
const HEALTH_URL = `http://127.0.0.1:${HTTP_PORT}/health`;
const SHUTDOWN_URL = `http://127.0.0.1:${HTTP_PORT}/shutdown`;
const WS_URL = `ws://127.0.0.1:${WS_PORT}`;

const EXPECTED_TOOLS = [
  'browser_status',
  'browser_open_tab',
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_date_pick',
  'browser_select_option',
  'browser_evaluate',
  'browser_get_content',
  'browser_screenshot',
  'browser_set_hud',
  'browser_close_tab',
  'browser_cleanup_tabs',
  'browser_cdp',
  'browser_act',
  'browser_observe',
  'browser_tabs',
  'browser_attach_tab',
  'browser_download_media',
];

// Minimal 1x1 transparent PNG/JPEG base64 for verifying MCP image blocks
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const JPEG_1X1_BASE64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

async function fetchHealth() {
  try {
    const res = await fetch(HEALTH_URL);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function createMcpClient(name) {
  const client = new Client({ name, version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_ENTRY],
    cwd: ROOT_DIR,
    env: process.env,
    stderr: 'pipe',
  });
  await client.connect(transport);
  return { client, transport };
}

async function run() {
  const preExistingHealth = await fetchHealth();
  const startedRelayDuringTest = !(preExistingHealth && preExistingHealth.status === 'online');

  let session1 = null;
  let session2 = null;
  let mockWs = null;
  const tempShotPath = path.join(os.tmpdir(), `ubb_test_${Date.now()}.png`);
  const tempMediaPath = path.join(os.tmpdir(), `ubb_media_${Date.now()}.bin`);

  try {
    // 1. Start Client 1 via stdio and verify tool list
    session1 = await createMcpClient('test-agent-1');
    const listed = await session1.client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [...EXPECTED_TOOLS].sort(), 'MCP tool list mismatch');
    console.log(`[PASS] listTools returned all ${names.length} expected browser_* tools`);

    // 2. Call browser_status (auto-spawns relay-daemon if needed)
    const statusRes1 = await session1.client.callTool({ name: 'browser_status', arguments: {} });
    assert.ok(!statusRes1.isError, 'browser_status should not error');
    const statusJson1 = JSON.parse(statusRes1.content[0].text);
    assert.equal(statusJson1.success, true);
    assert.equal(statusJson1.relay_online, true);
    assert.equal(statusJson1.ws_port, WS_PORT);
    assert.equal(statusJson1.http_port, HTTP_PORT);

    const health1 = await fetchHealth();
    assert.equal(health1?.status, 'online');
    assert.ok(Number.isInteger(health1?.pid), 'relay /health should report integer pid');
    console.log(
      `[PASS] Client 1 browser_status online (relay PID=${health1.pid}, extension_connected=${statusJson1.extension_connected})`
    );

    // 3. Spawn Client 2 concurrently and verify both reuse the same relay daemon PID
    session2 = await createMcpClient('test-agent-2');
    const [r1, r2] = await Promise.all([
      session1.client.callTool({ name: 'browser_status', arguments: {} }),
      session2.client.callTool({ name: 'browser_status', arguments: {} }),
    ]);
    const j1 = JSON.parse(r1.content[0].text);
    const j2 = JSON.parse(r2.content[0].text);
    assert.equal(j1.relay_online, true);
    assert.equal(j2.relay_online, true);
    const health2 = await fetchHealth();
    assert.equal(health2?.pid, health1.pid);
    console.log(`[PASS] Two concurrent MCP clients share relay PID=${health2.pid} without port conflict`);

    // 4. End-to-end WS roundtrip verification using mock extension only when no live Chrome extension is connected
    if (!statusJson1.extension_connected) {
      mockWs = await new Promise((resolve, reject) => {
        const ws = new WebSocket(WS_URL);
        ws.once('open', () => {
          ws.send(
            JSON.stringify({
              type: 'handshake',
              version: '1.2.0-test',
              role: 'chrome-extension-mock',
              managedTabs: [],
            })
          );
          resolve(ws);
        });
        ws.once('error', reject);
      });

      mockWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'ping') {
          mockWs.send(JSON.stringify({ type: 'pong' }));
          return;
        }
        if (!msg.id) return;

        if (msg.action === 'open_tab') {
          mockWs.send(
            JSON.stringify({
              id: msg.id,
              success: true,
              data: {
                tabId: 101,
                groupId: 7,
                windowId: 1,
                url: msg.params.url,
                reused: false,
                evicted: [],
              },
            })
          );
          return;
        }

        if (msg.action === 'screenshot') {
          mockWs.send(
            JSON.stringify({
              id: msg.id,
              success: true,
              data: {
                tabId: msg.params.tabId,
                base64: PNG_1X1_BASE64,
              },
            })
          );
          return;
        }

        if (msg.action === 'close_tab') {
          mockWs.send(
            JSON.stringify({
              id: msg.id,
              success: true,
              data: { closed: msg.params.tabId },
            })
          );
          return;
        }

        if (msg.action === 'query_tabs') {
          mockWs.send(
            JSON.stringify({
              id: msg.id,
              success: true,
              data: {
                tabs: [
                  {
                    tabId: 101,
                    windowId: 1,
                    active: true,
                    title: 'Flow Project',
                    url: 'https://example.com',
                    groupId: 7,
                    managed: true,
                  },
                  {
                    tabId: 202,
                    windowId: 1,
                    active: false,
                    title: 'Existing User Tab',
                    url: 'https://flow.google.com/project/demo',
                    groupId: -1,
                    managed: false,
                  },
                ],
              },
            })
          );
          return;
        }

        if (msg.action === 'attach_tab') {
          mockWs.send(
            JSON.stringify({
              id: msg.id,
              success: true,
              data: {
                tabId: msg.params.tabId,
                groupId: 7,
                windowId: 1,
                url: 'https://flow.google.com/project/demo',
                title: 'Existing User Tab',
                attached: true,
                alerts: [],
                elements: [{ ref: 1, tag: 'button', label: 'Generate', x: 500, y: 620 }],
                screenshotBase64: JPEG_1X1_BASE64,
                mimeType: 'image/jpeg',
              },
            })
          );
          return;
        }

        if (msg.action === 'observe') {
          mockWs.send(
            JSON.stringify({
              id: msg.id,
              success: true,
              data: {
                tabId: msg.params.tabId,
                url: 'https://flow.google.com/project/demo',
                title: 'Flow Project',
                paused: false,
                alerts: [],
                elements: [{ ref: 1, tag: 'textarea', label: 'Prompt', x: 400, y: 600 }],
                screenshotBase64: JPEG_1X1_BASE64,
                mimeType: 'image/jpeg',
              },
            })
          );
          return;
        }

        if (msg.action === 'act') {
          const steps = Array.isArray(msg.params.steps) ? msg.params.steps : [];
          mockWs.send(
            JSON.stringify({
              id: msg.id,
              success: true,
              data: {
                tabId: msg.params.tabId,
                url: 'https://flow.google.com/project/demo',
                title: 'Flow Project',
                paused: false,
                completedSteps: steps.length,
                totalSteps: steps.length,
                stepsResults: steps.map((s, idx) => ({ step: idx, op: s.op, ok: true })),
                alerts: [],
                elements: [{ ref: 1, tag: 'button', label: 'Download', x: 600, y: 400 }],
                screenshotBase64: JPEG_1X1_BASE64,
                mimeType: 'image/jpeg',
                timingMs: 84,
              },
            })
          );
          return;
        }

        if (msg.action === 'fetch_media') {
          const rawBytes = Buffer.from('MOCK_FLOW_VIDEO_BYTES', 'utf8');
          mockWs.send(
            JSON.stringify({
              id: msg.id,
              success: true,
              data: {
                ok: true,
                contentType: 'video/mp4',
                size: rawBytes.length,
                base64: rawBytes.toString('base64'),
              },
            })
          );
        }
      });

      // Wait briefly until relay acknowledges handshake
      for (let i = 0; i < 20; i++) {
        const h = await fetchHealth();
        if (h?.extension_connected) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const openRes = await session2.client.callTool({
        name: 'browser_open_tab',
        arguments: { url: 'https://example.com' },
      });
      assert.ok(!openRes.isError, openRes.content?.[0]?.text || 'browser_open_tab failed');
      const openData = JSON.parse(openRes.content[0].text);
      assert.equal(openData.tabId, 101);
      assert.equal(openData.url, 'https://example.com');

      const shotRes = await session1.client.callTool({
        name: 'browser_screenshot',
        arguments: { tabId: 101, file_path: tempShotPath },
      });
      assert.ok(!shotRes.isError, shotRes.content?.[0]?.text || 'browser_screenshot failed');
      const imageBlock = shotRes.content.find((c) => c.type === 'image');
      assert.ok(imageBlock, 'browser_screenshot must return an MCP image content block');
      assert.equal(imageBlock.mimeType, 'image/png');
      assert.equal(imageBlock.data, PNG_1X1_BASE64);
      assert.ok(fs.existsSync(tempShotPath), 'screenshot PNG file should be written to disk');

      const tabsAllRes = await session1.client.callTool({
        name: 'browser_tabs',
        arguments: { all: true },
      });
      assert.ok(!tabsAllRes.isError, 'browser_tabs(all=true) failed');
      const tabsAllData = JSON.parse(tabsAllRes.content[0].text);
      assert.equal(tabsAllData.tabs.length, 2);

      const attachRes = await session1.client.callTool({
        name: 'browser_attach_tab',
        arguments: { tabId: 202, observe: true, som: true },
      });
      assert.ok(!attachRes.isError, 'browser_attach_tab failed');
      assert.ok(attachRes.content.some((c) => c.type === 'image' && c.mimeType === 'image/jpeg'));

      const obsRes = await session2.client.callTool({
        name: 'browser_observe',
        arguments: { tabId: 202 },
      });
      assert.ok(!obsRes.isError, 'browser_observe failed');
      assert.ok(obsRes.content.some((c) => c.type === 'image' && c.mimeType === 'image/jpeg'));

      const actRes = await session2.client.callTool({
        name: 'browser_act',
        arguments: {
          tabId: 202,
          steps: [
            { op: 'click', ref: 1 },
            { op: 'type', value: 'Christmas pixel starlight', clear: true, pressEnter: true },
          ],
        },
      });
      assert.ok(!actRes.isError, actRes.content?.[0]?.text || 'browser_act failed');
      const actImg = actRes.content.find((c) => c.type === 'image');
      assert.ok(actImg && actImg.mimeType === 'image/jpeg', 'browser_act must return inline JPEG');
      const actText = actRes.content.find((c) => c.type === 'text');
      const actMeta = JSON.parse(actText.text);
      assert.equal(actMeta.completedSteps, 2);
      assert.equal(actMeta.stepsResults.length, 2);
      assert.equal(actMeta.elements[0].label, 'Download');
      assert.equal(actMeta.timingMs, 84);

      const dlRes = await session1.client.callTool({
        name: 'browser_download_media',
        arguments: { tabId: 202, url: 'blob:https://flow.google.com/mock', out_path: tempMediaPath },
      });
      assert.ok(!dlRes.isError, dlRes.content?.[0]?.text || 'browser_download_media failed');
      const dlMeta = JSON.parse(dlRes.content[0].text);
      assert.equal(dlMeta.success, true);
      assert.equal(fs.readFileSync(tempMediaPath, 'utf8'), 'MOCK_FLOW_VIDEO_BYTES');

      const closeRes = await session1.client.callTool({
        name: 'browser_close_tab',
        arguments: { tabId: 101 },
      });
      assert.ok(!closeRes.isError);
      console.log('[PASS] End-to-end MCP -> Relay -> WS Mock -> v2.0 act/observe/attach/download roundtrip passed');
    } else {
      console.log('[INFO] Live Chrome extension connected; skipped mock WS roundtrip');
    }
  } finally {
    fs.rmSync(tempShotPath, { force: true });
    fs.rmSync(tempMediaPath, { force: true });
    if (mockWs) {
      mockWs.close();
    }
    if (session2) {
      await session2.client.close().catch(() => {});
    }
    if (session1) {
      await session1.client.close().catch(() => {});
    }
    if (startedRelayDuringTest) {
      await fetch(SHUTDOWN_URL, { method: 'POST' }).catch(() => {});
    }
  }
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
