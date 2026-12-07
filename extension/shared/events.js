/*
 * Trailmark shared event helpers (pure, no browser APIs).
 *
 * Loaded by the content script and service worker (as TrailmarkEvents on
 * globalThis), by the popup with a <script> tag, and by Node tests with
 * require(). See DESIGN.md section 3, "Loading shared code without a bundler".
 */
(function (root) {
  'use strict';

  const SITE_KEY_PATTERN = /^[A-Za-z0-9_-]{22}$/;
  const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
  const DEFAULT_COLLECTOR_ORIGIN = 'http://localhost:4317';

  const PAGE_VIEW_FIELDS = new Set(['event', 'source', 'collectedAt', 'hostname', 'path', 'referrerHostname']);
  const CLICK_FIELDS = new Set(['event', 'source', 'collectedAt', 'hostname', 'tag', 'id', 'name', 'class', 'type']);
  const CLICK_OPTIONAL_ATTRS = ['id', 'name', 'class', 'type'];

  /**
   * Returns the lowercase hostname of an http:// or https:// URL, or null for
   * anything else (chrome:// and other schemes, empty input, random text).
   * Never returns the path, query string, or fragment.
   */
  function hostnameFromUrl(url) {
    if (typeof url !== 'string' || url === '') {
      return null;
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.hostname === '' ? null : parsed.hostname.toLowerCase();
  }

  /**
   * FR-6.2: a site key is exactly 22 characters of letters, numbers, _ and -.
   * Used by the build, the popup, and the service worker.
   */
  function isValidSiteKey(key) {
    return typeof key === 'string' && SITE_KEY_PATTERN.test(key);
  }

  function isIsoDateString(value) {
    return typeof value === 'string' && ISO_DATE_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
  }

  function isValidHostnameValue(value) {
    if (typeof value !== 'string' || value === '') {
      return false;
    }
    if (/[:/?#\s]/.test(value)) {
      return false;
    }
    return hostnameFromUrl(`http://${value}`) === value;
  }

  /**
   * Returns the URL path without query string (?) or fragment (#).
   * Accepts either a full http(s) URL or a path string. Defaults to "/".
   */
  function cleanPath(input) {
    if (typeof input !== 'string' || input === '') {
      return '/';
    }
    let pathOnly = input;
    if (/^https?:\/\//i.test(input)) {
      try {
        pathOnly = new URL(input).pathname;
      } catch (error) {
        return '/';
      }
    } else {
      const hashIndex = pathOnly.indexOf('#');
      if (hashIndex !== -1) {
        pathOnly = pathOnly.slice(0, hashIndex);
      }
      const queryIndex = pathOnly.indexOf('?');
      if (queryIndex !== -1) {
        pathOnly = pathOnly.slice(0, queryIndex);
      }
    }
    if (pathOnly === '') {
      return '/';
    }
    return pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
  }

  /**
   * DESIGN.md section 8, open question 5: on the collector origin
   * (http://localhost:4317), send nothing except on /test so the dashboard
   * never generates events about itself.
   */
  function shouldTrackPage(url, collectorOrigin = DEFAULT_COLLECTOR_ORIGIN) {
    if (typeof url !== 'string' || url === '') {
      return false;
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.origin === collectorOrigin) {
      const path = cleanPath(parsed.pathname);
      return path === '/test' || path === '/test/';
    }
    return true;
  }

  function readElementString(element, propName, attrName = propName) {
    if (!element || typeof element !== 'object') {
      return '';
    }
    if (typeof element.getAttribute === 'function') {
      const attr = element.getAttribute(attrName);
      if (typeof attr === 'string') {
        return attr;
      }
    }
    const prop = element[propName];
    return typeof prop === 'string' ? prop : '';
  }

  function resolveElementTarget(target) {
    if (!target || typeof target !== 'object') {
      return null;
    }
    if (target.nodeType === 3 && target.parentElement) {
      return target.parentElement;
    }
    return target;
  }

  function isPasswordInput(element) {
    if (!element || typeof element !== 'object') {
      return false;
    }
    const tag = readElementString(element, 'tagName').toLowerCase() || readElementString(element, 'tag').toLowerCase();
    if (tag !== 'input') {
      return false;
    }
    const type = readElementString(element, 'type').toLowerCase();
    return type === 'password';
  }

  /**
   * FR-2.4 & NFR-1: password fields (input[type=password]) must never produce
   * any event data. Also ignores a <label> whose control is a password input.
   */
  function isPasswordField(target) {
    const element = resolveElementTarget(target);
    if (!element) {
      return false;
    }
    if (isPasswordInput(element)) {
      return true;
    }
    const tag = readElementString(element, 'tagName').toLowerCase() || readElementString(element, 'tag').toLowerCase();
    if (tag === 'label' && element.control && isPasswordInput(element.control)) {
      return true;
    }
    return false;
  }

  /**
   * FR-2.3 & NFR-1: extracts only the whitelisted click attributes
   * (tag, id, name, class, type), omitting empty values. Never reads text or
   * value. Returns null for password fields or non-element targets.
   */
  function extractClickDetails(target) {
    const element = resolveElementTarget(target);
    if (!element || isPasswordField(element)) {
      return null;
    }
    const rawTag = readElementString(element, 'tagName') || readElementString(element, 'tag');
    const tag = rawTag.toLowerCase();
    if (tag === '') {
      return null;
    }

    const details = { tag };
    const id = readElementString(element, 'id');
    if (id !== '') {
      details.id = id;
    }
    const name = readElementString(element, 'name');
    if (name !== '') {
      details.name = name;
    }
    const className = readElementString(element, 'className', 'class');
    if (className !== '') {
      details.class = className;
    }
    const type = readElementString(element, 'type');
    if (type !== '') {
      details.type = type;
    }
    return details;
  }

  /**
   * Builds a sanitized tmPageView message from the content script.
   * Never includes a page title (DESIGN.md section 8, #9) or query/fragment.
   */
  function buildPageViewMessage({ url, referrer = '', collectedAt = new Date().toISOString() } = {}) {
    const hostname = hostnameFromUrl(url);
    if (!hostname) {
      return null;
    }
    const message = {
      event: 'tmPageView',
      source: 'page',
      collectedAt,
      hostname,
      path: cleanPath(url),
    };
    const referrerHostname = hostnameFromUrl(referrer);
    if (referrerHostname) {
      message.referrerHostname = referrerHostname;
    }
    return message;
  }

  /**
   * Builds a sanitized tmClick message from the content script, or returns
   * null if the target is a password field or not trackable.
   */
  function buildClickMessage({ url, target, collectedAt = new Date().toISOString() } = {}) {
    const hostname = hostnameFromUrl(url);
    if (!hostname) {
      return null;
    }
    const details = extractClickDetails(target);
    if (!details) {
      return null;
    }
    return {
      event: 'tmClick',
      source: 'page',
      collectedAt,
      hostname,
      ...details,
    };
  }

  function hasOnlyKeys(obj, allowedKeys) {
    return Object.keys(obj).every((key) => allowedKeys.has(key));
  }

  /**
   * NFR-4: validates a message arriving from a content script in the service
   * worker. Rejects unknown event names, invalid sources, extra fields, bad
   * types, and password-field click payloads.
   */
  function validatePageMessage(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return { ok: false, error: 'message must be an object' };
    }
    if (message.source !== 'page') {
      return { ok: false, error: 'invalid source' };
    }
    if (!isIsoDateString(message.collectedAt)) {
      return { ok: false, error: 'invalid collectedAt' };
    }
    if (!isValidHostnameValue(message.hostname)) {
      return { ok: false, error: 'invalid hostname' };
    }

    if (message.event === 'tmPageView') {
      if (!hasOnlyKeys(message, PAGE_VIEW_FIELDS)) {
        return { ok: false, error: 'unexpected field in tmPageView' };
      }
      if (typeof message.path !== 'string' || !message.path.startsWith('/') || /[?#]/.test(message.path)) {
        return { ok: false, error: 'invalid path' };
      }
      if (message.referrerHostname !== undefined && !isValidHostnameValue(message.referrerHostname)) {
        return { ok: false, error: 'invalid referrerHostname' };
      }
      const clean = {
        event: 'tmPageView',
        source: 'page',
        collectedAt: message.collectedAt,
        hostname: message.hostname,
        path: message.path,
      };
      if (message.referrerHostname !== undefined) {
        clean.referrerHostname = message.referrerHostname;
      }
      return { ok: true, value: clean };
    }

    if (message.event === 'tmClick') {
      if (!hasOnlyKeys(message, CLICK_FIELDS)) {
        return { ok: false, error: 'unexpected field in tmClick' };
      }
      if (typeof message.tag !== 'string' || message.tag === '') {
        return { ok: false, error: 'invalid tag' };
      }
      for (const attr of CLICK_OPTIONAL_ATTRS) {
        if (message[attr] !== undefined && (typeof message[attr] !== 'string' || message[attr] === '')) {
          return { ok: false, error: `invalid ${attr}` };
        }
      }
      if (message.tag.toLowerCase() === 'input' && message.type && message.type.toLowerCase() === 'password') {
        return { ok: false, error: 'password fields must not be recorded' };
      }
      const clean = {
        event: 'tmClick',
        source: 'page',
        collectedAt: message.collectedAt,
        hostname: message.hostname,
        tag: message.tag,
      };
      for (const attr of CLICK_OPTIONAL_ATTRS) {
        if (message[attr] !== undefined) {
          clean[attr] = message[attr];
        }
      }
      return { ok: true, value: clean };
    }

    return { ok: false, error: 'unknown event' };
  }

  /**
   * FR-3.2: ensures the runtime message came from this extension itself, not an
   * external extension or webpage script.
   */
  function isTrustedExtensionSender(sender, runtimeId) {
    return (
      Boolean(sender) &&
      typeof sender === 'object' &&
      typeof runtimeId === 'string' &&
      runtimeId !== '' &&
      sender.id === runtimeId
    );
  }

  function assertCommonMetadata(metadata) {
    if (!metadata || typeof metadata !== 'object') {
      throw new Error('metadata is required');
    }
    if (!isValidSiteKey(metadata.siteKey)) {
      throw new Error('invalid siteKey');
    }
    if (typeof metadata.installId !== 'string' || metadata.installId === '') {
      throw new Error('invalid installId');
    }
    if (typeof metadata.browserSessionId !== 'string' || metadata.browserSessionId === '') {
      throw new Error('invalid browserSessionId');
    }
    if (!isIsoDateString(metadata.sentAt)) {
      throw new Error('invalid sentAt');
    }
  }

  function assignSiteIdentity(target, source, hostKey, restrictedKey) {
    if (source[restrictedKey] === true) {
      if (source[hostKey] !== undefined) {
        throw new Error(`${hostKey} and ${restrictedKey} cannot both be set`);
      }
      target[restrictedKey] = true;
      return;
    }
    if (!isValidHostnameValue(source[hostKey])) {
      throw new Error(`invalid ${hostKey}`);
    }
    target[hostKey] = source[hostKey];
  }

  /**
   * Combines a validated page message or worker tab payload with the worker's
   * common metadata into the exact contract shape defined in DESIGN.md section 4.
   */
  function buildCollectorEvent(payload, metadata) {
    assertCommonMetadata(metadata);
    if (!payload || typeof payload !== 'object') {
      throw new Error('payload must be an object');
    }

    if (payload.source === 'page') {
      const check = validatePageMessage(payload);
      if (!check.ok) {
        throw new Error(check.error);
      }
      const msg = check.value;

      const event = {
        event: msg.event,
        siteKey: metadata.siteKey,
        installId: metadata.installId,
        browserSessionId: metadata.browserSessionId,
        collectedAt: msg.collectedAt,
        sentAt: metadata.sentAt,
        source: msg.source,
        hostname: msg.hostname,
      };

      if (msg.event === 'tmPageView') {
        event.path = msg.path;
        if (msg.referrerHostname !== undefined) {
          event.referrerHostname = msg.referrerHostname;
        }
      } else if (msg.event === 'tmClick') {
        event.tag = msg.tag;
        for (const attr of CLICK_OPTIONAL_ATTRS) {
          if (msg[attr] !== undefined) {
            event[attr] = msg[attr];
          }
        }
      }
      return event;
    }

    if (payload.source === 'worker') {
      if (!isIsoDateString(payload.collectedAt)) {
        throw new Error('invalid collectedAt');
      }
      const event = {
        event: payload.event,
        siteKey: metadata.siteKey,
        installId: metadata.installId,
        browserSessionId: metadata.browserSessionId,
        collectedAt: payload.collectedAt,
        sentAt: metadata.sentAt,
        source: 'worker',
      };

      if (payload.event === 'tmTabActivated') {
        if (!Number.isInteger(payload.tabId)) {
          throw new Error('invalid tabId');
        }
        event.tabId = payload.tabId;
        assignSiteIdentity(event, payload, 'hostname', 'restricted');

        if (payload.previousTabId !== undefined) {
          if (!Number.isInteger(payload.previousTabId)) {
            throw new Error('invalid previousTabId');
          }
          if (typeof payload.previousDwellMs !== 'number' || !Number.isFinite(payload.previousDwellMs) || payload.previousDwellMs < 0) {
            throw new Error('invalid previousDwellMs');
          }
          event.previousTabId = payload.previousTabId;
          assignSiteIdentity(event, payload, 'previousHostname', 'previousRestricted');
          event.previousDwellMs = payload.previousDwellMs;
        }
        return event;
      }

      if (payload.event === 'tmTabClosed') {
        if (!Number.isInteger(payload.tabId)) {
          throw new Error('invalid tabId');
        }
        event.tabId = payload.tabId;
        assignSiteIdentity(event, payload, 'hostname', 'restricted');
        return event;
      }

      throw new Error('unknown worker event');
    }

    throw new Error('invalid source');
  }

  const Events = {
    DEFAULT_COLLECTOR_ORIGIN,
    hostnameFromUrl,
    isValidSiteKey,
    isValidHostnameValue,
    cleanPath,
    shouldTrackPage,
    isPasswordField,
    extractClickDetails,
    buildPageViewMessage,
    buildClickMessage,
    validatePageMessage,
    isTrustedExtensionSender,
    buildCollectorEvent,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Events;
  } else {
    root.TrailmarkEvents = Events;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
