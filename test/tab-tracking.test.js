'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const Events = require('../extension/shared/events.js');
const Tracking = require('../extension/shared/tracking-logic.js');
const { createSerialQueue } = require('../extension/shared/serial-queue.js');
const { injectBuildValues } = require('../scripts/build.js');

const REPO_ROOT = path.resolve(__dirname, '..');

// ---- Dwell calculation ----

test('applyTabEvent computes previousDwellMs accurately across tab switches', () => {
  const t0 = Date.parse('2026-12-02T10:00:00.000Z');
  const t1 = t0 + 12500;
  const t2 = t1 + 4321;

  const step1 = Tracking.applyTabEvent(
    null,
    { type: 'tabActivated', tabId: 10, url: 'https://example.com/a?secret=1' },
    t0
  );
  assert.equal(step1.eventsToSend.length, 1);
  assert.equal(step1.eventsToSend[0].hostname, 'example.com');
  assert.equal('previousTabId' in step1.eventsToSend[0], false);
  assert.equal('previousDwellMs' in step1.eventsToSend[0], false);

  const step2 = Tracking.applyTabEvent(
    step1.state,
    { type: 'tabActivated', tabId: 20, url: 'https://docs.example.com/guide#top' },
    t1
  );
  assert.equal(step2.eventsToSend.length, 1);
  assert.deepEqual(step2.eventsToSend[0], {
    event: 'tmTabActivated',
    source: 'worker',
    collectedAt: '2026-12-02T10:00:12.500Z',
    tabId: 20,
    hostname: 'docs.example.com',
    previousTabId: 10,
    previousHostname: 'example.com',
    previousDwellMs: 12500,
  });

  const step3 = Tracking.applyTabEvent(
    step2.state,
    { type: 'tabActivated', tabId: 10, url: 'https://example.com/a' },
    t2
  );
  assert.equal(step3.eventsToSend[0].previousTabId, 20);
  assert.equal(step3.eventsToSend[0].previousHostname, 'docs.example.com');
  assert.equal(step3.eventsToSend[0].previousDwellMs, 4321);
});

test('computeDwellMs clamps negative clock skew to 0', () => {
  assert.equal(Tracking.computeDwellMs(5000, 4000), 0);
  assert.equal(Tracking.computeDwellMs(undefined, 4000), 0);
});

// ---- Four restricted-flag cases ----

test('restricted flags cover all four cases without ever pairing a hostname with restricted', () => {
  const t0 = Date.parse('2026-12-02T10:00:00.000Z');

  // Case 1: First activation on a restricted tab (chrome://, blank, or unlisted host)
  const c1 = Tracking.applyTabEvent(
    undefined,
    { type: 'tabActivated', tabId: 1, url: 'chrome://extensions' },
    t0
  );
  assert.deepEqual(c1.eventsToSend[0], {
    event: 'tmTabActivated',
    source: 'worker',
    collectedAt: '2026-12-02T10:00:00.000Z',
    tabId: 1,
    restricted: true,
  });
  assert.equal('hostname' in c1.eventsToSend[0], false);
  assert.equal('previousTabId' in c1.eventsToSend[0], false);

  // Case 2: Restricted -> Allowed (previousRestricted: true, new hostname)
  const c2 = Tracking.applyTabEvent(
    c1.state,
    { type: 'tabActivated', tabId: 2, url: 'https://example.com/home' },
    t0 + 5000
  );
  assert.deepEqual(c2.eventsToSend[0], {
    event: 'tmTabActivated',
    source: 'worker',
    collectedAt: '2026-12-02T10:00:05.000Z',
    tabId: 2,
    hostname: 'example.com',
    previousTabId: 1,
    previousRestricted: true,
    previousDwellMs: 5000,
  });
  assert.equal('restricted' in c2.eventsToSend[0], false);
  assert.equal('previousHostname' in c2.eventsToSend[0], false);

  // Case 3: Allowed -> Restricted (new restricted: true, previousHostname)
  const c3 = Tracking.applyTabEvent(
    c2.state,
    { type: 'tabActivated', tabId: 3, url: undefined },
    t0 + 9000
  );
  assert.deepEqual(c3.eventsToSend[0], {
    event: 'tmTabActivated',
    source: 'worker',
    collectedAt: '2026-12-02T10:00:09.000Z',
    tabId: 3,
    restricted: true,
    previousTabId: 2,
    previousHostname: 'example.com',
    previousDwellMs: 4000,
  });
  assert.equal('hostname' in c3.eventsToSend[0], false);
  assert.equal('previousRestricted' in c3.eventsToSend[0], false);

  // Case 4: Restricted -> Restricted (both restricted: true and previousRestricted: true)
  const c4 = Tracking.applyTabEvent(
    c3.state,
    { type: 'tabActivated', tabId: 4, url: 'about:blank' },
    t0 + 11000
  );
  assert.deepEqual(c4.eventsToSend[0], {
    event: 'tmTabActivated',
    source: 'worker',
    collectedAt: '2026-12-02T10:00:11.000Z',
    tabId: 4,
    restricted: true,
    previousTabId: 3,
    previousRestricted: true,
    previousDwellMs: 2000,
  });
  assert.equal('hostname' in c4.eventsToSend[0], false);
  assert.equal('previousHostname' in c4.eventsToSend[0], false);
});

