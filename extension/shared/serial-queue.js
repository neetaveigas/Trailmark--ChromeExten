/*
 * Trailmark serial queue (pure, no browser APIs).
 *
 * Chains async tasks one after another so tab/window handlers never perform
 * overlapping read-modify-write updates on chrome.storage.session
 * (DESIGN.md section 5, Issue #3).
 */
(function (root) {
  'use strict';

  function createSerialQueue() {
    let tail = Promise.resolve();
    return {
      run(task) {
        if (typeof task !== 'function') {
          return Promise.reject(new TypeError('task must be a function'));
        }
        const result = tail.then(() => task());
        // Keep the chain alive even if a task fails, so one error
        // never blocks later events.
        tail = result.catch(() => {});
        return result;
      },
    };
  }

  const SerialQueue = { createSerialQueue };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = SerialQueue;
  } else {
    root.TrailmarkSerialQueue = SerialQueue;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
