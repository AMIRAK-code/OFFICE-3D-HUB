// One-time move of the original Office Board data (data/db.json + data/uploads/) into Supabase.
//
//   node scripts/import-data.mjs <import-token> [data-folder]
//
// The edge function only accepts this while an import token is enabled in the database
// (see README). Safe to run twice: items and files are written by id, not duplicated.
// Sign-in sessions are not moved: everyone signs in again with the same name + surname
// and gets their account, avatar, stickers and history back.
import fs from 'node:fs';
import path from 'node:path';
import { SUPABASE_URL, SUPABASE_KEY } from '../public/js/config.js';

const [token, dir = 'data'] = process.argv.slice(2);
if (!token) {
  console.error('Usage: node scripts/import-data.mjs <import-token> [data-folder]');
  process.exit(1);
}
const db = JSON.parse(fs.readFileSync(path.join(dir, 'db.json'), 'utf8'));
const COLS = ['users', 'stickers', 'wall', 'requests', 'podcasts', 'music', 'shows', 'books', 'places', 'tech', 'apps', 'giveaways', 'mail'];
const MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

async function post(body) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/office/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
    body: JSON.stringify({ token, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// Files first, so nothing on the board points at a missing image.
const uploads = path.join(dir, 'uploads');
const files = fs.existsSync(uploads) ? fs.readdirSync(uploads).filter((f) => MIME[f.split('.').pop()]) : [];
for (const name of files) {
  const dataUrl = `data:${MIME[name.split('.').pop()]};base64,${fs.readFileSync(path.join(uploads, name)).toString('base64')}`;
  await post({ file: { name, dataUrl } });
  console.log(`  file  ${name}`);
}

const docs = COLS.flatMap((col) => Object.values(db[col] || {}).map((item) => ({ col, item })));
for (let i = 0; i < docs.length; i += 100) await post({ docs: docs.slice(i, i + 100), z: db.meta?.z });
for (const col of COLS) console.log(`  ${col.padEnd(10)} ${Object.keys(db[col] || {}).length}`);
console.log(`Imported ${files.length} files and ${docs.length} items.`);
