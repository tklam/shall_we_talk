import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { AccessToken, TrackSource } from 'livekit-server-sdk';
import { passwordProtect } from './auth.js';

const { PORT = 3000, LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET, PAGE_PASSWORD } = process.env;
if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
  console.error('Missing LiveKit settings. Copy .env.example to .env and fill it in.');
  process.exit(1);
}
if (!PAGE_PASSWORD || PAGE_PASSWORD.length < 12) {
  console.error('Set PAGE_PASSWORD in .env to at least 12 characters.');
  process.exit(1);
}

const local = (path) => fileURLToPath(new URL(path, import.meta.url));

const app = express();
app.set('trust proxy', 'loopback'); // real client address when behind a proxy on this machine
app.use(express.json({ limit: '1kb' }));
passwordProtect(app, PAGE_PASSWORD, LIVEKIT_API_SECRET);
app.use(express.static(local('public')));
app.get('/livekit-client.js', (_req, res) =>
  res.sendFile('livekit-client.umd.js', { root: local('node_modules/livekit-client/dist') }));
app.get('/livekit-e2ee-worker.js', (_req, res) =>
  res.sendFile('livekit-client.e2ee.worker.js', { root: local('node_modules/livekit-client/dist') }));

app.post('/api/token', async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 40) : '';
  if (!name) return res.status(400).json({ error: 'Please enter a name.' });
  // Derived from the invite link's secret, so only people with the link know it.
  const room = req.body.room;
  if (typeof room !== 'string' || !/^[\w-]{43}$/.test(room)) {
    return res.status(400).json({ error: 'Invalid room.' });
  }

  const token = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
    identity: randomUUID(),
    name,
    ttl: '10m', // only needs to be valid while connecting
  });
  token.addGrant({
    roomJoin: true,
    room,
    canSubscribe: true,
    canPublish: true,
    canPublishSources: [TrackSource.MICROPHONE],
    canPublishData: true, // the shared drawing board
  });
  res.json({ url: LIVEKIT_URL, token: await token.toJwt() });
});

app.listen(PORT, (err) => {
  if (err) throw err;
  console.log(`Open http://localhost:${PORT}`);
});
