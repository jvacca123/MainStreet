# Resy bot

Waits for a restaurant's reservation drop, then books the open table closest to
your ideal time on your own Resy account. Needs Node 22+, no dependencies, and is
independent of the MainStreet app.

## Before you use it

- It uses Resy's unofficial web API, which can change at any time. Resy acts
  against bots, and could deactivate your account. Use it for tables you will
  actually sit at; do not resell them.
- It does not solve captchas or work around blocks. If Resy refuses, it stops.
- With `allowCardOnFile: true`, a booking can incur a deposit or a no-show fee.
  The bot does not read the restaurant's fee policy, so read it yourself first.

## Setup

```bash
cd tools/resy-bot
cp .env.example .env
cp config.example.json config.json
```

Both copies are gitignored. For `.env`, log in at resy.com, open the browser's
developer tools, Network tab, and click any request to `api.resy.com`:

- `RESY_API_KEY`: the text inside the quotes of the `authorization` header.
- `RESY_AUTH_TOKEN`: the `x-resy-auth-token` header. It reportedly lasts about 45
  days. Alternatively set `RESY_EMAIL` and `RESY_PASSWORD`.

## Config

| Field | Meaning |
| --- | --- |
| `venue` | Restaurant's resy.com URL, or its numeric id |
| `date`, `partySize` | The reservation you want |
| `earliest`, `latest`, `ideal` | Acceptable times (24h, restaurant local time) |
| `tableTypes` | Only these types, e.g. `["Dining Room"]`. Empty means any |
| `dropAt`, `dropTimezone` | When tables are released (see the venue's "Need to Know") |
| `allowCardOnFile` | Let it use your default saved card when booking |
| `windowSeconds`, `pollMs` | How long and how often to poll (max 120, min 200) |

## Run

```bash
node cli.mjs check                 # verify login, venue and drop time; books nothing
node cli.mjs run --now --dry-run   # look for a match now; books nothing
node cli.mjs run                   # wait for the drop and BOOK
```

Start `run` a few minutes early on a machine that stays awake with a fast
connection. It books at most one table. If a booking request ends ambiguously
(a timeout, say), it stops and tells you to check your account.

Tests: `node --test`
