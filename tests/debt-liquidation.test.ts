/* oxlint-disable typescript/no-floating-promises */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGame,
  transition,
  sellValue,
  canSell,
  type Action,
} from '../lib/game.ts';

const roll = (d1: number, d2: number, ev = 0): Action => ({
  type: 'roll',
  dice: [d1, d2],
  event: ev,
});

test('insufficient cash with owned properties enters debt phase instead of bankruptcy', () => {
  const g = createGame(['Dubu', 'Dubi'], 2);
  g.players[0].cash = 20;
  g.players[0].position = 0;

  g.properties[2] = { owner: 1, level: 0 };
  g.properties[5] = { owner: 0, level: 0 };

  const rolled = transition(g, roll(1, 1));

  assert.equal(rolled.players[0].position, 2);
  assert.equal(rolled.phase, 'choice');
  assert.equal(rolled.pendingPayment?.type, 'rent');
  assert.equal(rolled.pendingPayment?.amount, 25);

  const inDebt = transition(rolled, { type: 'payRent' });
  assert.equal(inDebt.phase, 'debt');
  assert.notEqual(inDebt.pendingDebt, null);
  assert.equal(inDebt.pendingDebt?.amount, 25);
  assert.equal(inDebt.pendingDebt?.to, 1);
  assert.equal(inDebt.pendingDebt?.reason, 'rent');
  assert.equal(inDebt.winner, null);
  assert.equal(inDebt.reason, null);

  assert.equal(transition(inDebt, roll(1, 2)), inDebt);
  assert.equal(transition(inDebt, { type: 'end' }), inDebt);
  assert.equal(transition(inDebt, { type: 'payDebt' }), inDebt);

  assert.equal(canSell(inDebt, 5), true);
  const sold = transition(inDebt, { type: 'sell', space: 5 });

  assert.equal(sold.properties[5], undefined);
  assert.equal(sold.players[0].cash, 20 + sellValue(5, 0)); // 20 + 70 = 90
  assert.equal(sold.phase, 'debt');

  const paid = transition(sold, { type: 'payDebt' });

  assert.equal(paid.players[0].cash, 90 - 25); // 65
  assert.equal(paid.players[1].cash, 1500 + 25);
  assert.equal(paid.pendingDebt, null);
  assert.equal(paid.phase, 'roll');
  assert.equal(paid.extraRoll, true);
});

test('third rest failure retains fee debt and resumes original roll and event after liquidation', () => {
  let g = createGame(['Dubu', 'Dubi'], 2);
  g.players[0].position = 20;
  g.players[0].cash = 20;
  g.restTurns![0] = 2;
  g.properties[5] = { owner: 0, level: 0 };

  g = transition(g, roll(1, 2, 7));
  assert.equal(g.phase, 'debt');
  assert.deepEqual(g.pendingDebt, { amount: 50, to: undefined, reason: 'rest', space: undefined, event: 7 });
  assert.equal(g.players[0].position, 20);
  assert.equal(g.restTurns![0], 3);
  assert.equal(transition(g, { type: 'end' }), g);

  g = transition(g, { type: 'sell', space: 5 });
  assert.equal(g.phase, 'debt');
  assert.equal(g.players[0].cash, 90);
  g = transition(g, { type: 'payDebt' });
  assert.equal(g.players[0].cash, 40);
  assert.equal(g.pendingDebt, null);
  assert.equal(g.restTurns![0], null);
  assert.equal(g.players[0].position, 23);
  assert.equal(g.pendingEvent?.event, 7);
  assert.equal(g.phase, 'choice');

  g = transition(g, { type: 'claimEvent' });
  assert.equal(g.phase, 'finished');
  assert.equal(g.reason, 'bankruptcy');
});

test('voluntary bankruptcy in debt phase transfers remaining cash and ends game', () => {
  let g = createGame(['Dubu', 'Dubi'], 2);
  g.players[0].cash = 20;
  g.properties[5] = { owner: 0, level: 0 };
  g.properties[2] = { owner: 1, level: 3 };

  g = transition(g, roll(1, 1));
  assert.equal(g.phase, 'choice');
  assert.equal(g.pendingPayment?.type, 'rent');
  g = transition(g, { type: 'payRent' });
  assert.equal(g.phase, 'debt');

  // Player chooses to surrender / declare bankruptcy
  g = transition(g, { type: 'bankrupt' });
  assert.equal(g.phase, 'finished');
  assert.equal(g.winner, 1);
  assert.equal(g.reason, 'bankruptcy');
  assert.equal(g.players[0].cash, 0);
  assert.equal(g.players[1].cash, 1500 + 20);
});

test('player with zero properties immediately goes bankrupt without debt phase', () => {
  let g = createGame(['Dubu', 'Dubi'], 2);
  g.players[0].cash = 20;
  g.properties[2] = { owner: 1, level: 3 };

  g = transition(g, roll(1, 1));
  assert.equal(g.phase, 'choice');
  assert.equal(g.pendingPayment?.type, 'rent');
  g = transition(g, { type: 'payRent' });
  assert.equal(g.phase, 'finished');
  assert.equal(g.winner, 1);
  assert.equal(g.reason, 'bankruptcy');
  assert.equal(g.players[0].cash, 0);
  assert.equal(g.players[1].cash, 1520);
});

test('player landing on their own tourist destination pays zero fee and does not go bankrupt', () => {
  let g = createGame(['Dubu', 'Dubi'], 2);
  // P1 (Player 1) owns Piura (space 37, tourist destination) and Cusco (space 26, tourist destination)
  g.properties[37] = { owner: 1, level: 0 };
  g.properties[26] = { owner: 1, level: 0 };

  // Set P1 cash to 20 (less than 100 visit fee)
  g.players[1].cash = 20;
  g.players[1].position = 35; // Two steps before Piura (37)
  g.current = 1;
  g.phase = 'roll';

  // Roll 1 + 1 = 2 -> Lands on Piura (37)
  g = transition(g, roll(1, 1), 1);

  // P1 owns Piura: MUST NOT PAY VISIT FEE! Cash must remain 20, phase becomes roll (doubles)
  assert.equal(g.players[1].position, 37);
  assert.equal(g.players[1].cash, 20);
  assert.equal(g.phase, 'roll'); // Doubles grants extra roll
  assert.equal(g.winner, null);
  assert.equal(g.reason, null);
  assert.equal(g.pendingDebt, null);
});
