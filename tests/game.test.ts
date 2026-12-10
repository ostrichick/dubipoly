/* oxlint-disable typescript/no-floating-promises */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createGame,
  transition,
  assets,
  rentAt,
  restore,
  rules,
  sellValue,
  playerStartBonus,
  type Action,
} from '../lib/game.ts';
import { events, rollableEventIndexes } from '../lib/events.ts';
const fresh = () => createGame(['Dubu', 'Dubi'], 1);
const roll: Action = { type: 'roll', dice: [1, 1], event: 0 };
function at(position: number, cash = 1500) {
  const g = fresh();
  g.players[0].position = position;
  g.players[0].cash = cash;
  return g;
}
test('roll -> buy -> end; no mutation, stale, out-of-turn or duplicate action', () => {
  const initial = fresh();
  const g = transition(initial, roll);
  assert.equal(initial.players[0].position, 0);
  assert.equal(g.players[0].position, 2);
  assert.equal(g.phase, 'choice');
  assert.equal(transition(g, roll), g);
  assert.equal(transition(g, { type: 'buy' }, 1), g);
  assert.equal(transition(g, { type: 'buy' }, 0, 0), g);
  const b = transition(g, { type: 'buy' });
  assert.equal(b.players[0].cash, 1400);
  assert.deepEqual(b.properties[2], { owner: 0, level: 0 });
  assert.equal(transition(b, { type: 'buy' }), b);
  assert.equal(assets(b, 0), 1500);
  const e = transition(b, { type: 'end' });
  assert.equal(e.current, 1);
  assert.equal(e.round, 1);
  assert.equal(e.phase, 'roll');
  assert.equal(transition(e, { type: 'end' }), e);
});
test('rent transfer scales with level and exact balance is not bankruptcy', () => {
  const g = at(0, 48);
  g.properties[2] = { owner: 1, level: 3 };
  const rent = rentAt(g, 2);
  assert.equal(rent, 48);
  g.players[0].cash = rent;
  const n = transition(g, roll);
  assert.equal(n.players[0].cash, 0);
  assert.equal(n.players[1].cash, 1500 + rent);
  assert.equal(n.phase, 'end');
  assert.equal(n.winner, null);
});
test('insufficient rent transfers remaining cash and terminates', () => {
  const g = at(0, 20);
  g.properties[2] = { owner: 1, level: 3 };
  const n = transition(g, roll);
  assert.equal(n.players[0].cash, 0);
  assert.equal(n.players[1].cash, 1520);
  assert.equal(n.phase, 'finished');
  assert.equal(n.winner, 1);
  assert.equal(n.reason, 'bankruptcy');
  assert.equal(transition(n, { type: 'end' }), n);
});
test('purchase/upgrade blocked without cash; at most one upgrade per landing, max 3', () => {
  let g = transition(at(0, 99), roll);
  assert.equal(transition(g, { type: 'buy' }), g);
  g = at(0, 50);
  g.properties[2] = { owner: 0, level: 2 };
  g = transition(g, roll);
  const n = transition(g, { type: 'upgrade' });
  assert.equal(n.properties[2].level, 3);
  assert.equal(n.players[0].cash, 0);
  assert.equal(assets(n, 0), 250);
  assert.equal(transition(n, { type: 'upgrade' }), n);
  const max = at(0);
  max.properties[2] = { owner: 0, level: 3 };
  const m = transition(max, roll);
  assert.equal(transition(m, { type: 'upgrade' }), m);
  const poor = at(0, 49);
  poor.properties[2] = { owner: 0, level: 0 };
  const p = transition(poor, roll);
  assert.equal(transition(p, { type: 'upgrade' }), p);
});
test('forward landing on start grants bonus exactly once', () => {
  const n = transition(at(38), roll);
  assert.equal(n.players[0].position, 0);
  assert.equal(n.players[0].cash, 1700);
  assert.equal(n.logs.filter((e) => e.kind === 'bonus').length, 1);
});
test('all 21 trilingual events land without chaining', () => {
  assert.equal(events.length, 21);
  events.forEach((e, event) => {
    assert.ok(e.text.ko && e.text.es);
    const n = transition(at(1), { ...roll, event });
    assert.equal(n.lastEvent, event);
    assert.equal(n.logs.filter((e) => e.kind === 'event').length, 1);
    assert.ok(n.players[0].cash >= 0);
  });
  const n = transition(at(1), { ...roll, event: 10 });
  assert.equal(n.players[0].position, 8);
  assert.equal(n.phase, 'end');
  assert.equal(n.logs.filter((e) => e.kind === 'event').length, 1);
});
test('new strategic events: startBonus, singleDie, doubles, freePass, freeUpgrade, warpTourist', () => {
  // 1. startBonus (event 12)
  const g = transition(at(1), { ...roll, event: 12 });
  assert.equal(g.players[0].startBonusBonus, 100);
  const passedStart = transition(
    { ...g, phase: 'roll', current: 0, players: [{ ...g.players[0], position: 38 }, g.players[1]] },
    { type: 'roll', dice: [1, 2], event: 0 },
  );
  assert.equal(passedStart.players[0].cash, g.players[0].cash + 300);

  // 2. singleDie (event 13)
  const singleG = transition(at(1), { ...roll, event: 13 });
  assert.equal(singleG.players[0].nextRollModifier, 'single');
  const rolledSingle = transition(
    { ...singleG, phase: 'roll', current: 0 },
    { type: 'roll', dice: [5, 0], event: 0 },
  );
  assert.equal(rolledSingle.players[0].position, (singleG.players[0].position + 5) % 40);
  assert.equal(rolledSingle.players[0].nextRollModifier, null);

  // 3. guaranteedDoubles (event 14)
  const doublesG = transition(at(1), { ...roll, event: 14 });
  assert.equal(doublesG.players[0].nextRollModifier, 'doubles');
  const rolledDoubles = transition(
    { ...doublesG, phase: 'roll', current: 0 },
    { type: 'roll', dice: [4, 4], event: 0 },
  );
  assert.equal(rolledDoubles.players[0].position, (doublesG.players[0].position + 8) % 40);
  assert.equal(rolledDoubles.players[0].nextRollModifier, null);

  // 4. freePass (event 15)
  const freePassG = transition(at(1), { ...roll, event: 15 });
  assert.equal(freePassG.players[0].freePasses, 1);
  freePassG.properties[5] = { owner: 1, level: 2 };
  const rentTurn = transition(
    { ...freePassG, phase: 'roll', current: 0, players: [{ ...freePassG.players[0], position: 3 }, freePassG.players[1]] },
    { type: 'roll', dice: [1, 1], event: 0 },
  );
  assert.equal(rentTurn.players[0].position, 5);
  assert.equal(rentTurn.players[0].freePasses, 0);
  assert.equal(rentTurn.players[0].cash, freePassG.players[0].cash);
  assert.ok(rentTurn.logs.some((l) => l.kind === 'rent' && l.detail === 'freepass'));

  // 5. freeUpgrade (event 16)
  const upgradeG = at(1);
  upgradeG.properties[1] = { owner: 0, level: 0 };
  const upgraded = transition(upgradeG, { ...roll, event: 16 });
  assert.equal(upgraded.properties[1].level, 1);
  assert.ok(upgraded.logs.some((l) => l.kind === 'upgrade' && l.detail === 'free-upgrade'));
  const noPropG = transition(at(1), { ...roll, event: 16 });
  assert.equal(noPropG.players[0].cash, 1600);

  // 6. warpTourist (event 17)
  const warpG = transition(at(1), { ...roll, event: 17 });
  assert.equal(warpG.players[0].position, 6);
});
test('event travel resolves destination rent, backward move, and forward crossing', () => {
  const g = at(1);
  g.properties[6] = { owner: 1, level: 0 };
  let n = transition(g, { ...roll, event: 9 });
  assert.equal(n.players[0].position, 6);
  assert.equal(n.players[1].cash, 1522);
  n = transition(at(1), { ...roll, event: 11 });
  assert.equal(n.players[0].position, 1);
  assert.equal(n.players[0].cash, 1500);
  assert.equal(n.phase, 'choice');
  n = transition(at(36), { ...roll, event: 9 });
  assert.equal(n.players[0].position, 1);
  assert.equal(n.players[0].cash, 1700);
});
test('negative cash event can bankrupt, exact amount can be paid', () => {
  const n = transition(at(1, 49), { ...roll, event: 3 });
  assert.equal(n.reason, 'bankruptcy');
  assert.equal(n.players[0].cash, 0);
  const exact = transition(at(1, 50), { ...roll, event: 3 });
  assert.equal(exact.phase, 'end');
  assert.equal(exact.players[0].cash, 0);
});
test('40 complete rounds end with tie or correct asset winner', () => {
  let g = fresh();
  for (let turn = 0; turn < rules.rounds * 2; turn++) {
    assert.equal(g.round, Math.floor(turn / 2) + 1);
    g = transition(g, roll);
    g = transition(g, { type: 'end' });
  }
  assert.equal(g.phase, 'finished');
  assert.equal(g.round, rules.rounds);
  assert.equal(g.winner, 'tie');
  const ahead = fresh();
  ahead.current = 1;
  ahead.round = rules.rounds;
  ahead.phase = 'end';
  ahead.properties[1] = { owner: 0, level: 3 };
  const n = transition(ahead, { type: 'end' });
  assert.equal(n.winner, 0);
});
test('save/replay exactly restores actions and rejects malformed, stale or incompatible records', () => {
  const names: [string, string] = ['A', 'B'],
    actions: Action[] = [
      roll,
      { type: 'buy' },
      { type: 'end' },
      roll,
      { type: 'end' },
    ];
  let game = createGame(names, 1);
  actions.forEach((a) => (game = transition(game, a)));
  const raw = JSON.stringify({ version: 1, names, actions });
  assert.deepEqual(restore(raw)?.game, game);
  assert.equal(restore('{'), null);
  assert.equal(restore(JSON.stringify({ version: 99, names, actions })), null);
  assert.equal(
    restore(JSON.stringify({ version: 1, names, actions: [{ type: 'buy' }] })),
    null,
  );
  assert.equal(
    restore(
      JSON.stringify({
        version: 1,
        names,
        actions: [{ type: 'roll', dice: [0, 7], event: 0 }],
      }),
    ),
    null,
  );
  assert.equal(
    restore(JSON.stringify({ version: 1, names, actions: [null] })),
    null,
  );
  assert.equal(
    restore(
      JSON.stringify({
        version: 1,
        names,
        actions: [{ type: 'roll', dice: [1, 1], event: 99 }],
      }),
    ),
    null,
  );
});
test('choice events require a pick and apply the selected option', () => {
  const scenic = events.findIndex((e) => e.id === 'scenicDetour');
  const landed = transition(createGame(['Dubu', 'Dubi'], 2), {
    type: 'roll',
    dice: [1, 2],
    event: scenic,
  });
  assert.equal(landed.phase, 'choice');
  assert.equal(landed.pendingEvent?.effect.kind, 'choice');
  assert.equal(transition(landed, { type: 'claimEvent' }), landed);
  assert.equal(transition(landed, { type: 'claimEvent', choice: 9 }), landed);
  assert.equal(transition(landed, { type: 'end' }), landed);
  const cashPick = transition(landed, { type: 'claimEvent', choice: 1 });
  assert.equal(cashPick.players[0].cash, 1620);
  assert.equal(cashPick.phase, 'end');
  assert.equal(cashPick.pendingEvent, null);
  const movePick = transition(landed, { type: 'claimEvent', choice: 0 });
  assert.equal(movePick.players[0].position, 7);
  assert.equal(movePick.phase, 'choice');
  const save = {
    version: 2,
    names: ['Dubu', 'Dubi'],
    actions: [
      { type: 'roll', dice: [1, 2], event: scenic },
      { type: 'claimEvent', choice: 0 },
    ],
  };
  assert.deepEqual(restore(JSON.stringify(save))?.game, movePick);
});
test('v1 saves keep original rent, upgrade, sell and start-bonus values', () => {
  const g = createGame(['Dubu', 'Dubi'], 1);
  g.properties[2] = { owner: 1, level: 1 };
  assert.equal(rentAt(g, 2), 24); // 100 * 0.12 * 2
  g.properties[2].level = 3;
  assert.equal(rentAt(g, 2), 48); // 100 * 0.12 * 4
  assert.equal(sellValue(2, 3, 1), 125); // (100 + 3 * 50) / 2
  assert.equal(playerStartBonus(g, 0), 200);
  assert.equal(assets(g, 1), 1500 + 100 + 3 * 50);
  assert.equal(rollableEventIndexes(1).length, 18);
  assert.equal(rollableEventIndexes(2).length, 21);
});
