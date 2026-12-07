'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const Events = require('../extension/shared/events.js');
const { injectBuildValues } = require('../scripts/build.js');

const REPO_ROOT = path.resolve(__dirname, '..');

// ---- Path and referrer cleaning ----

test('cleanPath removes query string and fragment from URLs and paths', () => {
  assert.equal(Events.cleanPath('https://example.com/settings?tab=1&token=secret#top'), '/settings');
  assert.equal(Events.cleanPath('/account/profile?email=a@b.com#security'), '/account/profile');
  assert.equal(Events.cleanPath('/docs#section-2'), '/docs');
  assert.equal(Events.cleanPath('/search?q=private+query'), '/search');
  assert.equal(Events.cleanPath('https://example.com'), '/');
  assert.equal(Events.cleanPath(''), '/');
  assert.equal(Events.cleanPath(null), '/');
});

test('buildPageViewMessage cleans path, reduces referrer to hostname, and omits page title', () => {
  const msg = Events.buildPageViewMessage({
    url: 'https://Example.COM/settings?secret=123#section',
    referrer: 'https://Portal.Example.org/inbox/42?msg=private#reply',
    collectedAt: '2026-12-02T10:00:00.000Z',
    title: 'Private Email Subject - Inbox',
  });

  assert.deepEqual(msg, {
    event: 'tmPageView',
    source: 'page',
    collectedAt: '2026-12-02T10:00:00.000Z',
    hostname: 'example.com',
    path: '/settings',
    referrerHostname: 'portal.example.org',
  });
  assert.equal('title' in msg, false);
});

test('buildPageViewMessage omits referrerHostname when referrer is empty or non-http(s)', () => {
  const noRef = Events.buildPageViewMessage({
    url: 'https://example.com/home',
    referrer: '',
    collectedAt: '2026-12-02T10:00:00.000Z',
  });
  assert.equal('referrerHostname' in noRef, false);

  const chromeRef = Events.buildPageViewMessage({
    url: 'https://example.com/home',
    referrer: 'chrome://extensions',
    collectedAt: '2026-12-02T10:00:00.000Z',
  });
  assert.equal('referrerHostname' in chromeRef, false);
});

test('shouldTrackPage ignores collector dashboard but tracks collector /test and other sites', () => {
  assert.equal(Events.shouldTrackPage('http://localhost:4317/'), false);
  assert.equal(Events.shouldTrackPage('http://localhost:4317/events'), false);
  assert.equal(Events.shouldTrackPage('http://localhost:4317/test'), true);
  assert.equal(Events.shouldTrackPage('http://localhost:4317/test?foo=1#bar'), true);
  assert.equal(Events.shouldTrackPage('https://example.com/'), true);
  assert.equal(Events.shouldTrackPage('chrome://extensions'), false);
});

// ---- Click-field whitelist & password fields ----

test('extractClickDetails includes only tag, id, name, class, type and never text or value', () => {
  const button = {
    tagName: 'BUTTON',
    id: 'save',
    name: 'save',
    className: 'btn primary',
    type: 'submit',
    textContent: 'Secret Button Label',
    innerText: 'Secret Button Label',
    innerHTML: '<span>Secret</span>',
    value: 'Sensitive Value',
    title: 'Hover Secret',
    'aria-label': 'Private Action',
  };

  const details = Events.extractClickDetails(button);
  assert.deepEqual(details, {
    tag: 'button',
    id: 'save',
    name: 'save',
    class: 'btn primary',
    type: 'submit',
  });
  assert.deepEqual(Object.keys(details).sort(), ['class', 'id', 'name', 'tag', 'type']);
});

test('extractClickDetails reads SVG class attribute via getAttribute instead of SVGAnimatedString', () => {
  const svgIcon = {
    tagName: 'SVG',
    className: { baseVal: 'icon' },
    getAttribute(attr) {
      if (attr === 'class') return 'icon-small';
      if (attr === 'id') return 'menu-icon';
      return null;
    },
  };
  assert.deepEqual(Events.extractClickDetails(svgIcon), {
    tag: 'svg',
    id: 'menu-icon',
    class: 'icon-small',
  });
});

test('extractClickDetails omits empty optional attributes and unwraps text nodes', () => {
  const link = {
    tagName: 'A',
    id: 'test-link',
    name: '',
    className: 'link',
    type: '',
    textContent: 'Click here',
    href: 'https://example.com/private?token=abc',
  };
  assert.deepEqual(Events.extractClickDetails({ nodeType: 3, parentElement: link }), {
    tag: 'a',
    id: 'test-link',
    class: 'link',
  });
});

