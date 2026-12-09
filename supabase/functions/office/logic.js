// Office board rules: every action, its validation and who gets told about it.
// Runtime-neutral (Deno edge function + Node tests): storage and realtime come in through `repo`.
//
// repo = {
//   get(col, id), all(col), put(col, item), del(col, id), nextZ(),
//   send(topic, event, payload)   // realtime broadcast, delivered when the action commits
// }

export class UserError extends Error {}

const PALETTE = ['#ff6b6b', '#ff922b', '#f59f00', '#40c057', '#12b886', '#15aabf', '#228be6', '#4c6ef5', '#7950f2', '#be4bdb', '#e64980', '#fd7e14'];
const NOTE_COLORS = ['#ffe66d', '#ffd6a5', '#caffbf', '#9bf6ff', '#ffc6ff', '#fdffb6'];
const ANON_COLORS = ['#d0bfff', '#b8c0ff', '#c8d6e5'];
const MEMO_COLORS = ['#ffe66d', '#ffd6a5', '#caffbf', '#9bf6ff', '#ffc6ff', '#ffadad', '#e9ecef'];
const MAX_WALL_ITEMS = 600;
const REC_COLS = ['podcasts', 'music', 'shows', 'books', 'places', 'tech', 'apps'];
const TECH_KINDS = ['ai', 'devtools', 'gadget', 'app', 'article', 'other'];
const APP_STATUSES = ['open', 'planned', 'progress', 'done', 'declined'];
const PLACE_KINDS = ['restaurant', 'cafe', 'shop', 'bar', 'other'];
const LOOKS_LIKE_URL = /^(https?:\/\/|www\.|maps\.app\.goo\.gl|goo\.gl\/|(?:[\w-]+\.)?google\.[a-z.]+\/maps)/i;
const MAX_COMMENTS = 300;
export const SNAPSHOT_COLS = ['users', 'stickers', 'wall', 'requests', ...REC_COLS, 'giveaways'];

// ---------- small helpers ----------
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
export async function sha256(s) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)))));
}
export const newId = () => Date.now().toString(36) + hex(crypto.getRandomValues(new Uint8Array(5)));
export const pickColor = async (key) => PALETTE[parseInt((await sha256(key)).slice(0, 8), 16) % PALETTE.length];
export const cleanName = (s) => (typeof s === 'string' ? s.trim().replace(/\s+/g, ' ').slice(0, 40) : '');
export const keyOf = (first, last) => `${first}|${last}`.toLocaleLowerCase('en').normalize('NFKC');
export const isUploadUrl = (u) => typeof u === 'string' && /^\/uploads\/[a-z0-9]+\.(png|jpg|webp|gif)$/.test(u);

function str(v, max, required = false, label = 'This field') {
  const s = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  if (required && !s) throw new UserError(`${label} is required`);
  return s.slice(0, max);
}
function text(v, max, required = false, label = 'Text') {
  const s = typeof v === 'string' ? v.trim().replace(/\n{3,}/g, '\n\n') : '';
  if (required && !s) throw new UserError(`${label} is required`);
  return s.slice(0, max);
}
function link(v) {
  const s = str(v, 500);
  if (!s) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
    return u.toString();
  } catch {
    throw new UserError('That link does not look right');
  }
}
const num = (v, min, max, def) => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def);
const unit = (v, def = 0.5) => num(v, 0, 1, def);
const oneOf = (v, list, def) => (list.includes(v) ? v : def);
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (list) => list[Math.floor(Math.random() * list.length)];
function birthday(b) {
  if (b === null) return null;
  const m = Number(b?.m);
  const d = Number(b?.d);
  const days = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(d) || d < 1 || d > days[m - 1]) throw new UserError('Pick a valid date');
  return { m, d };
}
function toggle(list, v) {
  const i = list.indexOf(v);
  if (i >= 0) list.splice(i, 1);
  else list.push(v);
}

// ---------- games (Tic-Tac-Toe and Connect Four) ----------
export const GAME_KINDS = { ttt: { name: 'Tic-Tac-Toe' }, c4: { name: 'Connect Four' } };
const TTT_LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
const C4_COLS = 7;
const C4_ROWS = 6;

