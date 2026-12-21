// Unit tests for src/retry.ts (the page's riding out of a board restart). node --test tools/retry.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unreached, retryDelay, untilReached, BoardUnreachable, RETRY_FOR_MS } from '../src/retry.ts';

test('only retries what never reached the board', () => {
  assert.equal(unreached(new TypeError('Failed to fetch')), true);
  assert.equal(unreached({ status: 502 }), true);
  assert.equal(unreached({ status: 503 }), true);
  for (const status of [200, 204, 400, 401, 403, 404, 409, 500, 504]) assert.equal(unreached({ status }), false, `HTTP ${status}`);
});

test('backoff: 0.5s, 1s, 2s, then every 2.5s, never past the minute', () => {
  assert.deepEqual([1, 2, 3, 4, 5].map((a) => retryDelay(a, 0)), [500, 1000, 2000, 2500, 2500]);
  assert.equal(retryDelay(9, RETRY_FOR_MS - 2500), 2500);
  assert.equal(retryDelay(9, RETRY_FOR_MS - 2499), null);
});

const clock = () => { let t = 0; return { now: () => t, sleep: async (ms) => { t += ms; }, at: () => t }; };

test('comes through once the board answers', async () => {
  const c = clock(); let n = 0; const retries = [];
  const res = await untilReached(async () => { if (++n < 4) throw new TypeError('Failed to fetch'); return { status: 200 }; },
    { ...c, onRetry: (r) => retries.push(r.wait) });
  assert.equal(res.status, 200); assert.equal(n, 4); assert.deepEqual(retries, [500, 1000, 2000]);
});

test('a 4xx or 500 is returned at once, never sent again', async () => {
  for (const status of [400, 409, 500]) {
    let n = 0;
    const res = await untilReached(async () => { n++; return { status }; }, clock());
    assert.equal(res.status, status); assert.equal(n, 1);
  }
});

test('gives up after a minute', async () => {
  const c = clock(); let n = 0;
  await assert.rejects(untilReached(async () => { n++; return { status: 503 }; }, c), BoardUnreachable);
  assert.ok(c.at() <= RETRY_FOR_MS, `waited ${c.at()}`);
  assert.ok(c.at() > RETRY_FOR_MS - 2500, `gave up early at ${c.at()}`);
  assert.equal(n, 1 + 3 + Math.floor((RETRY_FOR_MS - 3500) / 2500)); // the first try, the three short waits, then every 2.5s
});
