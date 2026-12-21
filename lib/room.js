'use strict';

const crypto = require('node:crypto');
const {
  createDeck,
  shuffleDeck,
  evaluateHand,
  compareEvaluated,
} = require('./rules');

const MAX_PLAYERS = 9;
const MAX_TOTAL_HANDS = 100;
const MAX_BET = 1_000_000;
const MAX_BLIND_ROUNDS = 20;
const CHIP_LEVELS = Object.freeze([
  Object.freeze({ level: 0, blind: 10, looked: 20 }),
  Object.freeze({ level: 1, blind: 20, looked: 50 }),
  Object.freeze({ level: 2, blind: 50, looked: 100 }),
  Object.freeze({ level: 3, blind: 100, looked: 200 }),
]);
const MAX_CHIP_LEVEL = CHIP_LEVELS.length - 1;
const NAME_MAX_LENGTH = 12;
const TURN_MS = 15_000;
const OFFLINE_TURN_MS = 15_000;
const READY_COUNTDOWN_MS = 15_000;
const HOST_GRACE_MS = 15_000;
// The winner's final hand is lastingly revealed at settlement, so a blind
// win still qualifies. Every other player who took part in the hand pays the
// bonus, including players who folded or lost a compare. Scores may go
// negative; the full amount is always transferred to the winner.
const WIN_HAND_BONUS = Object.freeze({
  '豹子': 50,
  '同花顺': 30,
});
// Timed presentation windows. They are server-driven so every client renders
// the same compare / settlement sequence and reconnects can resume from the
// remaining time instead of relying on a local timer.
const SETTLE_COLLECT_MS = 1_700;
const SETTLE_REVEAL_MS = 2_800;
// Bullfight-style duel: both sides clash and shake, the winner knocks the
// loser away, then the verdict stays visible for about the last 1.2s.
const COMPARE_FX_MS = 2_500;
const DEFAULT_TIMINGS = Object.freeze({
  readyCountdownMs: READY_COUNTDOWN_MS,
  settleCollectMs: SETTLE_COLLECT_MS,
  settleRevealMs: SETTLE_REVEAL_MS,
  compareFxMs: COMPARE_FX_MS,
});

const DEFAULT_SETTINGS = Object.freeze({
  totalHands: 24,
  baseBet: 10,
  potCap: 5_000,
  special235: false,
  a23High: false,
  comparePolicy: 'any',
});

const CHINESE_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
const SMALL_UNITS = ['', '十', '百', '千'];
const BIG_UNITS = ['', '万', '亿'];
const CHIP_SPEECH_TEXT = Object.freeze({
  10: '十分',
  20: '二十分',
  50: '50分',
  100: '一百分',
  200: '两百分',
});

function chineseInteger(raw) {
  let number = Math.floor(Number(raw));
  if (!Number.isFinite(number) || number <= 0) return '零';
  let result = '';
  let groupIndex = 0;
  while (number > 0 && groupIndex < BIG_UNITS.length) {
    const group = number % 10000;
    if (group > 0) {
      let text = '';
      let pendingZero = false;
      for (let position = 3; position >= 0; position -= 1) {
        const digit = Math.floor(group / (10 ** position)) % 10;
        if (digit === 0) {
          if (text) pendingZero = true;
        } else {
          if (pendingZero) {
            text += '零';
            pendingZero = false;
          }
          let spokenDigit = CHINESE_DIGITS[digit];
          if (digit === 2 && position >= 2 && !text) spokenDigit = '两';
          text += spokenDigit + SMALL_UNITS[position];
        }
      }
      if (text) {
        if (!result && text.startsWith('一十')) text = text.slice(1);
        result = text + BIG_UNITS[groupIndex] + result;
      }
    } else if (result && !result.startsWith('零')) {
      result = `零${result}`;
    }
    number = Math.floor(number / 10000);
    groupIndex += 1;
  }
  return result || '零';
}

function speechTextForAmount(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return '';
  if (Object.prototype.hasOwnProperty.call(CHIP_SPEECH_TEXT, value)) return CHIP_SPEECH_TEXT[value];
  return `${chineseInteger(value)}分`;
}

class GameError extends Error {
  constructor(message, code = 'BAD_REQUEST') {
    super(message);
    this.name = 'GameError';
    this.code = code;
  }
}

function parseInteger(value, label, min, max) {
  let number = value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    number = Number(value.trim());
  }
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new GameError(`${label}必须是 ${min}-${max} 的整数`);
  }
  return number;
}

function mergeSettings(base, patch) {
  if (patch === undefined) return { ...base };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new GameError('设置格式不正确');
  }
  const next = { ...base };
  if ('totalHands' in patch) {
    next.totalHands = parseInteger(patch.totalHands, '总局数', 1, MAX_TOTAL_HANDS);
  }
  if ('baseBet' in patch) {
    next.baseBet = parseInteger(patch.baseBet, '底注', 1, MAX_BET);
  }
  if ('potCap' in patch) {
    next.potCap = parseInteger(patch.potCap, '奖池封顶', 1, MAX_BET);
  }
  if ('special235' in patch) {
    if (typeof patch.special235 !== 'boolean') {
      throw new GameError('“235吃豹子”设置格式不正确');
    }
    next.special235 = patch.special235;
  }
  if ('a23High' in patch) {
    if (typeof patch.a23High !== 'boolean') {
      throw new GameError('“A23顺子大小”设置格式不正确');
    }
    next.a23High = patch.a23High;
  }
  if ('comparePolicy' in patch) {
    if (!['any', 'looked', 'separate'].includes(patch.comparePolicy)) {
      throw new GameError('比牌限制设置不正确');
    }
    next.comparePolicy = patch.comparePolicy;
  }
  return next;
}

function cleanName(rawName) {
  if (typeof rawName !== 'string') throw new GameError('请输入昵称');
  const cleaned = rawName
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(cleaned);
  if (chars.length === 0) throw new GameError('请输入昵称');
  if (chars.length > NAME_MAX_LENGTH) {
    throw new GameError(`昵称最多 ${NAME_MAX_LENGTH} 个字`);
  }
  return cleaned;
}

function mergeTimings(base, patch) {
  if (patch === undefined) return { ...base };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Invalid room timings');
  }
  const next = { ...base };
  for (const key of Object.keys(DEFAULT_TIMINGS)) {
    if (!(key in patch)) continue;
    const value = patch[key];
    if (!Number.isInteger(value) || value < 0 || value > 60_000) {
      throw new Error(`Invalid room timing: ${key}`);
    }
    next[key] = value;
  }
  return next;
}

