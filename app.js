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
const audioState = $('audioState');
const statusDot = $('statusDot');
const statusTitle = $('statusTitle');
const statusDetail = $('statusDetail');
const stageTitle = $('stageTitle');
const streamPill = $('streamPill');
const stagePlaceholder = $('stagePlaceholder');
const remoteVideo = $('remoteVideo');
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
let relayConsentByPeer = new Map();
let incomingScreen = null;
let pendingIncomingScreens = new Map();
let remoteParentPeerId = '';
let sourceStreamTargets = new Set();
let forwardedStreamTargets = new Set();
let forwardedStream = null;
let topologyRefreshTimer = null;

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
  if (value.relayPeerIds.length !== 2 || new Set(value.relayPeerIds).size !== 2
    || value.relayPeerIds.some((peerId) => value.parents[peerId] !== value.rootPeerId)) return false;
  const relayIds = new Set(value.relayPeerIds);
  return Object.entries(value.parents).every(([peerId, parentPeerId]) =>
    relayIds.has(peerId) ? parentPeerId === value.rootPeerId : relayIds.has(parentPeerId));
}

function getChildrenFor(peerId, topology = activeTopology) {
  return Object.entries(topology.parents || {})
    .filter(([, parentPeerId]) => parentPeerId === peerId)
    .map(([childPeerId]) => childPeerId);
}

