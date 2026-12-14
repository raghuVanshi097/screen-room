import {
  capacitySlotsFromCap,
  parseOptionalMbps,
  updateAutoHostCapacity,
  updateAutoRelayCapacity,
} from './capacity.mjs';
import { reconcileStreamTargets } from './stream-routing.mjs';

const APP_ID = 'raghuvanshi097/webrtc-watch-party';
const TRYSTERO_MODULE = 'https://esm.run/trystero@0.27.0';

const $ = (id) => document.getElementById(id);
const lobby = $('lobby');
const roomView = $('room');
const displayNameInput = $('displayName');
const createButton = $('createRoomButton');
const joinButton = $('joinRoomButton');
const joinLinkInput = $('joinLinkInput');
const leaveButton = $('leaveRoomButton');
const inviteCard = $('inviteCard');
const inviteLinkInput = $('inviteLink');
const copyInviteButton = $('copyInviteButton');
const hostPanel = $('hostPanel');
const startShareButton = $('startShareButton');
const stopShareButton = $('stopShareButton');
const hostPreview = $('hostPreview');
const hostShareDetail = $('hostShareDetail');
const relayControls = $('relayControls');
const relayPeerAInput = $('relayPeerA');
const relayPeerBInput = $('relayPeerB');
const applyRelayButton = $('applyRelayButton');
const directDeliveryButton = $('directDeliveryButton');
const relayControlDetail = $('relayControlDetail');
const relayVolunteerCard = $('relayVolunteerCard');
const relayConsentCheckbox = $('relayConsentCheckbox');
const relayUploadLimit = $('relayUploadLimit');
const autoBalanceCheckbox = $('autoBalanceCheckbox');
const hostUploadBudget = $('hostUploadBudget');
const audioState = $('audioState');
const statusDot = $('statusDot');
const statusTitle = $('statusTitle');
const statusDetail = $('statusDetail');
const stageTitle = $('stageTitle');
const streamPill = $('streamPill');
const stagePlaceholder = $('stagePlaceholder');
const remoteVideo = $('remoteVideo');
const remoteFreezeFrame = $('remoteFreezeFrame');
const viewerAudioDetail = $('viewerAudioDetail');
const enableAudioButton = $('enableAudioButton');
const diagnosticsSummary = $('diagnosticsSummary');
const diagnosticsRows = $('diagnosticsRows');
const toast = $('toast');

let trysteroModule = null;
let activeRoom = null;
let currentRoomId = '';
let isHost = false;
let screenStream = null;
let screenSessionId = '';
let activeScreenSessionId = '';
let lastStoppedScreenSessionId = '';
let remoteStream = null;
let toastTimer = null;
let diagnosticsTimer = null;
let previousRtpStats = new Map();
let displayedName = '';
let selfPeerId = '';
let selfUserId = '';
let topologyState = null;
let activeTopology = { version: 0, mode: 'direct', rootPeerId: '', relayPeerIds: [], parents: {} };
let relayConsentAction = null;
let relayMetricsAction = null;
let screenHandoffAction = null;
let relayConsentByPeer = new Map();
let latestPeerStats = new Map();
let autoPressureSamples = 0;
let autoReliefSamples = 0;
let lastAutoTopologyChangeAt = 0;
let lastAutoEvaluationAt = 0;
let lastRelayMetricsSentAt = 0;
let autoManualOverrideUntil = 0;
let autoBalanceInProgress = false;
let autoHostCapacityState = { maxHealthySendBps: 0, healthySamples: 0, pressureSamples: 0, lastAdjustedAt: 0 };
let autoRelayCapacityState = { slots: 1, healthySamples: 0, pressureSamples: 0, lastAdjustedAt: 0, recoverySamples: 0 };
let incomingScreen = null;
let pendingIncomingScreens = new Map();
let incomingTrackListeners = new WeakMap();
let remoteParentPeerId = '';
let pendingHandoff = null;
let handoffTimeout = null;
let pendingHandoffTargets = new Map();
let earlyHandoffAcks = new Map();
let sourceStreamTargets = new Set();
let forwardedStreamTargets = new Set();
let forwardedStream = null;
let topologyRefreshTimer = null;
let topologyRefreshUrgent = false;
let topologyRefreshRetryCount = 0;
let streamReconcileRetryTimer = null;
let streamReconcileRetryCount = 0;

try {
  displayedName = localStorage.getItem('screen-room-name') || '';
} catch {
  // Storage can be unavailable in private or restricted browser contexts.
}
displayNameInput.value = displayedName;

displayNameInput.addEventListener('input', () => {
  displayedName = displayNameInput.value.trim().slice(0, 24);
  try { localStorage.setItem('screen-room-name', displayedName); } catch { /* optional preference */ }
});

function setStatus(title, detail, state = 'idle') {
  statusTitle.textContent = title;
  statusDetail.textContent = detail;
  statusDot.className = `status-dot${state === 'connected' ? ' connected' : ''}${state === 'error' ? ' error' : ''}`;
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 2600);
}

function makeInviteUrl(roomId, password) {
  const url = new URL(location.pathname, location.origin);
  url.searchParams.set('room', roomId);
  url.hash = new URLSearchParams({ key: password }).toString();
  return url;
}

function cleanPageUrl() {
  const clean = new URL(location.href);
  clean.searchParams.delete('room');
  clean.hash = '';
  history.replaceState(null, '', clean.href);
}

function parseInvite(value) {
  let url;
  try {
    url = new URL(value.trim(), location.href);
  } catch {
    throw new Error('Paste the complete room invite link.');
  }
  const samePath = url.pathname.replace(/\/$/, '') === location.pathname.replace(/\/$/, '');
  if (url.origin !== location.origin || !samePath) {
    throw new Error('That invite is for a different Screen Room website. Open this site and paste its invite link.');
  }
  const roomId = url.searchParams.get('room');
  const password = new URLSearchParams(url.hash.slice(1)).get('key');
  if (!roomId || !password) throw new Error('The invite is incomplete. Ask the host to create and copy a fresh link.');
  return { roomId, password, url };
}

async function loadTrystero() {
  if (trysteroModule) return trysteroModule;
  setStatus('Loading room service…', 'Connecting to the public signaling service.', 'working');
  const module = await import(TRYSTERO_MODULE);
  if (typeof module.joinRoom !== 'function' || typeof module.roles !== 'function') {
    throw new Error('The room library loaded without the required room and roles APIs.');
  }
  trysteroModule = module;
  return trysteroModule;
}

function peerCount(room = activeRoom) {
  if (!room) return 0;
  try { return Object.keys(room.getPeers()).length; } catch { return 0; }
}

function formatRate(bitsPerSecond) {
  if (!Number.isFinite(bitsPerSecond) || bitsPerSecond <= 0) return '—';
  return bitsPerSecond >= 1_000_000
    ? `${(bitsPerSecond / 1_000_000).toFixed(2)} Mbps`
    : `${Math.round(bitsPerSecond / 1_000)} kbps`;
}

function formatPeerId(peerId) {
  return peerId.length > 12 ? `${peerId.slice(0, 6)}…${peerId.slice(-4)}` : peerId;
}

function addDiagnosticCell(row, value, className = '') {
  const cell = document.createElement('td');
  cell.textContent = value;
  if (className) cell.className = className;
  row.append(cell);
}

async function collectPeerStats(peerId, peer, seenStats) {
  const connection = peer?.connection || (typeof peer?.getStats === 'function' ? peer : null);
  if (!connection || typeof connection.getStats !== 'function') {
    return {
      peerId,
      direct: false,
      connectionState: peer?.direct === false ? `indirect · ${peer.hops ?? '?'} hops` : 'no direct connection',
      sendBps: 0,
      receiveBps: 0,
      videoFps: null,
      qualityLimit: '—',
      rttMs: null,
      availableOutgoingBps: null,
      packetLossPct: null,
    };
  }

  const result = {
    peerId,
    direct: peer?.direct !== false,
    connectionState: connection.connectionState || connection.iceConnectionState || 'unknown',
    sendBps: 0,
    receiveBps: 0,
    videoFps: null,
    qualityLimit: 'none',
    rttMs: null,
    availableOutgoingBps: null,
    packetsLost: 0,
    packetsReceived: 0,
  };

  try {
    const report = await connection.getStats();
    for (const stat of report.values()) {
      if (stat.type === 'outbound-rtp' || stat.type === 'inbound-rtp') {
        const key = `${peerId}:${stat.id}`;
        const previous = previousRtpStats.get(key);
        const timestamp = Number(stat.timestamp);
        const bytes = Number(stat.bytesSent ?? stat.bytesReceived ?? 0);
        const packetsLost = Math.max(0, Number(stat.packetsLost) || 0);
        const packetsReceived = Math.max(0, Number(stat.packetsReceived) || 0);
        if (previous && timestamp > previous.timestamp && bytes >= previous.bytes) {
          const rate = ((bytes - previous.bytes) * 8 * 1000) / (timestamp - previous.timestamp);
          if (stat.type === 'outbound-rtp') result.sendBps += rate;
          else result.receiveBps += rate;
        }
        if (stat.type === 'inbound-rtp' && previous) {
          result.packetsLost += Math.max(0, packetsLost - previous.packetsLost);
          result.packetsReceived += Math.max(0, packetsReceived - previous.packetsReceived);
        }
        previousRtpStats.set(key, { timestamp, bytes, packetsLost, packetsReceived });
        seenStats.add(key);

        const kind = stat.kind || stat.mediaType;
        if (stat.type === 'outbound-rtp' && kind === 'video') {
          if (Number.isFinite(stat.framesPerSecond)) result.videoFps = Math.max(result.videoFps || 0, stat.framesPerSecond);
          if (stat.qualityLimitationReason && stat.qualityLimitationReason !== 'none') {
            result.qualityLimit = stat.qualityLimitationReason;
          }
        }
        if (stat.type === 'inbound-rtp' && kind === 'video') {
          if (Number.isFinite(stat.framesPerSecond)) result.videoFps = Math.max(result.videoFps || 0, stat.framesPerSecond);
        }
      }

      if (stat.type === 'candidate-pair' && stat.state === 'succeeded' && stat.nominated) {
        if (Number.isFinite(stat.currentRoundTripTime)) result.rttMs = stat.currentRoundTripTime * 1000;
        if (Number.isFinite(stat.availableOutgoingBitrate)) {
          result.availableOutgoingBps = Math.max(result.availableOutgoingBps || 0, stat.availableOutgoingBitrate);
        }
      }
    }
  } catch {
    result.connectionState = `${result.connectionState} · stats unavailable`;
  }

  if (result.packetsLost + result.packetsReceived > 0) {
    result.packetLossPct = (result.packetsLost / (result.packetsLost + result.packetsReceived)) * 100;
  }
  return result;
}

