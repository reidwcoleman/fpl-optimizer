# PitchIQ — FPL Squad Intelligence

Builds a full probability distribution over Fantasy Premier League points for every
player and every fixture, then picks the 15 that maximise expected points gameweek
by gameweek. Live data from the official FPL API, no API key, no dependencies.

## Run

```
node server.js
```

Open http://localhost:4600. The Node server proxies `fantasy.premierleague.com/api/*`
(which blocks browser CORS), caches responses for 10 minutes, and exposes one extra
endpoint of its own — see *Data* below.

## What it does

- **Optimal XV** — a 15-man squad under your budget (2 GK / 5 DEF / 5 MID / 3 FWD,
  max 3 per club) with a per-gameweek plan: click any gameweek to see that week's
  XI, formation, captain and bench order. Chip windows (triple captain, bench boost)
  are read straight off the plan.
- **Player Rankings** — every player ranked with expected points, ceiling, floor,
  haul odds, expected minutes, start probability and value. Click a row for the full
  breakdown: where the points come from, fixture-by-fixture expected goals for and
  against, and the points histogram.
- **Captaincy** — top picks for any gameweek in the horizon, with the chance of a
  10+ haul and of a ≤2 blank.
- **Teams & Fixtures** — the model's own attack/defence ratings next to the FDR grid.
- **Lock 🔒 / exclude 🚫** any player and re-optimise around your constraints.
- **Risk profiles** — safe, balanced or aggressive — and a template↔differential tilt.

## Model

Every projection is a **points probability mass function per fixture**, not a mean.
Component distributions are convolved together, so ceilings, floors and haul odds
come from the same object the optimiser maximises.

**1. Season merge.** Multi-season history from `element-summary/{id}/history_past`
is merged with the live bootstrap season and de-duplicated (pre-season the two
overlap, and bootstrap zeroes the defensive-action counters that history keeps, so
they are merged field by field). Each season back is weighted 55% of the one after it.

**2. Rate estimation.** Per-90 rates are shrunk toward position-specific league
priors with strength proportional to how few minutes back them (empirical Bayes), so
a 300-minute cameo no longer out-ranks a 3000-minute starter. Attacking output blends
72% expected (xG/xA) with 28% actual, because expected regresses better. Set-piece
duty (`penalties_order`, corners, direct free kicks) nudges rates for newly appointed
takers.

**3. Team ratings.** Each club's attack and defence rating is built bottom-up from
the projected minutes of the players currently at it — so transfers in and out move
the rating — then blended with FPL's own fixture-difficulty view, weighted by how
much real data the club has. Promoted clubs, with no Premier League record, lean
entirely on FDR. Per fixture, expected goals for and against come from a log-linear
attack + defence + home-advantage model, blended 65/35 with FPL's read on that exact
fixture.

**4. Minutes and role.** A depth chart per club × position. Starting slots (1 GK,
4 DEF, 4 MID, 2 FWD) are allocated by role score — recent minutes, start share, price
rank, FPL's `ep_next` and ownership, the last two being the only role signal that
exists for a promoted club — then blended with the player's own historical start rate.
Out of that comes P(start), P(60+ | start), P(cameo) and E[minutes | start].

**5. Scoring.** Per fixture, three minutes branches (start / cameo / absent) are each
scored and then mixed, so rotation risk lands in the floor instead of being smeared
into the mean. Within a branch:

- goals and assists: Poisson on shrunk rates, scaled by the fixture's attack multiplier
- clean sheets: Poisson on the opponent's expected goals, gated by P(60+)
- goals conceded: exact PMF of −⌊GC/2⌋, not a linear approximation
- keeper saves: exact PMF of ⌊saves/3⌋, with save volume scaling to fixture pressure,
  plus penalty saves
- defensive contribution: P(actions ≥ 10 for defenders, ≥ 12 for midfielders and
  forwards) from an overdispersed count model on multi-season action rates
- bonus: blended from bonus and BPS rates, shaped into a realistic 0–3 distribution
- appearance points, yellow and red cards, penalty misses