class Room {
  constructor(options = {}) {
    const {
      code,
      settings,
      now = () => Date.now(),
      deckFactory = createDeck,
      shuffle = shuffleDeck,
    } = options;
    if (typeof code !== 'string' || code.length === 0) {
      throw new Error('Room requires a code');
    }

    this.code = code;
    this.settings = mergeSettings(DEFAULT_SETTINGS, settings);
    this.now = now;
    this.deckFactory = deckFactory;
    this.shuffle = shuffle;
    this.timings = mergeTimings(DEFAULT_TIMINGS, options.timings);
    this.compareSeq = 0;

    this.phase = 'preparing';
    this.handNo = 0;
    this.hostId = null;
    this.hostDisconnectedAt = null;
    this.dealerId = null;
    this.nextBlindRounds = 1;
    this.readyIds = new Set();
    this.readyStartedAt = null;
    this.readyDeadline = null;
    this.players = [];
    this.hand = null;
    this.result = null;
    this.logs = [];
    this.logSeq = 0;
    this.voiceSeq = 0;
    this.voiceEvents = [];
    this.nextPlayerSeq = 1;
    this.createdAt = this.now();
    this.lastActivityAt = this.createdAt;
  }

  // ---------------------------------------------------------------------------
  // Players and connections
  // ---------------------------------------------------------------------------

  addPlayer(rawName, options = {}) {
    const name = cleanName(rawName);
    if (this.players.length >= MAX_PLAYERS) {
      throw new GameError(`房间已满（最多 ${MAX_PLAYERS} 人）`);
    }
    const normalized = name.toLocaleLowerCase('zh-CN');
    if (!options.allowDuplicateName && this.players.some((p) => p.name.toLocaleLowerCase('zh-CN') === normalized)) {
      throw new GameError('这个昵称已被占用，请换一个');
    }
    const usedSeats = new Set(this.players.map((p) => p.seat));
    let seat = 0;
    if (options.seat !== undefined && options.seat !== null) {
      seat = parseInteger(options.seat, '座位', 0, MAX_PLAYERS - 1);
      if (usedSeats.has(seat)) throw new GameError('该座位已有人');
    } else {
      while (usedSeats.has(seat)) seat += 1;
    }

    const player = {
      id: options.id || `p${this.nextPlayerSeq}`,
      token: options.token || crypto.randomBytes(24).toString('base64url'),
      name,
      seat,
      score: Number.isFinite(Number(options.score)) ? Number(options.score) : 0,
      connected: options.connected !== false,
      joinedAt: this.now(),
      lastSeenAt: this.now(),
    };
    if (!options.id) this.nextPlayerSeq += 1;
    this.players.push(player);

    if (!this.hostId || !this.findPlayer(this.hostId)) {
      this.hostId = player.id;
      this.hostDisconnectedAt = null;
    }
    this.pushLog('join', `${name} 加入了房间`);
    if (this.phase === 'preparing') this._recomputeReadiness(this.now());
    return player;
  }

  findPlayer(playerId) {
    return this.players.find((p) => p.id === playerId) || null;
  }

  findByToken(token) {
    if (typeof token !== 'string' || token.length === 0) return null;
    return this.players.find((p) => p.token === token) || null;
  }

  _sortedPlayers() {
    return [...this.players].sort((a, b) => a.seat - b.seat);
  }

  _connectedCount() {
    return this.players.filter((player) => player.connected).length;
  }

  _requirePlayer(playerId) {
    const player = this.findPlayer(playerId);
    if (!player) throw new GameError('玩家不存在', 'NOT_FOUND');
    return player;
  }

  _assertHost(actorId) {
    if (actorId !== this.hostId) {
      throw new GameError('只有房主可以操作', 'FORBIDDEN');
    }
  }

  setConnected(playerId, connected) {
    const player = this.findPlayer(playerId);
    if (!player || player.connected === connected) return false;
    player.connected = connected;
    player.lastSeenAt = this.now();

    if (playerId === this.hostId) {
      if (connected) {
        this.hostDisconnectedAt = null;
      } else {
        this.hostDisconnectedAt = this.now();
      }
    }

    if (connected) {
      if (this.hand && this.hand.turnId === playerId) {
        const entry = this.hand.players.get(playerId);
        if (entry && !entry.folded && !entry.out) {
          const minimumDeadline = this.now() + OFFLINE_TURN_MS;
          if (this.hand.turnDeadline == null || this.hand.turnDeadline < minimumDeadline) {
            this.hand.turnDeadline = minimumDeadline;
          }
        }
      }
      this.pushLog('system', `${player.name} 重新连接`);
    } else {
      this.pushLog('system', `${player.name} 掉线了`);
    }
    return true;
  }

  /**
   * Called by HTTP state polling. A recent poll is a presence heartbeat, so
   * update the timestamp and bring a stale player back online if needed.
   */
  markActive(playerId) {
    const player = this.findPlayer(playerId);
    if (!player) return false;
    if (!player.connected) return this.setConnected(playerId, true);
    player.lastSeenAt = this.now();
    return false;
  }

  // ---------------------------------------------------------------------------
  // Logging
  // ---------------------------------------------------------------------------

  pushLog(kind, text) {
    const now = this.now();
    this.logs.push({
      id: this.logSeq + 1,
      ts: now,
      handNo: this.handNo,
      kind,
      text,
    });
    this.logSeq += 1;
    if (this.logs.length > 200) this.logs.splice(0, this.logs.length - 200);
    this.lastActivityAt = now;
  }

  // ---------------------------------------------------------------------------
  // Room-level host actions
  // ---------------------------------------------------------------------------

  updateSettings(actorId, patch) {
    this._assertHost(actorId);
    if (this.phase !== 'preparing' || this.handNo !== 0 || this.hand) {
      throw new GameError('只能在开局前修改房间设置');
    }
    this.settings = mergeSettings(this.settings, patch);
    this.pushLog('settings', '房主更新了房间设置');
    return { ...this.settings };
  }

