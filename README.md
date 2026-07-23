# PitchIQ — FPL Squad Intelligence

Analyzes every Fantasy Premier League player using the official FPL API and builds
the squad projected to score the most points for any gameweek (or the next 3/6).

## Run

```
node server.js
```

Open http://localhost:4600. No API key, no dependencies — the Node server just
proxies `fantasy.premierleague.com/api/*` (which blocks browser CORS) and caches
responses for 10 minutes.

## What it does

- **Optimal XV** — full 15-man squad under your budget (2 GK / 5 DEF / 5 MID / 3 FWD,
  max 3 per club), best starting XI + formation, captain & vice, bench order.
- **Player Rankings** — every player scored & ranked by projected points over the
  selected horizon, with filters, search, sorting and upcoming-fixture chips.
- **Captaincy** — top 10 captain picks with doubled projected returns.
- **Fixture Ticker** — FDR grid for all 20 clubs, sorted easiest-run first.

## Model

Per-fixture expected points blend:

- attacking returns from xG/xA per-90 (65%) blended with actual goals/assists per-90 (35%)
- clean-sheet probability via Poisson on team xGC/90 (estimated from keeper on-pitch xGC), adjusted by fixture FDR and home/away
- keeper save points and concession penalties
- appearance points weighted by minutes security (last-season minutes load)
- bonus-point rate per-90
- 42% anchor to points-per-game history (absorbs defensive-contribution points, pens, etc.); in-season, recent form pulls the anchor
- players with <700 career-season minutes (new signings, promoted clubs) lean on FPL's own `ep_next` feed
- injury/suspension flags: excluded by default, or weighted by % chance of playing
- doubles and blanks handled naturally (points summed per real fixture)

Squad selection is a constraint-aware greedy seed + ~27k-iteration hill climb
maximizing best-XI points + captain double + a light bench weight.
