import assert from 'assert';
import { reconcileStreamTargets } from '../stream-routing.mjs';

let passed = 0;
async function test(name, run) {
  await run();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

async function main() {
  await test('failed replacement add rolls back partial additions and preserves old targets', async () => {
    const currentTargets = new Set(['old-parent']);
    const added = [];
    const removed = [];
    const result = await reconcileStreamTargets({
      currentTargets,
      desiredTargets: new Set(['new-relay', 'new-leaf']),
      addTarget: async (peerId) => {
        added.push(peerId);
        if (peerId === 'new-leaf') throw new Error('injected add failure');
      },
      removeTarget: async (peerId) => removed.push(peerId),
    });

    assert.strictEqual(result, false);
    assert.deepStrictEqual(added, ['new-relay', 'new-leaf']);
    assert.deepStrictEqual(removed, ['new-relay']);
    assert.deepStrictEqual([...currentTargets], ['old-parent']);
  });

  await test('retry succeeds before obsolete targets are removed', async () => {
    const currentTargets = new Set(['old-parent']);
    const removed = [];
    let failOnce = true;
    const addTarget = async (peerId) => {
      if (peerId === 'new-parent' && failOnce) {
        failOnce = false;
        throw new Error('temporary add failure');
      }
    };
    const removeTarget = async (peerId) => removed.push(peerId);

    const first = await reconcileStreamTargets({
      currentTargets,
      desiredTargets: new Set(['new-parent']),
      addTarget,
      removeTarget,
    });
    assert.strictEqual(first, false);
    assert.deepStrictEqual([...currentTargets], ['old-parent']);
    assert.deepStrictEqual(removed, []);

    const second = await reconcileStreamTargets({
      currentTargets,
      desiredTargets: new Set(['new-parent']),
      addTarget,
      removeTarget,
    });
    assert.strictEqual(second, true);
    assert.deepStrictEqual(removed, ['old-parent']);
    assert.deepStrictEqual([...currentTargets], ['new-parent']);
  });

  await test('a failed removal of a connected peer remains tracked for retry', async () => {
    const currentTargets = new Set(['old-child']);
    let failOnce = true;
    const result = await reconcileStreamTargets({
      currentTargets,
      desiredTargets: new Set(),
      addTarget: async () => {},
      removeTarget: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error('temporary remove failure');
        }
      },
      isPeerConnected: () => true,
    });

    assert.strictEqual(result, false);
    assert.deepStrictEqual([...currentTargets], ['old-child']);
    const retry = await reconcileStreamTargets({
      currentTargets,
      desiredTargets: new Set(),
      addTarget: async () => {},
      removeTarget: async () => {},
      isPeerConnected: () => true,
    });
    assert.strictEqual(retry, true);
    assert.deepStrictEqual([...currentTargets], []);
  });

  await test('a room change during an add rolls the new edge back', async () => {
    const currentTargets = new Set(['old-parent']);
    const removed = [];
    let current = true;
    const result = await reconcileStreamTargets({
      currentTargets,
      desiredTargets: new Set(['new-parent']),
      addTarget: async () => { current = false; },
      removeTarget: async (peerId) => removed.push(peerId),
      isCurrent: () => current,
    });

    assert.strictEqual(result, false);
    assert.deepStrictEqual(removed, ['new-parent']);
    assert.deepStrictEqual([...currentTargets], ['old-parent']);
  });

  console.log(`${passed} stream-routing tests passed`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
