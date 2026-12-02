'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Events = require('../extension/shared/events.js');

const CONTRACT = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'contract-examples.json'), 'utf8')
);

function findExample(eventName) {
  const match = CONTRACT.events.find((entry) => entry.event === eventName);
  assert.ok(match, `missing ${eventName} in contract-examples.json`);
  return match;
}

test('built tmPageView event matches contract-examples.json exactly', () => {
  const expected = findExample('tmPageView');

  const pageMessage = Events.buildPageViewMessage({
    url: `https://${expected.hostname}${expected.path}?tab=1#top`,
    referrer: `https://${expected.referrerHostname}/home?from=nav`,
    collectedAt: expected.collectedAt,
  });

  const check = Events.validatePageMessage(pageMessage);
  assert.equal(check.ok, true);

  const built = Events.buildCollectorEvent(check.value, {
    siteKey: expected.siteKey,
    installId: expected.installId,
    browserSessionId: expected.browserSessionId,
    sentAt: expected.sentAt,
  });

  assert.deepEqual(built, expected);
  assert.deepEqual(Object.keys(built), Object.keys(expected));
});

test('built tmClick event matches contract-examples.json exactly', () => {
  const expected = findExample('tmClick');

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

  const built = Events.buildCollectorEvent(check.value, {
    siteKey: expected.siteKey,
    installId: expected.installId,
    browserSessionId: expected.browserSessionId,
    sentAt: expected.sentAt,
  });

  assert.deepEqual(built, expected);
  assert.deepEqual(Object.keys(built), Object.keys(expected));
});
