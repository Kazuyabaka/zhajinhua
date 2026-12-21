'use strict';

const crypto = require('node:crypto');

// Suit index order is also the tie-break strength: spades > hearts > clubs > diamonds.
const SUITS = Object.freeze(['♠', '♥', '♣', '♦']);
const RANK_LABELS = Object.freeze({
  2: '2',
  3: '3',
  4: '4',
  5: '5',
  6: '6',
  7: '7',
  8: '8',
  9: '9',
  10: '10',
  11: 'J',
  12: 'Q',
  13: 'K',
  14: 'A',
});

const CATEGORY = Object.freeze({
  HIGH_CARD: 0,
  PAIR: 1,
  STRAIGHT: 2,
  FLUSH: 3,
  STRAIGHT_FLUSH: 4,
  TRIPLE: 5,
});

const CATEGORY_NAMES = Object.freeze([
  '散牌',
  '对子',
  '顺子',
  '金花',
  '同花顺',
  '豹子',
]);

function createDeck() {
  const deck = [];
  for (let s = 0; s < SUITS.length; s += 1) {
    for (let r = 2; r <= 14; r += 1) {
      deck.push({ r, s });
    }
  }
  return deck;
}

function shuffleDeck(deck, randomInt = crypto.randomInt) {
  for (let i = deck.length - 1; i > 0; i -= 1) {
    const j = randomInt(0, i + 1);
    const tmp = deck[i];
    deck[i] = deck[j];
    deck[j] = tmp;
  }
  return deck;
}

function cardLabel(card) {
  return `${RANK_LABELS[card.r]}${SUITS[card.s]}`;
}

function handLabel(cards) {
  return cards.map(cardLabel).join(' ');
}

function straightSequenceScore(ranks, a23High) {
  // ranks are sorted descending.
  // A23 is either the lowest straight or the second-highest straight (below QKA).
  if (ranks[0] === 14 && ranks[1] === 3 && ranks[2] === 2) {
    return a23High ? 10 : 0;
  }
  if (ranks[0] === 14 && ranks[1] === 13 && ranks[2] === 12) {
    return 11;
  }
  // 234 (top 4) .. JQK (top 13)
  const top = ranks[0];
  return a23High ? top - 4 : top - 3;
}

/**
 * Evaluate exactly three cards.
 *
 * options:
 *   special235 - off-suit 2-3-5 beats a triple
 *   a23High    - A-2-3 is the second-highest straight instead of the lowest
 */
function evaluateHand(cards, options = {}) {
  if (!Array.isArray(cards) || cards.length !== 3) {
    throw new Error('evaluateHand expects exactly three cards');
  }

  const sorted = cards
    .map((card) => ({ r: card.r, s: card.s }))
    .sort((a, b) => b.r - a.r || a.s - b.s);
  const ranks = sorted.map((card) => card.r);
  const suits = sorted.map((card) => card.s);

  const counts = new Map();
  for (const r of ranks) counts.set(r, (counts.get(r) || 0) + 1);
  const distinctRanks = [...counts.keys()].sort((a, b) => b - a);

  const isFlush = suits.every((suit) => suit === suits[0]);
  let straight = false;
  let sequence = null;
  if (distinctRanks.length === 3) {
    const isWheel = ranks[0] === 14 && ranks[1] === 3 && ranks[2] === 2;
    const isRun = ranks[0] - ranks[1] === 1 && ranks[1] - ranks[2] === 1;
    if (isWheel || isRun) {
      straight = true;
      sequence = straightSequenceScore(ranks, Boolean(options.a23High));
    }
  }

  const isTriple = ranks[0] === ranks[2];
  const isPair = !isTriple && (ranks[0] === ranks[1] || ranks[1] === ranks[2]);
  const isSpecial235 = Boolean(options.special235)
    && !isFlush
    && ranks[0] === 5
    && ranks[1] === 3
    && ranks[2] === 2;

  let category;
  if (isTriple) category = CATEGORY.TRIPLE;
  else if (straight && isFlush) category = CATEGORY.STRAIGHT_FLUSH;
  else if (isFlush) category = CATEGORY.FLUSH;
  else if (straight) category = CATEGORY.STRAIGHT;
  else if (isPair) category = CATEGORY.PAIR;
  else category = CATEGORY.HIGH_CARD;

  let ordered = sorted;
  if (isPair) {
    const pairRank = counts.get(ranks[0]) === 2 ? ranks[0] : ranks[1];
    const pairCards = sorted
      .filter((card) => card.r === pairRank)
      .sort((a, b) => a.s - b.s);
    const kicker = sorted.find((card) => card.r !== pairRank);
    ordered = [...pairCards, kicker];
  }

  return {
    category,
    categoryName: CATEGORY_NAMES[category],
    displayName: isSpecial235 ? '235' : CATEGORY_NAMES[category],
    is235: isSpecial235,
    sequence,
    ordered,
    cards: sorted,
  };
}

/**
 * Compare two evaluated hands.
 * Returns 1 when a wins, -1 when b wins, 0 on a complete tie.
 */
function compareEvaluated(a, b) {
  // The off-suit 235 is special only against a triple. Against every other
  // category it is simply a high-card hand.
  if (a.is235 && b.category === CATEGORY.TRIPLE) return 1;
  if (b.is235 && a.category === CATEGORY.TRIPLE) return -1;

  if (a.category !== b.category) {
    return a.category > b.category ? 1 : -1;
  }

  if (
    (a.category === CATEGORY.STRAIGHT || a.category === CATEGORY.STRAIGHT_FLUSH)
    && a.sequence !== b.sequence
  ) {
    return a.sequence > b.sequence ? 1 : -1;
  }

  for (let i = 0; i < 3; i += 1) {
    const ca = a.ordered[i];
    const cb = b.ordered[i];
    if (ca.r !== cb.r) return ca.r > cb.r ? 1 : -1;
    if (ca.s !== cb.s) return ca.s < cb.s ? 1 : -1;
  }
  return 0;
}

function compareHands(a, b, options = {}) {
  return compareEvaluated(evaluateHand(a, options), evaluateHand(b, options));
}

module.exports = {
  SUITS,
  RANK_LABELS,
  CATEGORY,
  CATEGORY_NAMES,
  createDeck,
  shuffleDeck,
  cardLabel,
  handLabel,
  evaluateHand,
  compareEvaluated,
  compareHands,
};
