import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const MCP_ENTRY = path.join(ROOT_DIR, 'src', 'mcp-server.mjs');

const TEST_HTTP_PORT = 19898;
const TEST_WS_PORT = 19899;
const HEALTH_URL = `http://127.0.0.1:${TEST_HTTP_PORT}/health`;
const PROFILES_URL = `http://127.0.0.1:${TEST_HTTP_PORT}/profiles`;
const SHUTDOWN_URL = `http://127.0.0.1:${TEST_HTTP_PORT}/shutdown`;
const WS_URL = `ws://127.0.0.1:${TEST_WS_PORT}`;

const JPEG_1X1_BASE64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function waitForProfiles(expectedCount, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const h = await fetchJson(HEALTH_URL);
    if (h && h.profiles_count === expectedCount) return h;
    await sleep(50);
  }
  const last = await fetchJson(HEALTH_URL);
  throw new Error(`Timed out waiting for profiles_count=${expectedCount}, got ${last?.profiles_count}`);
}

async function connectMockExtension({ profileId, profileName, version = '2.1.0', tabs = [], sendLegacy = false }) {
  const calls = [];
  const ws = await new Promise((resolve, reject) => {
    const socket = new WebSocket(WS_URL);
    socket.once('open', () => {
      const handshake = {
        type: 'handshake',
        role: 'chrome-extension-mock',
        version,
        managedTabs: [],
      };
      if (!sendLegacy) {
        handshake.profileId = profileId;
        handshake.profileName = profileName;
      }
      socket.send(JSON.stringify(handshake));
      resolve(socket);
    });
    socket.once('error', reject);
  });

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    if (!msg.id) return;
    calls.push({ action: msg.action, params: msg.params });

    if (msg.action === 'query_tabs') {
      ws.send(JSON.stringify({ id: msg.id, success: true, data: { tabs } }));
      return;
    }
    if (msg.action === 'list_tabs') {
      ws.send(JSON.stringify({ id: msg.id, success: true, data: { tabs: [] } }));
      return;
    }
    if (msg.action === 'open_tab') {
      ws.send(
        JSON.stringify({
          id: msg.id,
          success: true,
          data: {
            tabId: 900 + calls.length,
            groupId: 1,
            windowId: 1,
            url: msg.params.url,
            reused: false,
            evicted: [],
          },
        })
      );
      return;
    }
    if (msg.action === 'attach_tab') {
      const found = tabs.find((t) => t.tabId === Number(msg.params.tabId));
      ws.send(
        JSON.stringify({
          id: msg.id,
          success: true,
          data: {
            tabId: Number(msg.params.tabId),
            groupId: 7,
            windowId: 1,
            url: found?.url || 'https://example.com',
            title: found?.title || 'Mock Tab',
            attached: true,
            alerts: [],
            elements: [],
            screenshotBase64: JPEG_1X1_BASE64,
            mimeType: 'image/jpeg',
          },
        })
      );
      return;
    }
    if (msg.action === 'observe') {
      ws.send(
        JSON.stringify({
          id: msg.id,
          success: true,
          data: {
            tabId: Number(msg.params.tabId),
            url: 'https://example.com/observed',
            title: `Observed by ${profileName || profileId}`,
            paused: false,
            alerts: [],
            elements: [],
            screenshotBase64: JPEG_1X1_BASE64,
            mimeType: 'image/jpeg',
          },
        })
      );
      return;
    }
    ws.send(JSON.stringify({ id: msg.id, success: true, data: { ok: true } }));
  });

  return {
    ws,
    calls,
    close: () =>
      new Promise((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once('close', resolve);
        ws.close();
      }),
  };
}