**6. Aggregation.** Fixtures convolve within a gameweek — doubles and blanks fall out
naturally — and then across the horizon.

Players with almost no Premier League record are pulled toward FPL's own `ep_next`
in proportion to how thin their record is. In-season, FPL's 30-day form tilts every
projection; pre-season it does nothing.

## Optimiser

The objective re-solves, **for each gameweek separately**:

- the best legal XI across all 12 formations (exact, via prefix sums)
- the captain, valued as `E[captain] + P(captain misses) × E[vice]`
- auto-subs: bench points weighted by the Poisson probability that enough starters
  fail to appear — a real bench value instead of a flat fudge factor. Projected
  no-shows are damped, since most of a starter's missed weeks are known before the
  deadline and you'd have benched him anyway.

Risk profiles act on distribution shape, not standard deviation: upside is
`q85 − mean`, downside is `mean − q15`. Both collapse to ~0 for a player who probably
isn't on the pitch, which is what stops a ceiling-chasing search from drafting backup
goalkeepers. Safe and aggressive also price defensive stacking, which a linear
objective cannot see — two defenders from one club share a single clean sheet.

Search: exact per-position knapsack DP seeds (club limits repaired afterwards) plus
randomised greedy seeds → multi-restart simulated annealing with single swaps, double
swaps and ruin-and-recreate moves → a deterministic full-neighbourhood polish on the
best basins. Roughly 250–300ms for a full search, 80–200ms when it starts from a squad
you already have.

## Your squad stays put

Opening the app twice should not hand you a different team. Two things guarantee it:

- **The search is deterministic.** The "randomness" in the annealer comes from a
  seeded PRNG, seeded from your settings and the gameweek. Identical inputs give a
  byte-identical squad, every load.
- **Your squad is remembered and defended.** The chosen 15 are saved locally and
  handed back to the optimiser as the incumbent. It only replaces them if the best
  alternative beats them by a real margin, so a price change or a fraction of a point
  of search noise never reshuffles the team.

It re-picks when something legitimately changed: the gameweek moved on, you changed a
setting, or one of your 15 is no longer selectable (left the league, flagged, priced
out of your budget). A deliberate setting change lowers the bar for swapping players —
you asked for a different answer — while a passive reload keeps the high bar. When
nothing has moved at all, the saved squad is simply re-planned against today's
projections rather than re-searched, which is why the app opens in a few dozen
milliseconds. "Build a fresh squad" ignores all of that and searches from scratch.

The squad is stable; the *plan* is not. Each gameweek's XI, formation, captain and
bench order are recomputed from current data every time you open the app, so the plan
does move as gameweeks finish.

## Speed

| | |
|---|---|
| Revisit (local cache + saved squad) | ~60ms to a rendered squad |
| First visit | ~350ms plus one network round trip |
| Re-optimise after a settings change | ~250–300ms |

One request (`/api/snapshot`) carries the whole model input, slimmed to the fields the
engine reads: 604KB raw / 76KB gzipped, down from 1.42MB / 151KB across three requests
— and about a third of the client-side JSON parse. The browser keeps a copy in
localStorage and renders from it immediately on a revisit, then revalidates in the
background and quietly refreshes the numbers if the data stamp moved.

## Layout

- `server.js` — static server, FPL proxy, bulk-history endpoint
- `public/engine.js` — projection model and PMF machinery
- `public/optimizer.js` — objective and squad search
- `public/app.js` — data loading, state, rendering

## Data

`/api/snapshot` is what the app loads: events, teams, slimmed players, fixtures and
multi-season history in one gzipped response, cached server-side for 10 minutes and
warmed at startup.

Behind it, `/api/history-bulk` fans out to `element-summary/{id}/` for all ~560 players
(12 at a time, about 2.5s cold) and returns one compact multi-season payload, cached in
memory and on disk under `.cache/` for 12 hours. It is the only source for the
defensive-contribution counts, and for the season-by-season history the rate model
regresses over. The raw `bootstrap-static` and `fixtures` endpoints are still proxied
if you want them.
