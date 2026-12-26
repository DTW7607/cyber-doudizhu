'use strict';

const { online, finished } = require('./presence');

function vacant(room, index) {
  return ![...room.players.values()].some(p => p.index === index);
}

function seats(room, presence) {
  return [0, 1, 2].map(index => {
    const entry = [...room.players].find(([, p]) => p.index === index);
    const player = entry?.[1];
    const connected = !!entry && online(...entry);
    return {
      index, name: player?.name || '空位', vacant: !player, isBot: false,
      isHost: !!entry && entry[0] === room.host,
      ready: !!entry && room.readyPlayers.has(index), connected, online: connected,
      avatar: player?.avatar || '', score: room.state?.cumulativeScore?.[index] || 0,
      disconnectedAt: player?.disconnectedAt ?? null,
      expiresAt: entry ? presence.deadline(room, player) : null,
    };
  });
}

function directoryEntry(room, presence, paused) {
  const playing = room.phase === 'playing';
  const count = room.players.size;
  const ended = playing && finished(room);
  return {
    roomId: room.id, game: 'doudizhu', gameName: 'doudizhu',
    // Keep the public seat contract free of identifiers and private metadata.
    seats: seats(room, presence).map(({index, name, vacant, online}) => ({
      index, name: vacant ? '' : name, vacant, online,
    })),
    playerCount: count, humanCount: count, maxPlayers: 3,
    canJoin: count < 3 && !ended, autoStart: !!room.autoStart, paused,
    status: playing ? (ended ? 'finished' : paused ? 'paused' : 'playing') : count === 3 ? 'full' : 'waiting',
    hostName: room.players.get(room.host)?.name || '', phase: room.phase, createdAt: room.createdAt,
    bidMode: room.options.bidMode, totalRounds: playing ? room.state.totalRounds : room.options.totalRounds,
    currentRound: playing ? room.state.currentRound : null,
  };
}

// Ballots belong to occupants, never to a replacement taking over a hand.
function clearVote(state, index) {
  const ballot = state?.continueVoting;
  if (ballot?.votes?.[index] == null) return;
  ballot.votes[index] = null;
  ballot.continueYesVotes = ballot.votes.filter(v => v === 'yes').length;
  ballot.continueNoVotes = ballot.votes.filter(v => v === 'no').length;
  if (state.board) state.board.continueVoting = structuredClone(ballot);
}

module.exports = { vacant, seats, directoryEntry, clearVote };
