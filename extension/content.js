/*
 * Trailmark content script (FR-2.1 to FR-2.4, FR-3.1, NFR-1, NFR-5).
 *
 * Runs after shared/events.js and shared/tracking-logic.js (see the manifest's
 * content_scripts js list). Sends sanitized tmPageView and tmClick messages
 * to the service worker; never reads page text, input values, titles, or
 * password fields.
 */
(function () {
  'use strict';

  const Events = globalThis.TrailmarkEvents;
  if (!Events || typeof Events.shouldTrackPage !== 'function') {
    return;
  }
  if (!Events.shouldTrackPage(window.location.href)) {
    return;
  }

  let contextInvalidated = false;

  function handleContextInvalidated(message) {
    if (contextInvalidated) {
      return;
    }
    contextInvalidated = true;
    document.removeEventListener('click', onDocumentClick, true);
    if (message) {
      console.warn('[Trailmark]', message);
    }
  }

  function sendToWorker(payload) {
    if (!payload || contextInvalidated) {
      return;
    }
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) {
      handleContextInvalidated('Extension context unavailable; refresh page after reload.');
      return;
    }
    try {
      chrome.runtime.sendMessage(payload, () => {
        const lastError = chrome.runtime.lastError;
        if (!lastError) {
          return;
        }
        if (typeof lastError.message === 'string' && lastError.message.includes('Extension context invalidated')) {
          handleContextInvalidated('Extension was reloaded; refresh page to resume tracking.');
          return;
        }
        console.warn('[Trailmark] sendMessage failed:', lastError.message);
      });
    } catch (error) {
      handleContextInvalidated('Extension context invalidated; refresh page to resume tracking.');
    }
  }

  function sendPageView() {
    const payload = Events.buildPageViewMessage({
      url: window.location.href,
      referrer: document.referrer,
      collectedAt: new Date().toISOString(),
    });
    sendToWorker(payload);
  }

  function onDocumentClick(event) {
    if (Events.isPasswordField(event.target)) {
      return;
    }
    const payload = Events.buildClickMessage({
      url: window.location.href,
      target: event.target,
      collectedAt: new Date().toISOString(),
    });
    sendToWorker(payload);
  }

  document.addEventListener('click', onDocumentClick, { capture: true, passive: true });
  sendPageView();
})();