// ---- Tab closing & unseen tab ----

test('closing a tab that was never seen produces a restricted tmTabClosed event without throwing', () => {
  const t0 = Date.parse('2026-12-02T10:05:00.000Z');
  const result = Tracking.applyTabEvent(undefined, { type: 'tabClosed', tabId: 999 }, t0);

  assert.equal(result.eventsToSend.length, 1);
  assert.deepEqual(result.eventsToSend[0], {
    event: 'tmTabClosed',
    source: 'worker',
    collectedAt: '2026-12-02T10:05:00.000Z',
    tabId: 999,
    restricted: true,
  });
  assert.equal('hostname' in result.eventsToSend[0], false);
  assert.deepEqual(result.state, Tracking.createEmptyState());
});

test('closing a previously seen allowed tab uses its last known hostname even when another tab is active', () => {
  const t0 = Date.parse('2026-12-02T10:00:00.000Z');
  const s1 = Tracking.applyTabEvent(null, { type: 'tabActivated', tabId: 10, url: 'https://example.com/a' }, t0);
  const s2 = Tracking.applyTabEvent(s1.state, { type: 'tabActivated', tabId: 20, url: 'https://docs.example.com/b' }, t0 + 3000);

  // Close background tab 10 while tab 20 remains active
  const closedBg = Tracking.applyTabEvent(s2.state, { type: 'tabClosed', tabId: 10 }, t0 + 6000);
  assert.deepEqual(closedBg.eventsToSend[0], {
    event: 'tmTabClosed',
    source: 'worker',
    collectedAt: '2026-12-02T10:00:06.000Z',
    tabId: 10,
    hostname: 'example.com',
  });
  assert.equal(closedBg.state.activeTab.tabId, 20);
  assert.equal('10' in closedBg.state.tabs, false);

  // Close active tab 20 -> clears activeTab and preserves it in previousTab
  const closedActive = Tracking.applyTabEvent(closedBg.state, { type: 'tabClosed', tabId: 20 }, t0 + 9000);
  assert.equal(closedActive.eventsToSend[0].hostname, 'docs.example.com');
  assert.equal(closedActive.state.activeTab, null);
  assert.equal(closedActive.state.previousTab.tabId, 20);
});