async function updateDiagnostics(room) {
  if (activeRoom !== room || !diagnosticsSummary || !diagnosticsRows) return;
  let peers = {};
  try { peers = room.getPeers(); } catch { /* room may be closing */ }

  const seenStats = new Set();
  const entries = await Promise.all(Object.entries(peers).map(([peerId, peer]) => collectPeerStats(peerId, peer, seenStats)));
  if (activeRoom !== room) return;
  for (const key of previousRtpStats.keys()) {
    if (!seenStats.has(key)) previousRtpStats.delete(key);
  }

  const directCount = entries.filter((entry) => entry.direct).length;
  const totalSend = entries.reduce((sum, entry) => sum + entry.sendBps, 0);
  const totalReceive = entries.reduce((sum, entry) => sum + entry.receiveBps, 0);
  latestPeerStats = new Map(entries.filter((entry) => entry.direct).map((entry) => [entry.peerId, entry]));
  const rtts = entries.map((entry) => entry.rttMs).filter(Number.isFinite);
  const perLinkBwe = entries.map((entry) => entry.availableOutgoingBps).filter((value) => Number.isFinite(value) && value > 0);
  diagnosticsSummary.textContent = `${entries.length} room peers · ${directCount} direct · aggregate send ${formatRate(totalSend)} · receive ${formatRate(totalReceive)} · RTT ${rtts.length ? `${Math.round(Math.max(...rtts))} ms max` : '—'} · weakest per-link estimate ${perLinkBwe.length ? formatRate(Math.min(...perLinkBwe)) : '—'}`;

  diagnosticsRows.replaceChildren();
  const directEntries = entries.filter((entry) => entry.direct);
  if (directEntries.length === 0) {
    const row = document.createElement('tr');
    addDiagnosticCell(row, entries.length ? 'No direct media connections yet.' : 'No peer connections yet.', 'diagnostics-empty');
    const emptyCell = row.firstElementChild;
    emptyCell.colSpan = 6;
    diagnosticsRows.append(row);
    return;
  }

  for (const entry of directEntries) {
    const row = document.createElement('tr');
    addDiagnosticCell(row, formatPeerId(entry.peerId));
    addDiagnosticCell(row, entry.connectionState);
    addDiagnosticCell(row, formatRate(entry.sendBps));
    addDiagnosticCell(row, formatRate(entry.receiveBps));
    const video = entry.videoFps == null ? '—' : `${entry.videoFps.toFixed(1)} fps`;
    const loss = entry.packetLossPct == null ? '' : ` · ${entry.packetLossPct.toFixed(1)}% loss`;
    addDiagnosticCell(row, `${video}${loss}`);
    addDiagnosticCell(row, entry.qualityLimit);
    diagnosticsRows.append(row);
  }

  if (isHost) evaluateAutoBalance(entries, totalSend).catch((error) => {
    if (relayControlDetail) relayControlDetail.textContent = error.message || 'Automatic balancing check failed.';
  });
  else reportRelayMetrics(entries, totalSend);
}

function startDiagnostics(room) {
  stopDiagnostics();
  previousRtpStats.clear();
  const poll = async () => {
    if (activeRoom !== room) return;
    await updateDiagnostics(room);
    if (activeRoom === room) diagnosticsTimer = setTimeout(poll, 2000);
  };
  poll();
}

function stopDiagnostics() {
  clearTimeout(diagnosticsTimer);
  diagnosticsTimer = null;
  previousRtpStats.clear();
  if (diagnosticsSummary) diagnosticsSummary.textContent = 'Waiting for peer stats…';
  if (diagnosticsRows) {
    const row = document.createElement('tr');
    addDiagnosticCell(row, 'No peer connections yet.', 'diagnostics-empty');
    row.firstElementChild.colSpan = 6;
    diagnosticsRows.replaceChildren(row);
  }
}

function getPeerRecords(room = activeRoom) {
  if (!room) return {};
  try { return room.getPeers() || {}; } catch { return {}; }
}

function getCurrentPeerIds() {
  return Object.keys(getPeerRecords()).filter((peerId) => peerId !== selfPeerId);
}

function isValidTopology(value) {
  if (!value || !Number.isInteger(value.version) || value.version < 0
    || !['direct', 'two-relay'].includes(value.mode)
    || typeof value.rootPeerId !== 'string'
    || !Array.isArray(value.relayPeerIds)
    || !value.parents || typeof value.parents !== 'object' || Array.isArray(value.parents)) return false;
  if (value.version === 0) return value.mode === 'direct' && !value.rootPeerId
    && value.relayPeerIds.length === 0 && Object.keys(value.parents).length === 0;
  if (!value.rootPeerId || Object.hasOwn(value.parents, value.rootPeerId)) return false;
  if (value.mode === 'direct') {
    return value.relayPeerIds.length === 0
      && Object.values(value.parents).every((parentPeerId) => parentPeerId === value.rootPeerId);
  }
  if (value.relayPeerIds.length < 1 || value.relayPeerIds.length > 2 || new Set(value.relayPeerIds).size !== value.relayPeerIds.length
    || value.relayPeerIds.some((peerId) => value.parents[peerId] !== value.rootPeerId)) return false;
  const relayIds = new Set(value.relayPeerIds);
  const allowedParents = new Set([value.rootPeerId, ...relayIds]);
  return Object.entries(value.parents).every(([peerId, parentPeerId]) =>
    relayIds.has(peerId) ? parentPeerId === value.rootPeerId : allowedParents.has(parentPeerId));
}

function getChildrenFor(peerId, topology = activeTopology) {
  return Object.entries(topology.parents || {})
    .filter(([, parentPeerId]) => parentPeerId === peerId)
    .map(([childPeerId]) => childPeerId);
}

function updatePendingHandoffTargets(previousTopology, nextTopology) {
  if (!selfPeerId || !activeRoom) return;
  const connected = new Set(getCurrentPeerIds());

  for (const [peerId, pending] of [...pendingHandoffTargets]) {
    const newParentPeerId = nextTopology.parents?.[peerId];
    if (!connected.has(peerId) || !newParentPeerId || newParentPeerId === selfPeerId) {
      pendingHandoffTargets.delete(peerId);
      continue;
    }
    pending.version = nextTopology.version;
    pending.newParentPeerId = newParentPeerId;
  }

  for (const peerId of getChildrenFor(selfPeerId, previousTopology)) {
    if (!connected.has(peerId)) continue;
    const newParentPeerId = nextTopology.parents?.[peerId];
    if (!newParentPeerId || newParentPeerId === selfPeerId) continue;
    const earlyAck = earlyHandoffAcks.get(peerId);
    if (earlyAck?.version === nextTopology.version && earlyAck.newParentPeerId === newParentPeerId) {
      earlyHandoffAcks.delete(peerId);
      pendingHandoffTargets.delete(peerId);
      continue;
    }
    pendingHandoffTargets.set(peerId, { version: nextTopology.version, newParentPeerId });
  }

  for (const [peerId, ack] of [...earlyHandoffAcks]) {
    if (ack.version < nextTopology.version || !connected.has(peerId)) earlyHandoffAcks.delete(peerId);
  }
}

function addPendingHandoffTargets(targets, connected = new Set(getCurrentPeerIds())) {
  for (const peerId of pendingHandoffTargets.keys()) {
    if (connected.has(peerId)) targets.add(peerId);
  }
  return targets;
}

function clearPendingHandoff(restoreOldPath = false) {
  clearTimeout(handoffTimeout);
  handoffTimeout = null;
  pendingHandoff = null;
  if (restoreOldPath && remoteStream) {
    remoteFreezeFrame.hidden = true;
    remoteVideo.hidden = false;
    remoteVideo.play().catch(() => {});
    viewerAudioDetail.textContent = 'A decoded delivery path is active.';
  }
}

function hasDecodedLiveVideo(stream = remoteStream) {
  return Boolean(stream && remoteVideo.srcObject === stream
    && stream.getVideoTracks().some((track) => track.readyState === 'live')
    && remoteVideo.readyState >= 2 && remoteVideo.videoWidth > 0);
}

function restorePendingOldPath(handoff, version) {
  const stream = handoff?.oldStream;
  if (stream && stream.getVideoTracks().some((track) => track.readyState === 'live')) {
    beginPendingHandoff(handoff.newParentPeerId, handoff.oldParentPeerId, version);
    return {
      stream,
      parentPeerId: handoff.oldParentPeerId,
      metadata: handoff.oldMetadata || {},
    };
  }
  if (remoteParentPeerId === handoff?.oldParentPeerId && hasDecodedLiveVideo()) {
    clearPendingHandoff(true);
    return true;
  }
  return false;
}

function beginPendingHandoff(oldParentPeerId, newParentPeerId, version) {
  const existing = pendingHandoff;
  const sameTransition = existing
    && existing.oldParentPeerId === oldParentPeerId
    && existing.newParentPeerId === newParentPeerId;
  const handoff = sameTransition
    ? existing
    : {
      oldParentPeerId,
      newParentPeerId,
      version,
      failureReported: false,
      oldStream: remoteStream,
      oldMetadata: incomingScreen?.metadata || {},
    };
  const versionChanged = handoff.version !== version;
  handoff.version = version;
  if (versionChanged) handoff.failureReported = false;
  pendingHandoff = handoff;
  freezeRemoteFrame();
  viewerAudioDetail.textContent = 'Changing delivery path. Keeping the last decoded frame until the new parent delivers a frame.';
  if (sameTransition && !versionChanged && handoffTimeout) return;

  clearTimeout(handoffTimeout);
  handoffTimeout = setTimeout(() => {
    if (pendingHandoff !== handoff || handoff.failureReported) return;
    handoff.failureReported = true;
    viewerAudioDetail.textContent = 'The new path has not delivered a decoded frame. Asking the host to try direct delivery.';
    if (!screenHandoffAction || !activeTopology.rootPeerId) return;
    screenHandoffAction.send({
      status: 'failed',
      topologyVersion: handoff.version,
      newParentPeerId: handoff.newParentPeerId,
    }, { target: activeTopology.rootPeerId }).catch(() => {});
  }, 15_000);
}