test('password fields (input[type=password] and wrapping label) are completely ignored', () => {
  const pwInput = {
    tagName: 'INPUT',
    id: 'password-field',
    name: 'password',
    type: 'password',
    value: 'super-secret-password',
  };
  assert.equal(Events.isPasswordField(pwInput), true);
  assert.equal(Events.extractClickDetails(pwInput), null);
  assert.equal(
    Events.buildClickMessage({ url: 'http://localhost:4317/test', target: pwInput }),
    null
  );

  // Case-insensitive attribute check
  const pwUpper = {
    tagName: 'input',
    getAttribute(name) {
      return name === 'type' ? 'PASSWORD' : null;
    },
  };
  assert.equal(Events.isPasswordField(pwUpper), true);
  assert.equal(Events.extractClickDetails(pwUpper), null);

  // Wrapping <label> for a password field
  const pwLabel = { tagName: 'LABEL', control: pwInput, textContent: 'Password' };
  assert.equal(Events.isPasswordField(pwLabel), true);
  assert.equal(Events.extractClickDetails(pwLabel), null);

  // Regular text input is NOT ignored, and still never captures its value
  const textInput = {
    tagName: 'INPUT',
    id: 'name-field',
    name: 'name',
    type: 'text',
    value: 'Alice Private',
  };
  assert.equal(Events.isPasswordField(textInput), false);
  assert.deepEqual(Events.extractClickDetails(textInput), {
    tag: 'input',
    id: 'name-field',
    name: 'name',
    type: 'text',
  });
});

// ---- Service worker message validation (NFR-4, FR-3.2) ----

test('validatePageMessage accepts valid tmPageView and tmClick messages', () => {
  const pageView = Events.validatePageMessage({
    event: 'tmPageView',
    source: 'page',
    collectedAt: '2026-12-02T10:00:00.000Z',
    hostname: 'example.com',
    path: '/settings',
    referrerHostname: 'docs.example.com',
  });
  assert.equal(pageView.ok, true);
  assert.equal(pageView.value.path, '/settings');

  const click = Events.validatePageMessage({
    event: 'tmClick',
    source: 'page',
    collectedAt: '2026-12-02T10:00:05.000Z',
    hostname: 'example.com',
    tag: 'button',
    id: 'save',
  });
  assert.equal(click.ok, true);
  assert.equal(click.value.tag, 'button');
});

test('validatePageMessage rejects unknown event names, wrong sources, and extra fields', () => {
  const basePageView = {
    event: 'tmPageView',
    source: 'page',
    collectedAt: '2026-12-02T10:00:00.000Z',
    hostname: 'example.com',
    path: '/settings',
  };

  assert.equal(Events.validatePageMessage(null).ok, false);
  assert.equal(Events.validatePageMessage([]).ok, false);
  assert.equal(Events.validatePageMessage({ ...basePageView, event: 'tmFakeEvent' }).ok, false);
  assert.equal(Events.validatePageMessage({ ...basePageView, event: 'tmTabActivated' }).ok, false);
  assert.equal(Events.validatePageMessage({ ...basePageView, source: 'worker' }).ok, false);
  assert.equal(Events.validatePageMessage({ ...basePageView, source: 'webpage' }).ok, false);
  assert.equal(Events.validatePageMessage({ ...basePageView, title: 'Secret Title' }).ok, false);
  assert.equal(Events.validatePageMessage({ ...basePageView, url: 'https://example.com/settings?x=1' }).ok, false);
  assert.equal(Events.validatePageMessage({ ...basePageView, path: '/settings?secret=1' }).ok, false);
  assert.equal(Events.validatePageMessage({ ...basePageView, path: '/settings#frag' }).ok, false);
  assert.equal(Events.validatePageMessage({ ...basePageView, referrerHostname: 'https://example.com' }).ok, false);
  assert.equal(Events.validatePageMessage({ ...basePageView, hostname: 'example.com:443' }).ok, false);

  const baseClick = {
    event: 'tmClick',
    source: 'page',
    collectedAt: '2026-12-02T10:00:05.000Z',
    hostname: 'example.com',
    tag: 'button',
  };
  assert.equal(Events.validatePageMessage({ ...baseClick, text: 'Submit' }).ok, false);
  assert.equal(Events.validatePageMessage({ ...baseClick, value: '1234' }).ok, false);
  assert.equal(Events.validatePageMessage({ ...baseClick, extra: 'nope' }).ok, false);
  assert.equal(Events.validatePageMessage({ ...baseClick, tag: 'input', type: 'password' }).ok, false);
});

test('isTrustedExtensionSender only accepts senders matching runtime.id', () => {
  assert.equal(Events.isTrustedExtensionSender({ id: 'ext-123' }, 'ext-123'), true);
  assert.equal(Events.isTrustedExtensionSender({ id: 'other-ext' }, 'ext-123'), false);
  assert.equal(Events.isTrustedExtensionSender({ url: 'https://evil.com' }, 'ext-123'), false);
  assert.equal(Events.isTrustedExtensionSender(null, 'ext-123'), false);
});

// ---- Privacy leak check on serialized events (NFR-1) ----

