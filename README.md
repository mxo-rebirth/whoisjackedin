# Who is jacked in: MxO Server Stats

> [!WARNING]
> This site is independent. It is not run by any server project and does not speak for one. It reads their public status pages, so a number is only as right as the page it comes from.
>
> Its links lead to the servers' own sites, Discords, clients and downloads. It cannot promise that they are safe, and takes no responsibility for any damage they may cause. If you install one, you do so at your own risk.

Live player counts for The Matrix Online community servers: MxO Rejacked, MxO Revived, MxOEmu and openMXO. Live at [whoisjackedin.com](https://whoisjackedin.com).

To play on a Mac, see [mxo-apple-silicon](https://github.com/mxo-rebirth/mxo-apple-silicon).

![The site in dark mode: 18 players online across four servers, the 24-hour and all-time max, and a card per server with its players and max](docs/screenshot.jpg)

Players online now, per server and together.

## Features

- Players online now, per server and in total, with the 24-hour and all-time max
- Player history chart with zoom, outages dotted, each server's max marked, the min, average and max of every step on hover, a switch that shades each line from min to max, and a view with one line for all servers together
- Daily numbers, weekly pattern, busiest hours, uptime and outages
- A server that says it is online after everyone left at once is shown as assumed offline
- Server descriptions
- Dark and light themes, green or blue
- Installable as a PWA, works offline
- `?range=` (`1h`, `24h`, `7d`, `30d`, `all`) opens a time range, `?gaps` lists short status-page blips

![The player history chart over 7 days: one line per server, each with its max marked, and a zoom bar below](docs/chart.jpg)

Seven days of players, each server's max marked.

## Data

Each server's public status page is read once a minute:

| Server | Status page |
|---|---|
| Rejacked | `https://mxo-rejacked.com/api/launcher/v1` |
| MxO Revived | `https://mxorevived.com/api/server-status` |
| MxOEmu | `https://mxoemu.info/api/servers` |
| openMXO | `https://openmxo.com/forum/map/presence` (player count only) |

Discord member counts come from each server's invite link, once an hour. A status page whose own timestamp is more than 5 minutes old gives no live answer. A server counts as down after 15 minutes without a live answer.

The database keeps the minute-by-minute readings for 9 days and the hourly totals for good. Where a server has more than one world, each world's players are saved as well, as its status page said them: a world counts as down at once. With an archive bucket set up, every finished day is also copied there for good, as its readings, hourly totals and visit totals.

## Development

Node 26.

```sh
npm install
npm start        # http://127.0.0.1:5177, readings saved under data/kv
npm test         # run npm run build first for the server tests
npm run lint
npm run dupes    # copied code, none allowed
```

With made-up history:

```sh
npm run seed -- /tmp/mxo-demo
MXO_DATA_DIR=/tmp/mxo-demo MXO_NO_TIMER=1 npm start
```

With the history from the archive:

```sh
npm run restore -- /tmp/mxo-archive
MXO_DATA_DIR=/tmp/mxo-archive MXO_NO_TIMER=1 npm start
```

`PORT` and `HOST` are supported. `npm run visitors` reads `READ_SECRET` and `MXO_SITE` (the live address) from `.env.local`. `npm run restore` and `npm run archive-check` read the `ARCHIVE_*` settings from it.

## Deployment

1. Deploy the folder with a Redis REST database (`KV_REST_API_URL`, `KV_REST_API_TOKEN`) and random `CRON_SECRET`, `READ_SECRET` and `VISIT_SECRET` values
2. Call `https://<your-site>/api/collect` every minute with `Authorization: Bearer <CRON_SECRET>`
3. Read the visit numbers from `https://<your-site>/api/visitors?days=30` with `Authorization: Bearer <READ_SECRET>`

The page's own address comes from the host's production domain, or from `MXO_SITE` if set.

For the archive, add an S3-compatible bucket with `ARCHIVE_ENDPOINT`, `ARCHIVE_BUCKET`, `ARCHIVE_KEY_ID` and `ARCHIVE_SECRET`, and `ARCHIVE_REGION` if the provider needs one other than `auto`. Without them nothing is archived.

Without the database there is no history.

## Privacy

A visit is stored as the time, country, device type, browser and system names, referrer and a daily-changing fingerprint, deleted after 90 days. No IP addresses, no tracking cookies. Daily totals are kept, and `npm run visitors -- 365` shows them. The archive holds only those daily totals, never single visits.

The browser keeps the theme, color, "Min–max" switch, favourite server, range, last numbers and dismissed boxes in its local storage. None of it is sent to the site.

## License

The code is MIT licensed, see [LICENSE](LICENSE). Charts by Apache ECharts (Apache 2.0). The build collects every bundled package's license into `/assets/licenses.txt`.

The Matrix Online is a trademark of Warner Bros. Entertainment Inc. This fan project is not affiliated with or endorsed by Warner Bros. or any of the server teams.