function confirmDecodedHandoff(stream, parentPeerId) {
  const handoff = pendingHandoff;
  if (!handoff || handoff.newParentPeerId !== parentPeerId
    || handoff.version !== activeTopology.version || !screenHandoffAction) return;

  const acknowledge = () => {
    if (pendingHandoff !== handoff || handoff.version !== activeTopology.version
      || activeTopology.parents?.[selfPeerId] !== parentPeerId || remoteStream !== stream
      || remoteVideo.readyState < 2 || !remoteVideo.videoWidth) return;
    if (!getCurrentPeerIds().includes(handoff.oldParentPeerId)) {
      clearPendingHandoff(true);
      return;
    }
    screenHandoffAction.send({
      status: 'ready',
      topologyVersion: handoff.version,
      newParentPeerId: parentPeerId,
    }, { target: handoff.oldParentPeerId }).then(() => {
      if (pendingHandoff === handoff) clearPendingHandoff(true);
    }).catch(() => {});
  };

  if (typeof remoteVideo.requestVideoFrameCallback === 'function') {
    remoteVideo.requestVideoFrameCallback(acknowledge);
  } else if (remoteVideo.readyState >= 2 && remoteVideo.videoWidth > 0) {
    requestAnimationFrame(acknowledge);
  } else {
    remoteVideo.addEventListener('loadeddata', acknowledge, { once: true });
  }
}

function getHostUploadCapBps() {
  const capMbps = parseOptionalMbps(hostUploadBudget.value);
  return capMbps == null ? null : capMbps * 1_000_000;
}

function getHostUploadBudgetBps() {
  return getHostUploadCapBps() ?? autoHostCapacityState.maxHealthySendBps * 1.2;
}

function getRelayUploadCapBps(peerId) {
  const capMbps = relayConsentByPeer.get(peerId)?.uploadCapMbps;
  return capMbps == null ? null : Math.min(100, Math.max(0.25, Number(capMbps))) * 1_000_000;
}