test('closing the active tab keeps previousTabId and previousDwellMs in both event orders', () => {
  const t0 = Date.parse('2026-12-02T10:00:00.000Z');
  const start = Tracking.applyTabEvent(null, { type: 'tabActivated', tabId: 1, url: 'https://example.com/article' }, t0);

  // Order 1: onActivated(tab 2) fires BEFORE onRemoved(tab 1)
  const actFirst = Tracking.applyTabEvent(start.state, { type: 'tabActivated', tabId: 2, url: 'https://docs.example.com/' }, t0 + 5000);
  const remSecond = Tracking.applyTabEvent(actFirst.state, { type: 'tabClosed', tabId: 1 }, t0 + 5005);

  assert.equal(actFirst.eventsToSend[0].previousTabId, 1);
  assert.equal(actFirst.eventsToSend[0].previousHostname, 'example.com');
  assert.equal(actFirst.eventsToSend[0].previousDwellMs, 5000);
  assert.equal(remSecond.eventsToSend[0].event, 'tmTabClosed');
  assert.equal(remSecond.eventsToSend[0].hostname, 'example.com');
  assert.equal(remSecond.state.activeTab.tabId, 2);

  // Order 2: onRemoved(tab 1) fires BEFORE onActivated(tab 2)
  const remFirst = Tracking.applyTabEvent(start.state, { type: 'tabClosed', tabId: 1 }, t0 + 5000);
  const actSecond = Tracking.applyTabEvent(remFirst.state, { type: 'tabActivated', tabId: 2, url: 'https://docs.example.com/' }, t0 + 5005);

  assert.equal(remFirst.eventsToSend[0].event, 'tmTabClosed');
  assert.equal(remFirst.eventsToSend[0].hostname, 'example.com');
  assert.equal(actSecond.eventsToSend[0].previousTabId, 1);
  assert.equal(actSecond.eventsToSend[0].previousHostname, 'example.com');
  assert.equal(actSecond.eventsToSend[0].previousDwellMs, 5000);
  assert.equal(actSecond.state.activeTab.tabId, 2);
  assert.equal(actSecond.state.previousTab, null);
});

test('classifyTabUrl treats collector dashboard as restricted and /test as localhost', () => {
  assert.deepEqual(Tracking.classifyTabUrl('http://localhost:4317/'), { restricted: true });
  assert.deepEqual(Tracking.classifyTabUrl('http://localhost:4317/events'), { restricted: true });
  assert.deepEqual(Tracking.classifyTabUrl('http://localhost:4317/test'), { hostname: 'localhost' });
  assert.deepEqual(Tracking.classifyTabUrl('https://example.com/'), { hostname: 'example.com' });
});

test('tabUpdated updates tab site classification without resetting active dwell start time', () => {
  const t0 = Date.parse('2026-12-02T10:00:00.000Z');
  const s1 = Tracking.applyTabEvent(null, { type: 'tabActivated', tabId: 5, url: 'chrome://newtab/' }, t0);
  assert.equal(s1.state.activeTab.restricted, true);

  // User navigates the active tab to an allowed site at t0 + 2000
  const s2 = Tracking.applyTabEvent(s1.state, { type: 'tabUpdated', tabId: 5, url: 'http://localhost:4317/test' }, t0 + 2000);
  assert.equal(s2.eventsToSend.length, 0);
  assert.equal(s2.state.activeTab.hostname, 'localhost');
  assert.equal(s2.state.activeTab.startedAtMs, t0);

  // Switching away at t0 + 7000 reports full 7000 ms on localhost
  const s3 = Tracking.applyTabEvent(s2.state, { type: 'tabActivated', tabId: 6, url: 'https://example.com/' }, t0 + 7000);
  assert.equal(s3.eventsToSend[0].previousHostname, 'localhost');
  assert.equal(s3.eventsToSend[0].previousDwellMs, 7000);
});

// ---- Missing or corrupt dwell state ----

test('missing, null, or malformed dwell state is treated as "no active tab yet"', () => {
  const t0 = Date.parse('2026-12-02T10:00:00.000Z');
  for (const badState of [undefined, null, 'corrupt', [], { activeTab: 'bad' }, { activeTab: { tabId: 1 } }]) {
    const res = Tracking.applyTabEvent(
      badState,
      { type: 'tabActivated', tabId: 7, url: 'https://example.com/' },
      t0
    );
    assert.equal(res.eventsToSend.length, 1);
    assert.equal('previousTabId' in res.eventsToSend[0], false);
    assert.equal('previousDwellMs' in res.eventsToSend[0], false);
    assert.equal(res.state.activeTab.tabId, 7);
  }
});

