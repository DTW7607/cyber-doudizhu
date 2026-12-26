'use strict';

const { online, finished } = require('./presence');

function occupied(room) {
  return room.players.size + (room.bots?.size || 0);
}

function vacant(room, index) {
  return !room.bots.has(index) && ![...room.players.values()].some(p => p.index === index);
}

function seats(room, presence) {
  return [0, 1, 2].map(index => {
    const entry = [...room.players].find(([, p]) => p.index === index);
    const bot = room.bots.get(index);
    const player = entry?.[1] || bot;
    const connected = !!bot || !!(entry && online(...entry));
    return {
      index, name: player?.name || '空位', vacant: !player, isBot: !!bot,
      ...(bot ? { difficulty: bot.difficulty } : {}),
      isHost: !!entry && entry[0] === room.host,
      ready: !!bot || room.readyPlayers.has(index), connected, online: connected,
      avatar: player?.avatar || '', score: room.state?.cumulativeScore?.[index] || 0,
      disconnectedAt: player?.disconnectedAt ?? null,
      expiresAt: entry ? presence.deadline(room, player) : null,
    };
  });
}

function directoryEntry(room, presence, paused) {
  const playing = room.phase === 'playing';
  const count = occupied(room);
  const ended = playing && finished(room);
  return {
    roomId: room.id, game: 'doudizhu', gameName: 'doudizhu',
    // Keep the public seat contract free of identifiers and private metadata.
    seats: seats(room, presence).map(({index, name, vacant, online}) => ({
      index, name: vacant ? '' : name, vacant, online,
    })),
    playerCount: count, humanCount: room.players.size, maxPlayers: 3,
    botSeats: [...room.bots.keys()], canJoin: count < 3 && !ended, paused,
    status: playing ? (ended ? 'finished' : paused ? 'paused' : 'playing') : count === 3 ? 'full' : 'waiting',
    hostName: room.players.get(room.host)?.name || '', phase: room.phase, createdAt: room.createdAt,
    bidMode: room.options.bidMode, totalRounds: playing ? room.state.totalRounds : room.options.totalRounds,
    currentRound: playing ? room.state.currentRound : null,
  };
}

module.exports = { occupied, vacant, seats, directoryEntry };