  setNextBlindRounds(actorId, rounds) {
    this._assertHost(actorId);
    if (this.hand) throw new GameError('本局进行中，下一局设置请等本局结束');
    if (this.handNo !== 0 || this.phase !== 'preparing') {
      throw new GameError('强制闷牌轮数只能在首局开始前设置');
    }
    this.nextBlindRounds = parseInteger(rounds, '强制闷牌轮数', 0, MAX_BLIND_ROUNDS);
    return this.nextBlindRounds;
  }

  /**
   * Legacy direct-start entrypoint kept for low-level tests. The HTTP server
   * no longer exposes it: first hand and every later hand start via readiness.
   */
  startHand(actorId, blindRounds) {
    this._assertHost(actorId);
    if (this.hand || this.phase === 'playing') {
      throw new GameError('本局尚未结束');
    }
    if (this.phase === 'settling') {
      throw new GameError('本局结算展示中，下一局会自动开始');
    }
    if (this.phase === 'matchEnd') {
      throw new GameError('比赛已结束，请先开启新一轮');
    }
    if (this.phase !== 'preparing' && this.phase !== 'betweenHands') {
      throw new GameError('现在不能开始新的一局');
    }
    if (this.handNo >= this.settings.totalHands) {
      throw new GameError('比赛已结束，请先开启新一轮');
    }

    const rounds = blindRounds === undefined || blindRounds === null
      ? this.nextBlindRounds
      : parseInteger(blindRounds, '强制闷牌轮数', 0, MAX_BLIND_ROUNDS);
    const connected = new Set(this._sortedPlayers().filter((p) => p.connected).map((p) => p.id));
    return this._beginHand(rounds, this.now(), connected);
  }

  /**
   * Start a hand for the explicitly prepared seats only. A seated player who
   * is not ready stays at the table but receives no cards and no turn.
   */
  _beginHand(rounds, now = this.now(), participantIds = null) {
    this.nextBlindRounds = rounds;

    const eligible = participantIds === null ? this.readyIds : new Set(participantIds);
    const seats = this._sortedPlayers().filter((p) => eligible.has(p.id));
    if (seats.length < 2) {
      throw new GameError('至少需要 2 名已准备的在座玩家才能开局');
    }

    let dealerIndex = 0;
    if (this.dealerId) {
      const previousIndex = seats.findIndex((p) => p.id === this.dealerId);
      if (previousIndex >= 0) dealerIndex = (previousIndex + 1) % seats.length;
    }
    const dealer = seats[dealerIndex];
    const first = seats[(dealerIndex + 1) % seats.length];

    const deck = this.shuffle(this.deckFactory());
    if (!Array.isArray(deck) || deck.length < seats.length * 3) {
      throw new Error('Not enough cards in deck');
    }

    this.handNo += 1;
    this.phase = 'playing';
    this.result = null;
    this.readyIds.clear();
    this.readyStartedAt = null;
    this.readyDeadline = null;
    this.dealerId = dealer.id;
    this.nextBlindRounds = rounds;

    const hand = {
      blindRounds: rounds,
      pot: 0,
      level: 0,
      roundNo: 1,
      acted: new Set(),
      turnId: first.id,
      turnDeadline: null,
      startedAt: now,
      players: new Map(),
      compareFx: null,
    };

    const ante = this.settings.baseBet;
    for (const player of seats) {
      const cards = deck.splice(0, 3).map((card) => ({ r: card.r, s: card.s }));
      hand.players.set(player.id, {
        cards,
        looked: false,
        folded: false,
        out: false,
        revealed: false,
        compared: false,
        compareHidden: false,
        lastAction: null,
        handStartScore: player.score,
        ante,
        paidChips: [],
      });
      player.score -= ante;
      hand.pot += ante;
    }

    this.hand = hand;
    hand.turnDeadline = this._deadlineFor(first, now);
    this.pushLog(
      'hand',
      `第 ${this.handNo}/${this.settings.totalHands} 局开始 · 底注 ${ante} · ${
        rounds === 0 ? '开局可看牌' : `前 ${rounds} 轮强制闷牌`
      }`,
    );
    if (hand.pot >= this.settings.potCap) {
      this._settleHand(this._potCapReason(), now, { showdown: true });
    }
    return hand;
  }

  toggleReady(actorId) {
    const player = this._requirePlayer(actorId);
    if (this.phase !== 'preparing' || this.hand) {
      throw new GameError('只有准备阶段可以准备或取消准备');
    }
    const now = this.now();
    if (this.readyIds.has(actorId)) {
      this.readyIds.delete(actorId);
      this.pushLog('ready', `${player.name} 取消准备`);
    } else {
      this.readyIds.add(actorId);
      this.pushLog('ready', `${player.name} 已准备`);
    }
    this._recomputeReadiness(now);
  }

  _recomputeReadiness(now = this.now()) {
    if (this.phase !== 'preparing' || this.hand) return false;
    for (const id of [...this.readyIds]) {
      if (!this.findPlayer(id)) this.readyIds.delete(id);
    }
    const seated = this._sortedPlayers();
    const readyCount = this.readyIds.size;
    if (seated.length >= 2 && readyCount >= seated.length) {
      this.readyStartedAt = null;
      this.readyDeadline = null;
      this.pushLog('ready', `全部 ${seated.length} 名在座玩家已准备，立即开始第 ${this.handNo + 1} 局`);
      this._beginHand(this.nextBlindRounds, now, new Set(seated.map((p) => p.id)));
      return true;
    }
    if (readyCount < 2) {
      if (this.readyDeadline !== null) {
        this.readyStartedAt = null;
        this.readyDeadline = null;
        this.pushLog('ready', '准备人数不足 2 人，倒计时取消');
      }
      return false;
    }
    if (this.readyDeadline === null) {
      const duration = this.timings.readyCountdownMs;
      this.readyStartedAt = now;
      this.readyDeadline = now + duration;
      this.pushLog(
        'ready',
        `已有 ${readyCount}/${seated.length} 人准备，${Math.ceil(duration / 1000)} 秒后开始；未准备玩家本局轮空`,
      );
    }
    return false;
  }

  moveSeat(actorId, seatRaw) {
    if (this.phase !== 'preparing' || this.hand) {
      throw new GameError('只有准备阶段可以换座');
    }
    const player = this._requirePlayer(actorId);
    const seat = parseInteger(seatRaw, '座位', 0, MAX_PLAYERS - 1);
    const occupied = this.players.find((p) => p.seat === seat);
    if (occupied) {
      if (occupied.id === player.id) return player;
      throw new GameError('该座位已有人');
    }
    player.seat = seat;
    this.pushLog('seat', `${player.name} 换到了空座位`);
    return player;
  }

