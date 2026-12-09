// The office rules, run against an in-memory stand-in for Postgres + Realtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOffice, UserError } from '../supabase/functions/office/logic.js';

function memoryRepo() {
  const data = new Map();
  const sent = [];
  let z = 0;
  const col = (c) => data.get(c) || data.set(c, new Map()).get(c);
  const clone = (x) => (x == null ? null : structuredClone(x));
  return {
    sent,
    get: async (c, id) => clone(col(c).get(id)),
    all: async (c) => [...col(c).values()].map(clone),
    put: async (c, item) => void col(c).set(item.id, clone(item)),
    del: async (c, id) => void col(c).delete(id),
    nextZ: async () => ++z,
    send: async (topic, event, payload) => void sent.push({ topic, event, payload: clone(payload) }),
  };
}

async function setup() {
  const office = createOffice({ admins: 'Amir Akbari' });
  const repo = memoryRepo();
  const login = async (f, l) => (await office.login(repo, f, l)).user;
  const act = async (user, type, payload) => office.act(repo, await repo.get('users', user.id), type, payload);
  return { office, repo, login, act };
}

test('same name + surname is the same person, case-insensitively', async () => {
  const { office, repo } = await setup();
  const a = await office.login(repo, 'Valentina', 'Rossi');
  const b = await office.login(repo, '  valentina ', 'ROSSI');
  assert.equal(a.isNew, true);
  assert.equal(b.isNew, false);
  assert.equal(a.user.id, b.user.id);
  await assert.rejects(office.login(repo, 'Valentina', ''), UserError);
});

test('board changes are broadcast; mail only reaches sender and recipient', async () => {
  const { office, repo, login, act } = await setup();
  const amir = await login('Amir', 'Akbari');
  const faraz = await login('Faraz', 'K');
  repo.sent.length = 0;
  await act(amir, 'profile.update', { mood: '😎' });
  assert.deepEqual(repo.sent.map((m) => [m.topic, m.event, m.payload.col]), [['office', 'col:upsert', 'users']]);
  assert.equal(repo.sent[0].payload.item.key, undefined, 'the login key is never broadcast');

  await office.uploaded(repo, await repo.get('users', amir.id), 'sticker', '/uploads/abc123.png', 'cat');
  const [sticker] = await repo.all('stickers');
  repo.sent.length = 0;
  await act(amir, 'mail.send', { to: faraz.id, stickerId: sticker.id, message: 'hi' });
  assert.deepEqual(repo.sent.map((m) => m.topic).sort(), [`user:${amir.id}`, `user:${faraz.id}`, `user:${faraz.id}`]);
  assert.ok(repo.sent.every((m) => m.topic !== 'office'));
});

test('anonymous requests never reveal their author', async () => {
  const { repo, login, act } = await setup();
  const amir = await login('Amir', 'Akbari');
  const token = 'x'.repeat(24);
  const { id } = await act(amir, 'request.add', { text: 'More plants', anonymous: true, token });
  const msg = repo.sent.find((m) => m.event === 'col:upsert' && m.payload.col === 'requests');
  assert.equal(msg.payload.item.tokenHash, undefined);
  assert.equal(msg.payload.item.authorId, null);
  const bob = await login('Bob', 'B');
  await assert.rejects(act(bob, 'request.remove', { id, token: 'y'.repeat(24) }), /Only the author/);
  await act(bob, 'request.remove', { id, token });
});

test('only owners (or the admin) remove stickers, and the wall follows', async () => {
  const { office, repo, login, act } = await setup();
  const amir = await login('Amir', 'Akbari');
  const bob = await login('Bob', 'B');
  const otherAmir = await login('Amir', 'Rossi');
  await office.uploaded(repo, await repo.get('users', bob.id), 'sticker', '/uploads/s1.png', 'one');
  const [s] = await repo.all('stickers');
  await act(bob, 'wall.add', { stickerId: s.id, u: 0.5, v: 0.5 });
  await assert.rejects(act(otherAmir, 'sticker.remove', { id: s.id }), /Only the person/);
  await act(amir, 'sticker.remove', { id: s.id });
  assert.equal((await repo.all('wall')).length, 0);
});

test('tic-tac-toe: turns, a win, and a rematch', async () => {
  const { repo, login, act } = await setup();
  const a = await login('Ann', 'A');
  const b = await login('Ben', 'B');
  const { id } = await act(a, 'game.create', { kind: 'ttt', invite: b.id });
  assert.ok(repo.sent.some((m) => m.topic === `user:${b.id}` && m.event === 'toast'));
  await act(b, 'game.join', { id });
  await assert.rejects(act(b, 'game.move', { id, move: 0 }), /Not your turn/);
  for (const [who, cell] of [[a, 0], [b, 3], [a, 1], [b, 4], [a, 2]]) await act(who, 'game.move', { id, move: cell });
  let g = await repo.get('games', id);
  assert.equal(g.status, 'done');
  assert.equal(g.state.winner, 0);
  await act(a, 'game.rematch', { id });
  await act(b, 'game.rematch', { id });
  g = await repo.get('games', id);
  assert.equal(g.status, 'playing');
  assert.equal(g.state.turn, 1);
});

