'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Events = require('../extension/shared/events.js');
const Tracking = require('../extension/shared/tracking-logic.js');

const CONTRACT = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'contract-examples.json'), 'utf8')
);

function findExamples(eventName) {
  const matches = CONTRACT.events.filter((entry) => entry.event === eventName);
  assert.ok(matches.length > 0, `missing ${eventName} in contract-examples.json`);
  return matches;
}

function metadataFrom(example) {
  return {
    siteKey: example.siteKey,
    installId: example.installId,
    browserSessionId: example.browserSessionId,
    sentAt: example.sentAt,
  };
}

test('built tmPageView event matches contract-examples.json exactly', () => {
  const expected = findExamples('tmPageView')[0];

  const pageMessage = Events.buildPageViewMessage({
    url: `https://${expected.hostname}${expected.path}?tab=1#top`,
    referrer: `https://${expected.referrerHostname}/home?from=nav`,
    collectedAt: expected.collectedAt,
  });

  const check = Events.validatePageMessage(pageMessage);
  assert.equal(check.ok, true);

  const built = Events.buildCollectorEvent(check.value, metadataFrom(expected));
  assert.deepEqual(built, expected);
  assert.deepEqual(Object.keys(built), Object.keys(expected));
});

test('built tmClick event matches contract-examples.json exactly', () => {
  const expected = findExamples('tmClick')[0];

  const pageMessage = Events.buildClickMessage({
    url: `https://${expected.hostname}/settings`,
    collectedAt: expected.collectedAt,
    target: {
      tagName: expected.tag.toUpperCase(),
      id: expected.id,
      name: expected.name,
      className: expected.class,
      type: expected.type,
      textContent: 'Save changes',
      value: 'should-never-be-copied',
    },
  });

  const check = Events.validatePageMessage(pageMessage);
  assert.equal(check.ok, true);

  const built = Events.buildCollectorEvent(check.value, metadataFrom(expected));
  assert.deepEqual(built, expected);
  assert.deepEqual(Object.keys(built), Object.keys(expected));
});

test('built tmTabActivated events match all four examples in contract-examples.json exactly', () => {
  const examples = findExamples('tmTabActivated');
  assert.equal(examples.length, 4);

  for (const expected of examples) {
    let state = Tracking.createEmptyState();
    const nowMs = Date.parse(expected.collectedAt);

    if (expected.previousTabId !== undefined) {
      const prevUrl = expected.previousRestricted ? undefined : `https://${expected.previousHostname}/prev`;
      const first = Tracking.applyTabEvent(
        state,
        { type: 'tabActivated', tabId: expected.previousTabId, url: prevUrl },
        nowMs - expected.previousDwellMs
      );
      state = first.state;
    }

    const newUrl = expected.restricted ? undefined : `https://${expected.hostname}/page`;
    const next = Tracking.applyTabEvent(
      state,
      { type: 'tabActivated', tabId: expected.tabId, url: newUrl },
      nowMs
    );

    assert.equal(next.eventsToSend.length, 1);
    const built = Events.buildCollectorEvent(next.eventsToSend[0], metadataFrom(expected));
    assert.deepEqual(built, expected);
    assert.deepEqual(Object.keys(built), Object.keys(expected));
  }
});

test('built tmTabClosed events match both examples in contract-examples.json exactly', () => {
  const examples = findExamples('tmTabClosed');
  assert.equal(examples.length, 2);

  for (const expected of examples) {
    let state = Tracking.createEmptyState();
    if (!expected.restricted) {
      state = Tracking.applyTabEvent(
        state,
        { type: 'tabActivated', tabId: expected.tabId, url: `https://${expected.hostname}/docs` },
        Date.parse(expected.collectedAt) - 5000
      ).state;
    }

    const closed = Tracking.applyTabEvent(
      state,
      { type: 'tabClosed', tabId: expected.tabId },
      Date.parse(expected.collectedAt)
    );

    assert.equal(closed.eventsToSend.length, 1);
    const built = Events.buildCollectorEvent(closed.eventsToSend[0], metadataFrom(expected));
    assert.deepEqual(built, expected);
    assert.deepEqual(Object.keys(built), Object.keys(expected));
  }
});
