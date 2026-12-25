const { Room, RoomEvent, Track, ExternalE2EEKeyProvider, isE2EESupported } = LivekitClient;
const $ = (id) => document.getElementById(id);
const talk = $('talk');

const canEncrypt = Boolean(window.crypto?.subtle) && isE2EESupported();
const keyProvider = new ExternalE2EEKeyProvider();
const room = new Room({
  // End-to-end encryption for voice and for the board's messages.
  encryption: canEncrypt ? { keyProvider, worker: new Worker('/livekit-e2ee-worker.js') } : undefined,
  audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  // Release the microphone whenever the user is not talking.
  publishDefaults: { stopMicTrackOnMute: true },
});

let boardKey = null;  // set when joining, used by board.js
let talking = false;  // what the user wants
let live = false;     // what the microphone is doing
let working = false;  // a microphone change is in progress

function render() {
  const online = room.state === 'connected';
  talk.disabled = !online;
  talk.classList.toggle('live', online && talking && live);
  talk.classList.toggle('starting', online && talking && !live);
  talk.textContent = !online ? 'Reconnecting…' : !talking ? 'Press to talk' : live ? 'Live: press to stop' : 'Starting…';
  talk.setAttribute('aria-pressed', talking);
  // Visible from other tabs, because the microphone stays on when you switch away.
  document.title = online && live ? '🔴 LIVE - Shall We Talk' : 'Shall We Talk';

  const others = [...room.remoteParticipants.values()];
  $('count').textContent = `${others.length + 1} connected`;
  const speakers = others.filter((p) => p.isMicrophoneEnabled).map((p) => p.name);
  const shown = speakers.slice(0, 5).join(', ') + (speakers.length > 5 ? ` and ${speakers.length - 5} more` : '');
  $('speakers').textContent = speakers.length ? `Talking: ${shown}` : 'Nobody else is talking';
}

// Changes run one at a time, so quick repeated presses cannot leave the mic open.
async function syncMic() {
  if (working) return;
  working = true;
  try {
    while (talking !== live) {
      const target = talking;
      if (target && !room.isE2EEEnabled) throw new Error('encryption is not active');
      await room.localParticipant.setMicrophoneEnabled(target);
      live = target;
      render();
    }
  } catch (err) {
    talking = false;
    live = room.localParticipant.isMicrophoneEnabled;
    $('message').textContent = err.name === 'NotAllowedError'
      ? 'Microphone access is blocked. Allow it in your browser settings.'
      : `Microphone problem: ${err.message}`;
    // Never leave the microphone open after an error.
    if (live) room.disconnect();
  } finally {
    working = false;
    render();
  }
}

function setTalking(value) {
  if (talking === value || (value && room.state !== 'connected')) return;
  talking = value;
  if (value) $('message').textContent = '';
  render();
  syncMic();
}

talk.addEventListener('click', () => setTalking(!talking));
// Space works anywhere on the page except while typing or using another control.
window.addEventListener('keydown', (e) => {
  if (e.target === talk) {
    if (e.repeat) e.preventDefault(); // holding Enter must not flicker the microphone
    return;
  }
  if (e.key !== ' ' || $('room').hidden || e.target.closest?.('input, textarea, button')) return;
  e.preventDefault();
  if (!e.repeat) setTalking(!talking);
});

room
  .on(RoomEvent.TrackSubscribed, (track, publication) => {
    // Everyone here encrypts, so unencrypted audio did not come from someone with the link.
    if (track.kind === Track.Kind.Audio && publication.isEncrypted) document.body.append(track.attach());
  })
  .on(RoomEvent.TrackUnsubscribed, (track) => track.detach().forEach((el) => el.remove()))
  .on(RoomEvent.Reconnecting, () => { setTalking(false); render(); })
  .on(RoomEvent.Disconnected, () => {
    talking = live = false;
    $('room').hidden = true;
    document.querySelector('main').classList.remove('joined');
    $('join').hidden = false;
    $('message').textContent ||= 'Disconnected. Join again to continue.';
  });
for (const event of ['Reconnected', 'ParticipantConnected', 'ParticipantDisconnected',
  'TrackPublished', 'TrackUnpublished', 'TrackMuted', 'TrackUnmuted']) {
  room.on(RoomEvent[event], render);
}

// Encryption starts a moment after it is requested. Nothing may be sent before that.
async function startEncryption(key) {
  await keyProvider.setKey(key);
  if (room.isE2EEEnabled) return;
  const started = new Promise((resolve, reject) => {
    room.once(RoomEvent.ParticipantEncryptionStatusChanged, resolve);
    setTimeout(() => reject(new Error('encryption did not start')), 5000);
  });
  await room.setE2EEEnabled(true);
  await started;
  if (!room.isE2EEEnabled) throw new Error('encryption did not start');
}

function prepareJoin() {
  try {
    if (!canEncrypt) {
      throw new Error(window.isSecureContext
        ? 'This browser is too old for end-to-end encryption. Please update it.'
        : 'This page needs an https:// address to encrypt your conversation.');
    }
    $('joinButton').textContent = readSecret() ? 'Join room' : 'Create private room';
  } catch (err) {
    $('joinButton').disabled = true;
    $('message').textContent = err.message;
  }
}
prepareJoin();
// Opening another invite in the same tab only changes the part after the #.
window.addEventListener('hashchange', () => location.reload());

$('invite').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    $('invite').textContent = 'Link copied';
    setTimeout(() => { $('invite').textContent = 'Copy invite link'; }, 2000);
  } catch {
    prompt('Copy this invite link:', location.href);
  }
});

$('join').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('joinButton').disabled = true;
  $('message').textContent = '';
  try {
    // Called inside the click so the browser allows audio to play.
    room.startAudio().catch(() => {});
    const keys = await deriveFromSecret(readSecret() ?? createSecret());
    boardKey = keys.boardKey;
    await startEncryption(keys.voiceKey);
    const res = await fetch('/api/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: $('name').value, room: keys.roomId }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    await room.connect(body.url, body.token);
    $('join').hidden = true;
    $('room').hidden = false;
    document.querySelector('main').classList.add('joined');
    render();
  } catch (err) {
    $('message').textContent = `Could not join: ${err.message}`;
  } finally {
    $('joinButton').disabled = false;
  }
});