  startNewMatch(actorId) {
    this._assertHost(actorId);
    if (this.hand || this.phase === 'settling') {
      throw new GameError('本局进行中，结束后才能开启新一轮');
    }
    this.phase = 'preparing';
    this.handNo = 0;
    this.result = null;
    this.hand = null;
    this.readyIds = new Set();
    this.readyStartedAt = null;
    this.readyDeadline = null;
    this.dealerId = null;
    this.compareSeq = 0;
    for (const player of this.players) player.score = 0;
    this.pushLog('system', '房主开启了新一轮比赛，积分已清零');
  }

  kick(actorId, targetId) {
    this._assertHost(actorId);
    if (!targetId || actorId === targetId) {
      throw new GameError('不能移出自己');
    }
    this._requirePlayer(targetId);
    return this.removePlayer(targetId, { byHost: true });
  }

  leave(actorId) {
    return this.removePlayer(actorId, { byHost: false });
  }

  removePlayer(playerId, options = {}) {
    const index = this.players.findIndex((p) => p.id === playerId);
    if (index < 0) throw new GameError('玩家不存在', 'NOT_FOUND');
    const player = this.players[index];
    const now = this.now();
    const byHost = Boolean(options.byHost);

    // A compare animation must finish before the hand can be reshaped by a
    // leave/kick. Resolve it synchronously at the current server time so the
    // pending turn/settlement is never lost.
    if (this.hand && this.hand.compareFx) {
      this._resolveCompareFx(now);
    }

    if (this.hand) {
      const entry = this.hand.players.get(playerId);
      if (entry && !entry.folded && !entry.out) {
        entry.folded = true;
        entry.lastAction = byHost ? '被移出' : '离开';
        this.pushLog(
          'leave',
          `${player.name} ${byHost ? '被房主移出房间' : '离开房间'}，本局判负`,
        );
        if (this.hand.turnId === playerId) {
          this._finishTurn(playerId, now);
        } else if (this._activeEntries().length === 1) {
          this._settleHand('其他玩家离场', now);
        }
      }
    }

    const removalIndex = this.players.findIndex((p) => p.id === playerId);
    if (removalIndex >= 0) this.players.splice(removalIndex, 1);
    if (this.hand) this.hand.players.delete(playerId);

    if (this.hand && this.hand.turnId === playerId) {
      const next = this._activeEntries()[0];
      if (next) {
        this.hand.turnId = next.player.id;
        this.hand.turnDeadline = this._deadlineFor(next.player, now);
      }
    }

    if (this.hostId === playerId) {
      this._assignHostAfterRemoval(now, player.seat);
    }
    if (this.phase === 'preparing') {
      this.readyIds.delete(playerId);
      this._recomputeReadiness(now);
    }
    this.lastActivityAt = now;
    return player;
  }

  _assignHostAfterRemoval(now, previousSeat) {
    const remaining = this._sortedPlayers();
    if (remaining.length === 0) {
      this.hostId = null;
      this.hostDisconnectedAt = null;
      return;
    }
    const connected = remaining.filter((p) => p.connected);
    const nextHost = connected.find((p) => p.seat > previousSeat)
      || connected[0]
      || remaining.find((p) => p.seat > previousSeat)
      || remaining[0];
    this.hostId = nextHost.id;
    this.hostDisconnectedAt = nextHost.connected ? null : now;
    this.pushLog('system', `${nextHost.name} 成为新房主`);
  }

  // ---------------------------------------------------------------------------
  // In-hand queries
  // ---------------------------------------------------------------------------

  _activeEntries() {
    if (!this.hand) return [];
    const active = [];
    for (const player of this._sortedPlayers()) {
      const entry = this.hand.players.get(player.id);
      if (entry && !entry.folded && !entry.out) active.push({ player, entry });
    }
    return active;
  }

  _nextActiveAfter(seat) {
    const active = this._activeEntries();
    if (active.length === 0) return null;
    return active.find(({ player }) => player.seat > seat) || active[0];
  }

  _deadlineFor(player, now = this.now()) {
    return now + (player.connected ? TURN_MS : OFFLINE_TURN_MS);
  }

  _chipAmount(entry, level = this.hand.level) {
    const chip = CHIP_LEVELS[level];
    if (!chip) throw new Error(`Invalid chip level: ${level}`);
    return entry.looked ? chip.looked : chip.blind;
  }

  _callAmount(entry) {
    return this._chipAmount(entry, this.hand.level);
  }

  _potCapReason() {
    return `奖池达到 ${this.settings.potCap} 分封顶，自动开牌`;
  }

  _pay(player, entry, amount) {
    if (!Number.isInteger(amount) || amount < 0) {
      throw new Error(`Invalid payment: ${amount}`);
    }
    player.score -= amount;
    this.hand.pot += amount;
    entry.paidChips.push(amount);
    // Every successful chip placement (bet/call/raise or compare fee) creates
    // one monotonic server event. Clients speak only events they have not
    // handled before, so polling/rerenders can never repeat an announcement.
    this.voiceSeq += 1;
    this.voiceEvents.push({
      id: this.voiceSeq,
      amount,
      text: speechTextForAmount(amount),
      playerId: player.id,
      playerName: player.name,
      handNo: this.handNo,
      ts: this.now(),
    });
    if (this.voiceEvents.length > 40) this.voiceEvents.splice(0, this.voiceEvents.length - 40);
    return amount;
  }

  _requireActive(actorId, options = {}) {
    const { requireTurn = true } = options;
    if (!this.hand) throw new GameError('当前没有进行中的牌局');
    if (this.hand.compareFx) {
      throw new GameError('比牌动画播放中，请稍候');
    }
    const player = this._requirePlayer(actorId);
    const entry = this.hand.players.get(actorId);
    if (!entry) throw new GameError('你本局未准备，未参与本小轮，请等待下一轮准备阶段');
    if (entry.folded || entry.out) throw new GameError('你已不在本局中');
    if (requireTurn && this.hand.turnId !== actorId) {
      throw new GameError('还没轮到你行动');
    }
    return { player, entry, hand: this.hand };
  }

