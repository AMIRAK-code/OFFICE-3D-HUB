// Prepares public/ for static hosting (Vercel): copies the browser libraries in from
// node_modules and, when the environment provides them, writes the Supabase settings.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');
const VENDOR = path.join(PUB, 'vendor');
const mods = path.join(ROOT, 'node_modules');

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

fs.rmSync(VENDOR, { recursive: true, force: true });
copy(path.join(mods, 'three/build/three.module.js'), path.join(VENDOR, 'three/build/three.module.js'));
copy(path.join(mods, 'three/build/three.core.js'), path.join(VENDOR, 'three/build/three.core.js'));
copy(path.join(mods, '@supabase/supabase-js/dist/umd/supabase.js'), path.join(VENDOR, 'supabase.js'));

// Only the three.js add-ons the app actually imports.
const addons = new Set();
(function scan(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) scan(p);
    else if (e.name.endsWith('.js')) for (const m of fs.readFileSync(p, 'utf8').matchAll(/from 'three\/addons\/([^']+)'/g)) addons.add(m[1]);
  }
})(path.join(PUB, 'js'));
for (const a of addons) copy(path.join(mods, 'three/examples/jsm', a), path.join(VENDOR, 'three/addons', a));

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY;
if (url && key) {
  fs.writeFileSync(path.join(PUB, 'js/config.js'), `// Written by scripts/build.mjs. Public values: safe to ship to browsers.\nexport const SUPABASE_URL = ${JSON.stringify(url)};\nexport const SUPABASE_KEY = ${JSON.stringify(key)};\n`);
}
console.log(`Built public/vendor (three.js + ${addons.size} add-on${addons.size === 1 ? '' : 's'}, supabase-js)${url && key ? ' and public/js/config.js' : ''}.`);
