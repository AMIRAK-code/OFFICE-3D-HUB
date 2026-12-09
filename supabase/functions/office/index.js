// The office board's backend: one Supabase Edge Function.
//
// Browsers sign in anonymously with Supabase Auth, then link that session to a person
// (name + surname, behind the office passcode). Every change runs here inside one
// Postgres transaction, and the realtime broadcasts it causes are sent when it commits.
import postgres from 'npm:postgres@3.4.7';
import { createOffice, UserError, sha256, newId, isUploadUrl } from './logic.js';

const env = (k, d = '') => (Deno.env.get(k) ?? d).trim();
const SUPABASE_URL = env('SUPABASE_URL');
const ANON_KEY = env('SUPABASE_ANON_KEY');
const SERVICE_KEY = env('SUPABASE_SERVICE_ROLE_KEY');
const PASSCODE = env('OFFICE_PASSCODE');
// Without a passcode the office is closed, unless OFFICE_OPEN=1 says it's meant to be public.
const OPEN = env('OFFICE_OPEN') === '1';
const OFFICE_NAME = env('OFFICE_NAME', 'Office Board') || 'Office Board';
const BUCKET = 'uploads';
const MAX_UPLOAD_BYTES = 2.5 * 1024 * 1024;
const TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

const office = createOffice({ admins: env('OFFICE_ADMINS', 'Amir Akbari') });
const sql = postgres(env('SUPABASE_DB_URL'), { max: 3, prepare: false, idle_timeout: 20 });

// ---------- storage + realtime, inside one transaction ----------
function pgRepo(t) {
  return {
    async get(col, id) {
      const [r] = await t`select data from office.docs where col = ${col} and id = ${id}`;
      return r?.data ?? null;
    },
    async all(col) {
      return (await t`select data from office.docs where col = ${col}`).map((r) => r.data);
    },
    async put(col, item) {
      await t`insert into office.docs (col, id, data) values (${col}, ${item.id}, ${t.json(item)})
              on conflict (col, id) do update set data = excluded.data, updated_at = now()`;
    },
    async del(col, id) {
      await t`delete from office.docs where col = ${col} and id = ${id}`;
    },
    async nextZ() {
      const [r] = await t`select nextval('office.wall_z')::int as z`;
      return r.z;
    },
    async send(topic, event, payload) {
      await t`select realtime.send(${t.json(payload)}::jsonb, ${event}, ${topic}, true)`;
    },
  };
}

// Actions run one at a time (like the original single server), so read-modify-write is safe.
const transaction = (fn) => sql.begin(async (t) => {
  await t`select pg_advisory_xact_lock(424242)`;
  return fn(pgRepo(t), t);
});

// ---------- who is calling ----------
const authCache = new Map(); // access token -> { uid, until }
async function authUid(req) {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token || token.split('.').length !== 3) return null;
  const hit = authCache.get(token);
  if (hit && hit.until > Date.now()) return hit.uid;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: ANON_KEY, Authorization: `Bearer ${token}` } });
  if (!res.ok) return null;
  const uid = (await res.json())?.id;
  if (!uid) return null;
  if (authCache.size > 500) authCache.clear();
  authCache.set(token, { uid, until: Date.now() + 5 * 60e3 });
  return uid;
}

async function memberOf(t, repo, uid) {
  const [m] = await t`select user_id from office.members where auth_uid = ${uid}`;
  return m ? repo.get('users', m.user_id) : null;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const unauthorized = () => new HttpError(401, 'Not signed in');

// ---------- images ----------
function decodeImage(dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw new UserError('Please upload a PNG, JPG, WEBP or GIF image.');
  const bin = atob(m[2]);
  if (bin.length > MAX_UPLOAD_BYTES) throw new UserError('That image is too large (max 2.5 MB).');
  const buf = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  // Check the file signature so a renamed script can't pose as an image.
  const sig = [...buf.subarray(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const ok = {
    'image/png': sig === '89504e47',
    'image/jpeg': sig.startsWith('ffd8ff'),
    'image/gif': sig === '47494638',
    'image/webp': sig === '52494646' && new TextDecoder().decode(buf.subarray(8, 12)) === 'WEBP',
  }[m[1]];
  if (!ok) throw new UserError('That file does not look like a valid image.');
  return { mime: m[1], buf };
}

async function storeImage(name, mime, buf) {
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${name}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY, 'Content-Type': mime, 'cache-control': 'max-age=2592000', 'x-upsert': 'true' },
    body: buf,
  });
  if (!res.ok) throw new Error(`Storage upload failed: ${res.status} ${await res.text()}`);
  return `/uploads/${name}`;
}

