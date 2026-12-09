# 🏢 Office Board

An interactive 3D office for your team. Everyone shows up as a live cursor with their avatar, and the room is the dashboard: click the radio, the TV, the basket and the rest.

## Features

| In the room | What it does |
| --- | --- |
| **Live cursors** | Everyone's pointer appears in real time with their avatar, first name and mood emoji. |
| **🎨 The Wall** (corkboard) | Upload stickers (PNG/JPG/WEBP/GIF) or use the starter emoji pack, then drag them onto the wall. You can move, rotate, resize or remove your own. You can also drop an image file from your desktop straight onto the wall. |
| **📻 Podcast Radio** | Recommend podcasts and like other people's picks. The radio plays notes while it's open. |
| **📺 Movie & Series TV** | Recommend movies and series with a platform and rating. The TV switches on and runs a slideshow of the recommendations. |
| **🧺 Too Good To Go basket** | List things to give away. Colleagues reserve them ("first come, first served"), and you mark them as given. |
| **🎂 Birthday board** | Add your birthday (day and month only). When it's someone's birthday the office celebrates: balloons, a cake with candles you can blow out, confetti, a banner with their avatar, and the birthday song. |
| **📌 Request box** | Post requests publicly or anonymously and pin them to the wall as sticky notes. Others can +1 them and mark them done. Anonymous notes are never linked to a name, not even on the server. |
| **💌 Sticker mail** | Send a sticker with a short message to a colleague. It flies onto their screen. |
| **😀 Mood** | Set a mood emoji. It appears next to your cursor and in the people list. |
| **📍 Top Places** (window) | Share restaurants, cafés and shops with a Google Maps link or an address. Likes and comments. |
| **📚 Book Club** (bookshelf) and **🎵 Music** (radio tab) | More recommendation lists, all with likes and comments. |
| **📝 Text notes, 🗑️ trash can** | Write notes onto the wall; drag your stickers and notes into the trash can to delete them. |
| **🕹️ Game arcade** | Two-player Tic-Tac-Toe and Connect Four. You can open a table or invite someone directly. |

Other details: a working wall clock, a window whose sky follows the real time of day, a neon sign with your office name, and fairy lights. On phones you swipe sideways to look around the room.

## How it's hosted

There's no server to run. The page is static files on **Vercel**, and everything live runs on **Supabase**:

| Piece | Where |
| --- | --- |
| The 3D page (`public/`) | Vercel, built with `npm run build` (copies three.js and supabase-js into `public/vendor/`) |
| Every change (adding, moving, liking, games…) | The `office` Edge Function ([supabase/functions/office](supabase/functions/office)). The rules live in `logic.js`. |
| Board data | Postgres, schema `office` ([migration](supabase/migrations)). It's not reachable through the public API. |
| Avatars, stickers, photos | Storage bucket `uploads`, served at `/uploads/…` through a Vercel rewrite |
| Live updates, cursors, who's online | Private Realtime channels, open only to signed-in members |

### Sign-in

Everyone enters their **name and surname** (case doesn't matter) plus the **office passcode**. Each browser gets an anonymous Supabase session that's linked to that person, so the same name and surname brings back the same account.

### Settings (Supabase → Edge Functions → Secrets)

| Secret | Default | Meaning |
| --- | --- | --- |
| `OFFICE_PASSCODE` | *(none: sign-in is closed)* | Shared passcode required at sign-in |
| `OFFICE_NAME` | `Office Board` | Shown on the login screen, in the top bar and on the neon sign |
| `OFFICE_ADMINS` | `Amir Akbari` | Comma-separated full names allowed to remove anyone's stickers and wall notes |
| `OFFICE_OPEN` | — | Set to `1` to allow sign-in without a passcode |

Also turn on **Authentication → Sign In / Providers → Allow anonymous sign-ins**.

### Deploying

- **Frontend:** import the GitHub repo in Vercel. `vercel.json` sets the build, the output folder and the `/uploads` rewrite. Then add your domain (a CNAME to Vercel).
- **Backend:** deploy `supabase/functions/office` with JWT verification **off** (the function checks the session itself): `supabase functions deploy office --no-verify-jwt`. Apply `supabase/migrations` once.
- `public/js/config.js` holds the project URL and the publishable key. Both are meant to be public.

### Local preview

```bash
npm install
npm run dev        # http://localhost:3000, talking to the real Supabase project
npm test           # the board rules, against an in-memory database
```

### Moving data from the old server

`scripts/import-data.mjs` uploads an old `data/` folder (`db.json` plus `uploads/`). It's safe to run twice. It only works while an import token is enabled in the database:

```sql
insert into office.docs (col, id, data) values ('settings', 'import',
  jsonb_build_object('id', 'import', 'tokenHash', '<sha256 of your token>', 'until', <epoch ms, e.g. now + 1h>));
-- run: node scripts/import-data.mjs <token> data
delete from office.docs where col = 'settings' and id = 'import';
```

### Free-plan limits to keep in mind

- Realtime messages are metered (about 2 million a month on the free plan, counting every delivery). Cursors are sent about 7 times a second, and only while the pointer moves. That's fine for a small office, but a whole team waving cursors all day could get close.
- Free Supabase projects pause after about a week with no activity. Opening the board keeps the project awake.
