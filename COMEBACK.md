# Comeback mechanic design (draft)

**Status:** draft, awaiting user approval. No code changes yet.
**Reviews reflected:** advisor (toll-shield A안, conditional) + reviewer HOLD constraints (a·b·c).

## 1. Problem

Random-play fuzz (196 games): lead changes 79.1%, trailing-at-20 wins 29.6%.
That is luck volatility, not agency. A player behind has no *choice* that changes
their fate — they get dragged to a round-40 asset comparison they will lose.

## 2. Goal and KPIs

Primary KPI is **agency**, not flip rate:

| KPI | Baseline | Target (experiment hypothesis) |
| --- | --- | --- |
| trailing-at-20 win rate | 29.6% | +5~10%p |
| shield exposure→use rate | n/a (new) | measure: turns eligible vs turns used |
| leader-at-20 win rate | ~70% | must not collapse (guardrail) |
| early-bankruptcy rate | 0~8% | must not spike (guardrail) |

Flip rate / win rate alone cannot tell luck apart from choice (reviewer c),
so exposure→use and conditional win rate (used vs not used) are required.

## 3. Mechanism: toll shield (1st choice)

A player who is behind may, **once per game**, reduce one rent payment.

- Eligibility at use time: `round` in 10~35, `assets(leader) - assets(trailer) >= 500`,
  actor is the trailer, shield unused.
- Effect: pending rent reduced by up to 300, floored at 0.
  The creditor receives the reduced amount (zero-sum preserved,
  ownership/monopoly untouched).
- Explicit choice: new `Action { type: 'shieldRent' }`, valid only in `choice`
  phase with a rent `pendingPayment`. Using it consumes the shield and reduces
  the pending amount; a following `payRent`/`end` settles the reduced amount.
  `end()` without shielding auto-pays the full rent (no dodge by inaction).
- Unused shields expire after round 35. One per player per game, no stacking
  with other comeback devices (only one device ships in this draft).

Why this one: the decision ("shield now or save for a bigger hit?") is the
gameplay. Cash/investment alternatives are either automatic (no agency) or
luck-based (indistinguishable from variance).

## 4. Layer split (reviewer b)

Choice-based → lives in `transition()` + `Action` union + `canShield()` guard,
deterministic from state (`assets()` comparison). Server keeps generating
dice/events as today; no RNG-distribution change in
`app/api/rooms/[roomCode]/actions/route.ts` except adding `'shieldRent'` to
the allowed action list. Client prediction (`app/page.tsx`) uses the same
`canShield()` helper, so no determinism conflict.

## 5. Replay compatibility (reviewer a)

No formula changes: `assets()`, `rentAt()`, `playerStartBonus()` untouched.
Shield is **new state + new action**, not a retuned constant:

- `Game.shields: [boolean, boolean]` (used flags), default `[false, false]`.
- Old saves contain no `shieldRent` actions, so `restore()` replay never hits
  the new path and reproduces old results bit-for-bit.
- No `rulesVersion` bump needed (behavioral branch only, same class as the
  existing `choice`-phase options). If a second device ships later, revisit.

SPEC impact on approval: `SPEC.md` §特殊规则 gets one paragraph (shield);
`PLAN.md` P0/P1 unaffected. No migration (no D1 schema change).

## 6. UI

`BoardCenterHub` pay-rent area: shield button visible iff `canShield(g)` —
label in 3 languages ("Shield · −300 max"), disabled otherwise with reason
(round window / gap / already used). Hub already gates every turn button by
phase (`BoardCenterHub.tsx`); same pattern. Mobile bottom bar gets the same
button (one more action, existing layout).

## 7. Verification plan

1. Unit/integration tests (same style as `tests/`): eligibility edges
   (gap 499/500, rounds 9/10/35/36, second use rejected, floor at 0,
   creditor receives reduced amount, `end()` without shield pays full).
2. Fuzz: same seeds baseline vs shield — trailing-at-20 win rate,
   exposure→use rate, leader-at-20 guardrail, bankruptcy guardrail.
3. Two-tab online play: host trails → shields → both tabs sync (existing
   manual flow in PROGRESS.md style).
4. `npm test`, `tsc`, `lint`, `git diff --check` as usual.

## 8. Deferred

- B안 (start-bonus investment voucher), C안 (comeback event table): not in
  this draft. Revisit only if shield moves exposure→use without moving
  trailing win rate.
- `delaySpace` dead constant + "travel delay" copy: separate cleanup, not
  this change.