function freshGame(g) {
  g.rematch = [];
  if (g.kind === 'ttt') g.state = { board: Array(9).fill(null), turn: g.first, winner: null, line: null };
  if (g.kind === 'c4') g.state = { board: Array(C4_COLS * C4_ROWS).fill(null), turn: g.first, winner: null, line: null, last: null };
}
function finish(g, winner, line = null) {
  g.state.winner = winner;
  g.state.line = line;
  g.status = 'done';
}
const MOVES = {
  ttt(g, p, cell) {
    const s = g.state;
    if (s.turn !== p) throw new UserError('Not your turn');
    if (!Number.isInteger(cell) || cell < 0 || cell > 8 || s.board[cell] !== null) throw new UserError('Pick an empty square');
    s.board[cell] = p;
    const line = TTT_LINES.find((l) => l.every((i) => s.board[i] === p));
    if (line) finish(g, p, line);
    else if (s.board.every((c) => c !== null)) finish(g, 'draw');
    else s.turn = 1 - p;
  },
  c4(g, p, col) {
    const s = g.state;
    if (s.turn !== p) throw new UserError('Not your turn');
    if (!Number.isInteger(col) || col < 0 || col >= C4_COLS) throw new UserError('Pick a column');
    let row = -1;
    for (let r = C4_ROWS - 1; r >= 0; r--) {
      if (s.board[r * C4_COLS + col] === null) { row = r; break; }
    }
    if (row < 0) throw new UserError('That column is full');
    s.board[row * C4_COLS + col] = p;
    s.last = row * C4_COLS + col;
    const at = (r, c) => (r >= 0 && r < C4_ROWS && c >= 0 && c < C4_COLS ? s.board[r * C4_COLS + c] : undefined);
    for (const [dr, dc] of [[0, 1], [1, 0], [1, 1], [1, -1]]) {
      const cells = [[row, col]];
      for (const dir of [1, -1]) {
        let r = row + dr * dir;
        let c = col + dc * dir;
        while (at(r, c) === p) { cells.push([r, c]); r += dr * dir; c += dc * dir; }
      }
      if (cells.length >= 4) return finish(g, p, cells.map(([r, c]) => r * C4_COLS + c));
    }
    if (s.board.every((c) => c !== null)) finish(g, 'draw');
    else s.turn = 1 - p;
  },
};

/** Marks `userId` as gone from `g`. Returns true when the table should be deleted. */
function leaveGame(g, userId, now) {
  const p = g.players.indexOf(userId);
  if (p < 0) return false;
  if (g.status === 'waiting') return true;
  if (g.status === 'playing') {
    finish(g, 1 - p);
    g.state.forfeit = true;
  }
  if (!g.gone.includes(userId)) g.gone.push(userId);
  g.updatedAt = now;
  return g.gone.length >= g.players.length;
}

