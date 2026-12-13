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

let joinRoomFromTrystero;
let activeRoom = null;
let currentRoomId = '';
let isHost = false;
let screenStream = null;
let remoteStream = null;
let toastTimer = null;
let diagnosticsTimer = null;
let previousRtpStats = new Map();
let displayedName = '';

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

function hostStorageKey(roomId) {
  return `screen-room-host:${roomId}`;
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
  if (joinRoomFromTrystero) return joinRoomFromTrystero;
  setStatus('Loading room service…', 'Connecting to the public signaling service.', 'working');
  const module = await import(TRYSTERO_MODULE);
  if (typeof module.joinRoom !== 'function') throw new Error('The room library loaded without its joinRoom function.');
  joinRoomFromTrystero = module.joinRoom;
  return joinRoomFromTrystero;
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

function updateRoomStatus() {
  if (!activeRoom) return;
  const peers = peerCount();
  if (peers > 0) {
    setStatus('You’re connected', 'The room is ready. The host can share a screen at any time.', 'connected');
  } else {
    setStatus('Waiting for the other person', 'Keep this page open. The room link is ready to share.', 'idle');
  }
}

function showRemoteStream(stream) {
  if (!stream || (remoteStream && remoteStream.id === stream.id)) return;
  remoteStream = stream;
  remoteVideo.srcObject = stream;
  remoteVideo.hidden = false;
  stagePlaceholder.hidden = true;
  streamPill.textContent = 'LIVE SCREEN';
  streamPill.className = 'pill live';
  stageTitle.textContent = 'The host is sharing';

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
      remoteStream = null;
      remoteVideo.srcObject = null;
      remoteVideo.hidden = true;
      stagePlaceholder.hidden = false;
      stageTitle.textContent = 'Waiting for the host';
      streamPill.textContent = 'NO STREAM';
      streamPill.className = 'pill';
      viewerAudioDetail.textContent = 'The host stopped sharing.';
      enableAudioButton.hidden = true;
    });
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

function sendScreenToPeer(room, userId) {
  if (!screenStream || activeRoom !== room || !userId) return;
  room.addStream(screenStream, { target: userId, metadata: { kind: 'screen' } })
    .catch((error) => {
      if (activeRoom === room) hostShareDetail.textContent = `Could not send the screen stream: ${error.message || 'connection error'}`;
    });
}

function listenForPeerEvents(room, joinHandler, leaveHandler) {
  const onJoin = typeof room.onUserJoin === 'function' ? room.onUserJoin : room.onPeerJoin;
  const onLeave = typeof room.onUserLeave === 'function' ? room.onUserLeave : room.onPeerLeave;
  if (typeof onJoin === 'function') onJoin.call(room, joinHandler, { replay: true });
  if (typeof onLeave === 'function') onLeave.call(room, leaveHandler);
}

async function joinRoom(roomId, password, inviteUrl) {
  await leaveRoom(false);
  currentRoomId = roomId;
  try {
    isHost = sessionStorage.getItem(hostStorageKey(roomId)) === '1';
  } catch {
    isHost = false;
  }

  lobby.hidden = true;
  roomView.hidden = false;
  inviteCard.hidden = !isHost;
  hostPanel.hidden = !isHost;
  updateStageForRole(false);
  inviteLinkInput.value = inviteUrl.href;
  history.replaceState(null, '', inviteUrl.href);
  setStatus('Joining room…', 'Finding the other browser and negotiating a direct connection.', 'working');

  try {
    const join = await loadTrystero();
    if (currentRoomId !== roomId) return;
    const room = join({ appId: APP_ID, password, maxUsers: 8 }, roomId);
    activeRoom = room;

    if (typeof room.onPeerStream === 'function') {
      room.onPeerStream((stream, info = {}) => {
        if (activeRoom !== room) return;
        if (info.metadata?.kind && info.metadata.kind !== 'screen') return;
        showRemoteStream(stream);
      }, { replay: true });
    }

    listenForPeerEvents(room, ({ userId }) => {
      if (activeRoom !== room) return;
      if (isHost) sendScreenToPeer(room, userId);
      updateRoomStatus();
    }, () => {
      if (activeRoom !== room) return;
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
    startDiagnostics(room);
    updateRoomStatus();
  } catch (error) {
    if (currentRoomId !== roomId) return;
    activeRoom = null;
    setStatus('Could not join room', error.message || 'Check the invite link and internet connection.', 'error');
    if (isHost) {
      try { sessionStorage.removeItem(hostStorageKey(roomId)); } catch { /* optional */ }
    }
  }
}

async function createRoom() {
  createButton.disabled = true;
  try {
    const roomId = `room-${crypto.randomUUID()}`;
    const password = `${crypto.randomUUID()}${crypto.randomUUID()}`;
    const inviteUrl = makeInviteUrl(roomId, password);
    try { sessionStorage.setItem(hostStorageKey(roomId), '1'); } catch { /* host status lasts for this page only */ }
    await joinRoom(roomId, password, inviteUrl);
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
      await activeRoom.addStream(stream, { metadata: { kind: 'screen' } });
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
  try { activeRoom?.removeStream(stream); } catch { /* room may already have left */ }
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
  const oldRoomId = currentRoomId;
  stopDiagnostics();
  stopSharing(false);
  activeRoom = null;
  currentRoomId = '';
  isHost = false;
  remoteStream = null;
  if (oldRoom) {
    try { await oldRoom.leave(); } catch { /* already closed */ }
  }
  if (oldRoomId) {
    try { sessionStorage.removeItem(hostStorageKey(oldRoomId)); } catch { /* optional */ }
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
