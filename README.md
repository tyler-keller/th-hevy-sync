# th-hevy-sync

Move your TrainHeroic workout history into [Hevy](https://www.hevyapp.com/). Requires Node 20+ and has no dependencies.

| | Web page, or `csv` command | `sync` command |
|---|---|---|
| Hevy account | Any account, including free | Hevy Pro (needs an API key) |
| How workouts get into Hevy | You import a file in the Hevy app (**Import Strong CSV**) | Written through Hevy's API, and can stay in sync on a timer |
| Best for | A one-time move, or someone who isn't technical | Ongoing sync on a server |

## Quick start: the web page

```bash
git clone https://github.com/tyler-keller/th-hevy-sync && cd th-hevy-sync
WEB_SECURE_COOKIES=false node src/web.js      # then open http://127.0.0.1:3020
```

The page walks through five steps:

1. **Sign in** with the TrainHeroic email and password (no Hevy login).
2. **Find workouts**: everything ever logged, or a date range.
3. **Match exercises** to Hevy's built-in exercises. Obvious ones are matched automatically. The rest offer the closest
   matches, a search box that also uses Hevy's own tags (such as "rdl" or "rower"), or "leave out".
4. **Review**: rename workouts by pattern (rename "Week 4 Max: Upper B" once to rename all six), and fix dates, since
   TrainHeroic saves the *scheduled* day, not the day you trained.
5. **Download** the file. A sample workout lets you confirm lb vs kg first. Then follow the on-page steps: in the Hevy
   app, **Profile → Settings → Export & Import Data → Import Data → Import Strong CSV**.

**Privacy.** The TrainHeroic password is held only in server memory for the browser session. It is never written to
disk or logs, and it's dropped on sign-out, after two idle hours, or on restart. Nothing is sent to Hevy. Per
TrainHeroic account, only the exercise matches (`mapping.json`) and the name/date edits (`edits.json`) are stored, under
`WEB_DATA_DIR/<hash>/`, so a later visit remembers them.

### Hosting it for someone else

Run it behind a TLS reverse proxy (nginx with certbot works well), and give the person a private link:

```bash
cp .env.example .env && chmod 600 .env      # set WEB_ACCESS_CODE, WEB_TRUST_PROXY=true, WEB_CONTACT_NAME
cp deploy/th-hevy-sync-web.service ~/.config/systemd/user/   # adjust paths inside
systemctl --user daemon-reload && systemctl --user enable --now th-hevy-sync-web
loginctl enable-linger "$USER"              # keep it running after you log out
```

Send `https://your.host/?k=<WEB_ACCESS_CODE>`. Opening it once sets a cookie. Anyone without the link gets a "this page
is private" page. Sign-in is rate limited to 10 attempts per 15 minutes per IP.

| Setting | Default | |
|---|---|---|
| `WEB_PORT` (or `PORT`) / `WEB_HOST` | `3020` / `127.0.0.1` | |
| `WEB_DATA_DIR` | `./data/web` | |
| `WEB_ACCESS_CODE` | none (open) | set this when the page is public |
| `WEB_CONTACT_NAME` | "the person who shared this page" | shown on the private page and the import warning |
| `WEB_TRUST_PROXY` | `false` | `true` behind nginx, so rate limiting uses `X-Real-IP` |
| `WEB_SECURE_COOKIES` | `true` | `false` only for plain-http local use |
| `SYNC_TIMEZONE` | server zone | fallback if the browser doesn't send one |

## How the file is built

Hevy's API needs Hevy Pro, but every Hevy account can import a history exported from the Strong app. `src/strong.js`
writes that format, following [fitbod-to-hevy-converter](https://github.com/sinan92/fitbod-to-hevy-converter), which
targets Hevy's importer:

- Semicolon separated, CRLF line endings, a header row, free text quoted and kept on one line.
- Columns: `Date;Workout Name;Exercise Name;Set Order;Weight;Weight Unit;Reps;RPE;Distance;Distance Unit;Seconds;Notes;Workout Notes;Workout Duration`.
- Weights in kg with `Weight Unit` = `kg`. Distances in meters. Times in seconds.
- **Exercise names are Hevy's exact built-in titles.** Hevy turns any other name into a custom exercise, and free
  accounts are capped at 7, so unmatched exercises are left out. `src/hevy-catalog.json` lists the 451 built-ins
  (title, id, type, search tags). They're read from hevy.com's web bundle, because without Pro there's no API for the
  list. Refresh it with `node scripts/update-hevy-catalog.js`. The script parses text only and never runs Hevy's code.
- Sets are filtered by the Hevy exercise's type, so a time-only exercise gets seconds and not weight.
- **Duration** is TrainHeroic's session length when the data has one (`session_duration` and similar fields), else 60
  minutes. TrainHeroic stores no time of day, so each workout starts at noon, or at the time chosen on the page. Two
  sessions on one day are spaced by their lengths so Hevy doesn't merge them.
- The web page leaves out the workout description and adds no automatic notes. Exercise notes the athlete wrote are kept.

**Not verified yet:** whether Hevy allows more than one import per account, and whether importing overlapping workouts
twice creates duplicates. The fitbod converter's README says "Hevy allows one import per account". Import one complete
file. If you've already logged workouts in Hevy, use the date range to stop the day before you started.

## Command line

Put your TrainHeroic login (and a Hevy API key for `sync`) in `.env`. See `.env.example` for every setting.

```
check                   verify logins and show the detected weight unit
map   [--since --until] match exercise names and write data/mapping.json for review
csv   [--since --until] [--out FILE]                                       any Hevy account
sync  [--since --until] [--dry-run] [--create-missing] [--allow-partial]   Hevy Pro
```

`csv` builds the same file as the web page, using `data/mapping.json`. Without `--since` it reads full history.

### `sync` through the Hevy API (Pro)

- Only sets marked done in TrainHeroic are synced (the `param_N_made` flag). TrainHeroic pre-fills every slot with the
  prescription, so filled-in values alone don't mean a set was done.
- Each workout is tagged `[th:<id>]` in its Hevy description, so it's never duplicated. A session edited later in
  TrainHeroic is updated in place. Deleting a session in TrainHeroic doesn't delete it in Hevy.
- Exercise names that don't match confidently (score below `AUTO_MATCH_THRESHOLD`, default 0.85) go to
  `data/mapping.json` with their top 3 suggestions. Sessions that use them are held back until you set `hevy_id` or
  `"skip": true`, or you run with `--allow-partial` or `--create-missing`.

```bash
node src/cli.js check
node src/cli.js map --since 2024-01-01 && $EDITOR data/mapping.json
node src/cli.js sync --since 2024-01-01 --dry-run
node src/cli.js sync --since 2024-01-01
```

`deploy/th-hevy-sync.{service,timer}` run `sync` every two hours under systemd. With cron instead:
`17 */2 * * * cd /opt/th-hevy-sync && node src/cli.js sync >> data/sync.log 2>&1`.

## How TrainHeroic is accessed

TrainHeroic has no public API. This calls the same private API its app uses, as mapped out by
[trainheroic-unofficial](https://github.com/alandotcom/trainheroic-unofficial) (MIT). It signs in with email and
password and gets a session token. There's no OAuth. Because the API is undocumented, it can break when TrainHeroic
changes it, and using it is likely against their terms. **Use it only with your own account, or with the account owner
signing in themselves.**

Tested so far: sign-in and reading a real account's workouts. Not yet checked against live data: the duration field
name, and the Hevy API `sync` path.

## Tests

```bash
npm test
```

Runs against fake TrainHeroic and Hevy servers, and covers the CSV format, the web flow, the access gate and rate
limiting.

## License

MIT. See [LICENSE](LICENSE).