// ---- Serial queue (Issue #3) ----

test('createSerialQueue runs concurrent tasks strictly one at a time so both updates survive in order', async () => {
  const queue = createSerialQueue();
  let storageValue = { log: [] };

  const readModifyWrite = (label, delayMs) =>
    queue.run(async () => {
      const snapshot = structuredClone(storageValue);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      snapshot.log.push(label);
      storageValue = snapshot;
      return label;
    });

  // Start two tasks simultaneously; task 1 is slower than task 2.
  const [r1, r2] = await Promise.all([
    readModifyWrite('first', 20),
    readModifyWrite('second', 1),
  ]);

  assert.equal(r1, 'first');
  assert.equal(r2, 'second');
  assert.deepEqual(storageValue.log, ['first', 'second']);
});

test('createSerialQueue isolates failures so a rejected task does not block the next task', async () => {
  const queue = createSerialQueue();
  const order = [];

  const first = queue.run(async () => {
    order.push('first');
    return 'ok-1';
  });

  const failing = queue.run(async () => {
    order.push('failing');
    throw new Error('boom');
  });

  const third = queue.run(async () => {
    order.push('third');
    return 'ok-3';
  });

  assert.equal(await first, 'ok-1');
  await assert.rejects(failing, /boom/);
  assert.equal(await third, 'ok-3');
  assert.deepEqual(order, ['first', 'failing', 'third']);
});

// ---- Privacy leak check on tab events (NFR-1) ----

test('serialized tmTabActivated and tmTabClosed events contain no full URL, query, fragment, path, title, or timestamp field', () => {
  const t0 = Date.parse('2026-12-02T10:00:00.000Z');
  const metadata = {
    siteKey: 'tmTestSiteKey_0123-abc',
    installId: '3f1c2a9e-6b7d-4e21-9a5f-1c2d3e4f5a6b',
    browserSessionId: '8a7b6c5d-4e3f-4a1b-9c8d-7e6f5a4b3c2d',
    sentAt: '2026-12-02T10:00:05.050Z',
  };

  const s1 = Tracking.applyTabEvent(
    null,
    { type: 'tabActivated', tabId: 1, url: 'https://example.com/inbox/secret-path?token=abc#frag' },
    t0
  );
  const s2 = Tracking.applyTabEvent(
    s1.state,
    { type: 'tabActivated', tabId: 2, url: 'https://docs.example.com/private-doc?user=alice' },
    t0 + 5000
  );
  const s3 = Tracking.applyTabEvent(s2.state, { type: 'tabClosed', tabId: 1 }, t0 + 6000);

  const builtEvents = [
    Events.buildCollectorEvent(s2.eventsToSend[0], metadata),
    Events.buildCollectorEvent(s3.eventsToSend[0], metadata),
  ];

  for (const ev of builtEvents) {
    assert.equal('timestamp' in ev, false);
    assert.equal('title' in ev, false);
    assert.equal('path' in ev, false);
  }

  const serialized = JSON.stringify(builtEvents);
  for (const forbidden of ['https://', '?', '#', 'secret-path', 'private-doc', 'token=abc', 'user=alice']) {
    assert.equal(serialized.includes(forbidden), false, `leaked ${JSON.stringify(forbidden)}`);
  }
});

// ---- Service worker tab wiring, session-only dwell, and non-blocking POST ----

