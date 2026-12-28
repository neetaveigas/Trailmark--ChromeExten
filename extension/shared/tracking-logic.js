/*
 * Trailmark tracking logic (pure, no browser APIs).
 *
 * Implements tab activation, tab closing, restricted-host handling, and
 * dwell-time calculation as pure state transitions:
 *   (state, event, nowMs) -> { state, eventsToSend }
 *
 * FR-5.1 to FR-5.3, DESIGN.md section 4 and section 5.
 */
(function (root, factory) {
  'use strict';
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory(require('./events.js'));
  } else {
    root.TrailmarkTracking = factory(root.TrailmarkEvents);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Events) {
  'use strict';

  if (!Events) {
    throw new Error('tracking-logic.js needs events.js to be loaded first');
  }

  function createEmptyState() {
    return {
      activeTab: null,
      previousTab: null,
      tabs: {},
    };
  }

  /**
   * Classifies a tab URL into either { hostname } for permitted trackable pages
   * or { restricted: true } for chrome://, blank tabs, missing URLs, sites
   * outside host_permissions, or the collector dashboard itself (DESIGN.md
   * section 8, open question 5: collector origin except /test).
   * Hostname and restricted are mutually exclusive.
   */
  function classifyTabUrl(url) {
    const hostname = Events.hostnameFromUrl(url);
    if (hostname && Events.shouldTrackPage(url)) {
      return { hostname };
    }
    return { restricted: true };
  }

  function normalizeSiteEntry(entry) {
    if (!entry || typeof entry !== 'object') {
      return { restricted: true };
    }
    if (entry.restricted !== true && Events.isValidHostnameValue(entry.hostname)) {
      return { hostname: entry.hostname };
    }
    return { restricted: true };
  }

  function normalizeTimedTab(rawTab) {
    if (!rawTab || typeof rawTab !== 'object' || !Number.isInteger(rawTab.tabId)) {
      return null;
    }
    if (typeof rawTab.startedAtMs !== 'number' || !Number.isFinite(rawTab.startedAtMs)) {
      return null;
    }
    const normalized = {
      tabId: rawTab.tabId,
      ...normalizeSiteEntry(rawTab),
      startedAtMs: rawTab.startedAtMs,
    };
    if (typeof rawTab.endedAtMs === 'number' && Number.isFinite(rawTab.endedAtMs)) {
      normalized.endedAtMs = rawTab.endedAtMs;
    }
    return normalized;
  }

  /**
   * Normalizes persisted dwell state. Missing or unreadable state is treated
   * as "no active tab yet" (Issue #6, DESIGN.md section 5).
   */
  function normalizeState(rawState) {
    if (!rawState || typeof rawState !== 'object' || Array.isArray(rawState)) {
      return createEmptyState();
    }

    const tabs = {};
    if (rawState.tabs && typeof rawState.tabs === 'object' && !Array.isArray(rawState.tabs)) {
      for (const [key, entry] of Object.entries(rawState.tabs)) {
        tabs[key] = normalizeSiteEntry(entry);
      }
    }

    return {
      activeTab: normalizeTimedTab(rawState.activeTab),
      previousTab: normalizeTimedTab(rawState.previousTab),
      tabs,
    };
  }

  function computeDwellMs(startedAtMs, nowMs) {
    if (typeof startedAtMs !== 'number' || !Number.isFinite(startedAtMs)) {
      return 0;
    }
    return Math.max(0, Math.round(nowMs - startedAtMs));
  }

  function applyTabActivated(state, event, nowMs) {
    if (!Number.isInteger(event.tabId)) {
      return { state, eventsToSend: [] };
    }

    const site = classifyTabUrl(event.url);
    const nextTabs = { ...state.tabs, [String(event.tabId)]: site };
    const prev = state.activeTab;

    // If Chrome reports activation on the tab already marked active, keep its
    // dwell start time and update its site metadata without a self-transition.
    if (prev && prev.tabId === event.tabId) {
      return {
        state: {
          activeTab: {
            tabId: prev.tabId,
            ...site,
            startedAtMs: prev.startedAtMs,
          },
          previousTab: state.previousTab,
          tabs: nextTabs,
        },
        eventsToSend: [],
      };
    }

    const payload = {
      event: 'tmTabActivated',
      source: 'worker',
      collectedAt: new Date(nowMs).toISOString(),
      tabId: event.tabId,
      ...site,
    };

    // Use activeTab if still open, or previousTab if the active tab closed right
    // before onActivated fired (Issue #13 review).
    const previous = prev || state.previousTab;
    if (previous) {
      const dwellEndMs = typeof previous.endedAtMs === 'number' ? previous.endedAtMs : nowMs;
      payload.previousTabId = previous.tabId;
      if (previous.restricted || !previous.hostname) {
        payload.previousRestricted = true;
      } else {
        payload.previousHostname = previous.hostname;
      }
      payload.previousDwellMs = computeDwellMs(previous.startedAtMs, dwellEndMs);
    }

    return {
      state: {
        activeTab: {
          tabId: event.tabId,
          ...site,
          startedAtMs: nowMs,
        },
        previousTab: null,
        tabs: nextTabs,
      },
      eventsToSend: [payload],
    };
  }

  function applyTabUpdated(state, event) {
    if (!Number.isInteger(event.tabId)) {
      return { state, eventsToSend: [] };
    }

    const site = classifyTabUrl(event.url);
    const nextTabs = { ...state.tabs, [String(event.tabId)]: site };
    let nextActiveTab = state.activeTab;

    if (nextActiveTab && nextActiveTab.tabId === event.tabId) {
      nextActiveTab = {
        tabId: nextActiveTab.tabId,
        ...site,
        startedAtMs: nextActiveTab.startedAtMs,
      };
    }

    return {
      state: {
        activeTab: nextActiveTab,
        previousTab: state.previousTab,
        tabs: nextTabs,
      },
      eventsToSend: [],
    };
  }

  function applyTabClosed(state, event, nowMs) {
    if (!Number.isInteger(event.tabId)) {
      return { state, eventsToSend: [] };
    }

    const key = String(event.tabId);
    const knownSite = state.tabs[key]
      ? normalizeSiteEntry(state.tabs[key])
      : state.activeTab && state.activeTab.tabId === event.tabId
        ? normalizeSiteEntry(state.activeTab)
        : { restricted: true };

    const nextTabs = { ...state.tabs };
    delete nextTabs[key];

    const closingActive = state.activeTab && state.activeTab.tabId === event.tabId;
    const nextActiveTab = closingActive ? null : state.activeTab;
    // Keep the closed active tab's dwell info until the next tab activates so
    // onRemoved firing before onActivated never loses its dwell time (Issue #13).
    const nextPreviousTab = closingActive
      ? {
          tabId: state.activeTab.tabId,
          ...normalizeSiteEntry(state.activeTab),
          startedAtMs: state.activeTab.startedAtMs,
          endedAtMs: nowMs,
        }
      : state.previousTab;

    const payload = {
      event: 'tmTabClosed',
      source: 'worker',
      collectedAt: new Date(nowMs).toISOString(),
      tabId: event.tabId,
      ...knownSite,
    };

    return {
      state: {
        activeTab: nextActiveTab,
        previousTab: nextPreviousTab,
        tabs: nextTabs,
      },
      eventsToSend: [payload],
    };
  }

  /**
   * Pure state transition for worker tab events:
   * - type: 'tabActivated' | 'tabUpdated' | 'tabClosed'
   */
  function applyTabEvent(rawState, event, nowMs = Date.now()) {
    const state = normalizeState(rawState);
    if (!event || typeof event !== 'object') {
      return { state, eventsToSend: [] };
    }
    const timestampMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();

    if (event.type === 'tabActivated') {
      return applyTabActivated(state, event, timestampMs);
    }
    if (event.type === 'tabUpdated') {
      return applyTabUpdated(state, event);
    }
    if (event.type === 'tabClosed') {
      return applyTabClosed(state, event, timestampMs);
    }

    return { state, eventsToSend: [] };
  }

  return {
    createEmptyState,
    classifyTabUrl,
    normalizeState,
    computeDwellMs,
    applyTabEvent,
  };
});