test('serialized page-view and click events contain no full URL, query string, title, text, or value', () => {
  const fullUrl = 'https://example.com/checkout?token=secret_token_999#step2';
  const referrerUrl = 'https://referrer.example.net/cart?coupon=VIP50#items';
  const secretTitle = 'My Secret Checkout Page';
  const secretText = 'Pay $500 Now';
  const secretInputValue = 'user-typed-secret-value';

  const metadata = {
    siteKey: 'tmTestSiteKey_0123-abc',
    installId: '3f1c2a9e-6b7d-4e21-9a5f-1c2d3e4f5a6b',
    browserSessionId: '8a7b6c5d-4e3f-4a1b-9c8d-7e6f5a4b3c2d',
    sentAt: '2026-12-02T10:00:00.050Z',
  };

  const pageViewMsg = Events.buildPageViewMessage({
    url: fullUrl,
    referrer: referrerUrl,
    collectedAt: '2026-12-02T10:00:00.000Z',
    title: secretTitle,
  });
  const clickMsg = Events.buildClickMessage({
    url: fullUrl,
    collectedAt: '2026-12-02T10:00:05.000Z',
    target: {
      tagName: 'INPUT',
      id: 'coupon',
      name: 'coupon',
      className: 'field',
      type: 'text',
      textContent: secretText,
      innerText: secretText,
      value: secretInputValue,
      title: secretTitle,
    },
  });

  const serialized = JSON.stringify([
    Events.buildCollectorEvent(pageViewMsg, metadata),
    Events.buildCollectorEvent(clickMsg, metadata),
  ]);

  for (const forbidden of [
    'https://',
    'http://',
    '?',
    '#',
    'secret_token_999',
    'VIP50',
    secretTitle,
    secretText,
    secretInputValue,
  ]) {
    assert.equal(serialized.includes(forbidden), false, `serialized event leaked ${JSON.stringify(forbidden)}`);
  }
});

// ---- Service worker wiring & promise-cached sessionId (#2) ----

test('service worker registers top-level listeners, shares one browserSessionId across concurrent messages, and survives failed fetch', async () => {
  const localData = {};
  const sessionData = {};
  const listeners = { onInstalled: [], onMessage: [] };
  const postedBodies = [];
  let fetchShouldFail = false;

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
        get: async () => null,
        onActivated: { addListener: () => {} },
        onUpdated: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
      },
      storage: {
        local: {
          async get(key) {
            return key in localData ? { [key]: localData[key] } : {};
          },
          async set(obj) {
            Object.assign(localData, obj);
          },
        },
        session: {
          async get(key) {
            // Yield a microtask so concurrent calls overlap before .set() runs.
            await Promise.resolve();
            return key in sessionData ? { [key]: sessionData[key] } : {};
          },
          async set(obj) {
            Object.assign(sessionData, obj);
          },
        },
      },
    },
    fetch: async (_url, options) => {
      if (fetchShouldFail) {
        throw new Error('ECONNREFUSED');
      }
      postedBodies.push(JSON.parse(options.body));
      return { ok: true, status: 204 };
    },
  };
  context.globalThis = context;

  vm.runInContext(workerSource, vm.createContext(context));

  assert.equal(listeners.onInstalled.length, 1);
  assert.equal(listeners.onMessage.length, 1);

  const sendMessage = (msg, sender = { id: 'trailmark-test-id' }) =>
    new Promise((resolve) => {
      const keepOpen = listeners.onMessage[0](msg, sender, resolve);
      assert.equal(typeof keepOpen, 'boolean');
    });

  // Fire two concurrent page messages before session storage is populated.
  const msg1 = Events.buildPageViewMessage({
    url: 'https://example.com/a?q=1',
    collectedAt: '2026-12-02T10:00:00.000Z',
  });
  const msg2 = Events.buildClickMessage({
    url: 'https://example.com/a',
    collectedAt: '2026-12-02T10:00:01.000Z',
    target: { tagName: 'BUTTON', id: 'go' },
  });

  const [res1, res2] = await Promise.all([sendMessage(msg1), sendMessage(msg2)]);
  assert.equal(res1.ok, true);
  assert.equal(res2.ok, true);
  assert.equal(postedBodies.length, 2);
  assert.equal(postedBodies[0].browserSessionId, postedBodies[1].browserSessionId);
  assert.equal(postedBodies[0].installId, postedBodies[1].installId);
  assert.equal(postedBodies[0].browserSessionId, sessionData.browserSessionId);

  // Untrusted sender and extra-field message are rejected without posting.
  const untrusted = await sendMessage(msg1, { id: 'evil-ext' });
  assert.equal(untrusted.ok, false);
  const extraField = await sendMessage({ ...msg1, title: 'Secret' });
  assert.equal(extraField.ok, false);
  assert.equal(postedBodies.length, 2);

  // Failed collector POST does not reject or crash the worker.
  fetchShouldFail = true;
  const failedSend = await sendMessage(msg2);
  assert.equal(failedSend.ok, true);
});

// ---- Static checks for NFR-3 and FR-4.4 ----

test('extension source files do not use eval, new Function, or innerHTML (NFR-3)', () => {
  for (const rel of ['extension/content.js', 'extension/service-worker.js', 'extension/shared/events.js']) {
    const code = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(/\beval\s*\(/.test(code), false, `${rel} uses eval`);
    assert.equal(/\bnew\s+Function\b/.test(code), false, `${rel} uses new Function`);
    assert.equal(/\.innerHTML\b/.test(code), false, `${rel} uses innerHTML`);
  }
});
