export const CAPACITY_SAFETY_SHARE = 0.75;

export function parseOptionalMbps(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(100, Math.max(0.25, parsed));
}

export function capacitySlotsFromCap(capBps, sourceBps, safetyShare = CAPACITY_SAFETY_SHARE) {
  if (!Number.isFinite(capBps) || capBps <= 0 || !Number.isFinite(sourceBps) || sourceBps <= 0) return 0;
  return Math.max(0, Math.floor((capBps * safetyShare) / sourceBps));
}

export function updateAutoRelayCapacity(current, sample) {
  const currentSlots = Number(current?.slots);
  const state = {
    slots: Number.isFinite(currentSlots) ? Math.max(0, Math.floor(currentSlots)) : 1,
    healthySamples: Math.max(0, Math.floor(Number(current?.healthySamples) || 0)),
    pressureSamples: Math.max(0, Math.floor(Number(current?.pressureSamples) || 0)),
    lastAdjustedAt: Math.max(0, Number(current?.lastAdjustedAt) || 0),
    recoverySamples: Math.max(0, Math.floor(Number(current?.recoverySamples) || 0)),
  };
  const now = Number(sample.now) || Date.now();
  const childCount = Math.max(0, Math.floor(Number(sample.childCount) || 0));
  const maxSlots = Math.max(0, Math.floor(Number(sample.maxSlots) || 0));
  const configuredCapBps = Number.isFinite(sample.configuredCapBps) && sample.configuredCapBps > 0
    ? sample.configuredCapBps : null;
  const outgoingBps = Math.max(0, Number(sample.outgoingBps) || 0);
  const qualityLimited = sample.qualityLimit === 'bandwidth' || sample.qualityLimit === 'cpu';
  const capPressure = configuredCapBps != null && outgoingBps > configuredCapBps * 0.8;
  const pressured = qualityLimited || sample.bweLimited === true || capPressure;
  state.slots = Math.min(state.slots, maxSlots);
  if (!pressured && state.slots > 0 && childCount > 0 && outgoingBps <= 0) {
    state.healthySamples = 0;
    state.recoverySamples = 0;
    return state;
  }

  if (pressured) {
    state.pressureSamples += 1;
    state.healthySamples = 0;
    state.recoverySamples = 0;
    if (state.pressureSamples >= 2 && now - state.lastAdjustedAt >= 8000) {
      state.slots = Math.max(0, Math.min(state.slots - 1, childCount - 1));
      state.lastAdjustedAt = now;
      state.pressureSamples = 0;
    }
    return state;
  }

  state.pressureSamples = 0;
  state.healthySamples += 1;
  if (state.slots === 0) {
    state.recoverySamples += 1;
    if (state.recoverySamples >= 5 && now - state.lastAdjustedAt >= 20_000 && maxSlots > 0) {
      state.slots = 1;
      state.recoverySamples = 0;
      state.lastAdjustedAt = now;
    }
  } else {
    state.recoverySamples = 0;
    if (childCount > 0 && childCount >= state.slots) {
      if (state.slots < maxSlots && state.healthySamples >= 3 && now - state.lastAdjustedAt >= 8000) {
        state.slots += 1;
        state.healthySamples = 0;
        state.lastAdjustedAt = now;
      }
    } else {
      state.healthySamples = 0;
    }
  }
  return state;
}

export function updateAutoHostCapacity(current, sample) {
  const state = {
    maxHealthySendBps: Math.max(0, Number(current?.maxHealthySendBps) || 0),
    healthySamples: Math.max(0, Math.floor(Number(current?.healthySamples) || 0)),
    pressureSamples: Math.max(0, Math.floor(Number(current?.pressureSamples) || 0)),
    lastAdjustedAt: Math.max(0, Number(current?.lastAdjustedAt) || 0),
  };
  const now = Number(sample.now) || Date.now();
  const sendBps = Math.max(0, Number(sample.sendBps) || 0);
  const sourceBps = Math.max(0, Number(sample.sourceBps) || 0);
  const qualityLimited = sample.qualityLimited === true;
  const autoBudgetBps = state.maxHealthySendBps * 1.2;
  const budgetPressure = autoBudgetBps > 0 && sendBps >= autoBudgetBps * 0.9;
  const pressured = qualityLimited || budgetPressure;

  if (pressured) {
    state.pressureSamples += 1;
    state.healthySamples = 0;
    if (state.pressureSamples >= 3 && now - state.lastAdjustedAt >= 8000) {
      if (state.maxHealthySendBps > 0) {
        state.maxHealthySendBps = Math.min(state.maxHealthySendBps, Math.max(sourceBps, sendBps * 0.9));
      } else {
        state.maxHealthySendBps = Math.max(sourceBps, sendBps * 0.75);
      }
      state.lastAdjustedAt = now;
      state.pressureSamples = 0;
    }
  } else {
    state.pressureSamples = 0;
    if (sendBps > 0) {
      state.healthySamples += 1;
      if (state.healthySamples >= 3) {
        state.maxHealthySendBps = Math.max(state.maxHealthySendBps, sendBps);
        state.healthySamples = 0;
      }
    }
  }

  return {
    state,
    pressured,
    budgetBps: state.maxHealthySendBps > 0 ? state.maxHealthySendBps * 1.2 : 0,
  };
}
