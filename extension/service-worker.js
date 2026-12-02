/*
 * Trailmark service worker (classic script, Manifest V3).
 *
 * FR-3.1, FR-3.2, FR-4.1 to FR-4.5, NFR-4, NFR-5.
 * Must stay a classic script (no "type": "module" in manifest) so importScripts()
 * works. All Chrome event listeners are registered synchronously at top level.
 */
'use strict';

importScripts('shared/events.js', 'shared/tracking-logic.js', 'shared/serial-queue.js');

// Filled in by scripts/build.js. Never type a real site key here (FR-1.4).
const TRAILMARK_SITE_KEY = '__TRAILMARK_SITE_KEY__';
const TRAILMARK_COLLECTOR_URL = '__TRAILMARK_COLLECTOR_URL__';

const Events = globalThis.TrailmarkEvents;

let installIdPromise;
let sessionIdPromise;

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
    console.warn('[Trailmark] Failed to send event to collector:', error.message);
  }
}

async function handlePageEvent(validatedMessage) {
  const [installId, browserSessionId] = await Promise.all([
    getOrCreateInstallId(),
    getOrCreateSessionId(),
  ]);
  const event = Events.buildCollectorEvent(validatedMessage, {
    siteKey: TRAILMARK_SITE_KEY,
    installId,
    browserSessionId,
    sentAt: new Date().toISOString(),
  });
  await postEvent(event);
}

// FR-4.4: all event listeners are registered synchronously at top level.
chrome.runtime.onInstalled.addListener(() => {
  getOrCreateInstallId().catch((error) => {
    console.warn('[Trailmark] Failed to initialize installId:', error.message);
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

  handlePageEvent(check.value)
    .then(() => {
      sendResponse({ ok: true });
    })
    .catch((error) => {
      console.warn('[Trailmark] Error handling page event:', error.message);
      sendResponse({ ok: false, error: error.message });
    });

  return true;
});
