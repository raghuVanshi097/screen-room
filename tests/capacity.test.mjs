import assert from 'assert';
import {
  capacitySlotsFromCap,
  parseOptionalMbps,
  updateAutoHostCapacity,
  updateAutoRelayCapacity,
} from '../capacity.mjs';

let passed = 0;
function test(name, run) {
  run();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

test('upload caps are optional and bounded when supplied', () => {
  assert.strictEqual(parseOptionalMbps(''), null);
  assert.strictEqual(parseOptionalMbps('  '), null);
  assert.strictEqual(parseOptionalMbps('5'), 5);
  assert.strictEqual(parseOptionalMbps('0.1'), 0.25);
  assert.strictEqual(parseOptionalMbps('120'), 100);
});

test('configured caps translate to conservative child slots', () => {
  assert.strictEqual(capacitySlotsFromCap(5_000_000, 1_000_000), 3);
  assert.strictEqual(capacitySlotsFromCap(2_000_000, 2_000_000), 0);
  assert.strictEqual(capacitySlotsFromCap(null, 1_000_000), 0);
});

test('automatic relay capacity probes upward only after sustained healthy use', () => {
  let state = { slots: 1, healthySamples: 0, pressureSamples: 0, lastAdjustedAt: 0 };
  for (const now of [4_000, 8_000]) {
    state = updateAutoRelayCapacity(state, {
      now, childCount: 1, maxSlots: 4, outgoingBps: 1_000_000, qualityLimit: 'none',
    });
    assert.strictEqual(state.slots, 1);
  }
  state = updateAutoRelayCapacity(state, {
    now: 12_000, childCount: 1, maxSlots: 4, outgoingBps: 1_000_000, qualityLimit: 'none',
  });
  assert.strictEqual(state.slots, 2);
});

test('automatic relay capacity does not grow from healthy samples without outgoing traffic', () => {
  let state = { slots: 1, healthySamples: 0, pressureSamples: 0, lastAdjustedAt: 0 };
  for (const now of [4_000, 8_000, 12_000, 16_000]) {
    state = updateAutoRelayCapacity(state, {
      now, childCount: 1, maxSlots: 4, outgoingBps: 0, qualityLimit: 'none',
    });
  }
  assert.strictEqual(state.slots, 1);
});

test('automatic relay capacity backs off under sustained pressure and can probe recovery', () => {
  let state = { slots: 1, healthySamples: 0, pressureSamples: 0, lastAdjustedAt: 0 };
  state = updateAutoRelayCapacity(state, {
    now: 4_000, childCount: 1, maxSlots: 4, outgoingBps: 1_000_000, qualityLimit: 'bandwidth',
  });
  state = updateAutoRelayCapacity(state, {
    now: 8_000, childCount: 1, maxSlots: 4, outgoingBps: 1_000_000, qualityLimit: 'bandwidth',
  });
  assert.strictEqual(state.slots, 0);
  for (const now of [12_000, 16_000, 20_000, 24_000, 28_000]) {
    state = updateAutoRelayCapacity(state, {
      now, childCount: 0, maxSlots: 4, outgoingBps: 0, qualityLimit: 'none',
    });
  }
  assert.strictEqual(state.slots, 1);
});

test('automatic relay capacity also treats a near-exhausted BWE estimate as pressure', () => {
  let state = { slots: 1, healthySamples: 0, pressureSamples: 0, lastAdjustedAt: 0 };
  state = updateAutoRelayCapacity(state, {
    now: 4_000, childCount: 1, maxSlots: 4, outgoingBps: 1_000_000, qualityLimit: 'none', bweLimited: true,
  });
  state = updateAutoRelayCapacity(state, {
    now: 8_000, childCount: 1, maxSlots: 4, outgoingBps: 1_000_000, qualityLimit: 'none', bweLimited: true,
  });
  assert.strictEqual(state.slots, 0);
});

test('automatic host capacity learns stable load and reduces its estimate after sustained pressure', () => {
  let state = { maxHealthySendBps: 0, healthySamples: 0, pressureSamples: 0, lastAdjustedAt: 0 };
  for (const now of [2_000, 4_000, 6_000]) {
    const result = updateAutoHostCapacity(state, { now, sendBps: 2_000_000, sourceBps: 500_000, qualityLimited: false });
    state = result.state;
  }
  assert.strictEqual(state.maxHealthySendBps, 2_000_000);

  for (const now of [8_000, 10_000, 12_000]) {
    const result = updateAutoHostCapacity(state, { now, sendBps: 2_200_000, sourceBps: 500_000, qualityLimited: true });
    state = result.state;
  }
  assert.ok(state.maxHealthySendBps < 2_000_000);
});

console.log(`${passed} capacity tests passed`);
