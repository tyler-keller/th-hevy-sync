# th-hevy-sync

One-way sync of the sessions you log in TrainHeroic into Hevy workouts. Node 20+, no dependencies.

## How each side is accessed

| | TrainHeroic | Hevy |
|---|---|---|
| API | None that is public. This tool calls the same private API the TrainHeroic app uses, as mapped out by [trainheroic-unofficial](https://github.com/alandotcom/trainheroic-unofficial) (MIT). | Official REST API, `https://api.hevyapp.com` |
| Auth | Your TrainHeroic email and password. The tool posts them to `apis.trainheroic.com/auth` and gets back a session token. There is no OAuth. | An API key in the `api-key` header. **Requires Hevy Pro.** Get the key at https://hevy.com/settings?developer |
| Risk | Undocumented, so it can break when TrainHeroic changes their API, and using it is likely against their ToS. Use it only on your own account. | Stable and documented |

## What gets synced

- Only sets marked done in TrainHeroic, which is the `param_N_made` flag. TrainHeroic pre-fills every slot with the prescription, so filled-in values alone do not mean you did the set.
- Weight goes to kg, reps stay reps, and time goes to seconds. m, yd, mi and ft become meters, and RPE snaps to Hevy's RPE values. `%max`, `bpm` and text such as `AMRAP` have no Hevy field, so they go into the exercise notes instead.
- Session notes, session RPE and the program name go into the Hevy description. Each workout is tagged `[th:<id>]` there so it is never duplicated.
- If you log more sets in TrainHeroic later, the next run updates the Hevy workout in place.
- Deleting a session in TrainHeroic does not delete it in Hevy.
- TrainHeroic stores only the date of a session. Each Hevy workout starts at `WORKOUT_START_TIME` in `SYNC_TIMEZONE` and lasts `WORKOUT_DURATION_MIN`.

## Exercise mapping

TrainHeroic exercise names are free text, while Hevy needs a template id. The first time a name appears, the tool:
1. auto-matches it when the similarity score is at least `AUTO_MATCH_THRESHOLD` (default 0.85, which is deliberately strict), or
2. writes it to `data/mapping.json` with its top 3 suggestions, for you to decide.

Any session that has an unresolved exercise is held back (it shows as "blocked") until you resolve it. You can also run with `--allow-partial` to sync the session without those exercises, or with `--create-missing` to create Hevy custom exercises for them. Free Hevy accounts are limited to 7 custom exercises.

A `mapping.json` entry looks like one of these:
```json
{
  "Barbell Back Squat": { "hevy_id": "D04AC939", "hevy_title": "Squat (Barbell)", "source": "auto", "score": 0.91 },
  "DB Curl":            { "hevy_id": "37FCC2BB", "source": "manual" },
  "Warm-up Flow":       { "skip": true },
  "Sled Push":          { "hevy_id": null, "suggestions": [ { "id": "...", "title": "...", "score": 0.6 } ] }
}
```

## Setup (on the server)

```bash
sudo useradd --system --home /opt/th-hevy-sync thsync
sudo git clone <this repo> /tmp/src && sudo cp -r /tmp/src/th-hevy-sync /opt/th-hevy-sync
cd /opt/th-hevy-sync
sudo cp .env.example .env && sudo chmod 600 .env && sudo $EDITOR .env
sudo mkdir -p data && sudo chown -R thsync: /opt/th-hevy-sync

sudo -u thsync node src/cli.js check                       # both logins work, shows weight unit
sudo -u thsync node src/cli.js map --since 2024-01-01      # build mapping.json for your history
sudo -u thsync $EDITOR data/mapping.json                   # resolve the REVIEW entries
sudo -u thsync node src/cli.js sync --since 2024-01-01 --dry-run
sudo -u thsync node src/cli.js sync --since 2024-01-01     # backfill

sudo cp deploy/th-hevy-sync.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now th-hevy-sync.timer
journalctl -u th-hevy-sync -f
```

Once the timer is running, each run reads from `LOOKBACK_DAYS` before the last synced date through today. If you'd rather use cron than systemd: `17 */2 * * * cd /opt/th-hevy-sync && node src/cli.js sync >> data/sync.log 2>&1`.

## Commands

```
check                  verify logins
map   [--since --until] match exercise names and write data/mapping.json
sync  [--since --until] [--dry-run] [--create-missing] [--allow-partial]
```

## Things to verify on the first real run

The tests run against fake servers built from the documented response shapes. The tool has not yet been run against the live APIs.
- **Weight unit.** The unofficial docs say TrainHeroic labels weight with an `lb` code even for metric users. In `auto` mode the tool reads `use_metric` from your profile to decide. Compare one synced workout against the app, and set `TH_WEIGHT_UNIT` explicitly if the numbers are off.
- **Superset grouping and exercise types.** Check one synced workout in Hevy.

## Tests

```bash
npm test
```
