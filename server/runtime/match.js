'use strict';
// The live table, local opponents and spectator replay use the same rule engine.
// Projection is kept separate from decision-making: no bot receives another hand.
const game = require('../games/doudizhu');
const { createBot } = require('../bots/doudizhu');
const { maskView } = require('../games/lib/hidden');

const levels = ['easy', 'normal', 'hard'];
const names = ['团团', '阿福', '小满'];
const bots = names.map((_, index) => createBot(index));

function createOpponent(index, difficulty = 'normal') {
  return { index, name: names[index], difficulty, isBot: true };
}

function startMatch(options, humanCount, previous) {
  const state = game.createState();
  Object.assign(state, {
    _options: { ...options }, _playerCount: 3, _realPlayerCount: humanCount,
    _hasBots: humanCount < 3, _lang: 'zh', actions: [],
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

function opponentMove(state, opponent) {
  const view = game.playerView(state, opponent.index, { keepHiddenAfterWin: true });
  view._options = { difficulty: opponent.difficulty, bidMode: state.bidMode };
  return bots[opponent.index].getMove(structuredClone(view));
}

// A failed strategy should not take the table service down. Only a local bot
// can use this fallback. Human and MCP seats never auto-play.
function takeOpponentTurn(state, opponent, decide = opponentMove) {
  const index = opponent.index;
  let decision;
  try {
    decision = decide(state, opponent);
  } catch (error) {
    console.warn('[bot] strategy failed:', error.message);
  }
  if (decision && !decision.action && !move(state, index, decision)) return null;
  const fallback = state.phase === 'bidding' || state.lastPlay
    ? { pass: true } : { cards: [state.hands[index][0]?.id] };
  return move(state, index, fallback);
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

// One finite, anonymous exhibition. The browser owns playback, pause and seek.
// Generating it creates neither identities nor rooms nor background timers.
function exhibition() {
  const players = ['hard', 'normal', 'hard'].map((level, index) => ({
    ...createOpponent(index, level), online: true, connected: true, ready: true,
  }));
  const state = startMatch({ bidMode: 'score', totalRounds: 1 }, 0);
  const frames = [];
  for (let turn = 0; turn < 200; turn++) {
    const board = publicBoard(state);
    // Each frame only carries the latest action. The viewer reconstructs
    // history up to the playhead instead of downloading it for every turn.
    const { actions, ...frame } = board;
    frames.push({ ...frame, action: actions.at(-1) || null, revision: turn });
    if (state.phase === 'over') return { players, frames };
    const index = state.currentPlayer;
    const error = takeOpponentTurn(state, players[index]);
    if (error) throw new Error('Invalid exhibition move: ' + error);
  }
  throw new Error('Exhibition exceeded the move limit');
}

module.exports = { levels, createOpponent, startMatch, publicBoard, move, opponentMove, takeOpponentTurn, exhibition };
