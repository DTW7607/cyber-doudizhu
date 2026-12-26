'use strict';

// Only the table service owns these deadlines. Clients can display them, but
// closing a page, pausing JS or missing a notification cannot suspend cleanup.
const finished = room => !!room.state && (room.state.winner != null || room.state.phase === 'over');
const online = (ws, player) => ws.readyState === 1 && !ws.revoked && player.disconnectedAt == null;

function duration(value, fallback) {
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : fallback;
}

class Presence {
  constructor(env = process.env) {
    this.waitingMs = duration(env.GAMENEST_WAITING_GRACE_MS, 60_000);
    this.playingMs = duration(env.GAMENEST_PLAYING_GRACE_MS, 180_000);
    this.voteMs = duration(env.NODE_ENV === 'test' && env.TEST_OFFLINE_VOTE_MS, 120_000);
  }

  grace(room) {
    return room.phase === 'playing' && !finished(room) ? this.playingMs : this.waitingMs;
  }

  deadline(room, player) {
    return player.disconnectedAt == null ? null : player.disconnectedAt + this.grace(room);
  }

  dissolution(room, now = Date.now()) {
    const offlineSeats = [];
    let onlineCount = 0;
    for (const [ws, player] of room.players) {
      if (online(ws, player)) onlineCount++;
      else if (player.disconnectedAt != null && now - player.disconnectedAt >= this.voteMs) {
        offlineSeats.push(player.index);
      }
    }
    return {
      eligible: onlineCount === 2 && offlineSeats.length === 1,
      votes: [...room.votes],
      offlineSeats,
    };
  }

  // A real transport loss may have no close event (e.g. process crash).
  // Persist a first observation once. Never give an old seat a new lease on boot.
  restore(timestamp, now) {
    return Number.isFinite(timestamp) && timestamp >= 0 ? Math.min(timestamp, now) : now;
  }
}

module.exports = { Presence, finished, online };