function median(values) {
  const sorted = values.filter((value) => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function estimateSourceBitrate() {
  const candidates = activeTopology.mode === 'two-relay'
    ? activeTopology.relayPeerIds
    : getCurrentPeerIds();
  const rates = candidates.map((peerId) => latestPeerStats.get(peerId)?.sendBps || 0);
  return median(rates);
}

function getRelaySafeChildSlots(peerId, sourceBps, now = Date.now()) {
  const record = relayConsentByPeer.get(peerId);
  const telemetry = record?.telemetry;
  const freshTelemetry = telemetry && now - telemetry.receivedAt < 16_000 ? telemetry : null;
  const configuredCap = getRelayUploadCapBps(peerId);
  const learnedSlots = freshTelemetry && Number.isInteger(freshTelemetry.capacitySlots)
    ? Math.max(0, freshTelemetry.capacitySlots)
    : record?.telemetry ? 1
      : Number.isInteger(record?.capacitySlots) ? Math.max(0, record.capacitySlots) : 1;
  if (configuredCap == null || !sourceBps) return learnedSlots;
  let safeShare = 0.75;
  if (freshTelemetry) {
    if (freshTelemetry.qualityLimit === 'bandwidth' || freshTelemetry.qualityLimit === 'cpu') safeShare = 0.4;
    if (freshTelemetry.outgoingBps > configuredCap * 0.8) safeShare = Math.min(safeShare, 0.5);
  }
  const budgetSlots = capacitySlotsFromCap(configuredCap * safeShare, sourceBps, 1);
  return Math.min(budgetSlots, learnedSlots);
}

function relayTelemetryIsPressure(peerId, now = Date.now()) {
  const telemetry = relayConsentByPeer.get(peerId)?.telemetry;
  if (!telemetry || now - telemetry.receivedAt > 16_000) return false;
  const capBps = getRelayUploadCapBps(peerId);
  return telemetry.qualityLimit === 'bandwidth' || telemetry.qualityLimit === 'cpu'
    || telemetry.bweLimited === true
    || (capBps != null && telemetry.outgoingBps > capBps * 0.8);
}

function chooseAutoRelays(sourceBps) {
  if (!activeRoom || !sourceBps) return [];
  const connected = getCurrentPeerIds();
  const candidates = [...relayConsentByPeer.entries()]
    .filter(([peerId, consent]) => peerId !== selfPeerId && consent?.allow
      && connected.includes(peerId)
      && getRelaySafeChildSlots(peerId, sourceBps) > 0)
    .sort(([aId, a], [bId, b]) => {
      const aTelemetry = a.telemetry && Date.now() - a.telemetry.receivedAt < 12_000 ? a.telemetry : null;
      const bTelemetry = b.telemetry && Date.now() - b.telemetry.receivedAt < 12_000 ? b.telemetry : null;
      const aHealth = aTelemetry && relayTelemetryIsPressure(aId) ? 0 : 1;
      const bHealth = bTelemetry && relayTelemetryIsPressure(bId) ? 0 : 1;
      const aActive = activeTopology.mode === 'two-relay' && activeTopology.relayPeerIds.includes(aId) ? 1 : 0;
      const bActive = activeTopology.mode === 'two-relay' && activeTopology.relayPeerIds.includes(bId) ? 1 : 0;
      return bHealth - aHealth
        || getRelaySafeChildSlots(bId, sourceBps) - getRelaySafeChildSlots(aId, sourceBps)
        || bActive - aActive
        || (latestPeerStats.get(aId)?.rttMs ?? Infinity) - (latestPeerStats.get(bId)?.rttMs ?? Infinity);
    })
    .map(([peerId]) => peerId);

  const guestCount = connected.length;
  const hostBudgetBps = getHostUploadBudgetBps();
  const hostBranchLimit = hostBudgetBps > 0
    ? Math.floor((hostBudgetBps * 0.75) / sourceBps)
    : guestCount;
  let bestRelays = [];
  let bestRootBranches = guestCount;
  let bestMeetsHostTarget = false;
  for (let count = 1; count <= Math.min(2, candidates.length); count++) {
    const relays = candidates.slice(0, count);
    const leaves = Math.max(0, guestCount - count);
    const relaySlots = relays.reduce((sum, peerId) => sum + getRelaySafeChildSlots(peerId, sourceBps), 0);
    const rootBranches = count + Math.max(0, leaves - relaySlots);
    const meetsHostTarget = rootBranches <= hostBranchLimit;
    if ((meetsHostTarget && !bestMeetsHostTarget)
      || (meetsHostTarget === bestMeetsHostTarget && rootBranches < bestRootBranches)) {
      bestRootBranches = rootBranches;
      bestRelays = relays;
      bestMeetsHostTarget = meetsHostTarget;
    }
  }
  return bestRootBranches < guestCount ? bestRelays : [];
}

function refreshRelayOptions() {
  if (!activeRoom || !isHost || !relayPeerAInput || !relayPeerBInput) return;
  const peers = getPeerRecords();
  const willing = Object.keys(peers)
    .filter((peerId) => peerId !== selfPeerId && relayConsentByPeer.get(peerId)?.allow === true);

  for (const [select, previousValue] of [
    [relayPeerAInput, relayPeerAInput.value],
    [relayPeerBInput, relayPeerBInput.value],
  ]) {
    select.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = willing.length ? 'Choose an eligible guest' : 'No eligible guests';
    select.append(placeholder);
    for (const peerId of willing) {
      const option = document.createElement('option');
      option.value = peerId;
      option.textContent = formatPeerId(peerId);
      option.title = peerId;
      select.append(option);
    }
    if (willing.includes(previousValue)) select.value = previousValue;
  }
  applyRelayButton.disabled = willing.length < 2;
}

async function reconcileOutgoingStream(stream, currentTargets, desiredTargets, metadata) {
  if (!activeRoom || !stream) return false;
  const room = activeRoom;
  return reconcileStreamTargets({
    currentTargets,
    desiredTargets,
    addTarget: (peerId) => room.addStream(stream, { target: peerId, metadata }),
    removeTarget: (peerId) => room.removeStream(stream, { target: peerId }),
    isCurrent: () => activeRoom === room,
    isPeerConnected: (peerId) => getCurrentPeerIds().includes(peerId),
    onAddError: (peerId, error) => {
      if (isHost && activeRoom === room) {
        hostShareDetail.textContent = `Could not send to ${formatPeerId(peerId)}: ${error.message || 'connection error'}`;
      }
    },
  });
}

function clearStreamReconcileRetry() {
  clearTimeout(streamReconcileRetryTimer);
  streamReconcileRetryTimer = null;
  streamReconcileRetryCount = 0;
}

function scheduleStreamReconcileRetry() {
  if (!activeRoom || streamReconcileRetryTimer || streamReconcileRetryCount >= 5) return;
  const room = activeRoom;
  const delay = Math.min(8000, 500 * (2 ** streamReconcileRetryCount));
  streamReconcileRetryCount += 1;
  streamReconcileRetryTimer = setTimeout(() => {
    streamReconcileRetryTimer = null;
    if (activeRoom !== room) return;
    const retry = isHost ? reconcileHostStream() : reconcileRelayStream();
    Promise.resolve(retry).catch(() => scheduleStreamReconcileRetry());
  }, delay);
}

async function reconcileHostStream() {
  if (!activeRoom || !isHost || !screenStream) return false;
  const connected = new Set(getCurrentPeerIds());
  const assigned = activeTopology.rootPeerId === selfPeerId
    ? getChildrenFor(selfPeerId)
    : [];
  const desired = addPendingHandoffTargets(
    new Set(assigned.filter((peerId) => connected.has(peerId))), connected,
  );
  const metadata = {
    kind: 'screen',
    originPeerId: selfPeerId,
    parentPeerId: selfPeerId,
    topologyVersion: activeTopology.version,
    hopCount: 0,
    sessionId: screenSessionId,
  };
  const reconciled = await reconcileOutgoingStream(screenStream, sourceStreamTargets, desired, metadata);
  if (reconciled) clearStreamReconcileRetry();
  else scheduleStreamReconcileRetry();
  return reconciled;
}

async function reconcileRelayStream() {
  if (!activeRoom || isHost || !selfPeerId) return;
  if (!relayConsentCheckbox.checked) {
    pendingHandoffTargets.clear();
    const removed = !forwardedStream
      || await reconcileOutgoingStream(forwardedStream, forwardedStreamTargets, new Set(), {});
    if (!removed) {
      scheduleStreamReconcileRetry();
      return;
    }
    forwardedStream = null;
    forwardedStreamTargets = new Set();
    clearStreamReconcileRetry();
    return;
  }
  const expectedParent = activeTopology.parents?.[selfPeerId];
  const receivedFromExpectedParent = incomingScreen && incomingScreen.peerId === expectedParent;
  if (!receivedFromExpectedParent) {
    // Keep the old upstream and its existing children alive while the replacement path is negotiated.
    if (!incomingScreen && forwardedStream) {
      const removed = await reconcileOutgoingStream(forwardedStream, forwardedStreamTargets, new Set(), {});
      if (!removed) {
        scheduleStreamReconcileRetry();
        return;
      }
      forwardedStream = null;
      forwardedStreamTargets = new Set();
      clearStreamReconcileRetry();
    }
    return;
  }

  const stream = incomingScreen.stream;
  const connected = new Set(getCurrentPeerIds());
  const desired = addPendingHandoffTargets(
    new Set(getChildrenFor(selfPeerId).filter((peerId) => peerId !== expectedParent && connected.has(peerId))),
    connected,
  );
  const incomingMetadata = incomingScreen.metadata || {};
  const metadata = {
    kind: 'screen',
    originPeerId: activeTopology.rootPeerId,
    parentPeerId: selfPeerId,
    topologyVersion: activeTopology.version,
    hopCount: (Number(incomingMetadata.hopCount) || 0) + 1,
    sessionId: incomingMetadata.sessionId,
  };

  if (forwardedStream && forwardedStream !== stream) {
    const oldStream = forwardedStream;
    const oldTargets = forwardedStreamTargets;
    const newTargets = new Set();
    const prepared = !desired.size || await reconcileOutgoingStream(stream, newTargets, desired, metadata);
    if (!prepared) {
      scheduleStreamReconcileRetry();
      return;
    }
    await reconcileOutgoingStream(oldStream, oldTargets, new Set(), {});
    forwardedStream = desired.size ? stream : null;
    forwardedStreamTargets = desired.size ? newTargets : new Set();
    clearStreamReconcileRetry();
    return;
  }

  if (!stream || desired.size === 0) {
    if (forwardedStream) await reconcileOutgoingStream(forwardedStream, forwardedStreamTargets, new Set(), {});
    forwardedStream = null;
    forwardedStreamTargets = new Set();
    clearStreamReconcileRetry();
    return;
  }

  forwardedStream = stream;
  const reconciled = await reconcileOutgoingStream(stream, forwardedStreamTargets, desired, metadata);
  if (reconciled) clearStreamReconcileRetry();
  else scheduleStreamReconcileRetry();
}

async function applyTopology(value) {
  if (!isValidTopology(value) || activeRoom == null) return;
  const previousTopology = activeTopology;
  updatePendingHandoffTargets(previousTopology, value);
  const nextParentPeerId = value.parents?.[selfPeerId] || '';
  let oldPathToRestore = null;
  if (!isHost) {
    const oldParentPeerId = remoteParentPeerId || previousTopology.parents?.[selfPeerId] || '';
    if (pendingHandoff && nextParentPeerId === pendingHandoff.oldParentPeerId) {
      const restored = restorePendingOldPath(pendingHandoff, value.version);
      if (restored === false) {
        beginPendingHandoff(remoteParentPeerId || nextParentPeerId, nextParentPeerId, value.version);
      } else if (restored !== true) {
        oldPathToRestore = restored;
      }
    } else if (pendingHandoff && nextParentPeerId === pendingHandoff.newParentPeerId) {
      beginPendingHandoff(pendingHandoff.oldParentPeerId, nextParentPeerId, value.version);
    } else if (oldParentPeerId && nextParentPeerId && nextParentPeerId !== oldParentPeerId) {
      beginPendingHandoff(oldParentPeerId, nextParentPeerId, value.version);
    } else if (pendingHandoff && !nextParentPeerId) {
      clearPendingHandoff();
    }
  }
  activeTopology = value;
  relayVolunteerCard.dataset.topologyVersion = String(value.version);
  relayVolunteerCard.dataset.expectedParentPeerId = nextParentPeerId;
  if (oldPathToRestore) {
    const { stream, parentPeerId, metadata } = oldPathToRestore;
    incomingScreen = { stream, peerId: parentPeerId, metadata };
    activeScreenSessionId = metadata.sessionId || '';
    waitForIncomingVideoTrack(stream, metadata, parentPeerId);
    showRemoteStream(stream, metadata, parentPeerId);
    viewerAudioDetail.textContent = 'The previous delivery path is being reactivated; waiting for a decoded frame.';
  }
  if (!isHost && selfPeerId && value.rootPeerId) {
    for (const [peerId, pending] of [...pendingIncomingScreens]) {
      pendingIncomingScreens.delete(peerId);
      handleIncomingScreen(pending.stream, pending.info);
    }
  }

  if (isHost) {
    if (relayControlDetail) {
      if (value.mode === 'two-relay') {
        const rootTargets = getChildrenFor(selfPeerId, value);
        const directOverflow = rootTargets.filter((peerId) => !value.relayPeerIds.includes(peerId)).length;
        const sourceBps = estimateSourceBitrate();
        const targetBps = getHostUploadBudgetBps() * 0.75;
        const projectedRootBps = sourceBps * rootTargets.length;
        const budgetNote = sourceBps > 0 && targetBps > 0 && projectedRootBps > targetBps
          ? ` · estimated host branches ${formatRate(projectedRootBps)} exceed safe target ${formatRate(targetBps)}` : '';
        relayControlDetail.textContent = `Relay routing active · ${value.relayPeerIds.length} relays · host has ${rootTargets.length} outgoing branches (${directOverflow} direct overflow)${budgetNote}.`;
      } else {
        relayControlDetail.textContent = 'Direct delivery is active.';
      }
    }
    await reconcileHostStream();
    refreshRelayOptions();
    return;
  }

  updateRelayVolunteerStatus();
  await reconcileRelayStream();
}

function updateRelayVolunteerStatus() {
  if (isHost || !activeRoom) return;
  const children = getChildrenFor(selfPeerId);
  const forwardingCount = new Set([...children, ...pendingHandoffTargets.keys()]).size;
  relayVolunteerCard.hidden = false;
  const relayState = forwardingCount > 0
    ? `This browser is forwarding to ${forwardingCount} viewer${forwardingCount === 1 ? '' : 's'}${pendingHandoffTargets.size ? ' (including a handoff in progress)' : ''}.`
    : 'This browser is not currently forwarding the screen.';
  relayVolunteerCard.querySelector('small').textContent = relayConsentCheckbox.checked
    ? `${relayState} With no cap, capacity is estimated and adjusted gradually. You can opt out at any time.`
    : 'This browser is not eligible to forward the screen. You can re-enable relaying at any time.';
}

async function publishTopology(mode, relayPeerIds = [], options = {}) {
  if (!isHost || !topologyState || !selfPeerId) return false;
  const peers = getCurrentPeerIds();
  const parents = {};
  let relays = [];

  if (mode === 'two-relay') {
    relays = [...new Set(relayPeerIds)].filter((peerId) => peers.includes(peerId)
      && relayConsentByPeer.get(peerId)?.allow === true);
    const allowedRelayCount = options.allowSingle ? relays.length >= 1 && relays.length <= 2 : relays.length === 2;
    if (!allowedRelayCount) throw new Error(options.allowSingle
      ? 'No connected eligible relay has enough estimated headroom.'
      : 'Choose two connected guests who are eligible to relay.');
    for (const relayPeerId of relays) parents[relayPeerId] = selfPeerId;
    const leaves = peers.filter((peerId) => !relays.includes(peerId)).sort();
    const sourceBps = options.capacityAware ? estimateSourceBitrate() : 0;
    if (options.capacityAware) {
      const childCounts = new Map(relays.map((peerId) => [peerId, 0]));
      const slotLimits = new Map(relays.map((peerId) => [peerId, getRelaySafeChildSlots(peerId, sourceBps)]));
      for (const peerId of leaves) {
        const available = relays.filter((relayPeerId) => childCounts.get(relayPeerId) < slotLimits.get(relayPeerId));
        if (!available.length) {
          parents[peerId] = selfPeerId;
          continue;
        }
        const parentPeerId = available.sort((a, b) => {
          const aLimit = Math.max(1, slotLimits.get(a));
          const bLimit = Math.max(1, slotLimits.get(b));
          return (childCounts.get(a) / aLimit) - (childCounts.get(b) / bLimit);
        })[0];
        parents[peerId] = parentPeerId;
        childCounts.set(parentPeerId, childCounts.get(parentPeerId) + 1);
      }
    } else {
      const childCounts = new Map(relays.map((peerId) => [peerId, 0]));
      for (const peerId of leaves) {
        const parentPeerId = [...childCounts.entries()].sort((a, b) => a[1] - b[1])[0][0];
        parents[peerId] = parentPeerId;
        childCounts.set(parentPeerId, childCounts.get(parentPeerId) + 1);
      }
    }
  } else {
    for (const peerId of peers) parents[peerId] = selfPeerId;
  }

  const nextMode = mode === 'two-relay' ? 'two-relay' : 'direct';
  const previous = activeTopology;
  const sameParents = Object.keys(previous.parents || {}).length === Object.keys(parents).length
    && Object.entries(parents).every(([peerId, parentPeerId]) => previous.parents?.[peerId] === parentPeerId);
  const sameRelays = previous.relayPeerIds.length === relays.length
    && previous.relayPeerIds.every((peerId, index) => peerId === relays[index]);
  if (previous.mode === nextMode && sameParents && sameRelays) return false;

  const topology = {
    version: Math.max(activeTopology.version || 0, Number(topologyState.get()?.version) || 0) + 1,
    mode: nextMode,
    rootPeerId: selfPeerId,
    relayPeerIds: relays,
    parents,
  };
  await topologyState.set(topology);
  await applyTopology(topology);
  return true;
}

function reportRelayMetrics(entries, totalSend) {
  const now = Date.now();
  if (isHost || !relayConsentCheckbox.checked || !relayMetricsAction || !activeTopology.rootPeerId
    || now - lastRelayMetricsSentAt < 4000) return;
  const parentPeerId = activeTopology.parents[selfPeerId];
  const parentStats = entries.find((entry) => entry.peerId === parentPeerId);
  const childIds = getChildrenFor(selfPeerId);
  const childStats = entries.filter((entry) => childIds.includes(entry.peerId));
  const qualityLimit = childStats.some((entry) => entry.qualityLimit === 'bandwidth')
    ? 'bandwidth'
    : childStats.some((entry) => entry.qualityLimit === 'cpu') ? 'cpu' : 'none';
  const bweLimited = childStats.some((entry) => entry.availableOutgoingBps > 0
    && entry.sendBps >= entry.availableOutgoingBps * 0.9);
  const sourceBps = parentStats?.receiveBps || 0;
  const configuredCapBps = getRelayUploadCapBps(selfPeerId);
  const roomChildLimit = Math.max(1, getCurrentPeerIds().length - 1);
  const maxSlots = configuredCapBps != null && sourceBps > 0
    ? Math.min(roomChildLimit, capacitySlotsFromCap(configuredCapBps, sourceBps))
    : roomChildLimit;
  autoRelayCapacityState = updateAutoRelayCapacity(autoRelayCapacityState, {
    now,
    childCount: childIds.length,
    maxSlots,
    outgoingBps: totalSend,
    configuredCapBps,
    qualityLimit,
    bweLimited,
  });
  lastRelayMetricsSentAt = now;
  relayMetricsAction.send({
    outgoingBps: totalSend,
    sourceBps,
    qualityLimit,
    bweLimited,
    childCount: childIds.length,
    capacitySlots: autoRelayCapacityState.slots,
    topologyVersion: activeTopology.version,
  }, { target: activeTopology.rootPeerId }).catch(() => {});
}

async function evaluateAutoBalance(entries, totalSend) {
  if (!isHost || !autoBalanceCheckbox.checked || !screenStream || autoBalanceInProgress) return;
  const now = Date.now();
  if (now - lastAutoEvaluationAt < 1800 || now < autoManualOverrideUntil) return;
  lastAutoEvaluationAt = now;
  const configuredBudgetBps = getHostUploadCapBps();
  const hostLimited = entries.some((entry) => entry.qualityLimit === 'bandwidth' || entry.qualityLimit === 'cpu');
  const hostBweLimited = entries.some((entry) => entry.availableOutgoingBps > 0
    && entry.sendBps >= entry.availableOutgoingBps * 0.9);
  const streamBps = estimateSourceBitrate();
  const capacityUpdate = updateAutoHostCapacity(autoHostCapacityState, {
    now,
    sendBps: totalSend,
    sourceBps: streamBps,
    qualityLimited: hostLimited || hostBweLimited
      || (configuredBudgetBps != null && totalSend >= configuredBudgetBps * 0.8),
  });
  autoHostCapacityState = capacityUpdate.state;
  const budgetBps = configuredBudgetBps ?? capacityUpdate.budgetBps;
  const pressureRatio = configuredBudgetBps == null ? 0.9 : 0.8;

  if (activeTopology.mode === 'direct') {
    const pressured = hostLimited || hostBweLimited || (budgetBps > 0 && totalSend >= budgetBps * pressureRatio);
    autoPressureSamples = pressured ? autoPressureSamples + 1 : 0;
    if (autoPressureSamples < 3) return;
    const relays = chooseAutoRelays(streamBps);
    if (relays.length < 1) {
      relayControlDetail.textContent = streamBps
        ? 'Upload pressure detected, but no eligible relay currently has estimated headroom. The stream remains direct; set an optional cap, lower capture quality, or wait for capacity to recover.'
        : 'Upload pressure detected; waiting for reliable per-peer bitrate samples before selecting relays.';
      autoPressureSamples = 0;
      return;
    }
    autoBalanceInProgress = true;
    try {
      const changed = await publishTopology('two-relay', relays, { capacityAware: true, allowSingle: true });
      if (changed) {
        lastAutoTopologyChangeAt = now;
        relayControlDetail.textContent = 'Auto-balanced: forwarding was enabled after sustained host pressure. Relay capacity will be probed gradually.';
      } else {
        relayControlDetail.textContent = 'Upload pressure persists, but the current route cannot offload more viewers safely.';
      }
      autoPressureSamples = 0;
    } catch (error) {
      relayControlDetail.textContent = error.message || 'Automatic balancing could not apply a relay route.';
    } finally {
      autoBalanceInProgress = false;
    }
    return;
  }

  const relayPressured = activeTopology.relayPeerIds.some((peerId) => relayTelemetryIsPressure(peerId, now));
  const relayedPressureRatio = configuredBudgetBps == null ? 0.92 : 0.85;
  const pressured = hostLimited || hostBweLimited || relayPressured
    || (budgetBps > 0 && totalSend >= budgetBps * relayedPressureRatio);
  autoPressureSamples = pressured ? autoPressureSamples + 1 : 0;
  if (pressured && autoPressureSamples >= 2 && now - lastAutoTopologyChangeAt > 8000) {
    const relays = chooseAutoRelays(streamBps);
    if (relays.length >= 1) {
      autoBalanceInProgress = true;
      try {
        const changed = await publishTopology('two-relay', relays, { capacityAware: true, allowSingle: true });
        if (changed) {
          lastAutoTopologyChangeAt = now;
          relayControlDetail.textContent = 'Auto-adjusted relay branches using recent capacity reports.';
        } else {
          relayControlDetail.textContent = 'A relay remains constrained, but no alternate assignment can offload more viewers. Increase relay caps, add relays, or lower quality.';
        }
      } catch (error) {
        relayControlDetail.textContent = error.message || 'Could not rebalance relay branches.';
      } finally {
        autoBalanceInProgress = false;
      }
    } else {
      autoBalanceInProgress = true;
      try {
        await publishTopology('direct');
        lastAutoTopologyChangeAt = now;
        relayControlDetail.textContent = 'No eligible relay has safe headroom. Direct delivery is restored; it may still exceed the estimated host capacity.';
      } finally {
        autoBalanceInProgress = false;
      }
    }
    autoPressureSamples = 0;
    autoReliefSamples = 0;
    return;
  }

  const predictedDirectBps = streamBps * getCurrentPeerIds().length;
  const reliefRatio = configuredBudgetBps == null ? 0.75 : 0.55;
  const canReturnDirect = !pressured && streamBps > 0 && budgetBps > 0
    && predictedDirectBps < budgetBps * reliefRatio;
  autoReliefSamples = canReturnDirect ? autoReliefSamples + 1 : 0;
  if (autoReliefSamples >= 10 && now - lastAutoTopologyChangeAt > 20_000) {
    autoBalanceInProgress = true;
    try {
      const changed = await publishTopology('direct');
      if (changed) {
        lastAutoTopologyChangeAt = now;
        relayControlDetail.textContent = 'Auto-balanced: direct delivery has sustained estimated headroom.';
      }
      autoReliefSamples = 0;
    } catch (error) {
      relayControlDetail.textContent = error.message || 'Could not return to direct delivery.';
    } finally {
      autoBalanceInProgress = false;
    }
  }
}

function queueTopologyRefresh(urgent = false) {
  topologyRefreshUrgent = topologyRefreshUrgent || urgent;
  clearTimeout(topologyRefreshTimer);
  const refresh = async () => {
    if (!isHost || !topologyState) {
      topologyRefreshTimer = null;
      topologyRefreshUrgent = false;
      topologyRefreshRetryCount = 0;
      return;
    }
    if (autoBalanceInProgress) {
      topologyRefreshTimer = setTimeout(refresh, 250);
      return;
    }

    const now = Date.now();
    const isUrgent = topologyRefreshUrgent;
    const deferredUntil = autoBalanceCheckbox.checked && !isUrgent
      ? Math.max(autoManualOverrideUntil, lastAutoTopologyChangeAt + 12_000)
      : 0;
    if (deferredUntil > now) {
      topologyRefreshTimer = setTimeout(refresh, deferredUntil - now);
      return;
    }

    topologyRefreshTimer = null;
    topologyRefreshUrgent = false;
    autoBalanceInProgress = true;
    try {
      if (activeTopology.mode === 'two-relay') {
        if (autoBalanceCheckbox.checked) {
          const sourceBps = estimateSourceBitrate();
          const connected = getCurrentPeerIds();
          const retained = activeTopology.relayPeerIds.filter((peerId) =>
            connected.includes(peerId) && relayConsentByPeer.get(peerId)?.allow === true
              && getRelaySafeChildSlots(peerId, sourceBps) > 0);
          const relays = sourceBps > 0 ? chooseAutoRelays(sourceBps) : retained;
          const changed = relays.length >= 1
            ? await publishTopology('two-relay', relays, { capacityAware: true, allowSingle: true })
            : await publishTopology('direct');
          if (changed) lastAutoTopologyChangeAt = Date.now();
        } else {
          const relays = activeTopology.relayPeerIds.filter((peerId) =>
            getCurrentPeerIds().includes(peerId) && relayConsentByPeer.get(peerId)?.allow === true);
          const changed = relays.length === 2
            ? await publishTopology('two-relay', relays, { capacityAware: true })
            : await publishTopology('direct');
          if (changed) lastAutoTopologyChangeAt = Date.now();
        }
      } else {
        await publishTopology('direct');
      }
      topologyRefreshRetryCount = 0;
    } catch (error) {
      relayControlDetail.textContent = error.message || 'Could not refresh the relay route.';
      if (topologyRefreshRetryCount < 5) {
        const retryDelay = Math.min(8000, 500 * (2 ** topologyRefreshRetryCount));
        topologyRefreshRetryCount += 1;
        topologyRefreshUrgent = topologyRefreshUrgent || isUrgent;
        topologyRefreshTimer = setTimeout(() => queueTopologyRefresh(isUrgent), retryDelay);
      } else {
        topologyRefreshRetryCount = 0;
      }
    } finally {
      autoBalanceInProgress = false;
      if (topologyRefreshUrgent && topologyRefreshTimer === null) queueTopologyRefresh(true);
    }
  };
  topologyRefreshTimer = setTimeout(refresh, 250);
}

function removeIncomingTrackListener(stream) {
  const listener = stream && incomingTrackListeners.get(stream);
  if (!listener) return;
  stream.removeEventListener('addtrack', listener);
  incomingTrackListeners.delete(stream);
}

function waitForIncomingVideoTrack(stream, metadata, parentPeerId) {
  if (incomingTrackListeners.has(stream)) return;
  const onAddTrack = () => {
    if (!stream.getVideoTracks().some((track) => track.readyState === 'live')) return;
    stream.removeEventListener('addtrack', onAddTrack);
    incomingTrackListeners.delete(stream);
    if (incomingScreen?.stream !== stream || activeTopology.parents?.[selfPeerId] !== parentPeerId) return;
    showRemoteStream(stream, metadata, parentPeerId);
    reconcileRelayStream();
  };
  incomingTrackListeners.set(stream, onAddTrack);
  stream.addEventListener('addtrack', onAddTrack);
}

function handleIncomingScreen(stream, info = {}) {
  if (isHost || !stream) return;
  const metadata = info.metadata || {};
  if (metadata.kind !== 'screen') return;
  if (metadata.sessionId && metadata.sessionId === lastStoppedScreenSessionId) return;
  if (!selfPeerId || !activeTopology.rootPeerId) {
    pendingIncomingScreens.set(info.peerId || stream.id, { stream, info });
    return;
  }
  if (metadata.originPeerId !== activeTopology.rootPeerId) return;
  const expectedParent = activeTopology.parents?.[selfPeerId];
  const parentPeerId = metadata.parentPeerId || info.peerId;
  if (!expectedParent || info.peerId !== expectedParent || parentPeerId !== expectedParent) {
    const isCurrentHandoffFallback = pendingHandoff && info.peerId === pendingHandoff.oldParentPeerId
      && stream.getVideoTracks().some((track) => track.readyState === 'live');
    if (isCurrentHandoffFallback
      || (Number.isInteger(metadata.topologyVersion) && metadata.topologyVersion >= activeTopology.version)) {
      pendingIncomingScreens.set(info.peerId || stream.id, { stream, info });
    }
    return;
  }
  pendingIncomingScreens.delete(info.peerId || stream.id);
  if (incomingScreen?.stream && incomingScreen.stream !== stream) {
    removeIncomingTrackListener(incomingScreen.stream);
  }

  incomingScreen = { stream, peerId: info.peerId, metadata };
  activeScreenSessionId = metadata.sessionId || '';
  waitForIncomingVideoTrack(stream, metadata, info.peerId);
  if (!stream.getVideoTracks().some((track) => track.readyState === 'live')) return;
  showRemoteStream(stream, metadata, info.peerId);
  reconcileRelayStream();
}

function handleScreenHandoffMessage(data, { peerId } = {}) {
  if (!activeRoom || !peerId || !data) return;
  if (data.status === 'stopped') {
    if (isHost || peerId !== activeTopology.rootPeerId || typeof data.sessionId !== 'string') return;
    lastStoppedScreenSessionId = data.sessionId;
    for (const [key, pending] of [...pendingIncomingScreens]) {
      if (pending.info.metadata?.sessionId === data.sessionId) {
        removeIncomingTrackListener(pending.stream);
        pendingIncomingScreens.delete(key);
      }
    }
    if (activeScreenSessionId !== data.sessionId) return;
    activeScreenSessionId = '';
    if (incomingScreen?.stream) removeIncomingTrackListener(incomingScreen.stream);
    incomingScreen = null;
    clearRemoteStream(remoteStream, 'The host stopped sharing.');
    reconcileRelayStream().catch(() => {});
    return;
  }
  if (!Number.isInteger(data.topologyVersion) || typeof data.newParentPeerId !== 'string') return;

  if (data.status === 'ready') {
    if (!getCurrentPeerIds().includes(peerId)) return;
    const pending = pendingHandoffTargets.get(peerId);
    if (!pending) {
      earlyHandoffAcks.set(peerId, {
        version: data.topologyVersion,
        newParentPeerId: data.newParentPeerId,
      });
      return;
    }
    if (pending.version !== data.topologyVersion
      || pending.newParentPeerId !== data.newParentPeerId) return;
    pendingHandoffTargets.delete(peerId);
    earlyHandoffAcks.delete(peerId);
    updateRelayVolunteerStatus();
    const reconcile = isHost ? reconcileHostStream() : reconcileRelayStream();
    Promise.resolve(reconcile).catch(() => scheduleStreamReconcileRetry());
    return;
  }

  if (data.status !== 'failed' || !isHost
    || data.topologyVersion !== activeTopology.version
    || activeTopology.parents?.[peerId] !== data.newParentPeerId) return;

  autoManualOverrideUntil = Date.now() + 30_000;
  const restoreDirect = () => {
    if (!activeRoom || !isHost) return;
    if (autoBalanceInProgress) {
      setTimeout(restoreDirect, 250);
      return;
    }
    autoBalanceInProgress = true;
    publishTopology('direct').then(async (changed) => {
      if (screenStream && getCurrentPeerIds().includes(peerId)) {
        // The direct edge is deliberately retained during a handoff. Keep it as
        // the fallback path instead of tearing it down before a replacement frame.
        await reconcileHostStream();
      }
      relayControlDetail.textContent = changed
        ? 'The new path did not deliver a decoded frame. Direct routing was applied; viewer recovery is not yet confirmed.'
        : 'Direct routing is already active; viewer recovery is not yet confirmed.';
    }).catch((error) => {
      relayControlDetail.textContent = error.message || 'Could not restore direct delivery after a handoff failure.';
    }).finally(() => {
      autoBalanceInProgress = false;
    });
  };
  restoreDirect();
}

function handlePeerSetChanged(peerId, joined) {
  if (!activeRoom) return;
  if (!joined) {
    pendingHandoffTargets.delete(peerId);
    earlyHandoffAcks.delete(peerId);
    relayConsentByPeer.delete(peerId);
    if (incomingScreen?.peerId === peerId) {
      if (incomingScreen.stream) removeIncomingTrackListener(incomingScreen.stream);
      incomingScreen = null;
      if (!isHost && remoteStream) {
        pendingHandoff = {
          oldParentPeerId: peerId,
          newParentPeerId: '',
          version: activeTopology.version,
          failureReported: false,
        };
        freezeRemoteFrame();
        viewerAudioDetail.textContent = 'The previous parent disconnected. Waiting for the replacement path.';
      } else {
        clearRemoteStream(remoteStream, 'The relay disconnected. Waiting for the host to restore the stream.');
      }
      reconcileRelayStream();
    }
  }
  refreshRelayOptions();
  if (joined && !isHost && relayConsentCheckbox.checked) publishRelayConsent();
  if (isHost) queueTopologyRefresh(true);
}

function publishRelayConsent() {
  if (!relayConsentAction) return;
  const uploadCapMbps = parseOptionalMbps(relayUploadLimit.value);
  if (uploadCapMbps != null) relayUploadLimit.value = uploadCapMbps.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  relayUploadLimit.disabled = !relayConsentCheckbox.checked;
  relayConsentAction.send({
    allow: relayConsentCheckbox.checked,
    uploadCapMbps,
    capacitySlots: autoRelayCapacityState.slots,
  }).catch(() => {
    showToast('Could not update relay consent. Check the room connection.');
  });
}

function updateRoomStatus() {
  if (!activeRoom) return;
  const peers = peerCount();
  if (peers > 0) {
    setStatus('You’re connected', 'The room is ready. The host can share a screen at any time.', 'connected');
  } else {
    setStatus('Waiting for the other person', 'Keep this page open. The room link is ready to share.', 'idle');
  }
}

function freezeRemoteFrame() {
  if (remoteFreezeFrame && !remoteFreezeFrame.hidden) return true;
  const width = remoteVideo.videoWidth;
  const height = remoteVideo.videoHeight;
  if (!width || !height) return false;
  try {
    remoteFreezeFrame.width = width;
    remoteFreezeFrame.height = height;
    const context = remoteFreezeFrame.getContext('2d');
    if (!context) return false;
    context.drawImage(remoteVideo, 0, 0, width, height);
    remoteFreezeFrame.hidden = false;
    remoteVideo.pause();
    remoteVideo.hidden = true;
    stagePlaceholder.hidden = true;
    return true;
  } catch {
    return false;
  }
}

function clearRemoteStream(stream = remoteStream, message = 'The host stopped sharing.') {
  if (stream && remoteStream !== stream) return;
  clearTimeout(handoffTimeout);
  handoffTimeout = null;
  pendingHandoff = null;
  remoteStream = null;
  remoteParentPeerId = '';
  remoteVideo.dataset.parentPeerId = '';
  remoteVideo.pause();
  remoteVideo.srcObject = null;
  remoteVideo.hidden = true;
  remoteFreezeFrame.hidden = true;
  stagePlaceholder.hidden = false;
  stageTitle.textContent = 'Waiting for the host';
  streamPill.textContent = 'NO STREAM';
  streamPill.className = 'pill';
  viewerAudioDetail.textContent = message;
  enableAudioButton.hidden = true;
}

function showRemoteStream(stream, metadata = {}, parentPeerId = '') {
  if (!stream) return;
  if (remoteStream === stream) {
    remoteParentPeerId = parentPeerId;
    remoteVideo.dataset.parentPeerId = parentPeerId;
    remoteFreezeFrame.hidden = true;
    remoteVideo.hidden = false;
    remoteVideo.play().catch(() => {});
    confirmDecodedHandoff(stream, parentPeerId);
    return;
  }
  remoteStream = stream;
  remoteParentPeerId = parentPeerId;
  remoteVideo.dataset.parentPeerId = parentPeerId;
  remoteFreezeFrame.hidden = true;
  remoteVideo.srcObject = stream;
  remoteVideo.hidden = false;
  stagePlaceholder.hidden = true;
  streamPill.textContent = 'LIVE SCREEN';
  streamPill.className = 'pill live';
  stageTitle.textContent = Number(metadata.hopCount) > 0 ? 'The screen is being relayed' : 'The host is sharing';

  const hasAudio = stream.getAudioTracks().length > 0;
  remoteVideo.muted = true;
  viewerAudioDetail.textContent = hasAudio
    ? 'Screen audio is available. Enable sound to listen.'
    : 'Video is connected, but the host’s selected source did not provide an audio track.';
  enableAudioButton.hidden = !hasAudio;
  remoteVideo.play().catch(() => {
    if (hasAudio) enableAudioButton.hidden = false;
  });
  confirmDecodedHandoff(stream, parentPeerId);

  for (const track of stream.getTracks()) {
    track.addEventListener('ended', () => {
      if (remoteStream !== stream || stream.getTracks().some((item) => item.readyState === 'live')) return;
      if (incomingScreen?.stream === stream) incomingScreen = null;
      if (pendingHandoff) {
        viewerAudioDetail.textContent = 'Changing delivery path. Keeping the last received frame until the new stream arrives.';
        reconcileRelayStream();
        return;
      }
      clearRemoteStream(stream, 'The upstream screen stream ended.');
      reconcileRelayStream();
    }, { once: true });
  }
}

function updateStageForRole(sharing = false) {
  const placeholderTitle = stagePlaceholder.querySelector('strong');
  const placeholderDetail = stagePlaceholder.querySelector('span:last-child');
  if (isHost) {
    stageTitle.textContent = sharing ? 'Sharing with your guest' : 'Your guest’s view';
    streamPill.textContent = sharing ? 'SHARING' : 'NO STREAM';
    streamPill.className = sharing ? 'pill live' : 'pill';
    placeholderTitle.textContent = sharing ? 'Your preview is above' : 'Your preview stays on this device';
    placeholderDetail.textContent = sharing
      ? 'Your guest receives the shared screen in their browser.'
      : 'Start sharing above when you are ready.';
  } else {
    stageTitle.textContent = 'Waiting for the host';
    streamPill.textContent = 'NO STREAM';
    streamPill.className = 'pill';
    placeholderTitle.textContent = 'Nothing is being shared yet';
    placeholderDetail.textContent = 'When the host starts sharing, the screen will appear here.';
  }
}

function setHostAudioState(hasAudio) {
  audioState.textContent = hasAudio ? 'AUDIO INCLUDED' : 'VIDEO ONLY';
  audioState.className = `pill${hasAudio ? ' connected' : ''}`;
  hostShareDetail.textContent = hasAudio
    ? 'Your screen and an audio track are being sent. The viewer may need to enable sound.'
    : 'Your screen is being sent, but the browser did not provide audio. Stop and share again, choosing a tab with audio if available.';
}

function listenForPeerEvents(room, joinHandler, leaveHandler) {
  const onJoin = typeof room.onPeerJoin === 'function' ? room.onPeerJoin : room.onUserJoin;
  const onLeave = typeof room.onPeerLeave === 'function' ? room.onPeerLeave : room.onUserLeave;
  if (typeof onJoin === 'function') onJoin.call(room, joinHandler, { replay: true });
  if (typeof onLeave === 'function') onLeave.call(room, leaveHandler);
}

async function joinRoom(roomId, password, inviteUrl, createAsHost = false) {
  await leaveRoom(false);
  currentRoomId = roomId;
  isHost = createAsHost;

  lobby.hidden = true;
  roomView.hidden = false;
  inviteCard.hidden = true;
  hostPanel.hidden = true;
  relayControls.hidden = true;
  relayVolunteerCard.hidden = true;
  updateStageForRole(false);
  if (inviteUrl) {
    inviteLinkInput.value = inviteUrl.href;
    history.replaceState(null, '', inviteUrl.href);
  }
  setStatus('Joining room…', 'Finding the other browser and negotiating a direct connection.', 'working');

  try {
    const library = await loadTrystero();
    if (currentRoomId !== roomId) return;
    const rolePlugin = createAsHost ? library.roles({ selfAsAdmin: true }) : library.roles();
    const room = library.joinRoom({ appId: APP_ID, password, maxUsers: 8, use: [rolePlugin] }, roomId);
    activeRoom = room;

    if (typeof room.onPeerStream === 'function') {
      room.onPeerStream((stream, info = {}) => {
        if (activeRoom !== room) return;
        handleIncomingScreen(stream, info);
      }, { replay: true });
    }

    listenForPeerEvents(room, ({ peerId }) => {
      if (activeRoom !== room || !peerId) return;
      handlePeerSetChanged(peerId, true);
      updateRoomStatus();
    }, ({ peerId }) => {
      if (activeRoom !== room || !peerId) return;
      handlePeerSetChanged(peerId, false);
      updateRoomStatus();
    });

    if (typeof room.onError === 'function') {
      room.onError((error) => {
        if (activeRoom !== room) return;
        const messages = {
          'room-full': 'This room already has eight people. Ask the host for a new invite.',
          'relay-failed': 'Could not reach the public room service. Check the internet and try again.',
          'peer-connect-failed': 'The room was found, but this network blocked the direct connection. A TURN relay may be needed.',
          'decrypt-failed': 'This invite is incomplete or invalid. Ask the host for a fresh link.',
        };
        const detail = messages[error.code] || error.message || 'The room could not continue.';
        setStatus(error.code === 'room-full' ? 'Room is full' : 'Room connection problem', detail, 'error');
      });
    }

    if (room.ready) await room.ready;
    if (activeRoom !== room) return;
    const self = await room.getSelf();
    selfPeerId = self.peerId;
    relayVolunteerCard.dataset.peerId = selfPeerId;
    selfUserId = self.userId;
    const assignedRoles = room.getRoles?.(selfUserId) || [];
    isHost = createAsHost || assignedRoles.includes('admin');

    const canonicalRoomId = createAsHost ? (self.roomId || roomId) : roomId;
    const finalInviteUrl = inviteUrl || makeInviteUrl(canonicalRoomId, password);
    inviteLinkInput.value = finalInviteUrl.href;
    history.replaceState(null, '', finalInviteUrl.href);
    inviteCard.hidden = !isHost;
    hostPanel.hidden = !isHost;
    relayControls.hidden = !isHost;
    relayVolunteerCard.hidden = isHost;
    relayConsentCheckbox.checked = !isHost;
    updateStageForRole(false);

    topologyState = room.makeState('relay-topology', {
      version: 0,
      mode: 'direct',
      rootPeerId: '',
      relayPeerIds: [],
      parents: {},
    }, { roles: ['admin'], validate: isValidTopology });
    topologyState.onChange((value) => applyTopology(value), { replay: true });
    activeTopology = topologyState.get();

    relayConsentByPeer.clear();
    lastRelayMetricsSentAt = 0;
    autoPressureSamples = 0;
    autoReliefSamples = 0;
    lastAutoTopologyChangeAt = 0;
    lastAutoEvaluationAt = 0;
    autoHostCapacityState = { maxHealthySendBps: 0, healthySamples: 0, pressureSamples: 0, lastAdjustedAt: 0 };
    autoRelayCapacityState = { slots: 1, healthySamples: 0, pressureSamples: 0, lastAdjustedAt: 0, recoverySamples: 0 };
    relayConsentAction = room.makeAction('relay-consent');
    relayConsentAction.onMessage((data, { peerId }) => {
      if (!peerId || typeof data?.allow !== 'boolean') return;
      const cap = data.uploadCapMbps == null ? null : Number(data.uploadCapMbps);
      if (cap != null && (!Number.isFinite(cap) || cap < 0.25 || cap > 100)) return;
      const previous = relayConsentByPeer.get(peerId);
      const maxPeerSlots = Math.max(0, getCurrentPeerIds().length - 1);
      const capacitySlots = Number.isInteger(data.capacitySlots)
        ? Math.max(0, Math.min(maxPeerSlots, data.capacitySlots)) : previous?.capacitySlots ?? 1;
      relayConsentByPeer.set(peerId, {
        allow: data.allow,
        uploadCapMbps: cap,
        capacitySlots,
        telemetry: previous?.telemetry || null,
      });
      refreshRelayOptions();
      if (isHost && (!data.allow || previous?.uploadCapMbps !== cap) && activeTopology.mode === 'two-relay') {
        queueTopologyRefresh(true);
      }
    });
    screenHandoffAction = room.makeAction('screen-path-handoff');
    screenHandoffAction.onMessage(handleScreenHandoffMessage);
    relayMetricsAction = room.makeAction('relay-load-report');
    relayMetricsAction.onMessage((data, { peerId }) => {
      if (!isHost || !peerId || !data || !Number.isFinite(data.outgoingBps)
        || !Number.isFinite(data.sourceBps)
        || !Number.isInteger(data.capacitySlots) || data.capacitySlots < 0
        || !Number.isInteger(data.childCount) || data.childCount < 0
        || typeof data.bweLimited !== 'boolean'
        || data.topologyVersion !== activeTopology.version
        || !['none', 'bandwidth', 'cpu', 'other'].includes(data.qualityLimit)) return;
      const consent = relayConsentByPeer.get(peerId);
      const maxPeerSlots = Math.max(0, getCurrentPeerIds().length - 1);
      if (!consent?.allow || !getCurrentPeerIds().includes(peerId) || data.capacitySlots > maxPeerSlots) return;
      relayConsentByPeer.set(peerId, {
        ...consent,
        capacitySlots: data.capacitySlots,
        telemetry: {
          outgoingBps: Math.max(0, Math.min(1_000_000_000, data.outgoingBps)),
          sourceBps: Math.max(0, Math.min(1_000_000_000, data.sourceBps)),
          qualityLimit: data.qualityLimit,
          bweLimited: data.bweLimited,
          childCount: Math.max(0, Math.min(1000, Math.floor(Number(data.childCount) || 0))),
          capacitySlots: data.capacitySlots,
          receivedAt: Date.now(),
        },
      });
      if (activeTopology.mode === 'two-relay' && autoBalanceCheckbox.checked) queueTopologyRefresh();
    });
    relayUploadLimit.value = '';
    relayUploadLimit.disabled = isHost;
    hostUploadBudget.value = '';
    autoBalanceCheckbox.checked = true;
    refreshRelayOptions();

    startDiagnostics(room);
    if (isHost) await publishTopology('direct');
    else await applyTopology(activeTopology);
    if (!isHost) publishRelayConsent();
    updateRoomStatus();
  } catch (error) {
    if (currentRoomId !== roomId) return;
    activeRoom = null;
    setStatus('Could not join room', error.message || 'Check the invite link and internet connection.', 'error');
    isHost = false;
    selfPeerId = '';
    selfUserId = '';
  }
}

async function createRoom() {
  createButton.disabled = true;
  try {
    const roomId = `room-${crypto.randomUUID()}`;
    const password = `${crypto.randomUUID()}${crypto.randomUUID()}`;
    await joinRoom(roomId, password, null, true);
    if (activeRoom) showToast('Room created. Copy the invite for your guest.');
  } catch (error) {
    setStatus('Could not create room', error.message || 'This browser could not create a secure room ID.', 'error');
  } finally {
    createButton.disabled = false;
  }
}

async function joinFromInput() {
  try {
    const invite = parseInvite(joinLinkInput.value);
    await joinRoom(invite.roomId, invite.password, invite.url);
  } catch (error) {
    showToast(error.message);
  }
}

function startSharing() {
  if (!activeRoom || !isHost || screenStream) return;
  if (!navigator.mediaDevices?.getDisplayMedia) {
    hostShareDetail.textContent = 'This browser does not support screen sharing. Try a current desktop browser over HTTPS.';
    return;
  }

  // Call getDisplayMedia directly from this click handler: browsers require user activation.
  let capturePromise;
  try {
    capturePromise = navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 60 } },
      audio: true,
      selfBrowserSurface: 'exclude',
      systemAudio: 'include',
      surfaceSwitching: 'include',
    });
  } catch (error) {
    hostShareDetail.textContent = error.message || 'The browser could not start screen capture.';
    return;
  }

  startShareButton.disabled = true;
  hostShareDetail.textContent = 'Choose a screen, window, or tab in the browser picker…';
  capturePromise.then(async (stream) => {
    if (!activeRoom || !isHost) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    screenStream = stream;
    screenSessionId = crypto.randomUUID();
    hostPreview.srcObject = stream;
    hostPreview.hidden = false;
    stopShareButton.disabled = false;
    updateStageForRole(true);
    setHostAudioState(stream.getAudioTracks().length > 0);
    stream.getVideoTracks()[0]?.addEventListener('ended', () => stopSharing(true), { once: true });
    try {
      const reconciled = await reconcileHostStream();
      if (!reconciled) return;
      hostShareDetail.textContent = activeTopology.mode === 'two-relay'
        ? 'Screen capture is active. The stream is sent to selected relays and directly to any overflow viewers.'
        : 'Screen capture is active. The stream is being sent directly to connected guests.';
    } catch (error) {
      hostShareDetail.textContent = `Screen capture started, but sending failed: ${error.message || 'connection error'}`;
    }
  }).catch((error) => {
    if (error.name === 'NotAllowedError' || error.name === 'AbortError') {
      hostShareDetail.textContent = 'Screen sharing was cancelled. Click the button when you are ready to try again.';
    } else {
      hostShareDetail.textContent = error.message || 'The browser could not start screen capture.';
    }
    audioState.textContent = 'AUDIO NOT STARTED';
    audioState.className = 'pill';
  }).finally(() => {
    startShareButton.disabled = Boolean(screenStream);
  });
}