async function run() {
  const client = new Client({ name: 'test-multi-profile', version: '2.1.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_ENTRY],
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      BROWSER_BRIDGE_HTTP_PORT: String(TEST_HTTP_PORT),
      BROWSER_BRIDGE_WS_PORT: String(TEST_WS_PORT),
    },
    stderr: 'pipe',
  });

  let extWork = null;
  let extWorkNew = null;
  let extDaily = null;
  let extLegacy = null;

  try {
    await client.connect(transport);

    // Ensure isolated test relay is up
    const bootRes = await client.callTool({ name: 'browser_status', arguments: {} });
    assert.ok(!bootRes.isError, 'initial browser_status failed');
    const bootJson = JSON.parse(bootRes.content[0].text);
    assert.equal(bootJson.ws_port, TEST_WS_PORT);
    assert.equal(bootJson.http_port, TEST_HTTP_PORT);

    // 1. Connect two named mock extensions concurrently
    extWork = await connectMockExtension({
      profileId: 'prof_work',
      profileName: '工作号-A',
      tabs: [
        { tabId: 101, windowId: 1, active: true, title: 'Work Docs', url: 'https://docs.example.com/recent', groupId: -1, managed: false },
        { tabId: 500, windowId: 1, active: false, title: 'Work Tab 500', url: 'https://work.example.com/500', groupId: -1, managed: false },
      ],
    });
    extDaily = await connectMockExtension({
      profileId: 'prof_daily',
      profileName: '日常号-B',
      tabs: [
        { tabId: 202, windowId: 2, active: true, title: 'Daily Chat', url: 'https://chat.example.com/', groupId: -1, managed: false },
        { tabId: 500, windowId: 2, active: false, title: 'Daily Tab 500', url: 'https://daily.example.com/500', groupId: -1, managed: false },
      ],
    });

    const health2 = await waitForProfiles(2);
    assert.equal(health2.extension_connected, true);
    assert.equal(health2.profiles_count, 2);
    console.log('[PASS] 1. Two named profiles stay connected concurrently (no kick-off)');

    // 2. browser_status returns both profiles accurately
    const statusRes = await client.callTool({ name: 'browser_status', arguments: {} });
    assert.ok(!statusRes.isError, 'browser_status failed');
    const statusJson = JSON.parse(statusRes.content[0].text);
    assert.equal(statusJson.profiles_count, 2);
    assert.equal(statusJson.profiles.length, 2);
    const names = statusJson.profiles.map((p) => p.displayName).sort();
    assert.deepEqual(names, ['工作号-A', '日常号-B'].sort());
    const profilesHttp = await fetchJson(PROFILES_URL);
    assert.equal(profilesHttp.success, true);
    assert.equal(profilesHttp.profiles.length, 2);
    console.log('[PASS] 2. browser_status and /profiles return both named profiles');

    // 3. browser_tabs(all=true) aggregates all 4 tabs with annotations
    const allTabsRes = await client.callTool({ name: 'browser_tabs', arguments: { all: true } });
    assert.ok(!allTabsRes.isError, 'browser_tabs(all=true) failed');
    const allTabsJson = JSON.parse(allTabsRes.content[0].text);
    assert.equal(allTabsJson.tabs.length, 4);
    assert.ok(allTabsJson.tabs.every((t) => t.profileId && t.profileName));
    console.log('[PASS] 3. browser_tabs(all=true) returns 4 annotated tabs across both profiles');

    // 4. browser_tabs(all=true, profile="工作号") filters via substring match
    const filteredRes = await client.callTool({ name: 'browser_tabs', arguments: { all: true, profile: '工作号' } });
    assert.ok(!filteredRes.isError, 'filtered browser_tabs failed');
    const filteredJson = JSON.parse(filteredRes.content[0].text);
    assert.equal(filteredJson.tabs.length, 2);
    assert.ok(filteredJson.tabs.every((t) => t.profileId === 'prof_work' && t.profileName === '工作号-A'));
    console.log('[PASS] 4. browser_tabs(all=true, profile="工作号") filters to 工作号-A only');

    // 5. Auto-route attach_tab by unique tabId without passing profile
    const attachWorkRes = await client.callTool({ name: 'browser_attach_tab', arguments: { tabId: 101, observe: true } });
    assert.ok(!attachWorkRes.isError, attachWorkRes.content?.[0]?.text || 'attach_tab 101 failed');
    const attachWorkMeta = JSON.parse(attachWorkRes.content.find((c) => c.type === 'text').text);
    assert.equal(attachWorkMeta.profileId, 'prof_work');

    const attachDailyRes = await client.callTool({ name: 'browser_attach_tab', arguments: { tabId: 202, observe: true } });
    assert.ok(!attachDailyRes.isError, attachDailyRes.content?.[0]?.text || 'attach_tab 202 failed');
    const attachDailyMeta = JSON.parse(attachDailyRes.content.find((c) => c.type === 'text').text);
    assert.equal(attachDailyMeta.profileId, 'prof_daily');
    console.log('[PASS] 5. browser_attach_tab auto-routes tabId 101 -> prof_work and 202 -> prof_daily');

    // 6. open_tab disambiguation when multiple profiles are online
    const openAmbigRes = await client.callTool({ name: 'browser_open_tab', arguments: { url: 'https://example.org' } });
    assert.equal(openAmbigRes.isError, true, 'open_tab without profile should error with 2 online profiles');
    const openErrText = openAmbigRes.content[0].text;
    assert.ok(openErrText.includes('工作号-A') && openErrText.includes('日常号-B'), `Unexpected error: ${openErrText}`);

    const openWorkRes = await client.callTool({
      name: 'browser_open_tab',
      arguments: { url: 'https://example.org', profile: '工作号-A' },
    });
    assert.ok(!openWorkRes.isError, openWorkRes.content?.[0]?.text || 'open_tab with profile failed');
    const openWorkJson = JSON.parse(openWorkRes.content[0].text);
    assert.equal(openWorkJson.profileId, 'prof_work');
    assert.equal(openWorkJson.profileName, '工作号-A');
    console.log('[PASS] 6. open_tab requires profile when ambiguous and succeeds when specified');

    // 7. Colliding tabId=500 across profiles
    const collideRes = await client.callTool({ name: 'browser_observe', arguments: { tabId: 500 } });
    assert.equal(collideRes.isError, true, 'colliding tabId=500 without profile must error');
    assert.ok(collideRes.content[0].text.includes('profile'), 'collision error should mention profile');

    const resolvedCollideRes = await client.callTool({
      name: 'browser_observe',
      arguments: { tabId: 500, profile: '日常号-B' },
    });
    assert.ok(!resolvedCollideRes.isError, resolvedCollideRes.content?.[0]?.text || 'disambiguated observe failed');
    const resolvedMeta = JSON.parse(resolvedCollideRes.content.find((c) => c.type === 'text').text);
    assert.equal(resolvedMeta.title, 'Observed by 日常号-B');
    console.log('[PASS] 7. Colliding tabId=500 errors without profile and routes cleanly with profile');

    // 8. Live rename via profile_update
    extWork.ws.send(JSON.stringify({ type: 'profile_update', profileId: 'prof_work', profileName: '工作号-重命名' }));
    await sleep(100);
    const afterRenameRes = await client.callTool({ name: 'browser_status', arguments: {} });
    const afterRenameJson = JSON.parse(afterRenameRes.content[0].text);
    const renamed = afterRenameJson.profiles.find((p) => p.profileId === 'prof_work');
    assert.equal(renamed?.displayName, '工作号-重命名');
    console.log('[PASS] 8. Live rename via profile_update updates browser_status without reconnect');

    // 9. Same-profileId reconnect replaces only stale prof_work socket; prof_daily stays online
    const oldWorkClosed = new Promise((resolve) => extWork.ws.once('close', resolve));
    extWorkNew = await connectMockExtension({
      profileId: 'prof_work',
      profileName: '工作号-重命名',
      tabs: [{ tabId: 101, windowId: 1, active: true, title: 'Work Docs', url: 'https://docs.example.com/recent', groupId: -1, managed: false }],
    });
    await oldWorkClosed;
    const afterReconnect = await waitForProfiles(2);
    assert.equal(afterReconnect.profiles_count, 2);
    assert.equal(extDaily.ws.readyState, WebSocket.OPEN);
    console.log('[PASS] 9. Same-profileId reconnect replaces only stale socket while other profile stays open');

    // 10. Legacy v2.0.0 client (no profileId/profileName) coexists cleanly
    extLegacy = await connectMockExtension({
      version: '2.0.0',
      sendLegacy: true,
      tabs: [{ tabId: 777, windowId: 9, active: true, title: 'Legacy Tab', url: 'https://legacy.example.com', groupId: -1, managed: false }],
    });
    const withLegacy = await waitForProfiles(3);
    assert.equal(withLegacy.profiles_count, 3);
    assert.ok(withLegacy.profiles.some((p) => p.profileId.startsWith('legacy-') && p.displayName.startsWith('未命名账号')));
    await extLegacy.close();
    extLegacy = null;
    await waitForProfiles(2);
    console.log('[PASS] 10. Legacy v2.0.0 extension coexists cleanly without kicking named profiles');

    // 11. Disconnect prof_daily -> single remaining profile allows open_tab without profile
    await extDaily.close();
    extDaily = null;
    const singleHealth = await waitForProfiles(1);
    assert.equal(singleHealth.profiles_count, 1);

    const openSingleRes = await client.callTool({ name: 'browser_open_tab', arguments: { url: 'https://single.example.com' } });
    assert.ok(!openSingleRes.isError, openSingleRes.content?.[0]?.text || 'single-profile open_tab failed');
    const openSingleJson = JSON.parse(openSingleRes.content[0].text);
    assert.equal(openSingleJson.profileId, 'prof_work');
    console.log('[PASS] 11. After dropping to 1 profile, open_tab works automatically without profile');

    console.log('[ALL PASS] All 11 multi-profile E2E scenarios passed!');
  } finally {
    if (extLegacy) await extLegacy.close().catch(() => {});
    if (extDaily) await extDaily.close().catch(() => {});
    if (extWorkNew) await extWorkNew.close().catch(() => {});
    if (extWork) await extWork.close().catch(() => {});
    await client.close().catch(() => {});
    await fetch(SHUTDOWN_URL, { method: 'POST' }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
