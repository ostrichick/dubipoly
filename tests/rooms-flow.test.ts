/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import test, { beforeEach, afterEach, mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { GET, POST } from '../app/api/rooms/route.ts';
import { POST as actionPost } from '../app/api/rooms/[roomCode]/actions/route.ts';
import {
  rooms,
  loadRoom,
  persistRoom,
  roomSnapshot,
} from '../lib/server-rooms.ts';
import { board } from '../lib/board.ts';
import { assets, restore, rules, type Game } from '../lib/game.ts';

type Snapshot = ReturnType<typeof roomSnapshot> & {
  token: string;
  playerIndex: number;
  error?: string;
  role?: 'host' | 'guest';
};
let sqlite: DatabaseSync;
let failReads = false,
  failWrites = false;
let beforeSweepDelete: ((code: string) => void) | null = null;
beforeEach(() => {
  let seed = 42719;
  mock.method(crypto, 'getRandomValues', (array: Uint32Array) => {
    for (let i = 0; i < array.length; i++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      array[i] = seed >>> 0;
    }
    return array;
  });
  sqlite = new DatabaseSync(':memory:');
  for (const file of ['0000_create_rooms.sql', '0001_room_presence.sql']) {
    sqlite.exec(
      readFileSync(new URL('../drizzle/' + file, import.meta.url), 'utf8'),
    );
  }
  failReads = false;
  failWrites = false;
  beforeSweepDelete = null;
  rooms.clear();
  // Actual SQLite SQL/constraints, with the small async D1 interface adapter.
  globalThis.__DUBIPOLY_ENV__ = {
    ROOM_CREATE_LIMIT: { async limit() { return { success: true }; } },
    ROOM_REACTION_LIMIT: { async limit() { return { success: true }; } },
    DB: {
      prepare(sql: string) {
        return {
          bind(...args: Array<string | number>) {
            const statement = () => sqlite.prepare(sql);
            return {
              async first() {
                if (failReads) throw Error('Injected read outage');
                return statement().get(...args) ?? null;
              },
              async all() {
                if (failReads) throw Error('Injected read outage');
                return { results: statement().all(...args) };
              },
              async run() {
                if (failWrites) throw Error('Injected write outage');
                if (sql.startsWith('DELETE FROM dubipoly_rooms WHERE room_code') && beforeSweepDelete)
                  beforeSweepDelete(String(args[0]));
                return {
                  meta: { changes: Number(statement().run(...args).changes) },
                };
              },
            };
          },
        };
      },
    } as unknown as import('@cloudflare/workers-types').D1Database,
  };
});
afterEach(() => {
  mock.restoreAll();
  globalThis.__DUBIPOLY_ENV__ = undefined;
  rooms.clear();
  sqlite.close();
});
function request(body: unknown) {
  return new Request('http://test/api/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
async function result(response: Response, status = 200) {
  const body = (await response.json()) as Snapshot;
  assert.equal(response.status, status, JSON.stringify(body));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return body;
}
async function post(body: unknown, status = 200) {
  return result(await POST(request(body)), status);
}
function tokenRequest(url: string, token: string) {
  return new Request(url, { headers: { 'X-Room-Token': token } });
}
async function read(code: string, token: string) {
  rooms.clear(); // Simulate a different/cold Worker; never rely on shared process memory.
  return result(
    await GET(tokenRequest(`http://test/api/rooms?room=${code}`, token)),
  );
}
async function pair() {
  const host = await post({ action: 'create' }, 201);
  assert.match(host.roomCode, /^[A-HJ-NP-Z2-9]{10}$/);
  const guest = await post({ action: 'join', roomCode: host.roomCode });
  assert.notEqual(host.token, guest.token);
  assert.deepEqual(guest.names, ['Traveler 1', 'Traveler 2']);
  const started = await post({
    action: 'start',
    roomCode: host.roomCode,
    token: host.token,
  });
  return { code: host.roomCode, tokens: [host.token, guest.token], started };
}
async function action(code: string, body: unknown, status = 200) {
  return result(
    await actionPost(request(body), {
      params: Promise.resolve({ roomCode: code }),
    }),
    status,
  );
}
async function equalPlayers(code: string, tokens: string[]) {
  const a = await read(code, tokens[0]),
    b = await read(code, tokens[1]);
  assert.equal(a.playerIndex, 0);
  assert.equal(b.playerIndex, 1);
  assert.equal(a.matchId, b.matchId);
  assert.deepEqual(a.game, b.game);
  assert.deepEqual(a.save, b.save);
  assert.equal(a.token, undefined);
  assert.equal(b.token, undefined);
  return a;
}

test('two independent identities: authorization, name changes, rejoin, heartbeat isolation', async () => {
  const { code, tokens, started } = await pair();
  await post({ action: 'join', roomCode: code }, 409);
  await post({ action: 'start', roomCode: code, token: tokens[1] }, 403);
  await post(
    { action: 'rename', roomCode: code, token: 'stranger', name: 'x' },
    403,
  );
  await post(
    { action: 'rename', roomCode: code, token: tokens[1], name: '  ' },
    400,
  );
  await post({
    action: 'rename',
    roomCode: code,
    token: tokens[0],
    name: 'Dubu Korea',
  });
  await post({
    action: 'rename',
    roomCode: code,
    token: tokens[1],
    name: 'Dubi Perú',
  });
  const before = (await loadRoom(code))!.storedAt;
  const snapshot = await equalPlayers(code, tokens);
  assert.equal(
    (await loadRoom(code))!.storedAt,
    before,
    'heartbeat must not write game row',
  );
  assert.deepEqual(
    snapshot.game!.players.map((p) => p.name),
    ['Dubu Korea', 'Dubi Perú'],
  );
  assert.equal(snapshot.game!.revision, started.game!.revision);
  assert.deepEqual(
    restore(JSON.stringify(snapshot.save))!.game,
    snapshot.game,
    'renaming must not leave a revision unsupported by the replay journal',
  );
  assert.equal(
    (await post({ action: 'join', roomCode: code, token: tokens[0] })).token,
    tokens[0],
  );
});

test('new room codes remain distinct and retired two-digit codes are rejected', async () => {
  const first = await post({ action: 'create' }, 201);
  const second = await post({ action: 'create' }, 201);
  assert.notEqual(first.roomCode, second.roomCode);
  await post({ action: 'join', roomCode: '27', name: 'Legacy guest' }, 400);
  await post({ action: 'join', roomCode: 'SHORT' }, 400);
});

test('client-generated join token survives a lost response and cannot claim another seat', async () => {
  const host = await post({ action: 'create' }, 201);
  const proposedToken = crypto.randomUUID();
  const initial = await POST(request({
    action: 'join', roomCode: host.roomCode, name: 'Guest', token: proposedToken,
  }));
  assert.equal(initial.status, 200);
  // Client loses this successful response before saving any returned payload.
  rooms.clear();

  const retried = await post({
    action: 'join', roomCode: host.roomCode, name: 'Guest', token: proposedToken,
  });
  assert.equal(retried.token, proposedToken);
  assert.equal(retried.role, 'guest');
  assert.equal(retried.players, 2);
  assert.equal(retried.names[1], 'Guest');
  assert.equal(JSON.stringify(retried).includes(host.token), false);
  assert.equal((await post({ action: 'join', roomCode: host.roomCode, token: host.token })).role, 'host');

  const stranger = crypto.randomUUID();
  const rejected = await post({ action: 'join', roomCode: host.roomCode, token: stranger }, 409);
  assert.equal(rejected.error, 'ROOM_FULL');
  assert.equal(JSON.stringify(rejected).includes(host.token), false);
  assert.equal(JSON.stringify(rejected).includes(proposedToken), false);
  assert.equal((await post({
    action: 'rename', roomCode: host.roomCode, token: stranger, name: 'Impostor',
  }, 403)).error, 'INVALID_PLAYER');
  assert.equal((await result(await GET(tokenRequest(
    `http://test/api/rooms?room=${host.roomCode}`, stranger,
  )), 403)).error, 'INVALID_PLAYER');
  // A token in the URL is no longer accepted; it must arrive in the header.
  assert.equal((await result(await GET(new Request(
    `http://test/api/rooms?room=${host.roomCode}&token=${host.token}`,
  )), 403)).error, 'INVALID_PLAYER');
  const saved = (await loadRoom(host.roomCode))!;
  assert.deepEqual(saved.players.map((player) => player.token), [host.token, proposedToken]);
});

test('join rejects invalid proposed tokens before occupying a vacant seat', async () => {
  const host = await post({ action: 'create' }, 201);
  for (const token of ['not-a-uuid', '00000000-0000-0000-0000-000000000000', '', 123, {}]) {
    const failed = await post({ action: 'join', roomCode: host.roomCode, token }, 400);
    assert.equal(failed.error, 'INVALID_TOKEN');
  }
  assert.equal((await loadRoom(host.roomCode))!.players.length, 1);
  const guest = await post({ action: 'join', roomCode: host.roomCode, token: crypto.randomUUID() });
  assert.equal(guest.players, 2);
  await post({ action: 'join', roomCode: host.roomCode, token: crypto.randomUUID() }, 409);
  const legacy = await post({ action: 'create' }, 201);
  const legacyGuest = await post({ action: 'join', roomCode: legacy.roomCode, token: null });
  assert.match(legacyGuest.token, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});

test('two different proposed guest tokens cannot win the same seat', async () => {
  const host = await post({ action: 'create' }, 201);
  const candidates = [crypto.randomUUID(), crypto.randomUUID()];
  const responses = await Promise.all(candidates.map((token) => POST(request({
    action: 'join', roomCode: host.roomCode, token,
  }))));
  assert.deepEqual(responses.map((response) => response.status).sort((a, b) => a - b), [200, 409]);
  const stored = (await loadRoom(host.roomCode))!;
  assert.equal(stored.players.length, 2);
  assert.ok(candidates.includes(stored.players[1].token));
  assert.equal(stored.players[0].token, host.token);
});

test('renaming after a played action preserves the save/replay revision', async () => {
  const { code, tokens, started } = await pair();
  const played = await action(code, {
    token: tokens[0], matchId: started.matchId, revision: 0,
    requestId: 'rename-replay', type: 'roll',
  });
  const renamed = await post({ action: 'rename', roomCode: code, token: tokens[0], name: 'Updated traveler' });
  assert.equal(renamed.game!.revision, played.game!.revision);
  assert.deepEqual(restore(JSON.stringify(renamed.save))!.game, renamed.game);
});

test('expired D1 rooms cannot be read, joined, or acted upon', async () => {
  const host = await post({ action: 'create' }, 201);
  await read(host.roomCode, host.token);
  const room = (await loadRoom(host.roomCode))!;
  const oldTime = Date.now() - 6 * 60 * 60 * 1000 - 1000;
  const stale = {
    ...room, createdAt: oldTime,
    players: room.players.map((player) => ({ ...player, lastSeen: oldTime })),
  };
  sqlite.prepare('UPDATE dubipoly_rooms SET payload = ?, updated_at = ? WHERE room_code = ?')
    .run(JSON.stringify({ ...stale, processed: [...stale.processed] }), oldTime, host.roomCode);
  sqlite.prepare('UPDATE dubipoly_presence SET last_seen = ? WHERE room_code = ?')
    .run(oldTime, host.roomCode);
  rooms.clear();
  await result(await GET(tokenRequest(`http://test/api/rooms?room=${host.roomCode}`, host.token)), 404);
  await post({ action: 'join', roomCode: host.roomCode }, 404);
  await action(host.roomCode, { type: 'reaction', token: host.token, emoji: '💪' }, 404);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM dubipoly_rooms WHERE room_code = ?').get(host.roomCode)?.count, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM dubipoly_presence WHERE room_code = ?').get(host.roomCode)?.count, 0);
});

test('recent game updates and heartbeats prevent eviction of rooms older than six hours', async () => {
  const host = await post({ action: 'create' }, 201);
  await read(host.roomCode, host.token);
  const room = (await loadRoom(host.roomCode))!;
  const oldTime = Date.now() - 6 * 60 * 60 * 1000 - 1000;
  const stalePayload = JSON.stringify({
    ...room, createdAt: oldTime,
    players: room.players.map((player) => ({ ...player, lastSeen: oldTime })),
    processed: [...room.processed],
  });
  // A recent game write should keep the room alive even when creation is old.
  sqlite.prepare('UPDATE dubipoly_rooms SET payload = ? WHERE room_code = ?')
    .run(stalePayload, host.roomCode);
  rooms.clear();
  await read(host.roomCode, host.token);

  // With an old game row, the independently persisted heartbeat keeps it alive.
  sqlite.prepare('UPDATE dubipoly_rooms SET payload = ?, updated_at = ? WHERE room_code = ?')
    .run(stalePayload, oldTime, host.roomCode);
  rooms.clear();
  await read(host.roomCode, host.token);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM dubipoly_rooms WHERE room_code = ?').get(host.roomCode)?.count, 1);
});

test('sweep preserves rows with a heartbeat or CAS write racing the DELETE', async () => {
  const heartbeatRoom = await post({ action: 'create' }, 201);
  const updatedRoom = await post({ action: 'create' }, 201);
  const oldTime = Date.now() - 6 * 60 * 60 * 1000 - 1000;
  for (const room of [heartbeatRoom, updatedRoom]) {
    const row = sqlite.prepare('SELECT payload FROM dubipoly_rooms WHERE room_code = ?')
      .get(room.roomCode) as { payload: string };
    const payload = JSON.parse(row.payload);
    payload.createdAt = oldTime;
    payload.players.forEach((player: { lastSeen: number }) => { player.lastSeen = oldTime; });
    sqlite.prepare('UPDATE dubipoly_rooms SET payload = ?, updated_at = ? WHERE room_code = ?')
      .run(JSON.stringify(payload), oldTime, room.roomCode);
  }
  rooms.clear();
  beforeSweepDelete = (code) => {
    if (code === heartbeatRoom.roomCode) {
      sqlite.prepare('INSERT INTO dubipoly_presence (room_code, token, last_seen) VALUES (?, ?, ?)')
        .run(code, heartbeatRoom.token, Date.now());
    } else if (code === updatedRoom.roomCode) {
      sqlite.prepare('UPDATE dubipoly_rooms SET updated_at = ? WHERE room_code = ?')
        .run(Date.now(), code);
    }
  };
  await post({ action: 'create' }, 201);
  beforeSweepDelete = null;
  for (const room of [heartbeatRoom, updatedRoom]) {
    assert.ok(sqlite.prepare('SELECT 1 FROM dubipoly_rooms WHERE room_code = ?').get(room.roomCode));
  }
});

test('missing Worker D1 binding fails closed even with a cached room', async () => {
  const host = await post({ action: 'create' }, 201);
  const actualEnv = globalThis.__DUBIPOLY_ENV__;
  globalThis.__DUBIPOLY_ENV__ = {};
  try {
    await post({ action: 'create' }, 503);
    await result(await GET(tokenRequest(`http://test/api/rooms?room=${host.roomCode}`, host.token)), 503);
    await action(host.roomCode, { type: 'reaction', token: host.token, emoji: '💪' }, 503);
  } finally {
    globalThis.__DUBIPOLY_ENV__ = actualEnv;
  }
});

test('concurrent rolls apply once, duplicate returns latest state, stale/out-of-turn rejected', async () => {
  const { code, tokens, started } = await pair();
  const body = {
    token: tokens[0],
    matchId: started.matchId,
    revision: 0,
    requestId: 'roll-once',
    type: 'roll',
  };
  const [a, b] = await Promise.all([action(code, body), action(code, body)]);
  assert.deepEqual(a.game, b.game);
  assert.equal(a.game!.revision, 1);
  await action(
    code,
    { ...body, token: tokens[1], requestId: 'other-player', revision: 1 },
    409,
  );
  await action(code, { ...body, requestId: 'stale' }, 409);
  await action(code, { ...body, requestId: 'end', revision: 1, type: 'end' });
  const retry = await action(code, body);
  assert.equal(
    retry.game!.revision,
    2,
    'old duplicate must not return revision 1',
  );
  await equalPlayers(code, tokens);
});

test('two independent clients recover stale polls and actions, then reload after rematch', async () => {
  const { code, tokens, started } = await pair();
  const guestCached = await read(code, tokens[1]);
  // Returns a Request; `new Request(fastUrl(...))` below copies its token header.
  const fastUrl = (token: string, match: string, revision: number, stamp = guestCached.stamp) =>
    tokenRequest(`http://test/api/rooms?room=${code}&sync=1&match=${match}&revision=${revision}&stamp=${stamp}`, token);

  const unchanged = await GET(new Request(fastUrl(tokens[1], started.matchId, 0)));
  assert.equal(unchanged.status, 204);
  assert.equal(unchanged.headers.get('cache-control'), 'no-store');

  const rolled = await action(code, {
    token: tokens[0], matchId: started.matchId, revision: 0,
    requestId: 'host-after-guest-poll', type: 'roll',
  });
  const guestUpdate = await result(await GET(new Request(fastUrl(tokens[1], guestCached.matchId, 0))));
  assert.equal(guestUpdate.game!.revision, rolled.game!.revision);
  assert.deepEqual(guestUpdate.game, rolled.game);

  const stale = await action(code, {
    token: tokens[0], matchId: started.matchId, revision: 0,
    requestId: 'new-stale-action', type: 'end',
  }, 409);
  assert.equal(stale.error, 'STALE_STATE');
  const refreshed = await read(code, tokens[0]);
  const ended = await action(code, {
    token: tokens[0], matchId: refreshed.matchId, revision: refreshed.game!.revision,
    requestId: 'end-after-refresh', type: 'end',
  });
  assert.ok(ended.game!.revision > refreshed.game!.revision);
  assert.deepEqual((await read(code, tokens[1])).game, ended.game);

  // A host rematch remains visible even to a client holding a newer revision
  // from the old match, and neither device can replay old-match actions.
  const room = (await loadRoom(code))!;
  room.game!.phase = 'finished';
  assert.equal(await persistRoom(code, room), true);
  const reset = await post({
    action: 'rematch', roomCode: code, token: tokens[0], matchId: started.matchId,
  });
  assert.notEqual(reset.matchId, started.matchId);
  const guestAfterRematch = await result(
    await GET(new Request(fastUrl(tokens[1], started.matchId, ended.game!.revision))),
  );
  assert.equal(guestAfterRematch.matchId, reset.matchId);
  assert.equal(guestAfterRematch.game!.revision, 0);
  assert.equal((await post({ action: 'join', roomCode: code, token: tokens[1] })).role, 'guest');
  const rejected = await action(code, {
    token: tokens[1], matchId: started.matchId, revision: ended.game!.revision,
    requestId: 'old-match-guest', type: 'roll',
  }, 409);
  assert.equal(rejected.error, 'STALE_MATCH');
  assert.deepEqual((await equalPlayers(code, tokens)).game, reset.game);
});

test('rematch cannot reset an unfinished game', async () => {
  const { code, tokens, started } = await pair();
  const refused = await post({
    action: 'rematch', roomCode: code, token: tokens[0], matchId: started.matchId,
  }, 409);
  assert.equal(refused.error, 'GAME_NOT_FINISHED');
  const unchanged = await equalPlayers(code, tokens);
  assert.equal(unchanged.matchId, started.matchId);
  assert.deepEqual(unchanged.game, started.game);
  const rolled = await action(code, {
    token: tokens[0], matchId: started.matchId, revision: 0,
    requestId: 'after-refused-rematch', type: 'roll',
  });
  assert.ok(rolled.game!.revision > 0);
});

test('complete online game and rematch: every action matches both players and replay', async () => {
  const { code, tokens, started } = await pair();
  let snapshot = started,
    checked = 0;
  while (snapshot.game!.phase !== 'finished') {
    const g = snapshot.game!,
      player = g.players[g.current],
      city = board[player.position],
      prop = g.properties[player.position];
    const debtSellSpace =
      g.phase === 'debt' &&
      g.pendingDebt &&
      player.cash < g.pendingDebt.amount
        ? Object.keys(g.properties)
            .map(Number)
            .filter((i) => g.properties[i].owner === g.current)
            .sort((a, b) => board[a].price! - board[b].price!)[0]
        : undefined;
    const type =
      g.pendingEvent?.effect.kind === 'choice'
        ? 'claimEvent'
        : g.pendingPayment?.type === 'rent'
        ? 'payRent'
        : g.pendingPayment?.type === 'event'
          ? 'claimEvent'
          : g.phase === 'debt'
            ? (g.pendingDebt && player.cash >= g.pendingDebt.amount)
              ? 'payDebt'
              : debtSellSpace !== undefined
                ? 'sell'
                : 'bankrupt'
            : g.phase === 'roll'
              ? 'roll'
              : g.phase === 'choice' &&
                  !prop &&
                  city.price != null &&
                  player.cash > 500 + city.price
                ? 'buy'
                : g.phase === 'choice' &&
                    prop &&
                    prop.owner === g.current &&
                    prop.level < 3 &&
                    city.upgrade != null &&
                    player.cash > 500 + city.upgrade
                  ? 'upgrade'
                  : 'end';
    snapshot = await action(code, {
      token: tokens[g.current],
      matchId: snapshot.matchId,
      revision: g.revision,
      requestId: crypto.randomUUID(),
      type,
      space: debtSellSpace,
      choice: g.pendingEvent?.effect.kind === 'choice' ? 0 : undefined,
    });
    const synced = await equalPlayers(code, tokens);
    assert.deepEqual(snapshot.game, synced.game);
    assert.deepEqual(
      restore(JSON.stringify(snapshot.save))!.game,
      snapshot.game,
    );
    assert.ok(++checked <= 800, 'bounded complete game including doubles');
  }
  const g = snapshot.game!;
  if (g.reason === 'rounds') assert.equal(g.round, rules.rounds);
  else assert.equal(g.reason, 'bankruptcy');
  const totals = [assets(g, 0), assets(g, 1)];
  assert.equal(
    g.winner,
    totals[0] === totals[1] ? 'tie' : totals[0] > totals[1] ? 0 : 1,
  );
  const saved = (await loadRoom(code))!;
  assert.ok(
    JSON.stringify([...saved.processed]).length < 20000,
    'deduplication storage must stay linear',
  );
  const reset = await post({
    action: 'rematch',
    roomCode: code,
    token: tokens[0],
    matchId: snapshot.matchId,
  });
  assert.notEqual(reset.matchId, snapshot.matchId);
  assert.equal(reset.game!.revision, 0);
  assert.deepEqual(
    reset.game!.players.map((p) => [p.cash, p.position]),
    [
      [1500, 0],
      [1500, 0],
    ],
  );
  assert.deepEqual(reset.game!.properties, {});
  assert.equal(reset.game!.winner, null);
  await action(
    code,
    {
      token: tokens[0],
      matchId: snapshot.matchId,
      revision: 0,
      requestId: 'old-match',
      type: 'roll',
    },
    409,
  );
  await post(
    {
      action: 'rematch',
      roomCode: code,
      token: tokens[1],
      matchId: reset.matchId,
    },
    403,
  );
  await equalPlayers(code, tokens);
  let step = await action(code, {
    token: tokens[0],
    matchId: reset.matchId,
    revision: 0,
    requestId: 'new-match',
    type: 'roll',
  });
  while (step.game!.current === 0 && step.game!.phase !== 'finished') {
    step = await action(code, {
      token: tokens[0],
      matchId: reset.matchId,
      revision: step.game!.revision,
      requestId: crypto.randomUUID(),
      type:
        step.game!.pendingEvent?.effect.kind === 'choice'
          ? 'claimEvent'
          : step.game!.phase === 'roll'
            ? 'roll'
            : 'end',
      choice:
        step.game!.pendingEvent?.effect.kind === 'choice' ? 0 : undefined,
    });
  }
  const final = await equalPlayers(code, tokens);
  assert.equal(final.game!.current, 1);
  console.log(
    JSON.stringify({
      scenario: 'complete-online-rounds-rematch',
      checkpoints: checked + 2,
      totals,
      winner: g.winner,
    }),
  );
});

test('storage outage never succeeds using a stale in-memory snapshot', async () => {
  const { code, tokens } = await pair();
  failReads = true;
  await post({ action: 'create' }, 503);
  await result(
    await GET(
      tokenRequest(`http://test/api/rooms?room=${code}`, tokens[0]),
    ),
    503,
  );
  failReads = false;
  failWrites = true;
  await post({ action: 'create' }, 503);
  await post(
    { action: 'rename', roomCode: code, token: tokens[0], name: 'Not saved' },
    503,
  );
  failWrites = false;
  const synced = await equalPlayers(code, tokens);
  assert.equal(synced.names[0], 'Traveler 1');
});

test('bankruptcy result persists and both clients agree (explicit rule-edge fixture)', async () => {
  const { code, tokens, started } = await pair();
  const room = (await loadRoom(code))!;
  // Controlled fixture, not counted as a naturally played full game.
  room.game!.players[0].cash = 0;
  for (const city of board.filter((s) => s.type === 'city'))
    room.game!.properties[city.index] = { owner: 1, level: 3 };
  assert.equal(await persistRoom(code, room), true);
  let snapshot = await equalPlayers(code, tokens);
  for (let n = 0; n < 80 && snapshot.game!.phase !== 'finished'; n++) {
    const g: Game = snapshot.game!;
    snapshot = await action(code, {
      token: tokens[g.current],
      matchId: started.matchId,
      revision: g.revision,
      requestId: crypto.randomUUID(),
      type: g.phase === 'roll' ? 'roll' : 'end',
    });
  }
  assert.equal(snapshot.game!.reason, 'bankruptcy');
  assert.equal(snapshot.game!.winner, 1);
  await equalPlayers(code, tokens);
});

test('room creation is rate limited per client IP when the limiter binding exists', async () => {
  const env = globalThis.__DUBIPOLY_ENV__!;
  const keys: string[] = [];
  let allow = true;
  env.ROOM_CREATE_LIMIT = {
    async limit({ key }) {
      keys.push(key);
      return { success: allow };
    },
  };
  try {
    const createFrom = (ip: string) =>
      new Request('http://test/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
        body: JSON.stringify({ action: 'create' }),
      });
    await result(await POST(createFrom('203.0.113.7')), 201);
    allow = false;
    const limited = await result(await POST(createFrom('203.0.113.7')), 429);
    assert.equal(limited.error, 'RATE_LIMITED');
    assert.deepEqual(keys, ['203.0.113.7', '203.0.113.7']);
  } finally {
    env.ROOM_CREATE_LIMIT = { async limit() { return { success: true }; } };
  }
});

test('fast polls deliver renames and reactions that keep the game revision', async () => {
  const { code, tokens, started } = await pair();
  const cached = await read(code, tokens[1]);
  const fast = (stamp: number) =>
    GET(tokenRequest(
      `http://test/api/rooms?room=${code}&sync=1&match=${started.matchId}&revision=${cached.game!.revision}&stamp=${stamp}`,
      tokens[1],
    ));
  assert.equal((await fast(cached.stamp)).status, 204);

  await post({ action: 'rename', roomCode: code, token: tokens[0], name: 'Renamed host' });
  const renamed = await result(await fast(cached.stamp));
  assert.equal(renamed.game!.revision, cached.game!.revision);
  assert.equal(renamed.names[0], 'Renamed host');
  assert.equal((await fast(renamed.stamp)).status, 204);

  await action(code, { type: 'reaction', token: tokens[0], emoji: '💪' });
  const reacted = await result(await fast(renamed.stamp));
  assert.equal(reacted.reaction?.emoji, '💪');
});

test('quick reactions only relay emoji from the picker allowlist', async () => {
  const host = await post({ action: 'create' }, 201);
  for (const emoji of [undefined, 'hello', '<b>x</b>', '😍😍', '🐾']) {
    const rejected = await action(host.roomCode, { type: 'reaction', token: host.token, emoji }, 400);
    assert.equal(rejected.error, 'INVALID_REACTION');
  }
  const sent = await action(host.roomCode, { type: 'reaction', token: host.token, emoji: '😱' });
  assert.equal(sent.reaction?.emoji, '😱');
});

test('reaction rate limiting blocks requests before D1 and ignores spoofed player tokens', async () => {
  const { code, tokens } = await pair();
  const env = globalThis.__DUBIPOLY_ENV__!;
  const keys: string[] = [];
  let allowed = true;
  env.ROOM_REACTION_LIMIT = {
    async limit({ key }) {
      keys.push(key);
      return { success: allowed };
    },
  };
  const send = (token: string, roomCode = code) =>
    actionPost(new Request('http://test/api/rooms/' + roomCode + '/actions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.7' },
      body: JSON.stringify({ type: 'reaction', token, emoji: '💪' }),
    }), { params: Promise.resolve({ roomCode }) });
  await result(await send(tokens[0]));
  allowed = false;
  failReads = true; // A denied request must not reach D1, even for a new room/token.
  for (const token of [tokens[0], tokens[1], crypto.randomUUID()]) {
    const denied = await result(await send(token), 429);
    assert.equal(denied.error, 'RATE_LIMITED');
  }
  assert.deepEqual(keys, Array(4).fill('203.0.113.7'));
  failReads = false;
  assert.equal((await read(code, tokens[1])).reaction?.emoji, '💪');
});