  _compareBlockedReason(actorEntry, targetEntry) {
    if (this.hand && this.hand.roundNo <= this.hand.blindRounds) {
      return '强制闷牌中不能比牌';
    }
    const policy = this.settings.comparePolicy;
    if (policy === 'looked' && !actorEntry.looked) {
      return '本桌规则：比牌前必须先看牌';
    }
    if (
      policy === 'separate'
      && this._activeEntries().length > 2
      && actorEntry.looked !== targetEntry.looked
    ) {
      return '本桌规则：多于两家时，只能与看牌状态相同的玩家比牌';
    }
    return null;
  }

  getCompareTargets(actorId) {
    if (!this.hand || this.hand.compareFx) return [];
    const actorEntry = this.hand.players.get(actorId);
    if (!actorEntry || actorEntry.folded || actorEntry.out) return [];
    return this._activeEntries().filter(({ player, entry }) => {
      if (player.id === actorId) return false;
      return this._compareBlockedReason(actorEntry, entry) === null;
    });
  }

  // ---------------------------------------------------------------------------
  // Player actions
  // ---------------------------------------------------------------------------

  look(actorId) {
    const { player, entry, hand } = this._requireActive(actorId);
    if (entry.looked) throw new GameError('你已经看过牌了');
    if (hand.roundNo <= hand.blindRounds) {
      const remaining = hand.blindRounds - hand.roundNo + 1;
      throw new GameError(`强制闷牌中，还需闷 ${remaining} 轮`);
    }
    entry.looked = true;
    entry.lastAction = '看牌';
    this.pushLog('look', `${player.name} 看了牌`);
    return entry;
  }

  call(actorId) {
    const { hand } = this._requireActive(actorId);
    return this.bet(actorId, hand.level);
  }

  bet(actorId, levelRaw) {
    const { player, entry, hand } = this._requireActive(actorId);
    const level = parseInteger(levelRaw, '下注档位', 0, MAX_CHIP_LEVEL);
    if (level < hand.level) {
      throw new GameError('下注档位不能低于当前档位');
    }
    const isRaise = level > hand.level;
    const amount = this._chipAmount(entry, level);
    this._pay(player, entry, amount);
    hand.level = level;
    const verb = entry.looked
      ? (isRaise ? '加注' : '跟注')
      : (isRaise ? '闷加' : '闷跟');
    entry.lastAction = `${verb} ${amount}`;
    this.pushLog('bet', `${player.name} ${verb} ${amount}`);
    this._finishPaidTurn(actorId);
    return { level, amount, isRaise };
  }

  fold(actorId) {
    const { player, entry } = this._requireActive(actorId);
    entry.folded = true;
    entry.lastAction = '弃牌';
    this.pushLog('fold', `${player.name} 弃牌`);
    this._finishTurn(actorId);
  }

  compare(actorId, targetId) {
    const { player, entry, hand } = this._requireActive(actorId);
    if (targetId === undefined || targetId === null || targetId === '') {
      const opponents = this._activeEntries().filter(({ player: p }) => p.id !== actorId);
      if (opponents.length === 1) targetId = opponents[0].player.id;
    }
    if (!targetId || typeof targetId !== 'string') {
      throw new GameError('请选择比牌对象');
    }
    if (targetId === actorId) throw new GameError('不能和自己比牌');
    const target = this._activeEntries().find(({ player: p }) => p.id === targetId);
    if (!target) throw new GameError('比牌对象已不在本局中');
    const blocked = this._compareBlockedReason(entry, target.entry);
    if (blocked) throw new GameError(blocked);

    const targetPlayer = target.player;
    const targetEntry = target.entry;
    const finalTwo = this._activeEntries().length === 2;
    const fee = this._callAmount(entry);
    this._pay(player, entry, fee);

    const evalOptions = {
      special235: this.settings.special235,
      a23High: this.settings.a23High,
    };
    const evalActor = evaluateHand(entry.cards, evalOptions);
    const evalTarget = evaluateHand(targetEntry.cards, evalOptions);
    const actorWins = compareEvaluated(evalActor, evalTarget) > 0;
    const winner = actorWins ? player : targetPlayer;
    const loser = actorWins ? targetPlayer : player;
    const loserEntry = actorWins ? targetEntry : entry;

    // Mark both participants as compared/compareHidden so their own cards stay
    // hidden throughout the synchronized compare animation. The only
    // animation-time exception is the final two active players: their two real
    // hands travel on compareFx so every client can show the showdown and the
    // stronger-hand clash. With 3+ active players compareFx contains no cards
    // or hand names. `_resolveCompareFx` ends this privacy window for the
    // surviving winner as soon as the animation resolves.
    entry.compared = true;
    targetEntry.compared = true;
    // During the animation do not send each participant even their own cards.
    // The flag is cleared for the surviving winner in `_resolveCompareFx`;
    // the eliminated player remains hidden until (and unless) settlement
    // reveals the final winner.
    entry.compareHidden = true;
    targetEntry.compareHidden = true;
    loserEntry.out = true;
    entry.lastAction = actorWins ? '比牌胜' : '比牌失败';
    targetEntry.lastAction = actorWins ? '比牌失败' : '比牌胜';

    // The log/dynamic feed stays public and never includes cards/hand types,
    // even for the final-two showdown animation.
    this.pushLog(
      'compare',
      `${player.name} 与 ${targetPlayer.name} 比牌，${winner.name} 胜出，${loser.name} 比牌失败出局，比牌费 ${fee}`,
    );

    // Lock the table for a synchronized animation window. The turn is NOT
    // advanced (and the hand is not settled) until tick() reaches endsAt.
    this.compareSeq += 1;
    const startedAt = this.now();
    const durationMs = this.timings.compareFxMs;
    const showdownHands = finalTwo ? {
      [actorId]: {
        cards: entry.cards.map((card) => ({ r: card.r, s: card.s })),
        handName: evalActor.displayName,
        isWinner: actorWins,
      },
      [targetId]: {
        cards: targetEntry.cards.map((card) => ({ r: card.r, s: card.s })),
        handName: evalTarget.displayName,
        isWinner: !actorWins,
      },
    } : null;
    const compareFx = {
      id: `${this.handNo}-${this.compareSeq}`,
      handNo: this.handNo,
      actorId,
      targetId,
      winnerId: winner.id,
      loserId: loser.id,
      startedAt,
      endsAt: startedAt + durationMs,
      durationMs,
      ...(finalTwo ? { showdown: true, hands: showdownHands } : {}),
    };
    hand.compareFx = compareFx;

    return {
      winnerId: winner.id,
      loserId: loser.id,
      fee,
      compare: { ...compareFx },
    };
  }