// ---------- routes ----------
const ROUTES = {
  'GET /config': () => ({ officeName: OFFICE_NAME, passcodeRequired: !!PASSCODE }),

  async 'POST /login'(req, body) {
    const uid = await authUid(req);
    if (!uid) throw unauthorized();
    if (!PASSCODE && !OPEN) throw new UserError('This office has no passcode set up yet. Ask your office manager.');
    const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
    return transaction(async (repo, t) => {
      if (PASSCODE) {
        const f = await repo.get('fail', ip);
        const fresh = f && Date.now() - f.since < 60e3;
        if (fresh && f.count >= 8) throw new HttpError(429, 'Too many attempts — wait a minute and try again.');
        if ((await sha256(body.passcode ?? '')) !== (await sha256(PASSCODE))) {
          // Recorded outside this transaction, which is about to roll back.
          await sql`insert into office.docs (col, id, data) values ('fail', ${ip}, ${sql.json(fresh ? { id: ip, count: f.count + 1, since: f.since } : { id: ip, count: 1, since: Date.now() })})
                    on conflict (col, id) do update set data = excluded.data`;
          throw new HttpError(401, 'Wrong office passcode');
        }
      }
      const { user, isNew } = await office.login(repo, body.firstName, body.lastName);
      await t`insert into office.members (auth_uid, user_id) values (${uid}, ${user.id})
              on conflict (auth_uid) do update set user_id = excluded.user_id, created_at = now()`;
      return { user: office.publicUser(user), isNew };
    });
  },

  async 'GET /me'(req) {
    const uid = await authUid(req);
    if (!uid) throw unauthorized();
    const user = await transaction((repo, t) => memberOf(t, repo, uid));
    if (!user) throw unauthorized();
    return { user: office.publicUser(user) };
  },

  async 'POST /logout'(req) {
    const uid = await authUid(req);
    if (uid) await sql`delete from office.members where auth_uid = ${uid}`;
    return { ok: true };
  },

  async 'POST /init'(req) {
    const uid = await authUid(req);
    if (!uid) throw unauthorized();
    return transaction(async (repo, t) => {
      const me = await memberOf(t, repo, uid);
      if (!me) throw unauthorized();
      return office.snapshot(repo, me);
    });
  },

  async 'POST /act'(req, body) {
    const uid = await authUid(req);
    if (!uid) throw unauthorized();
    return transaction(async (repo, t) => {
      const me = await memberOf(t, repo, uid);
      if (!me) throw unauthorized();
      return office.act(repo, me, body.type, body.payload);
    });
  },

  async 'POST /upload'(req, body) {
    const uid = await authUid(req);
    if (!uid) throw unauthorized();
    if (!['avatar', 'sticker', 'photo'].includes(body.kind)) throw new UserError('Unknown upload type');
    const { mime, buf } = decodeImage(body.dataUrl);
    const url = await storeImage(`${newId()}.${TYPES[mime]}`, mime, buf);
    return transaction(async (repo, t) => {
      const me = await memberOf(t, repo, uid);
      if (!me) throw unauthorized();
      return office.uploaded(repo, me, body.kind, url, body.name);
    });
  },

  // One-time import of the original Office Board data. Needs the token stored (hashed) in
  // office.docs ('settings', 'import'); delete that row afterwards.
  async 'POST /import'(req, body) {
    const [s] = await sql`select data from office.docs where col = 'settings' and id = 'import'`;
    const ok = s && s.data.until > Date.now() && typeof body.token === 'string' && (await sha256(body.token)) === s.data.tokenHash;
    if (!ok) throw new HttpError(403, 'Import is not enabled');
    if (body.file) {
      const { name, dataUrl } = body.file;
      if (!isUploadUrl(`/uploads/${name}`)) throw new UserError(`Bad file name ${name}`);
      const { mime, buf } = decodeImage(dataUrl);
      return { url: await storeImage(name, mime, buf) };
    }
    return transaction(async (repo, t) => {
      for (const { col, item } of body.docs || []) await repo.put(col, item);
      if (Number.isInteger(body.z)) await t`select setval('office.wall_z', greatest(${body.z}, 1))`;
      return { ok: true, count: (body.docs || []).length };
    });
  },
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const path = new URL(req.url).pathname.replace(/^.*?\/office(?=\/|$)/, '') || '/';
  const route = ROUTES[`${req.method} ${path}`];
  if (!route) return json(404, { error: 'Not found' });
  try {
    let body = {};
    if (req.method === 'POST') {
      body = await req.json().catch(() => ({}));
      if (!body || typeof body !== 'object') body = {};
    }
    return json(200, await route(req, body));
  } catch (err) {
    if (err instanceof HttpError) return json(err.status, { error: err.message });
    if (err instanceof UserError) return json(400, { error: err.message });
    console.error(`${req.method} ${path} failed:`, err);
    return json(500, { error: 'Something went wrong' });
  }
});