// ---------- the office ----------
export function createOffice({ admins = 'Amir Akbari' } = {}) {
  // Admins can remove anyone's stickers and wall notes, matched on the full name.
  const ADMIN_KEYS = new Set(
    String(admins)
      .split(',')
      .map((n) => n.trim().replace(/\s+/g, ' '))
      .filter(Boolean)
      .map((n) => {
        const [first, ...rest] = n.split(' ');
        return keyOf(first, rest.join(' '));
      }),
  );
  const isAdmin = (u) => !!u && ADMIN_KEYS.has(u.key);

  function publicUser(u) {
    const { id, firstName, lastName, avatar, mood, birthday: bd, color, createdAt, lastSeen } = u;
    return { id, firstName, lastName, avatar, mood, birthday: bd, color, createdAt, lastSeen, admin: isAdmin(u) };
  }
  const VIEWS = {
    users: publicUser,
    requests: ({ tokenHash, ...rest }) => rest, // never reveal anything that could identify an anonymous author
  };
  const view = (col, item) => (VIEWS[col] ? VIEWS[col](item) : item);

  // Everything an action does goes through this context.
  function context(repo, me) {
    const c = {
      repo,
      me,
      now: Date.now(),
      async find(col, id) {
        const item = typeof id === 'string' ? await repo.get(col, id) : null;
        if (!item) throw new UserError('That item no longer exists');
        return item;
      },
      async own(col, id, field = 'by') {
        const item = await c.find(col, id);
        if (item[field] !== me.id) throw new UserError('Only the person who added this can change it');
        return item;
      },
      async save(col, item, topic = 'office') {
        await repo.put(col, item);
        await repo.send(topic, 'col:upsert', { col, item: view(col, item) });
      },
      async drop(col, id) {
        await repo.del(col, id);
        await repo.send('office', 'col:remove', { col, id });
      },
      toastTo: (userId, toast) => repo.send(`user:${userId}`, 'toast', toast),
      toastOthers: (toast) => repo.send('office', 'toast', { ...toast, except: me.id }),
      async wallCount() {
        return (await repo.all('wall')).length + (await repo.all('requests')).filter((r) => r.pinned).length;
      },
      async place(item, p) {
        if (p.u != null) item.u = unit(p.u, item.u);
        if (p.v != null) item.v = unit(p.v, item.v);
        if (p.rot != null) item.rot = num(p.rot, -Math.PI, Math.PI, item.rot);
        if (p.scale != null) item.scale = num(p.scale, 0.35, 3, item.scale);
        if (p.front) item.z = await repo.nextZ();
      },
    };
    return c;
  }

  async function canEditRequest(r, me, token) {
    if (r.authorId && r.authorId === me.id) return true;
    return !!(r.tokenHash && typeof token === 'string' && token.length >= 16 && (await sha256(token)) === r.tokenHash);
  }

  async function dropGame(c, g) {
    await c.drop('games', g.id);
  }

  const A = {
    // ---------- profile ----------
    async 'profile.update'(c, p) {
      const { me } = c;
      if ('mood' in p) me.mood = str(p.mood, 16);
      if ('birthday' in p) me.birthday = birthday(p.birthday);
      await c.save('users', me);
    },

    // ---------- sticker library & wall ----------
    async 'sticker.remove'(c, { id }) {
      if (isAdmin(c.me)) await c.find('stickers', id);
      else await c.own('stickers', id);
      await c.drop('stickers', id);
      for (const w of await c.repo.all('wall')) if (w.stickerId === id) await c.drop('wall', w.id);
    },
    async 'wall.add'(c, p) {
      const s = await c.find('stickers', p.stickerId);
      if ((await c.wallCount()) >= MAX_WALL_ITEMS) throw new UserError('The wall is full! Remove a few stickers first.');
      const w = { id: newId(), stickerId: s.id, url: s.url, by: c.me.id, u: unit(p.u), v: unit(p.v), rot: num(p.rot, -Math.PI, Math.PI, 0), scale: num(p.scale, 0.35, 3, 1), z: await c.repo.nextZ(), at: c.now };
      await c.save('wall', w);
      return { id: w.id };
    },
    async 'wall.addNote'(c, p) {
      if ((await c.wallCount()) >= MAX_WALL_ITEMS) throw new UserError('The wall is full! Remove a few items first.');
      const w = {
        id: newId(),
        text: text(p.text, 200, true, 'Your note'),
        color: oneOf(p.color, MEMO_COLORS, MEMO_COLORS[0]),
        by: c.me.id,
        u: unit(p.u, rand(0.15, 0.85)),
        v: unit(p.v, rand(0.2, 0.8)),
        rot: num(p.rot, -Math.PI, Math.PI, rand(-0.1, 0.1)),
        scale: 1,
        z: await c.repo.nextZ(),
        at: c.now,
      };
      await c.save('wall', w);
      return { id: w.id };
    },
    async 'wall.update'(c, p) {
      const w = await c.own('wall', p.id);
      await c.place(w, p);
      await c.save('wall', w);
    },
    async 'wall.remove'(c, { id }) {
      if (isAdmin(c.me)) await c.find('wall', id);
      else await c.own('wall', id);
      await c.drop('wall', id);
    },

    // ---------- requests (public + anonymous) ----------
    async 'request.add'(c, p) {
      const anonymous = !!p.anonymous;
      if (anonymous && (typeof p.token !== 'string' || p.token.length < 16)) throw new UserError('Missing anonymous key');
      if (p.pinned && (await c.wallCount()) >= MAX_WALL_ITEMS) throw new UserError('The wall is full! Post it without pinning.');
      const r = {
        id: newId(),
        text: text(p.text, 280, true, 'Your request'),
        anonymous,
        authorId: anonymous ? null : c.me.id,
        tokenHash: anonymous ? await sha256(p.token) : null,
        pinned: !!p.pinned,
        u: rand(0.08, 0.92),
        v: rand(0.12, 0.85),
        rot: rand(-0.12, 0.12),
        color: pick(anonymous ? ANON_COLORS : NOTE_COLORS),
        z: await c.repo.nextZ(),
        votes: [],
        status: 'open',
        at: c.now,
      };
      await c.save('requests', r);
      await c.toastOthers({ icon: anonymous ? '🕶️' : '📌', text: anonymous ? 'New anonymous request on the board' : `${c.me.firstName} posted a request` });
      return { id: r.id };
    },
    async 'request.update'(c, p) {
      const r = await c.find('requests', p.id);
      if (!(await canEditRequest(r, c.me, p.token))) throw new UserError('Only the author can move or edit this note');
      if ('pinned' in p) r.pinned = !!p.pinned;
      await c.place(r, p);
      await c.save('requests', r);
    },
    async 'request.status'(c, { id, status }) {
      const r = await c.find('requests', id);
      r.status = oneOf(status, ['open', 'done'], r.status);
      await c.save('requests', r);
    },
    async 'request.vote'(c, { id }) {
      const r = await c.find('requests', id);
      toggle(r.votes, c.me.id);
      await c.save('requests', r);
    },
    async 'request.remove'(c, p) {
      const r = await c.find('requests', p.id);
      if (!(await canEditRequest(r, c.me, p.token))) throw new UserError('Only the author can delete this note');
      await c.drop('requests', r.id);
    },

    // ---------- recommendations ----------
    async 'podcasts.add'(c, p) {
      const item = { id: newId(), title: str(p.title, 120, true, 'Title'), host: str(p.host, 80), url: link(p.url), note: text(p.note, 400), by: c.me.id, likes: [], at: c.now };
      await c.save('podcasts', item);
      await c.toastOthers({ icon: '📻', text: `${c.me.firstName} recommends the podcast “${item.title}”` });
      return { id: item.id };
    },
    async 'music.add'(c, p) {
      const item = { id: newId(), title: str(p.title, 120, true, 'Song or album'), artist: str(p.artist, 80), genre: str(p.genre, 40), url: link(p.url), note: text(p.note, 400), by: c.me.id, likes: [], comments: [], at: c.now };
      await c.save('music', item);
      await c.toastOthers({ icon: '🎵', text: `${c.me.firstName} recommends “${item.title}”${item.artist ? ` by ${item.artist}` : ''}` });
      return { id: item.id };
    },
    async 'shows.add'(c, p) {
      const item = {
        id: newId(),
        title: str(p.title, 120, true, 'Title'),
        kind: oneOf(p.kind, ['movie', 'series'], 'movie'),
        platform: str(p.platform, 40),
        rating: Math.round(num(Number(p.rating), 0, 5, 0)),
        url: link(p.url),
        note: text(p.note, 400),
        by: c.me.id,
        likes: [],
        at: c.now,
      };
      await c.save('shows', item);
      await c.toastOthers({ icon: '📺', text: `${c.me.firstName} recommends the ${item.kind} “${item.title}”` });
      return { id: item.id };
    },
    async 'books.add'(c, p) {
      const item = { id: newId(), title: str(p.title, 120, true, 'Title'), author: str(p.author, 80), rating: Math.round(num(Number(p.rating), 0, 5, 0)), url: link(p.url), note: text(p.note, 400), by: c.me.id, likes: [], comments: [], at: c.now };
      await c.save('books', item);
      await c.toastOthers({ icon: '📚', text: `${c.me.firstName} recommends the book “${item.title}”` });
      return { id: item.id };
    },
    async 'places.add'(c, p) {
      const title = str(p.title, 100, true, 'Place name');
      const raw = str(p.map, 500);
      if (!raw) throw new UserError('Add a Google Maps link or the address');
      let url;
      let address = '';
      if (LOOKS_LIKE_URL.test(raw)) url = link(raw);
      else {
        // A plain address: build a Google Maps search link from it.
        address = raw.slice(0, 160);
        url = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${title} ${address}`)}`;
      }
      const item = { id: newId(), title, kind: oneOf(p.kind, PLACE_KINDS, 'other'), address, rating: Math.round(num(Number(p.rating), 0, 5, 0)), url, note: text(p.note, 400), by: c.me.id, likes: [], comments: [], at: c.now };
      await c.save('places', item);
      await c.toastOthers({ icon: '📍', text: `${c.me.firstName} shared a place: “${item.title}”` });
      return { id: item.id };
    },

    // ---------- tech finds & app requests ----------
    async 'tech.add'(c, p) {
      const url = link(p.url);
      if (!url) throw new UserError('Add the link to your find');
      const item = { id: newId(), title: str(p.title, 120, true, 'Title'), kind: oneOf(p.kind, TECH_KINDS, 'other'), url, note: text(p.note, 400), by: c.me.id, likes: [], comments: [], at: c.now };
      await c.save('tech', item);
      await c.toastOthers({ icon: '💡', text: `${c.me.firstName} shared a tech find: “${item.title}”` });
      return { id: item.id };
    },
    async 'apps.add'(c, p) {
      const kind = oneOf(p.kind, ['idea', 'issue'], 'idea');
      const item = {
        id: newId(),
        kind,
        title: str(p.title, 120, true, kind === 'issue' ? 'What is wrong' : 'App idea'),
        app: str(p.app, 60, kind === 'issue', 'App name'),
        note: text(p.note, 1000),
        url: link(p.url),
        status: 'open',
        by: c.me.id,
        likes: [],
        comments: [],
        at: c.now,
      };
      await c.save('apps', item);
      await c.toastOthers({ icon: kind === 'issue' ? '🐞' : '🧩', text: kind === 'issue' ? `${c.me.firstName} reported an issue with ${item.app}` : `${c.me.firstName} requested an app: “${item.title}”` });
      return { id: item.id };
    },
    async 'apps.status'(c, { id, status }) {
      const it = await c.find('apps', id);
      if (!isAdmin(c.me) && it.by !== c.me.id) throw new UserError('Only the author or an admin can change the status');
      const next = oneOf(status, APP_STATUSES, it.status);
      if (next === it.status) return;
      it.status = next;
      await c.save('apps', it);
      if (it.by !== c.me.id) await c.toastTo(it.by, { icon: '🧩', text: `“${it.title}” is now ${next === 'progress' ? 'in progress' : next}` });
    },

    // ---------- Too Good To Go basket ----------
    async 'giveaways.add'(c, p) {
      const photo = p.photo == null || p.photo === '' ? null : p.photo;
      if (photo !== null && !isUploadUrl(photo)) throw new UserError('Invalid photo');
      const item = { id: newId(), title: str(p.title, 80, true, 'Item name'), desc: text(p.desc, 300), pickup: str(p.pickup, 120), photo, by: c.me.id, status: 'available', claimedBy: null, at: c.now };
      await c.save('giveaways', item);
      await c.toastOthers({ icon: '🧺', text: `${c.me.firstName} is giving away “${item.title}”` });
      return { id: item.id };
    },
    async 'giveaways.claim'(c, { id }) {
      const it = await c.find('giveaways', id);
      if (it.by === c.me.id) throw new UserError('That is your own item 🙂');
      if (it.status !== 'available') throw new UserError('Someone was faster — it is already taken!');
      it.status = 'reserved';
      it.claimedBy = c.me.id;
      await c.save('giveaways', it);
      await c.toastTo(it.by, { icon: '🧺', text: `${c.me.firstName} ${c.me.lastName} would like your “${it.title}”` });
    },
    async 'giveaways.release'(c, { id }) {
      const it = await c.find('giveaways', id);
      if (c.me.id !== it.claimedBy && c.me.id !== it.by) throw new UserError('You did not reserve this item');
      if (it.claimedBy && it.claimedBy !== c.me.id) await c.toastTo(it.claimedBy, { icon: '🧺', text: `Your reservation for “${it.title}” was cancelled` });
      it.status = 'available';
      it.claimedBy = null;
      await c.save('giveaways', it);
    },
    async 'giveaways.done'(c, { id }) {
      const it = await c.own('giveaways', id);
      it.status = 'given';
      await c.save('giveaways', it);
    },

    // ---------- sticker mail (only sender and recipient ever see it) ----------
    async 'mail.send'(c, p) {
      const to = await c.find('users', p.to);
      if (to.id === c.me.id) throw new UserError('Send it to a colleague instead 😉');
      const s = await c.find('stickers', p.stickerId);
      const m = { id: newId(), from: c.me.id, to: to.id, stickerId: s.id, url: s.url, message: str(p.message, 140), at: c.now, seen: false };
      await c.repo.put('mail', m);
      await c.repo.send(`user:${to.id}`, 'col:upsert', { col: 'mail', item: m });
      await c.repo.send(`user:${c.me.id}`, 'col:upsert', { col: 'mail', item: m });
      await c.repo.send(`user:${to.id}`, 'mail:arrived', m);
      return { id: m.id };
    },
    async 'mail.seen'(c, { ids }) {
      if (!Array.isArray(ids)) return;
      for (const id of ids.slice(0, 200)) {
        const m = typeof id === 'string' ? await c.repo.get('mail', id) : null;
        if (m && m.to === c.me.id && !m.seen) {
          m.seen = true;
          await c.save('mail', m, `user:${c.me.id}`);
        }
      }
    },

    // ---------- games ----------
    async 'game.create'(c, { kind, invite }) {
      if (!GAME_KINDS[kind]) throw new UserError('Unknown game');
      // One open table per person keeps the lobby tidy.
      for (const old of await c.repo.all('games')) if (old.status === 'waiting' && old.players[0] === c.me.id) await dropGame(c, old);
      const g = { id: newId(), kind, players: [c.me.id], gone: [], status: 'waiting', state: null, first: 0, rematch: [], createdAt: c.now, updatedAt: c.now };
      await c.save('games', g);
      const name = GAME_KINDS[kind].name;
      const action = { label: 'Join', act: 'game.join', payload: { id: g.id } };
      const invited = typeof invite === 'string' && invite !== c.me.id ? await c.repo.get('users', invite) : null;
      if (invited) await c.toastTo(invited.id, { icon: '🕹️', text: `${c.me.firstName} invites you to play ${name}!`, action, sticky: true });
      else await c.toastOthers({ icon: '🕹️', text: `${c.me.firstName} opened a ${name} table`, action });
      return { id: g.id };
    },
    async 'game.join'(c, { id }) {
      const g = typeof id === 'string' ? await c.repo.get('games', id) : null;
      if (!g) throw new UserError('That table is gone');
      if (g.players.includes(c.me.id)) throw new UserError('You are already at this table');
      if (g.status !== 'waiting') throw new UserError('This table is already full');
      g.players.push(c.me.id);
      g.status = 'playing';
      freshGame(g);
      g.updatedAt = c.now;
      await c.save('games', g);
      await c.toastTo(g.players[0], { icon: '🎮', text: `${c.me.firstName} joined your ${GAME_KINDS[g.kind].name} table!` });
      return { id: g.id };
    },
    async 'game.move'(c, { id, move }) {
      const g = typeof id === 'string' ? await c.repo.get('games', id) : null;
      if (!g) throw new UserError('That game is gone');
      if (g.status !== 'playing') throw new UserError('This game is not running');
      const p = g.players.indexOf(c.me.id);
      if (p < 0) throw new UserError('You are not playing in this game');
      MOVES[g.kind](g, p, move);
      g.updatedAt = c.now;
      await c.save('games', g);
    },
    async 'game.rematch'(c, { id }) {
      const g = typeof id === 'string' ? await c.repo.get('games', id) : null;
      if (!g) throw new UserError('That game is gone');
      if (g.status !== 'done') throw new UserError('The game is still running');
      if (!g.players.includes(c.me.id)) throw new UserError('You are not playing in this game');
      if (g.gone.length) throw new UserError('Your opponent has left the table');
      if (!g.rematch.includes(c.me.id)) g.rematch.push(c.me.id);
      if (g.rematch.length === 2) {
        g.first = 1 - g.first;
        g.status = 'playing';
        freshGame(g);
      }
      g.updatedAt = c.now;
      await c.save('games', g);
    },
    async 'game.leave'(c, { id }) {
      const g = typeof id === 'string' ? await c.repo.get('games', id) : null;
      if (!g) return;
      if (leaveGame(g, c.me.id, c.now)) await dropGame(c, g);
      else await c.save('games', g);
    },
    // A browser noticed that `who` has been offline for a while (closed the tab, lost
    // connection): forfeit their running games and clear their open tables.
    async 'game.abandon'(c, { id, who }) {
      const g = typeof id === 'string' ? await c.repo.get('games', id) : null;
      if (!g || typeof who !== 'string' || who === c.me.id || !g.players.includes(who) || g.gone.includes(who)) return;
      if (g.status !== 'waiting' && !g.players.includes(c.me.id)) return; // only the opponent may end a game
      if (leaveGame(g, who, c.now)) await dropGame(c, g);
      else await c.save('games', g);
    },
  };

  // Shared like / comment / remove actions for every kind of recommendation.
  for (const col of REC_COLS) {
    A[`${col}.like`] = async (c, { id }) => {
      const it = await c.find(col, id);
      toggle(it.likes, c.me.id);
      await c.save(col, it);
    };
    A[`${col}.comment`] = async (c, p) => {
      const it = await c.find(col, p.id);
      it.comments ||= [];
      if (it.comments.length >= MAX_COMMENTS) throw new UserError('This thread is full');
      it.comments.push({ id: newId(), by: c.me.id, text: text(p.text, 300, true, 'Your comment'), at: c.now });
      await c.save(col, it);
      if (it.by !== c.me.id) await c.toastTo(it.by, { icon: '💬', text: `${c.me.firstName} commented on “${it.title}”` });
    };
    A[`${col}.uncomment`] = async (c, p) => {
      const it = await c.find(col, p.id);
      const i = (it.comments || []).findIndex((x) => x.id === p.commentId);
      if (i < 0) throw new UserError('That comment is gone');
      if (it.comments[i].by !== c.me.id && it.by !== c.me.id) throw new UserError('You can only delete your own comments');
      it.comments.splice(i, 1);
      await c.save(col, it);
    };
  }
  for (const col of [...REC_COLS, 'giveaways']) {
    A[`${col}.remove`] = async (c, { id }) => {
      await c.own(col, id);
      await c.drop(col, id);
    };
  }

  return {
    isAdmin,
    publicUser,

    /** Runs one action for `me`. Returns the reply sent back to the browser. */
    async act(repo, me, type, payload) {
      const handler = typeof type === 'string' && Object.hasOwn(A, type) ? A[type] : null;
      if (!handler) throw new UserError('Unknown action');
      const result = await handler(context(repo, me), payload && typeof payload === 'object' ? payload : {});
      return { ok: true, ...(result || {}) };
    },

    /** Finds or creates the person with this name + surname. */
    async login(repo, firstName, lastName) {
      const first = cleanName(firstName);
      const last = cleanName(lastName);
      if (!first || !last) throw new UserError('Please enter both your name and your surname');
      const key = keyOf(first, last);
      let user = (await repo.all('users')).find((u) => u.key === key);
      const isNew = !user;
      if (!user) {
        const now = Date.now();
        user = { id: newId(), key, firstName: first, lastName: last, avatar: null, mood: '', birthday: null, color: await pickColor(key), createdAt: now, lastSeen: now };
        await context(repo, user).save('users', user);
      }
      return { user, isNew };
    },

    /** An image was stored at `url`: make it this person's avatar, or add it to the sticker library. */
    async uploaded(repo, me, kind, url, name) {
      const c = context(repo, me);
      if (kind === 'avatar') {
        me.avatar = url;
        await c.save('users', me);
        return { url };
      }
      if (kind === 'sticker') {
        const sticker = { id: newId(), url, name: cleanName(name) || 'sticker', by: me.id, at: c.now };
        await c.save('stickers', sticker);
        return { url, sticker };
      }
      return { url };
    },

    /** Everything a browser needs when it (re)connects. Also tidies up stale game tables. */
    async snapshot(repo, me) {
      const c = context(repo, me);
      me.lastSeen = c.now;
      await repo.put('users', me);
      const cols = {};
      for (const col of SNAPSHOT_COLS) cols[col] = (await repo.all(col)).map((x) => view(col, x));
      cols.games = [];
      for (const g of await repo.all('games')) {
        const idle = c.now - g.updatedAt;
        const stale = (g.status === 'done' && idle > 10 * 60e3) || (g.status === 'waiting' && idle > 60 * 60e3) || idle > 6 * 3600e3;
        if (stale) await dropGame(c, g);
        else cols.games.push(g);
      }
      cols.mail = (await repo.all('mail')).filter((m) => m.to === me.id || m.from === me.id);
      return { me: publicUser(me), cols };
    },
  };
}