  _resolveCompareFx(now = this.now()) {
    if (!this.hand || !this.hand.compareFx) return false;
    const fx = this.hand.compareFx;
    this.hand.compareFx = null;
    // Compare privacy is animation-only. Once the result is final, the
    // surviving winner is an ordinary active player again: if they already
    // looked they may see their own hand, and if they are still blind they
    // may look on their own turn under the normal round/canLook rules.
    // The eliminated opponent is not in `_activeEntries()` and stays hidden.
    for (const { entry } of this._activeEntries()) entry.compareHidden = false;
    this._finishPaidTurn(fx.actorId, now);
    return true;
  }

  _finishPaidTurn(actorId, now = this.now()) {
    if (!this.hand) return;
    if (this.hand.pot >= this.settings.potCap) {
      this._settleHand(this._potCapReason(), now, { showdown: true });
      return;
    }
    this._finishTurn(actorId, now);
  }

  _finishTurn(actorId, now = this.now()) {
    const hand = this.hand;
    if (!hand) return;
    hand.acted.add(actorId);

    let active = this._activeEntries();
    if (active.length === 1) {
      this._settleHand('最后一人留在局中', now);
      return;
    }
    if (active.length === 0) {
      throw new Error('Hand has no active players');
    }

    if (active.every(({ player }) => hand.acted.has(player.id))) {
      hand.roundNo += 1;
      hand.acted.clear();
      if (hand.roundNo === hand.blindRounds + 1) {
        this.pushLog('rule', `前 ${hand.blindRounds} 轮强制闷牌结束，现在可以看牌`);
      }
    }

    const actor = this.findPlayer(actorId);
    if (!actor) throw new Error('Active player vanished');
    const next = this._nextActiveAfter(actor.seat);
    hand.turnId = next.player.id;
    hand.turnDeadline = this._deadlineFor(next.player, now);
  }

  _settleHand(reason, now = this.now(), options = {}) {
    const hand = this.hand;
    if (!hand) return;
    const active = this._activeEntries();
    if (active.length === 0) {
      throw new Error('Cannot settle a hand without an active player');
    }
    let winner;
    let winnerEntry;
    if (options.showdown) {
      let best = null;
      for (const { player, entry } of active) {
        const evaluation = evaluateHand(entry.cards, this.settings);
        if (!best || compareEvaluated(evaluation, best.evaluation) > 0) {
          best = { player, entry, evaluation };
        }
        // A pot-cap showdown opens every player still in the hand, including
        // players who took part in an earlier compare. Folded/out players are
        // not part of `active`, so their hands stay hidden.
        entry.revealed = true;
      }
      winner = best.player;
      winnerEntry = best.entry;
    } else {
      if (active.length !== 1) return;
      winner = active[0].player;
      winnerEntry = active[0].entry;
      // The final winner is always revealed when the hand settles, including
      // a player who never looked or who won after an earlier compare. This
      // happens only after the hand ends. (Only a final-two compareFx carries
      // both hands for its synchronized showdown animation.)
      winnerEntry.revealed = true;
    }

    const winnerEvaluation = evaluateHand(winnerEntry.cards, this.settings);
    const bonusPerPlayer = WIN_HAND_BONUS[winnerEvaluation.displayName] || 0;
    const bonusPayerIds = [];
    for (const [id] of hand.players) {
      if (id !== winner.id && this.findPlayer(id)) bonusPayerIds.push(id);
    }
    const bonusAmount = bonusPerPlayer * bonusPayerIds.length;
    const bonus = {
      handName: bonusPerPlayer > 0 ? winnerEvaluation.displayName : null,
      perPlayer: bonusPerPlayer,
      amount: bonusAmount,
      payerIds: bonusPayerIds,
    };

    const winnerScoreBefore = winner.score;
    for (const id of bonusPayerIds) {
      this.findPlayer(id).score -= bonusPerPlayer;
    }
    winner.score += hand.pot + bonusAmount;
    const winnerScoreAfter = winner.score;

    const deltas = {};
    const privateCards = {};
    const reveals = {};
    const foldedIds = [];
    const outIds = [];
    const comparedIds = [];
    const chipAmounts = [];
    for (const [id, entry] of hand.players) {
      const player = this.findPlayer(id);
      if (!player) continue;
      deltas[id] = player.score - entry.handStartScore;
      privateCards[id] = entry.cards.map((card) => ({ r: card.r, s: card.s }));
      for (const amount of entry.paidChips) chipAmounts.push(amount);
      if (entry.folded) foldedIds.push(id);
      if (entry.out) outIds.push(id);
      if (entry.compared) comparedIds.push(id);
      if (entry.revealed) {
        const evaluation = evaluateHand(entry.cards, this.settings);
        reveals[id] = {
          cards: entry.cards.map((card) => ({ r: card.r, s: card.s })),
          handName: evaluation.displayName,
        };
      }
    }

    const result = {
      handNo: this.handNo,
      winnerId: winner.id,
      winnerName: winner.name,
      pot: hand.pot,
      reason,
      deltas,
      reveals,
      foldedIds,
      outIds,
      privateCards,
      endedAt: now,
      forcedBlindRounds: hand.blindRounds,
      roundsPlayed: hand.roundNo,
      award: hand.pot + bonusAmount,
      bonus,
      winnerScoreBefore,
      winnerScoreAfter,
      chipAmounts,
      comparedIds,
      settledAt: now,
      collectMs: this.timings.settleCollectMs,
      revealMs: this.timings.settleRevealMs,
      collectEndsAt: now + this.timings.settleCollectMs,
      revealEndsAt: now + this.timings.settleCollectMs + this.timings.settleRevealMs,
    };

    this.result = result;
    this.hand = null;
    // Every settlement, including the last hand of a match, first plays the
    // timed collect/reveal presentation. tick() advances the phase only after
    // revealEndsAt, so the next hand can never start before the animation has
    // finished (A5).
    this.phase = 'settling';
    const bonusText = bonusAmount > 0
      ? `，${bonus.handName}奖励 +${bonusAmount}（其他 ${bonusPayerIds.length} 人各 -${bonusPerPlayer}）`
      : '';
    this.pushLog('settle', `${winner.name} 赢得底池 ${hand.pot}（${reason}）${bonusText}`);
  }