test('connect four: drops to the bottom and finds four in a row', async () => {
  const { repo, login, act } = await setup();
  const a = await login('Ann', 'A');
  const b = await login('Ben', 'B');
  const { id } = await act(a, 'game.create', { kind: 'c4' });
  await act(b, 'game.join', { id });
  for (const [who, col] of [[a, 0], [b, 6], [a, 1], [b, 6], [a, 2], [b, 6], [a, 3]]) await act(who, 'game.move', { id, move: col });
  const g = await repo.get('games', id);
  assert.equal(g.state.winner, 0);
  assert.deepEqual(g.state.line.sort((x, y) => x - y), [35, 36, 37, 38]);
});

test('removed games are rejected', async () => {
  const { login, act } = await setup();
  const a = await login('Ann', 'A');
  for (const kind of ['rps', 'darts']) await assert.rejects(act(a, 'game.create', { kind }), /Unknown game/);
  await assert.rejects(act(a, 'jukebox.set', { playing: true }), /Unknown action/);
});

test('a player who walked out forfeits, but only their opponent can say so', async () => {
  const { repo, login, act } = await setup();
  const a = await login('Ann', 'A');
  const b = await login('Ben', 'B');
  const c = await login('Cat', 'C');
  const { id } = await act(a, 'game.create', { kind: 'ttt' });
  await act(b, 'game.join', { id });
  await act(c, 'game.abandon', { id, who: a.id });
  assert.equal((await repo.get('games', id)).status, 'playing', 'a spectator cannot end the game');
  await act(b, 'game.abandon', { id, who: a.id });
  const g = await repo.get('games', id);
  assert.equal(g.status, 'done');
  assert.equal(g.state.winner, 1);
  assert.equal(g.state.forfeit, true);

  const t = await act(c, 'game.create', { kind: 'c4' });
  await act(a, 'game.abandon', { id: t.id, who: c.id });
  assert.equal(await repo.get('games', t.id), null, 'a deserted open table is cleared');
});

test('snapshot: own mail only, stale tables tidied, lastSeen refreshed', async () => {
  const { office, repo, login, act } = await setup();
  const a = await login('Ann', 'A');
  const b = await login('Ben', 'B');
  const c = await login('Cat', 'C');
  await office.uploaded(repo, await repo.get('users', a.id), 'sticker', '/uploads/s2.png', 'two');
  const [s] = await repo.all('stickers');
  await act(a, 'mail.send', { to: b.id, stickerId: s.id });
  const { id } = await act(a, 'game.create', { kind: 'ttt' });
  const g = await repo.get('games', id);
  g.updatedAt -= 2 * 3600e3;
  await repo.put('games', g);
  const snap = await office.snapshot(repo, await repo.get('users', c.id));
  assert.equal(snap.cols.mail.length, 0);
  assert.equal(snap.cols.games.length, 0);
  assert.equal(snap.cols.users.length, 3);
  assert.ok(snap.cols.users.every((u) => u.key === undefined));
  assert.ok((await repo.get('users', c.id)).lastSeen >= c.lastSeen);
});

test('tech finds need a link; app requests track status for author and admins only', async () => {
  const { office, repo, login, act } = await setup();
  const amir = await login('Amir', 'Akbari');
  const sara = await login('Sara', 'Bianchi');
  const luca = await login('Luca', 'Verdi');
  await assert.rejects(act(sara, 'tech.add', { title: 'Cool tool' }), UserError);
  const { id: techId } = await act(sara, 'tech.add', { title: 'Cool tool', url: 'example.com/tool', kind: 'devtools' });
  await act(luca, 'tech.like', { id: techId });
  assert.equal((await repo.get('tech', techId)).likes.length, 1);

  await assert.rejects(act(sara, 'apps.add', { kind: 'issue', title: 'Login breaks' }), UserError, 'issues name the app');
  const { id } = await act(sara, 'apps.add', { kind: 'issue', app: 'Timesheet', title: 'Login breaks' });
  await act(luca, 'apps.like', { id });
  await act(luca, 'apps.comment', { id, text: 'Same here' });
  await assert.rejects(act(luca, 'apps.status', { id, status: 'done' }), UserError);
  await act(amir, 'apps.status', { id, status: 'progress' });
  const it = await repo.get('apps', id);
  assert.equal(it.status, 'progress');
  assert.equal(it.likes.length, 1);
  assert.equal(it.comments.length, 1);
  assert.ok((await office.snapshot(repo, await repo.get('users', luca.id))).cols.apps.length === 1);
});
