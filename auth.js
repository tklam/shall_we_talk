// One shared password for the whole page, remembered in a signed cookie.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const COOKIE = 'talk_session';
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FAILURES = 10, WINDOW_MS = 15 * 60 * 1000;
const loginPage = fileURLToPath(new URL('login.html', import.meta.url));

const hash = (text) => createHash('sha256').update(text).digest();
const same = (a, b) => timingSafeEqual(hash(a), hash(b));

export function passwordProtect(app, password, secret) {
  // The password is part of the key, so changing it logs everyone out.
  const key = createHmac('sha256', secret).update(`session ${password}`).digest();
  const sign = (expires) => createHmac('sha256', key).update(String(expires)).digest('base64url');

  const loggedIn = (req) => {
    const cookie = (req.headers.cookie ?? '').split('; ').find((c) => c.startsWith(`${COOKIE}=`));
    const [expires, signature = ''] = (cookie?.slice(COOKIE.length + 1) ?? '').split('.');
    return same(signature, sign(expires)) && Number(expires) > Date.now();
  };

  const failures = new Map(); // address -> { count, until }

  app.post('/login', (req, res) => {
    const now = Date.now();
    for (const [ip, entry] of failures) if (entry.until < now) failures.delete(ip);
    const entry = failures.get(req.ip) ?? { count: 0, until: now + WINDOW_MS };
    if (entry.count >= MAX_FAILURES) {
      return res.status(429).json({ error: 'Too many wrong passwords. Try again in 15 minutes.' });
    }
    const given = req.body?.password;
    if (typeof given !== 'string' || !same(given, password)) {
      entry.count++;
      failures.set(req.ip, entry);
      return res.status(401).json({ error: 'Wrong password.' });
    }
    failures.delete(req.ip);
    const expires = now + SESSION_MS;
    // "lax" keeps people logged in when they open an invite link from another site.
    res.cookie(COOKIE, `${expires}.${sign(expires)}`, {
      httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: SESSION_MS,
    });
    res.json({ ok: true });
  });

  // Everything registered after this needs the password.
  app.use((req, res, next) => {
    if (loggedIn(req)) return next();
    res.status(401).set('Cache-Control', 'no-store');
    if (req.method === 'GET' && req.path === '/') return res.sendFile(loginPage, { cacheControl: false });
    res.json({ error: 'Please reload the page and enter the password again.' });
  });
}