  _finishSettlement(now = this.now()) {
    if (this.phase !== 'settling' || !this.result) return false;
    if (this.handNo >= this.settings.totalHands) {
      this.phase = 'matchEnd';
      const top = [...this.players].sort((a, b) => b.score - a.score)[0];
      if (top) {
        this.pushLog('match', `${this.settings.totalHands} 局全部结束，${top.name} 以 ${top.score} 分暂列第一`);
      }
      return true;
    }
    // The full reveal has finished. Wait for seated players to ready up;
    // nobody is automatically carried into the next hand.
    this.phase = 'preparing';
    this.result = null;
    this.readyIds = new Set();
    this.readyStartedAt = null;
    this.readyDeadline = null;
    this.pushLog('system', '进入准备阶段：所有在座玩家默认未准备；至少 2 人准备后开始 15 秒倒计时，全员准备立即开局');
    return true;
  }

  _autoFold(now) {
    const hand = this.hand;
    if (!hand) return false;
    const playerId = hand.turnId;
    const entry = hand.players.get(playerId);
    const player = this.findPlayer(playerId);
    if (!player || !entry || entry.folded || entry.out) {
      const fallback = this._activeEntries()[0];
      if (fallback) {
        hand.turnId = fallback.player.id;
        hand.turnDeadline = this._deadlineFor(fallback.player, now);
        return true;
      }
      return false;
    }
    entry.folded = true;
    entry.lastAction = '超时弃牌';
    this.pushLog('timeout', `${player.name} 超时，自动弃牌`);
    this._finishTurn(playerId, now);
    return true;
  }

  tick(now = this.now()) {
    let changed = false;

    if (this.hand && this.hand.compareFx) {
      // The compare animation freezes turn timeouts and all player actions.
      if (now >= this.hand.compareFx.endsAt) {
        if (this._resolveCompareFx(now)) changed = true;
      }
    } else if (this.hand && this.hand.turnDeadline != null && now >= this.hand.turnDeadline) {
      if (this._autoFold(now)) changed = true;
    }

    if (!this.hand) {
      if (this.phase === 'settling' && this.result && now >= this.result.revealEndsAt) {
        if (this._finishSettlement(now)) changed = true;
      } else if (this.phase === 'preparing' && this.readyDeadline !== null && now >= this.readyDeadline) {
        const readyPlayers = this._sortedPlayers().filter((p) => this.readyIds.has(p.id));
        if (readyPlayers.length >= 2) {
          this.pushLog(
            'ready',
            `准备倒计时结束：${readyPlayers.length} 名已准备玩家开始第 ${this.handNo + 1} 局，其余在座玩家本局轮空`,
          );
          this._beginHand(this.nextBlindRounds, now, new Set(readyPlayers.map((p) => p.id)));
          changed = true;
        } else {
          // Defensive recovery; all normal ready/unready/leave paths already
          // cancel the countdown as soon as ready count drops below two.
          this.readyIds = new Set(readyPlayers.map((p) => p.id));
          this.readyStartedAt = null;
          this.readyDeadline = null;
          changed = true;
        }
      }
    }

    if (this.hostId) {
      const host = this.findPlayer(this.hostId);
      if (host && !host.connected && this.hostDisconnectedAt == null) {
        this.hostDisconnectedAt = now;
      }
      if (
        this.hostDisconnectedAt != null
        && host
        && !host.connected
        && now - this.hostDisconnectedAt >= HOST_GRACE_MS
      ) {
        const connected = this._sortedPlayers().filter((p) => p.connected && p.id !== host.id);
        const nextHost = connected.find((p) => p.seat > host.seat) || connected[0];
        if (nextHost) {
          this.hostId = nextHost.id;
          this.hostDisconnectedAt = null;
          this.pushLog('system', `房主掉线超过 15 秒，${nextHost.name} 成为新房主`);
          changed = true;
        }
      }
      if (host && host.connected) this.hostDisconnectedAt = null;
    }

    return changed;
  }

  // ---------------------------------------------------------------------------
  // State for one viewer
  // ---------------------------------------------------------------------------

  _playerState(player, viewerId) {
    const entry = this.hand ? this.hand.players.get(player.id) : null;
    const reveal = this.result && this.result.reveals
      ? this.result.reveals[player.id]
      : null;

    let cards = null;
    let handName = null;
    if (entry) {
      const canSeeOwn = player.id === viewerId && entry.looked && !entry.compareHidden;
      if (entry.revealed || canSeeOwn) {
        cards = entry.cards.map((card) => ({ r: card.r, s: card.s }));
        handName = evaluateHand(entry.cards, this.settings).displayName;
      }
    } else if (reveal) {
      cards = reveal.cards.map((card) => ({ r: card.r, s: card.s }));
      handName = reveal.handName;
    } else if (
      this.result
      && player.id === viewerId
      && this.result.privateCards
      && this.result.privateCards[player.id]
      && !(this.result.comparedIds || []).includes(player.id)
    ) {
      const ownCards = this.result.privateCards[player.id];
      cards = ownCards.map((card) => ({ r: card.r, s: card.s }));
      handName = evaluateHand(ownCards, this.settings).displayName;
    }

    let delta = 0;
    if (entry) {
      delta = player.score - entry.handStartScore;
    } else if (this.result && this.result.deltas && player.id in this.result.deltas) {
      delta = this.result.deltas[player.id];
    }

    return {
      id: player.id,
      name: player.name,
      seat: player.seat,
      score: player.score,
      connected: player.connected,
      isHost: player.id === this.hostId,
      inHand: Boolean(entry),
      ready: this.phase === 'preparing' && this.readyIds.has(player.id),
      looked: Boolean(entry && entry.looked),
      folded: Boolean(entry && entry.folded),
      out: Boolean(entry && entry.out),
      revealed: Boolean((entry && entry.revealed) || reveal),
      lastAction: entry ? entry.lastAction : null,
      paidChips: entry ? entry.paidChips.slice() : [],
      spent: entry ? entry.handStartScore - player.score : 0,
      cards,
      handName,
      delta,
    };
  }