function refreshRelayOptions() {
  if (!activeRoom || !isHost || !relayPeerAInput || !relayPeerBInput) return;
  const peers = getPeerRecords();
  const willing = Object.keys(peers)
    .filter((peerId) => peerId !== selfPeerId && relayConsentByPeer.get(peerId) === true);

  for (const [select, previousValue] of [
    [relayPeerAInput, relayPeerAInput.value],
    [relayPeerBInput, relayPeerBInput.value],
  ]) {
    select.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = willing.length ? 'Choose an opted-in guest' : 'No guests opted in';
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
  if (!activeRoom || !stream) return;
  for (const peerId of [...currentTargets]) {
    if (desiredTargets.has(peerId)) continue;
    try { await activeRoom.removeStream(stream, { target: peerId }); } catch { /* peer may have left */ }
    currentTargets.delete(peerId);
  }
  for (const peerId of desiredTargets) {
    if (currentTargets.has(peerId)) continue;
    try {
      await activeRoom.addStream(stream, { target: peerId, metadata });
      currentTargets.add(peerId);
    } catch (error) {
      if (isHost) hostShareDetail.textContent = `Could not send to ${formatPeerId(peerId)}: ${error.message || 'connection error'}`;
    }
  }
}

async function reconcileHostStream() {
  if (!activeRoom || !isHost || !screenStream) return;
  const connected = new Set(getCurrentPeerIds());
  const assigned = activeTopology.rootPeerId === selfPeerId
    ? getChildrenFor(selfPeerId)
    : [];
  const desired = new Set(assigned.filter((peerId) => connected.has(peerId)));
  const metadata = {
    kind: 'screen',
    originPeerId: selfPeerId,
    parentPeerId: selfPeerId,
    topologyVersion: activeTopology.version,
    hopCount: 0,
  };
  await reconcileOutgoingStream(screenStream, sourceStreamTargets, desired, metadata);
}

async function reconcileRelayStream() {
  if (!activeRoom || isHost || !selfPeerId) return;
  const expectedParent = activeTopology.parents?.[selfPeerId];
  const receivedFromExpectedParent = incomingScreen && incomingScreen.peerId === expectedParent;
  const stream = receivedFromExpectedParent ? incomingScreen.stream : null;

  if (forwardedStream && forwardedStream !== stream) {
    await reconcileOutgoingStream(forwardedStream, forwardedStreamTargets, new Set(), {});
    forwardedStream = null;
  }
  const desired = new Set(stream ? getChildrenFor(selfPeerId).filter((peerId) => peerId !== expectedParent) : []);
  if (!stream || desired.size === 0) {
    if (forwardedStream) await reconcileOutgoingStream(forwardedStream, forwardedStreamTargets, new Set(), {});
    forwardedStream = null;
    return;
  }

  forwardedStream = stream;
  const incomingMetadata = incomingScreen.metadata || {};
  const metadata = {
    kind: 'screen',
    originPeerId: activeTopology.rootPeerId,
    parentPeerId: selfPeerId,
    topologyVersion: activeTopology.version,
    hopCount: (Number(incomingMetadata.hopCount) || 0) + 1,
  };
  await reconcileOutgoingStream(stream, forwardedStreamTargets, desired, metadata);
}

async function applyTopology(value) {
  if (!isValidTopology(value) || activeRoom == null) return;
  activeTopology = value;
  if (!isHost && selfPeerId && value.rootPeerId) {
    for (const [peerId, pending] of [...pendingIncomingScreens]) {
      pendingIncomingScreens.delete(peerId);
      handleIncomingScreen(pending.stream, pending.info);
    }
  }

  if (isHost) {
    if (relayControlDetail) {
      relayControlDetail.textContent = value.mode === 'two-relay'
        ? `Two-relay routing active · host sends to ${value.relayPeerIds.length} relays · ${Object.keys(value.parents).length - value.relayPeerIds.length} guest branches assigned.`
        : 'Direct delivery is active.';
    }
    await reconcileHostStream();
    refreshRelayOptions();
    return;
  }

  if (remoteParentPeerId && activeTopology.parents[selfPeerId] !== remoteParentPeerId) {
    clearRemoteStream(remoteStream, 'Changing delivery path…');
    incomingScreen = null;
  }
  const children = getChildrenFor(selfPeerId);
  relayVolunteerCard.hidden = false;
  const relayState = children.length > 0
    ? `This browser is forwarding to ${children.length} viewer${children.length === 1 ? '' : 's'}.`
    : 'This browser is not currently forwarding the screen.';
  relayVolunteerCard.querySelector('small').textContent = relayConsentCheckbox.checked
    ? `${relayState} Your upload bandwidth is being used.`
    : 'It will forward the host’s live screen to other invited viewers and use your upload bandwidth.';
  await reconcileRelayStream();
}

async function publishTopology(mode, relayPeerIds = []) {
  if (!isHost || !topologyState || !selfPeerId) return;
  const peers = getCurrentPeerIds();
  const parents = {};
  let relays = [];

  if (mode === 'two-relay') {
    relays = [...new Set(relayPeerIds)].filter((peerId) => peers.includes(peerId)
      && relayConsentByPeer.get(peerId) === true);
    if (relays.length !== 2) throw new Error('Choose two connected guests who have opted in to relay.');
    for (const relayPeerId of relays) parents[relayPeerId] = selfPeerId;
    const childCounts = new Map(relays.map((peerId) => [peerId, 0]));
    const leaves = peers.filter((peerId) => !relays.includes(peerId)).sort();
    for (const peerId of leaves) {
      const parentPeerId = [...childCounts.entries()].sort((a, b) => a[1] - b[1])[0][0];
      parents[peerId] = parentPeerId;
      childCounts.set(parentPeerId, childCounts.get(parentPeerId) + 1);
    }
  } else {
    for (const peerId of peers) parents[peerId] = selfPeerId;
  }

  const topology = {
    version: Math.max(activeTopology.version || 0, Number(topologyState.get()?.version) || 0) + 1,
    mode: mode === 'two-relay' ? 'two-relay' : 'direct',
    rootPeerId: selfPeerId,
    relayPeerIds: relays,
    parents,
  };
  await topologyState.set(topology);
  await applyTopology(topology);
}

function queueTopologyRefresh() {
  clearTimeout(topologyRefreshTimer);
  topologyRefreshTimer = setTimeout(async () => {
    if (!isHost || !topologyState) return;
    try {
      if (activeTopology.mode === 'two-relay') {
        const relays = activeTopology.relayPeerIds.filter((peerId) =>
          getCurrentPeerIds().includes(peerId) && relayConsentByPeer.get(peerId) === true);
        if (relays.length === 2) await publishTopology('two-relay', relays);
        else await publishTopology('direct');
      } else {
        await publishTopology('direct');
      }
    } catch (error) {
      relayControlDetail.textContent = error.message || 'Could not refresh the relay route.';
    }
  }, 250);
}

function handleIncomingScreen(stream, info = {}) {
  if (isHost || !stream) return;
  const metadata = info.metadata || {};
  if (metadata.kind !== 'screen') return;
  if (!selfPeerId || !activeTopology.rootPeerId) {
    pendingIncomingScreens.set(info.peerId || stream.id, { stream, info });
    return;
  }
  if (metadata.originPeerId !== activeTopology.rootPeerId) return;
  pendingIncomingScreens.delete(info.peerId || stream.id);
  const expectedParent = activeTopology.parents?.[selfPeerId];
  const parentPeerId = metadata.parentPeerId || info.peerId;
  if (!expectedParent || info.peerId !== expectedParent || parentPeerId !== expectedParent) return;

  incomingScreen = { stream, peerId: info.peerId, metadata };
  showRemoteStream(stream, metadata, info.peerId);
  reconcileRelayStream();
}

function handlePeerSetChanged(peerId, joined) {
  if (!activeRoom) return;
  if (!joined) {
    relayConsentByPeer.delete(peerId);
    if (incomingScreen?.peerId === peerId) {
      incomingScreen = null;
      clearRemoteStream(remoteStream, 'The relay disconnected. Waiting for the host to restore the stream.');
      reconcileRelayStream();
    }
  }
  refreshRelayOptions();
  if (isHost) queueTopologyRefresh();
}

function publishRelayConsent() {
  if (!relayConsentAction) return;
  relayConsentAction.send({ allow: relayConsentCheckbox.checked }).catch(() => {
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

function clearRemoteStream(stream = remoteStream, message = 'The host stopped sharing.') {
  if (stream && remoteStream !== stream) return;
  remoteStream = null;
  remoteParentPeerId = '';
  remoteVideo.pause();
  remoteVideo.srcObject = null;
  remoteVideo.hidden = true;
  stagePlaceholder.hidden = false;
  stageTitle.textContent = 'Waiting for the host';
  streamPill.textContent = 'NO STREAM';
  streamPill.className = 'pill';
  viewerAudioDetail.textContent = message;
  enableAudioButton.hidden = true;
}

function showRemoteStream(stream, metadata = {}, parentPeerId = '') {
  if (!stream || remoteStream === stream) return;
  remoteStream = stream;
  remoteParentPeerId = parentPeerId;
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

  for (const track of stream.getTracks()) {
    track.addEventListener('ended', () => {
      if (remoteStream !== stream || stream.getTracks().some((item) => item.readyState === 'live')) return;
      if (incomingScreen?.stream === stream) incomingScreen = null;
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
    relayConsentCheckbox.checked = false;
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
    relayConsentAction = room.makeAction('relay-consent');
    relayConsentAction.onMessage((data, { peerId }) => {
      if (!peerId || typeof data?.allow !== 'boolean') return;
      relayConsentByPeer.set(peerId, data.allow);
      refreshRelayOptions();
      if (isHost && !data.allow && activeTopology.relayPeerIds.includes(peerId)) queueTopologyRefresh();
    });
    refreshRelayOptions();

    startDiagnostics(room);
    if (isHost) await publishTopology('direct');
    else await applyTopology(activeTopology);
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
    hostPreview.srcObject = stream;
    hostPreview.hidden = false;
    stopShareButton.disabled = false;
    updateStageForRole(true);
    setHostAudioState(stream.getAudioTracks().length > 0);
    stream.getVideoTracks()[0]?.addEventListener('ended', () => stopSharing(true), { once: true });
    try {
      await reconcileHostStream();
      hostShareDetail.textContent = activeTopology.mode === 'two-relay'
        ? 'Screen capture is active. The stream is being sent to the selected relays.'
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
  stopSharing(false);
  if (forwardedStream && oldRoom) {
    try { await reconcileOutgoingStream(forwardedStream, forwardedStreamTargets, new Set(), {}); } catch { /* room may already have left */ }
  }
  activeRoom = null;
  currentRoomId = '';
  isHost = false;
  selfPeerId = '';
  selfUserId = '';
  topologyState = null;
  relayConsentAction = null;
  relayConsentByPeer.clear();
  incomingScreen = null;
  pendingIncomingScreens.clear();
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
  try {
    await publishTopology('two-relay', [relayPeerAInput.value, relayPeerBInput.value]);
    showToast('Two-relay test route applied.');
  } catch (error) {
    relayControlDetail.textContent = error.message || 'Could not apply the two-relay route.';
  }
});
directDeliveryButton.addEventListener('click', async () => {
  try {
    await publishTopology('direct');
    showToast('Direct delivery restored.');
  } catch (error) {
    relayControlDetail.textContent = error.message || 'Could not restore direct delivery.';
  }
});
relayConsentCheckbox.addEventListener('change', () => {
  publishRelayConsent();
  const detail = relayVolunteerCard.querySelector('small');
  if (detail) detail.textContent = relayConsentCheckbox.checked
    ? 'You have opted in. The host may assign this browser to forward the screen.'
    : 'It will forward the host’s live screen to other invited viewers and use your upload bandwidth.';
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
