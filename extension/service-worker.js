/*
 * Trailmark service worker (classic script, Manifest V3).
 *
 * FR-3.1, FR-3.2, FR-4.1 to FR-4.5, FR-5.1 to FR-5.3, NFR-4, NFR-5.
 * Must stay a classic script (no "type": "module" in manifest) so importScripts()
 * works. All Chrome event listeners are registered synchronously at top level.
 */
'use strict';

importScripts('shared/events.js', 'shared/tracking-logic.js', 'shared/serial-queue.js');

// Filled in by scripts/build.js. Never type a real site key here (FR-1.4).
const TRAILMARK_SITE_KEY = '__TRAILMARK_SITE_KEY__';
const TRAILMARK_COLLECTOR_URL = '__TRAILMARK_COLLECTOR_URL__';

const DWELL_STATE_KEY = 'dwellState';

const Events = globalThis.TrailmarkEvents;
const TrackingLogic = globalThis.TrailmarkTracking;
const SerialQueue = globalThis.TrailmarkSerialQueue;

const stateQueue = SerialQueue.createSerialQueue();

let installIdPromise;
let sessionIdPromise;

function logWorkerError(context, error) {
  const message = error && error.message ? error.message : String(error);
  console.warn(`[Trailmark] ${context}:`, message);
}

function getOrCreateInstallId() {
  if (!installIdPromise) {
    installIdPromise = (async () => {
      const stored = await chrome.storage.local.get('installId');
      if (typeof stored.installId === 'string' && stored.installId !== '') {
        return stored.installId;
      }
      const id = crypto.randomUUID();
      await chrome.storage.local.set({ installId: id });
      return id;
    })().catch((error) => {
      installIdPromise = undefined;
      throw error;
    });
  }
  return installIdPromise;
}

/**
 * Issue #2 / DESIGN.md section 5: stores browserSessionId in
 * chrome.storage.session and caches the pending lookup so concurrent wakeup
 * listeners share one session ID instead of overwriting each other.
 */
function getOrCreateSessionId() {
  if (!sessionIdPromise) {
    sessionIdPromise = (async () => {
      const session = await chrome.storage.session.get('browserSessionId');
      if (typeof session.browserSessionId === 'string' && session.browserSessionId !== '') {
        return session.browserSessionId;
      }
      const id = crypto.randomUUID();
      await chrome.storage.session.set({ browserSessionId: id });
      return id;
    })().catch((error) => {
      sessionIdPromise = undefined;
      throw error;
    });
  }
  return sessionIdPromise;
}

async function postEvent(event) {
  try {
    const response = await fetch(TRAILMARK_COLLECTOR_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });
    if (!response.ok) {
      console.warn(`[Trailmark] Collector rejected ${event.event} with status ${response.status}`);
    }
  } catch (error) {
    logWorkerError('Failed to send event to collector', error);
  }
}

async function sendEventWithMetadata(payload) {
  const [installId, browserSessionId] = await Promise.all([
    getOrCreateInstallId(),
    getOrCreateSessionId(),
  ]);
  const event = Events.buildCollectorEvent(payload, {
    siteKey: TRAILMARK_SITE_KEY,
    installId,
    browserSessionId,
    sentAt: new Date().toISOString(),
  });
  await postEvent(event);
}

function dispatchWorkerEvents(eventsToSend) {
  for (const payload of eventsToSend) {
    sendEventWithMetadata(payload).catch((error) => {
      logWorkerError(`Error sending ${payload.event}`, error);
    });
  }
}

async function getTabSafely(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (error) {
    return null;
  }
}

/**
 * Issue #3 & #6 / DESIGN.md section 5: reads dwellState strictly from
 * chrome.storage.session (never chrome.storage.local), computes the pure
 * transition, persists the updated state, and dispatches resulting events
 * without awaiting network sends inside the queue.
 */
function runTabStateUpdate(buildEvent) {
  return stateQueue.run(async () => {
    const tabEvent = await buildEvent();
    const stored = await chrome.storage.session.get(DWELL_STATE_KEY);
    const next = TrackingLogic.applyTabEvent(stored[DWELL_STATE_KEY], tabEvent, Date.now());
    await chrome.storage.session.set({ [DWELL_STATE_KEY]: next.state });
    dispatchWorkerEvents(next.eventsToSend);
  });
}

// FR-4.4: all event listeners are registered synchronously at top level.
chrome.runtime.onInstalled.addListener(() => {
  getOrCreateInstallId().catch((error) => {
    logWorkerError('Failed to initialize installId', error);
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!Events.isTrustedExtensionSender(sender, chrome.runtime.id)) {
    console.warn('[Trailmark] Rejected message from untrusted sender');
    sendResponse({ ok: false, error: 'untrusted sender' });
    return false;
  }

  const check = Events.validatePageMessage(message);
  if (!check.ok) {
    console.warn('[Trailmark] Rejected invalid page message:', check.error);
    sendResponse({ ok: false, error: check.error });
    return false;
  }

  sendEventWithMetadata(check.value)
    .then(() => {
      sendResponse({ ok: true });
    })
    .catch((error) => {
      logWorkerError('Error handling page event', error);
      sendResponse({ ok: false, error: error.message });
    });

  return true;
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  runTabStateUpdate(async () => {
    const tab = await getTabSafely(activeInfo.tabId);
    return {
      type: 'tabActivated',
      tabId: activeInfo.tabId,
      url: tab ? tab.url : undefined,
    };
  }).catch((error) => {
    logWorkerError('Error handling tab activation', error);
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo || (changeInfo.url === undefined && changeInfo.status !== 'loading' && changeInfo.status !== 'complete')) {
    return;
  }
  runTabStateUpdate(async () => ({
    type: 'tabUpdated',
    tabId,
    url: tab ? tab.url : undefined,
  })).catch((error) => {
    logWorkerError('Error handling tab update', error);
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  runTabStateUpdate(async () => ({
    type: 'tabClosed',
    tabId,
  })).catch((error) => {
    logWorkerError('Error handling tab close', error);
  });
});