test('service worker serializes concurrent tab events, uses session storage only for dwell, and never blocks queue on slow fetch', async () => {
  const localData = {};
  const sessionData = {};
  const listeners = {
    onInstalled: [],
    onMessage: [],
    onActivated: [],
    onUpdated: [],
    onRemoved: [],
  };
  const tabsById = {
    101: { id: 101, url: 'https://example.com/one?secret=1' },
    102: { id: 102 }, // Restricted site (URL omitted by Chrome without tabs permission)
  };
  const postedBodies = [];
  const fetchWaiters = [];
  let localSetCalls = 0;

  const workerSource = injectBuildValues(
    fs.readFileSync(path.join(REPO_ROOT, 'extension', 'service-worker.js'), 'utf8'),
    { siteKey: 'tmTestSiteKey_0123-abc', collectorUrl: 'http://localhost:4317/events' }
  );

  const context = {
    URL,
    console: { warn: () => {}, log: () => {}, error: () => {} },
    crypto: { randomUUID: () => crypto.randomUUID() },
    importScripts(...files) {
      for (const file of files) {
        const full = path.join(REPO_ROOT, 'extension', file);
        vm.runInContext(fs.readFileSync(full, 'utf8'), context, { filename: full });
      }
    },
    chrome: {
      runtime: {
        id: 'trailmark-test-id',
        onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
        onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
      },
      tabs: {
        async get(tabId) {
          await new Promise((resolve) => setTimeout(resolve, tabId === 101 ? 15 : 1));
          return tabsById[tabId] || null;
        },
        onActivated: { addListener: (fn) => listeners.onActivated.push(fn) },
        onUpdated: { addListener: (fn) => listeners.onUpdated.push(fn) },
        onRemoved: { addListener: (fn) => listeners.onRemoved.push(fn) },
      },
      storage: {
        local: {
          async get(key) {
            return key in localData ? { [key]: localData[key] } : {};
          },
          async set(obj) {
            localSetCalls += 1;
            Object.assign(localData, obj);
          },
        },
        session: {
          async get(key) {
            await Promise.resolve();
            return key in sessionData ? { [key]: sessionData[key] } : {};
          },
          async set(obj) {
            Object.assign(sessionData, obj);
          },
        },
      },
    },
    fetch: (_url, options) =>
      new Promise((resolve) => {
        fetchWaiters.push(() => {
          postedBodies.push(JSON.parse(options.body));
          resolve({ ok: true, status: 204 });
        });
      }),
  };
  context.globalThis = context;

  vm.runInContext(workerSource, vm.createContext(context));

  assert.equal(listeners.onActivated.length, 1);
  assert.equal(listeners.onUpdated.length, 1);
  assert.equal(listeners.onRemoved.length, 1);

  // Trigger two tab activations and a close back-to-back while fetch is still hanging.
  listeners.onActivated[0]({ tabId: 101 });
  listeners.onActivated[0]({ tabId: 102 });
  listeners.onRemoved[0](101);

  // Wait until all 3 fetch calls have been initiated (proving queue did NOT block on fetch).
  for (let i = 0; i < 40 && fetchWaiters.length < 3; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(fetchWaiters.length, 3, 'all 3 tab events should dispatch without waiting on fetch');

  // Resolve pending network sends.
  while (fetchWaiters.length > 0) {
    fetchWaiters.shift()();
  }
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(postedBodies.length, 3);
  assert.equal(postedBodies[0].event, 'tmTabActivated');
  assert.equal(postedBodies[0].tabId, 101);
  assert.equal(postedBodies[0].hostname, 'example.com');

  assert.equal(postedBodies[1].event, 'tmTabActivated');
  assert.equal(postedBodies[1].tabId, 102);
  assert.equal(postedBodies[1].restricted, true);
  assert.equal('hostname' in postedBodies[1], false);
  assert.equal(postedBodies[1].previousTabId, 101);
  assert.equal(postedBodies[1].previousHostname, 'example.com');

  assert.equal(postedBodies[2].event, 'tmTabClosed');
  assert.equal(postedBodies[2].tabId, 101);
  assert.equal(postedBodies[2].hostname, 'example.com');

  // Dwell state must ONLY be persisted in chrome.storage.session, never local.
  assert.equal('dwellState' in sessionData, true);
  assert.equal('dwellState' in localData, false);
  assert.equal(localSetCalls, 1); // Only installId was written to local storage.
});
