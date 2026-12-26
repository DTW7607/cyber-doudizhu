'use strict';
// All reconnects and checkpoint writes happen in a disposable directory.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { service } = require('../tests/helpers/service');
const { validate } = require('../runtime/state-store');
const { Presence } = require('../runtime/presence');

async function verify(source) {
  const bytes = fs.readFileSync(source);
  const original = validate(JSON.parse(bytes));
  const presence = new Presence();
  const started = Date.now();
  const s = await service({ snapshot: original });
  try {
    let released = 0, resumed = 0, vacated = 0;
    const tokens = new Map(original.identities.map(([token, user]) => [user.id, token]));
    for (const saved of original.rooms) {
      const expected = structuredClone(saved.state);
      const missing = [], legacy = (saved.bots || []).map(seat => seat.index);
      vacated += legacy.length;
      for (const p of saved.players) {
        const client = await s.client();
        assert.ok((await client.call('identify', { identityToken: tokens.get(p.identityId) })).ok);
        const identity = await client.wait('identified');
        const result = await client.call('join_room', {
          roomId: saved.id, resumeOnly: true, resumeToken: identity.resumeToken,
        });
        const deadline = presence.deadline(saved, p);
        if (!result.ok) {
          assert.equal(result.code, 'SEAT_EXPIRED');
          assert.ok(deadline != null && deadline <= Date.now());
          missing.push(p.index);
          released++;
          continue;
        }
        assert.ok(deadline == null || deadline > started);
        const joined = await client.wait('room_joined');
        assert.equal(joined.playerIndex, p.index);
        if (saved.phase === 'playing') {
          assert.deepEqual(joined.state.hands[p.index], saved.state.hands[p.index]);
          assert.deepEqual(joined.state.cumulativeScore, saved.state.cumulativeScore);
          assert.deepEqual(joined.state.roundHistory, saved.state.roundHistory);
        }
        resumed++;
      }
      const actual = s.snapshot().rooms.find(r => r.id === saved.id);
      if (saved.opening) {
        const deadline = presence.deadline(saved, saved.opening);
        if (actual) {
          assert.equal(actual.opening.token, saved.opening.token);
          assert.equal(actual.players.length, 0);
          assert.ok(deadline == null || deadline > started);
        } else assert.ok(deadline != null && deadline <= Date.now());
        continue;
      }
      if (missing.length === saved.players.length) {
        assert.equal(actual, undefined);
        continue;
      }
      assert.equal(actual.bots, undefined);
      if (saved.options?.mode === 'practice') assert.ok(actual.isPrivate);
      if (expected && (saved.bots || expected._hasBots || saved.options?.mode === 'practice')) {
        expected._hasBots = false;
        expected._realPlayerCount = 3;
        if (expected._options) {
          delete expected._options.mode;
          delete expected._options.difficulty;
          if (actual.isPrivate) expected._options.isPrivate = true;
        }
      }
      missing.push(...legacy);
      const voting = expected?.continueVoting;
      if (missing.some(index => voting?.votes?.[index] != null)) {
        for (const index of missing) {
          if (index < voting.votes.length) voting.votes[index] = null;
        }
        voting.continueYesVotes = voting.votes.filter(v => v === 'yes').length;
        voting.continueNoVotes = voting.votes.filter(v => v === 'no').length;
        if (expected.board) expected.board.continueVoting = structuredClone(voting);
      }
      // Resuming all three pre-confirmed seats can legitimately start the
      // next deal on an automatic table. No unready seat may trigger it.
      if (saved.autoStart && saved.phase !== 'playing' && actual.phase === 'playing') {
        assert.equal(actual.players.length, 3);
        assert.ok(actual.players.every(p => saved.readyPlayers.includes(p.index)));
        assert.equal(actual.state.phase, 'bidding');
        assert.equal(actual.revision, (saved.revision || 0) + 1);
        assert.deepEqual(actual.state.cumulativeScore, expected?.cumulativeScore || [0,0,0]);
      } else assert.deepEqual(actual.state, expected);
    }
    const users = data => data.identities.map(([, u]) => u).sort((a, b) => a.id.localeCompare(b.id));
    const before = s.snapshot();
    assert.deepEqual(users(before), users(original));
    await s.stop();
    await s.start();
    const after = s.snapshot();
    assert.deepEqual(users(after), users(original));
    assert.deepEqual(after.rooms.map(r => r.state), before.rooms.map(r => r.state));
    assert.ok(fs.readFileSync(source).equals(bytes));
    return { ok: true, version: original.version, identities: original.identities.length,
      rooms: after.rooms.length, closed: original.rooms.length - after.rooms.length,
      released, resumed, vacated, checks: ['original untouched', 'live seats resumed', 'expired seats released',
        'hands, scores, history and turn unchanged', 'restart preserved game state'] };
  } finally {
    await s.close();
  }
}

if (require.main === module) {
  if (!process.argv[2]) throw Error('Usage: node scripts/verify-migration.js /private/state.json');
  verify(process.argv[2]).then(result => console.log(JSON.stringify(result))).catch(error => {
    // Assertion diffs can contain tokens and hands from a private checkpoint.
    console.error(error.code === 'ERR_ASSERTION' ? 'Checkpoint verification failed' : error.message);
    process.exitCode = 1;
  });
}
module.exports = { verify };
