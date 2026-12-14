// Reconcile a peer's outgoing media edges without breaking the old route on
// replacement setup failure. The app supplies room-scoped add/remove callbacks.
export async function reconcileStreamTargets({
  currentTargets,
  desiredTargets,
  addTarget,
  removeTarget,
  isCurrent = () => true,
  isPeerConnected = () => true,
  onAddError = () => {},
}) {
  const addedTargets = [];

  for (const peerId of desiredTargets) {
    if (currentTargets.has(peerId)) continue;
    try {
      await addTarget(peerId);
    } catch (error) {
      try { onAddError(peerId, error); } catch { /* diagnostics must not break reconciliation */ }
      for (const addedPeerId of addedTargets) {
        try {
          await removeTarget(addedPeerId);
          if (isCurrent()) currentTargets.delete(addedPeerId);
        } catch {
          // Keep tracking an edge if rollback failed while the peer is still present.
          if (isCurrent() && !isPeerConnected(addedPeerId)) currentTargets.delete(addedPeerId);
        }
      }
      return false;
    }

    if (!isCurrent()) {
      try { await removeTarget(peerId); } catch { /* room is closing */ }
      return false;
    }
    currentTargets.add(peerId);
    addedTargets.push(peerId);
  }

  let removalFailed = false;
  for (const peerId of [...currentTargets]) {
    if (desiredTargets.has(peerId)) continue;
    try {
      await removeTarget(peerId);
    } catch {
      if (isCurrent() && isPeerConnected(peerId)) {
        removalFailed = true;
        continue;
      }
    }
    if (!isCurrent()) return false;
    currentTargets.delete(peerId);
  }

  return !removalFailed;
}
