// Supabase connection, the shared client-side store and a tiny event bus.
//
// Changes go to the `office` edge function; everyone hears about them on private Realtime
// channels. Cursors, clicks and who's online travel browser-to-browser on `office-live`.
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, storageKey: 'officeboard.auth' },
});
const FN = `${SUPABASE_URL}/functions/v1/office`;

async function session() {
  const { data } = await sb.auth.getSession();
  return data.session;
}

async function call(method, path, body, { needsSession = true } = {}) {
  const s = await session();
  if (!s && needsSession) throw Object.assign(new Error('Not signed in'), { status: 401 });
  const headers = { 'Content-Type': 'application/json', apikey: SUPABASE_KEY, Authorization: `Bearer ${s?.access_token || SUPABASE_KEY}` };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  let res;
  try {
    res = await fetch(`${FN}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal });
  } catch {
    throw new Error('The office did not respond — check your connection');
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { status: res.status });
  return data;
}

export const auth = {
  /** Forget this browser's sign-in. */
  async clear() {
    await sb.auth.signOut({ scope: 'local' }).catch(() => {});
  },
};

export const api = {
  config: () => call('GET', '/config', null, { needsSession: false }),
  async login(body) {
    if (!(await session())) {
      const { error } = await sb.auth.signInAnonymously();
      if (error) throw new Error(error.status === 429 ? 'Too many sign-ins from this network — try again in a while.' : 'Could not start a session — please try again.');
    }
    return call('POST', '/login', body);
  },
  me: () => call('GET', '/me'),
  async logout() {
    await call('POST', '/logout').catch(() => {});
    await sb.auth.signOut().catch(() => {});
  },
  upload: (kind, dataUrl, name) => call('POST', '/upload', { kind, dataUrl, name }),
};

// ---------- event bus ----------
const listeners = new Map();
export function on(evt, fn) {
  let set = listeners.get(evt);
  if (!set) listeners.set(evt, (set = new Set()));
  set.add(fn);
  return () => set.delete(fn);
}
export function emit(evt, data) {
  for (const fn of listeners.get(evt) || []) {
    try {
      fn(data);
    } catch (err) {
      console.error(`Listener for ${evt} failed`, err);
    }
  }
}

// ---------- store ----------
const COLS = ['users', 'stickers', 'wall', 'requests', 'podcasts', 'music', 'shows', 'books', 'places', 'tech', 'apps', 'giveaways', 'games', 'mail'];

export const store = {
  me: null,
  ready: false,
  online: new Set(),
  cols: Object.fromEntries(COLS.map((c) => [c, new Map()])),
  user(id) {
    return this.cols.users.get(id);
  },
  list(col) {
    return [...this.cols[col].values()];
  },
};

function upsert({ col, item }) {
  const map = store.cols[col];
  if (!map || !item) return;
  const prev = map.get(item.id);
  map.set(item.id, item);
  if (col === 'users' && item.id === store.me?.id) {
    store.me = item;
    emit('me', item);
  }
  emit(`col:${col}`, { type: prev ? 'update' : 'add', item, prev });
}

function removeItem({ col, id }) {
  const map = store.cols[col];
  if (!map) return;
  const prev = map.get(id);
  map.delete(id);
  emit(`col:${col}`, { type: 'remove', id, prev });
}

// Board updates that arrive while a snapshot is loading are replayed on top of it.
let buffer = null;
const boardEvent = (fn) => (msg) => (buffer ? buffer.push(() => fn(msg.payload)) : fn(msg.payload));

async function loadSnapshot() {
  buffer = [];
  try {
    const data = await call('POST', '/init');
    store.me = data.me;
    for (const c of COLS) store.cols[c] = new Map((data.cols[c] || []).map((i) => [i.id, i]));
    const queued = buffer;
    buffer = null;
    for (const run of queued) run();
    const first = !store.ready;
    store.ready = true;
    if (first) emit('ready');
    emit('me', store.me);
    emit('presence', {});
    for (const c of COLS) emit(`col:${c}`, { type: 'reset' });
  } catch (err) {
    buffer = null;
    if (err.status === 401) emit('unauthorized');
    else setTimeout(loadSnapshot, 3000);
  }
}

let live = null;
let connected = false;
function setConnected(ok) {
  if (ok === connected) return;
  connected = ok;
  emit('connection', ok);
}

function onPresence() {
  const now = new Set(Object.keys(live.presenceState()));
  now.add(store.me.id);
  for (const id of now) if (!store.online.has(id)) {
    store.online.add(id);
    emit('presence', { id, online: true });
  }
  for (const id of [...store.online]) if (!now.has(id)) {
    store.online.delete(id);
    const u = store.user(id);
    if (u) u.lastSeen = Date.now();
    emit('presence', { id, online: false });
    emit('cursor', { id, p: null });
  }
}

export async function connect(user) {
  store.me = user;
  store.online = new Set([user.id]);
  await sb.realtime.setAuth();

  const board = sb.channel('office', { config: { private: true } })
    .on('broadcast', { event: 'col:upsert' }, boardEvent(upsert))
    .on('broadcast', { event: 'col:remove' }, boardEvent(removeItem))
    .on('broadcast', { event: 'toast' }, ({ payload }) => {
      if (payload.except !== store.me?.id) emit('toast', payload);
    });
  const mine = sb.channel(`user:${user.id}`, { config: { private: true } })
    .on('broadcast', { event: 'col:upsert' }, boardEvent(upsert))
    .on('broadcast', { event: 'toast' }, ({ payload }) => emit('toast', payload))
    .on('broadcast', { event: 'mail:arrived' }, ({ payload }) => emit('mail:arrived', payload));
  live = sb.channel('office-live', { config: { private: true, presence: { key: user.id } } })
    .on('broadcast', { event: 'cursor' }, ({ payload }) => emit('cursor', payload))
    .on('broadcast', { event: 'ping' }, ({ payload }) => emit('ping', payload))
    .on('presence', { event: 'sync' }, onPresence);

  const states = new Map();
  const watch = (ch, onUp) => ch.subscribe(async (status) => {
    states.set(ch, status);
    if (status === 'SUBSCRIBED') {
      onUp?.();
      if ([board, mine, live].every((c) => states.get(c) === 'SUBSCRIBED')) setConnected(true);
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
      setConnected(false);
      // Signed out elsewhere (or the session expired for good)?
      try {
        await api.me();
      } catch (err) {
        if (err.status === 401) emit('unauthorized');
      }
    }
  });
  // (Re)load everything each time the board channel (re)connects, so nothing is missed.
  watch(board, loadSnapshot);
  watch(mine);
  watch(live, () => live.track({ at: Date.now() }));
}

/** Perform a board action. Resolves with the reply or rejects with a friendly message. */
export async function act(type, payload = {}) {
  if (!navigator.onLine) throw new Error('You are offline — reconnecting…');
  return call('POST', '/act', { type, payload });
}

export function sendCursor(p) {
  if (connected && store.me) live.send({ type: 'broadcast', event: 'cursor', payload: { id: store.me.id, p } });
}

export function sendPing() {
  if (connected && store.me) live.send({ type: 'broadcast', event: 'ping', payload: { id: store.me.id } });
}