function stopSharing(endedByBrowser = false) {
  const stream = screenStream;
  if (!stream) return;
  clearStreamReconcileRetry();
  const stoppedSessionId = screenSessionId;
  screenSessionId = '';
  if (stoppedSessionId && screenHandoffAction) {
    screenHandoffAction.send({ status: 'stopped', sessionId: stoppedSessionId }).catch(() => {});
  }
  screenStream = null;
  for (const peerId of [...sourceStreamTargets]) {
    try { Promise.resolve(activeRoom?.removeStream(stream, { target: peerId })).catch(() => {}); } catch { /* room may already have left */ }
  }
  sourceStreamTargets.clear();
  stream.getTracks().forEach((track) => {
    if (track.readyState === 'live') track.stop();
  });
  hostPreview.srcObject = null;
  hostPreview.hidden = true;
  startShareButton.disabled = false;
  stopShareButton.disabled = true;
  audioState.textContent = 'AUDIO NOT STARTED';
  audioState.className = 'pill';
  updateStageForRole(false);
  hostShareDetail.textContent = endedByBrowser
    ? 'Screen sharing ended. Start again whenever you are ready.'
    : 'Sharing stopped. Your guest will see the waiting screen.';
}

async function leaveRoom(showLobby = true) {
  const oldRoom = activeRoom;
  stopDiagnostics();
  clearTimeout(topologyRefreshTimer);
  topologyRefreshTimer = null;
  topologyRefreshUrgent = false;
  topologyRefreshRetryCount = 0;
  clearTimeout(handoffTimeout);
  handoffTimeout = null;
  clearStreamReconcileRetry();
  stopSharing(false);
  if (forwardedStream && oldRoom) {
    try { await reconcileOutgoingStream(forwardedStream, forwardedStreamTargets, new Set(), {}); } catch { /* room may already have left */ }
  }
  activeRoom = null;
  currentRoomId = '';
  isHost = false;
  screenSessionId = '';
  activeScreenSessionId = '';
  lastStoppedScreenSessionId = '';
  selfPeerId = '';
  selfUserId = '';
  topologyState = null;
  relayConsentAction = null;
  relayMetricsAction = null;
  screenHandoffAction = null;
  relayConsentByPeer.clear();
  latestPeerStats.clear();
  autoPressureSamples = 0;
  autoReliefSamples = 0;
  lastAutoTopologyChangeAt = 0;
  lastAutoEvaluationAt = 0;
  autoManualOverrideUntil = 0;
  autoBalanceInProgress = false;
  autoHostCapacityState = { maxHealthySendBps: 0, healthySamples: 0, pressureSamples: 0, lastAdjustedAt: 0 };
  autoRelayCapacityState = { slots: 1, healthySamples: 0, pressureSamples: 0, lastAdjustedAt: 0, recoverySamples: 0 };
  relayUploadLimit.disabled = true;
  autoBalanceCheckbox.checked = false;
  incomingScreen = null;
  for (const pending of pendingIncomingScreens.values()) removeIncomingTrackListener(pending.stream);
  if (incomingScreen?.stream) removeIncomingTrackListener(incomingScreen.stream);
  pendingIncomingScreens.clear();
  incomingTrackListeners = new WeakMap();
  pendingHandoff = null;
  pendingHandoffTargets.clear();
  earlyHandoffAcks.clear();
  forwardedStream = null;
  forwardedStreamTargets.clear();
  sourceStreamTargets.clear();
  remoteStream = null;
  remoteParentPeerId = '';
  activeTopology = { version: 0, mode: 'direct', rootPeerId: '', relayPeerIds: [], parents: {} };
  if (oldRoom) {
    try { await oldRoom.leave(); } catch { /* already closed */ }
  }
  remoteVideo.pause();
  remoteVideo.srcObject = null;
  remoteVideo.hidden = true;
  remoteFreezeFrame.hidden = true;
  remoteVideo.muted = true;
  stagePlaceholder.hidden = false;
  updateStageForRole(false);
  enableAudioButton.hidden = true;
  viewerAudioDetail.textContent = 'Audio will be available if the host shares a source that supports it.';
  startShareButton.disabled = false;
  stopShareButton.disabled = true;
  inviteCard.hidden = true;
  hostPanel.hidden = true;
  relayControls.hidden = true;
  relayVolunteerCard.hidden = true;
  if (showLobby) {
    roomView.hidden = true;
    lobby.hidden = false;
    cleanPageUrl();
  }
}