  toState(viewerId) {
    const now = this.now();
    const hand = this.hand;
    let handState = null;

    if (hand) {
      const active = this._activeEntries();
      const meEntry = hand.players.get(viewerId);
      let me = null;
      if (meEntry) {
        const activeMe = !meEntry.folded && !meEntry.out;
        const isTurn = hand.turnId === viewerId;
        const locked = Boolean(hand.compareFx);
        const canLook = !locked && activeMe && isTurn && !meEntry.looked && hand.roundNo > hand.blindRounds;
        const targets = activeMe ? this.getCompareTargets(viewerId) : [];
        const callAmount = activeMe ? this._callAmount(meEntry) : 0;
        me = {
          inHand: true,
          active: activeMe,
          looked: meEntry.looked,
          compareHidden: Boolean(meEntry.compareHidden),
          folded: meEntry.folded,
          out: meEntry.out,
          isTurn,
          locked,
          canLook,
          canCall: !locked && activeMe && isTurn,
          canRaise: !locked && activeMe && isTurn && hand.level < MAX_CHIP_LEVEL,
          canFold: !locked && activeMe && isTurn,
          canCompare: !locked && activeMe && isTurn && targets.length > 0,
          callAmount,
          compareFee: callAmount,
          level: hand.level,
          chips: CHIP_LEVELS.map((chip, level) => ({
            level,
            amount: meEntry.looked ? chip.looked : chip.blind,
            enabled: !locked && level >= hand.level,
            isCall: level === hand.level,
          })),
          compareTargets: targets.map(({ player, entry }) => ({
            id: player.id,
            name: player.name,
            looked: entry.looked,
          })),
          lastAction: meEntry.lastAction,
        };
      }

      handState = {
        pot: hand.pot,
        level: hand.level,
        levels: CHIP_LEVELS,
        roundNo: hand.roundNo,
        forcedBlindRounds: hand.blindRounds,
        turnId: hand.turnId,
        turnDeadline: hand.turnDeadline,
        activeCount: active.length,
        me,
      };
    }

    const publicResult = this.result
      ? {
        handNo: this.result.handNo,
        winnerId: this.result.winnerId,
        winnerName: this.result.winnerName,
        pot: this.result.pot,
        reason: this.result.reason,
        deltas: { ...this.result.deltas },
        foldedIds: [...(this.result.foldedIds || [])],
        outIds: [...(this.result.outIds || [])],
        reveals: Object.fromEntries(
          Object.entries(this.result.reveals).map(([id, reveal]) => [
            id,
            {
              cards: reveal.cards.map((card) => ({ r: card.r, s: card.s })),
              handName: reveal.handName,
            },
          ]),
        ),
        endedAt: this.result.endedAt,
        forcedBlindRounds: this.result.forcedBlindRounds,
        roundsPlayed: this.result.roundsPlayed,
        award: this.result.award,
        bonus: this.result.bonus
          ? {
            handName: this.result.bonus.handName,
            perPlayer: this.result.bonus.perPlayer,
            amount: this.result.bonus.amount,
            payerIds: [...this.result.bonus.payerIds],
          }
          : { handName: null, perPlayer: 0, amount: 0, payerIds: [] },
        winnerScoreBefore: this.result.winnerScoreBefore,
        winnerScoreAfter: this.result.winnerScoreAfter,
        chipAmounts: [...(this.result.chipAmounts || [])],
        comparedIds: [...(this.result.comparedIds || [])],
        settledAt: this.result.settledAt,
        collectMs: this.result.collectMs,
        revealMs: this.result.revealMs,
        collectEndsAt: this.result.collectEndsAt,
        revealEndsAt: this.result.revealEndsAt,
      }
      : null;

    const publicCompareFx = hand && hand.compareFx
      ? {
        id: hand.compareFx.id,
        handNo: hand.compareFx.handNo,
        actorId: hand.compareFx.actorId,
        targetId: hand.compareFx.targetId,
        winnerId: hand.compareFx.winnerId,
        loserId: hand.compareFx.loserId,
        startedAt: hand.compareFx.startedAt,
        endsAt: hand.compareFx.endsAt,
        durationMs: hand.compareFx.durationMs,
        // Only the final-two duel carries the two real hands. Ordinary
        // compares with three or more active players keep the exact same
        // payload as before: no cards, no hand names, no strength.
        ...(hand.compareFx.hands ? {
          showdown: true,
          hands: Object.fromEntries(
            Object.entries(hand.compareFx.hands).map(([id, handReveal]) => [
              id,
              {
                cards: handReveal.cards.map((card) => ({ r: card.r, s: card.s })),
                handName: handReveal.handName,
                isWinner: handReveal.isWinner,
              },
            ]),
          ),
        } : {}),
      }
      : null;

    const preparing = this.phase === 'preparing';
    const publicReady = {
      seatedCount: this.players.length,
      readyCount: preparing ? this.readyIds.size : 0,
      myReady: preparing && this.readyIds.has(viewerId),
      deadline: preparing ? this.readyDeadline : null,
      startedAt: preparing ? this.readyStartedAt : null,
      durationMs: this.timings.readyCountdownMs,
      minReadyPlayers: 2,
    };

    return {
      code: this.code,
      phase: this.phase,
      handNo: this.handNo,
      totalHands: this.settings.totalHands,
      settings: { ...this.settings },
      hostId: this.hostId,
      nextBlindRounds: this.nextBlindRounds,
      dealerId: this.dealerId,
      maxPlayers: MAX_PLAYERS,
      maxBlindRounds: MAX_BLIND_ROUNDS,
      myId: viewerId,
      serverNow: now,
      onlineCount: this.players.filter((p) => p.connected).length,
      players: this._sortedPlayers().map((p) => this._playerState(p, viewerId)),
      hand: handState,
      compareFx: publicCompareFx,
      ready: publicReady,
      voiceEvents: this.voiceEvents.slice(-20).map((event) => ({ ...event })),
      result: publicResult,
      logs: this.logs.slice(-60),
    };
  }
}

module.exports = {
  Room,
  GameError,
  MAX_PLAYERS,
  MAX_TOTAL_HANDS,
  MAX_BET,
  MAX_BLIND_ROUNDS,
  CHIP_LEVELS,
  MAX_CHIP_LEVEL,
  TURN_MS,
  OFFLINE_TURN_MS,
  READY_COUNTDOWN_MS,
  HOST_GRACE_MS,
  WIN_HAND_BONUS,
  speechTextForAmount,
  DEFAULT_SETTINGS,
  SETTLE_COLLECT_MS,
  SETTLE_REVEAL_MS,
  COMPARE_FX_MS,
};
