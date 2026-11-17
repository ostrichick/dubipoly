/* oxlint-disable typescript/no-floating-promises */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TRAVEL_NAMES, pickTravelNames } from '../lib/names.ts';

test('eight short neutral travel name candidates', () => {
  assert.equal(TRAVEL_NAMES.length, 8);
  for (const name of TRAVEL_NAMES) {
    assert.ok(name.length >= 1 && name.length <= 24);
    assert.match(name, /^[A-Za-z]+$/);
  }
  assert.equal(new Set(TRAVEL_NAMES).size, TRAVEL_NAMES.length);
});

test('random picks are always two distinct names', () => {
  const candidates: readonly string[] = TRAVEL_NAMES;
  for (let first = 0; first < candidates.length; first++) {
    for (let offset = 0; offset < candidates.length - 1; offset++) {
      let calls = 0;
      const scripted = (max: number) => {
        calls++;
        return calls === 1 ? first : offset % max;
      };
      const [a, b] = pickTravelNames(scripted);
      assert.notEqual(a, b);
      assert.ok(candidates.includes(a));
      assert.ok(candidates.includes(b));
    }
  }
});