async function enableSound() {
  remoteVideo.muted = false;
  try {
    await remoteVideo.play();
    enableAudioButton.hidden = true;
    viewerAudioDetail.textContent = 'Sound is on. Use the video controls to adjust volume or fullscreen.';
  } catch {
    remoteVideo.muted = true;
    viewerAudioDetail.textContent = 'Your browser did not start audio. Try the video player’s volume control.';
  }
}

async function copyInvite() {
  if (!inviteLinkInput.value) return;
  try {
    await navigator.clipboard.writeText(inviteLinkInput.value);
    showToast('Invite link copied. Send it privately.');
  } catch {
    inviteLinkInput.focus();
    inviteLinkInput.select();
    showToast('Link selected. Copy it with your keyboard.');
  }
}

createButton.addEventListener('click', createRoom);
joinButton.addEventListener('click', joinFromInput);
leaveButton.addEventListener('click', () => leaveRoom(true));
copyInviteButton.addEventListener('click', copyInvite);
applyRelayButton.addEventListener('click', async () => {
  autoManualOverrideUntil = Date.now() + 30_000;
  try {
    await publishTopology('two-relay', [relayPeerAInput.value, relayPeerBInput.value], { capacityAware: true });
    showToast('Two-relay test route applied.');
  } catch (error) {
    relayControlDetail.textContent = error.message || 'Could not apply the two-relay route.';
  }
});
directDeliveryButton.addEventListener('click', async () => {
  autoManualOverrideUntil = Date.now() + 30_000;
  try {
    await publishTopology('direct');
    showToast('Direct delivery restored.');
  } catch (error) {
    relayControlDetail.textContent = error.message || 'Could not restore direct delivery.';
  }
});
relayConsentCheckbox.addEventListener('change', () => {
  reconcileRelayStream().catch(() => {});
  publishRelayConsent();
  const detail = relayVolunteerCard.querySelector('small');
  if (detail) detail.textContent = relayConsentCheckbox.checked
    ? 'This browser is eligible by default. If assigned, it forwards the screen using upload/data; capacity is adjusted gradually. You can opt out at any time.'
    : 'This browser is not eligible to forward the screen. You can re-enable relaying at any time.';
});
relayUploadLimit.addEventListener('change', publishRelayConsent);
autoBalanceCheckbox.addEventListener('change', () => {
  autoPressureSamples = 0;
  autoReliefSamples = 0;
  if (!autoBalanceCheckbox.checked) {
    relayControlDetail.textContent = 'Automatic balancing is paused; the current route remains active.';
    return;
  }
  relayControlDetail.textContent = 'Automatic balancing enabled. It will wait for sustained upload pressure before changing the route.';
});
hostUploadBudget.addEventListener('change', () => {
  const capMbps = parseOptionalMbps(hostUploadBudget.value);
  hostUploadBudget.value = capMbps == null ? '' : capMbps.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  autoPressureSamples = 0;
  autoReliefSamples = 0;
});
startShareButton.addEventListener('click', startSharing);
stopShareButton.addEventListener('click', () => stopSharing(false));
enableAudioButton.addEventListener('click', enableSound);
joinLinkInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') joinFromInput();
});

window.addEventListener('beforeunload', () => {
  screenStream?.getTracks().forEach((track) => track.stop());
  try { activeRoom?.leave(); } catch { /* page is closing */ }
});

async function initialize() {
  try {
    const pageUrl = new URL(location.href);
    const roomId = pageUrl.searchParams.get('room');
    const password = new URLSearchParams(pageUrl.hash.slice(1)).get('key');
    if (roomId && password) {
      await joinRoom(roomId, password, pageUrl);
    } else if (roomId || pageUrl.hash) {
      showToast('This invite link is incomplete. Ask the host for a fresh link.');
    }
  } catch (error) {
    setStatus('Could not open invite', error.message || 'The room link could not be read.', 'error');
  }
}

initialize();
