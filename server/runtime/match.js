'use strict';
const game = require('../games/doudizhu');
const { maskView } = require('../games/lib/hidden');

function startMatch(options, previous) {
  const state = game.createState();
  Object.assign(state, {
    _options: { ...options }, _playerCount: 3, _realPlayerCount: 3,
    _hasBots: false, _lang: 'zh', actions: [],
  });
  game.initGame(state, 3);
  if (previous?.cumulativeScore) {
    state.cumulativeScore = previous.cumulativeScore.slice();
    state.roundHistory = (previous.roundHistory || []).slice();
    state.board = game.syncBoard(state);
  }
  return state;
}

function publicBoard(state) {
  // Copy only fields explicitly intended for spectators. This stays safe even
  // if a future rule change adds private hints or another pile to the state.
  const board = maskView(game.syncBoard(state), -1, {
    keepHiddenAfterWin: true, piles: state.phase === 'bidding' ? ['bottomCards'] : [],
  });
  return {
    ...board, bidMode: state.bidMode, calledPlayers: state.calledPlayers?.slice(),
    passedCall: state.passedCall?.slice(), robAttempts: state.robAttempts?.slice(),
    landlordCandidate: state.landlordCandidate,
    roundWinner: state.roundWinner, lastRoundWinner: state.lastRoundWinner,
    actions: state.actions || [],
  };
}

// Store accepted public actions only. In particular do not log raw input,
// identifiers from a rejected selection, or any unplayed cards.
function move(state, index, data) {
  const { phase, callPhase, bidMode, dealNumber } = state;
  const error = game.handleMove(data, state, index);
  if (error) return error;
  let action;
  if (dealNumber !== state.dealNumber) {
    state.actions = [];
    if (phase === 'bidding') action = { kind: 'redeal' };
  } else if (data.action !== 'continue_vote') {
    if (phase === 'bidding') {
      if (bidMode === 'score') action = { kind: 'bid', score: data.score || 0 };
      else if (callPhase === 'call') action = { kind: data.call === true ? 'call' : 'noCall' };
      else action = { kind: data.rob === true ? 'rob' : 'noRob' };
    } else if (phase === 'playing') {
      const last = state.lastPlay;
      action = last?.player === index
        ? { kind: 'play', type: last.play.type, cards: last.cards.map(card => card.rank) }
        : { kind: 'pass' };
    }
  }
  if (action) state.actions = [...(state.actions || []).slice(-159), { index, ...action }];
  return null;
}

module.exports = { startMatch, publicBoard, move };
