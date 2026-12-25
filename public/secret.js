// The invite link's secret. It lives after the # in the address, which browsers never
// send to a server. Unrelated values are derived from it: the room id, which the
// server needs, and the voice and board keys, which never leave the browser.

const toBase64Url = (bytes) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''))
  .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const fromBase64Url = (text) => Uint8Array.from(
  atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));

// null: no invite in the address. Throws if there is one but it is damaged.
function readSecret() {
  if (location.hash.length <= 1) return null;
  const match = /^#k=([\w-]{43})$/.exec(location.hash);
  if (!match) throw new Error('This invite link is incomplete. Ask for it again.');
  return fromBase64Url(match[1]);
}

function createSecret() {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  history.replaceState(null, '', `#k=${toBase64Url(secret)}`);
  return secret;
}

async function deriveFromSecret(secret) {
  const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const derive = (info) => crypto.subtle.deriveBits({
    name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new TextEncoder().encode(`shall-we-talk ${info}`),
  }, material, 256);
  return {
    roomId: toBase64Url(new Uint8Array(await derive('room id'))),
    voiceKey: await derive('voice key'),
    boardKey: await crypto.subtle.importKey('raw', await derive('board key'), 'AES-GCM', false, ['encrypt', 'decrypt']),
  };
}

// Board messages are sealed here because LiveKit does not say whether data it delivers
// was really encrypted. Opening fails for anything not made by someone with the link.
async function seal(key, topic, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(topic) },
    key, new TextEncoder().encode(JSON.stringify(value)));
  const message = new Uint8Array(12 + sealed.byteLength);
  message.set(iv);
  message.set(new Uint8Array(sealed), 12);
  return message;
}

async function unseal(key, topic, message) {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: message.slice(0, 12), additionalData: new TextEncoder().encode(topic) },
    key, message.slice(12));
  return JSON.parse(new TextDecoder().decode(plain));
}
