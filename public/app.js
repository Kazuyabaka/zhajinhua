'use strict';

(() => {
  const SUIT_CHARS = ['♠', '♥', '♣', '♦'];
  const RANK_LABELS = {
    2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8',
    9: '9', 10: '10', 11: 'J', 12: 'Q', 13: 'K', 14: 'A',
  };
  const COMPARE_POLICY_LABELS = {
    any: '任意玩家都可比牌',
    looked: '比牌前必须先看牌',
    separate: '多于两家时只能与看牌状态相同的玩家比牌',
  };
  const CHIP_LEVELS = [
    { level: 0, blind: 10, looked: 20 },
    { level: 1, blind: 20, looked: 50 },
    { level: 2, blind: 50, looked: 100 },
    { level: 3, blind: 100, looked: 200 },
  ];
  const HAND_RANK_CLASSES = {
    散牌: 'rank-low',
    对子: 'rank-low',
    顺子: 'rank-low',
    金花: 'rank-flush',
    同花顺: 'rank-straight-flush',
    豹子: 'rank-triple',
    235: 'rank-special',
  };
  const WAGER_CHIP_CLASSES = {
    10: 'chip-silver',
    20: 'chip-azure',
    50: 'chip-violet',
    100: 'chip-indigo',
    200: 'chip-gold',
  };
  const CHIP_SPARK_COLORS = {
    10: '#eef4ff',
    20: '#7dd3ff',
    50: '#d2a8ff',
    100: '#9fb8ff',
    200: '#ffe083',
  };
  const STORAGE = {
    sessions: 'zjh_sessions_v1',
    current: 'zjh_current_room_v1',
    name: 'zjh_name_v1',
    sound: 'zjh_sound_v1',
  };

  const S = {
    sessions: {},
    code: null,
    token: null,
    playerId: null,
    state: null,
    stateFingerprint: null,
    pollTimer: null,
    polling: false,
    clockOffset: 0,
    ui: {
      name: '',
      createName: '',
      joinName: '',
      joinCode: '',
      bootError: '',
      modal: null,
      settingsDraft: null,
      settingsDirty: false,
      blindDraft: null,
      pending: false,
      leaving: false,
      authBusy: false,
      connectionLost: false,
      soundEnabled: true,
      dealing: false,
      lookReveal: false,
      lookRevealTimer: null,
      settleTimer: null,
      settleRollFrame: null,
      settleRollKey: null,
      collectFxKey: null,
      compareTimer: null,
      compareTargeting: false,
      chipOffsets: {},
      lastVoiceEventId: null,
    },
  };

  const numberFormatter = new Intl.NumberFormat('zh-CN');

  // ---------------------------------------------------------------------------
  // Small utilities
  // ---------------------------------------------------------------------------

  function esc(value) {
    return String(value === null || value === undefined ? '' : value).replace(
      /[&<>"']/g,
      (character) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      }[character]),
    );
  }

  function fmt(value) {
    return numberFormatter.format(Number(value) || 0);
  }

  function fmtSigned(value) {
    const number = Number(value) || 0;
    return `${number > 0 ? '+' : ''}${numberFormatter.format(number)}`;
  }

  function scoreClass(value) {
    const number = Number(value) || 0;
    if (number > 0) return 'is-positive';
    if (number < 0) return 'is-negative';
    return 'is-zero';
  }

  function handRankClass(handName) {
    return HAND_RANK_CLASSES[handName] || 'rank-low';
  }

  function settlementBonusInfo(result) {
    const bonus = result && result.bonus;
    if (!bonus) return null;
    const amount = Number(bonus.amount) || 0;
    const perPlayer = Number(bonus.perPlayer) || 0;
    const payerIds = Array.isArray(bonus.payerIds) ? bonus.payerIds : [];
    if (amount <= 0 || perPlayer <= 0 || !bonus.handName || payerIds.length === 0) return null;
    return {
      handName: bonus.handName,
      amount,
      perPlayer,
      payerIds,
    };
  }

  function settlementBonusHTML(result, state) {
    const bonus = settlementBonusInfo(result);
    if (!bonus) return '';
    const payers = bonus.payerIds
      .map((id) => playerById(state, id))
      .filter(Boolean);
    const payerNames = payers.map((player) => player.name).join('、');
    const description = `${bonus.handName}奖励：底池 +${fmt(result.pot)}；其余 ${bonus.payerIds.length} 名玩家各扣 ${fmt(bonus.perPlayer)}，共 ${fmt(bonus.amount)} 分全部加给赢家`;
    return `<div class="settle-bonus-detail" role="note" aria-label="${esc(description)}"${payerNames ? ` title="${esc(`扣分玩家：${payerNames}`)}` : ''}>
      <span class="settle-bonus-title">${esc(bonus.handName)}奖励</span>
      <span class="settle-bonus-part">底池 <b>+${fmt(result.pot)}</b></span>
      <span class="settle-bonus-part">其余 ${bonus.payerIds.length} 人各扣 <b>${fmt(bonus.perPlayer)}</b></span>
      <span class="settle-bonus-part is-total">赢家奖励 <b>+${fmt(bonus.amount)}</b></span>
    </div>`;
  }

  function wagerChipGroups(amounts) {
    const counts = new Map();
    for (const raw of amounts || []) {
      const source = raw && typeof raw === 'object' ? raw : { amount: raw };
      const amount = Number(source.amount);
      if (!amount) continue;
      let group = counts.get(amount);
      if (!group) {
        group = { amount, count: 0, keys: [] };
        counts.set(amount, group);
      }
      group.count += 1;
      group.keys.push(source.chipKey || null);
    }
    return [...counts.values()].sort((a, b) => b.amount - a.amount);
  }

  function chipScatterLayout(count) {
    const total = Math.max(1, Math.floor(count));
    const maxRadius = total <= 1 ? 0 : Math.min(0.6 * Math.sqrt(total - 1), 3.2);
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    const random = (seed) => {
      const value = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
      return value - Math.floor(value);
    };
    const positions = [];
    let extentX = 0.5;
    let extentY = 0.5;
    for (let index = 0; index < total; index += 1) {
      const radius = maxRadius * Math.sqrt((index + 0.5) / total);
      const angle = 0.7 + goldenAngle * index;
      const x = Math.cos(angle) * radius + (random(index * 3 + 1) - 0.5) * 0.22;
      const y = Math.sin(angle) * radius * 0.82 + (random(index * 3 + 2) - 0.5) * 0.2;
      positions.push({
        x,
        y,
        rotation: (random(index * 3 + 3) - 0.5) * 24,
        zIndex: 1 + Math.floor(random(index * 3 + 4) * 1000),
      });
      extentX = Math.max(extentX, Math.abs(x) + 0.5);
      extentY = Math.max(extentY, Math.abs(y) + 0.5);
    }
    return {
      positions,
      width: extentX * 2 + 0.14,
      height: extentY * 2 + 0.14,
    };
  }

  function wagerChipPileHTML(amounts, extraClass = '', label = '桌面筹码') {
    const groups = wagerChipGroups(amounts);
    if (!groups.length) return '';
    const total = groups.reduce((sum, group) => sum + group.amount * group.count, 0);
    const summary = `${groups.map((group) => `${fmt(group.amount)} 分${group.count > 1 ? ` ${group.count} 枚` : ''}`).join('、')}，共 ${fmt(total)} 分（不含底注）`;
    const tokens = [];
    for (const group of groups) {
      const color = WAGER_CHIP_CLASSES[group.amount] || 'chip-generic';
      for (let copy = 0; copy < group.count; copy += 1) {
        tokens.push({ amount: group.amount, color, chipKey: group.keys[copy] || null });
      }
    }
    const scatter = chipScatterLayout(tokens.length);
    const chips = tokens.map((token, index) => {
      const position = scatter.positions[index];
      const offset = token.chipKey && S.ui.chipOffsets ? S.ui.chipOffsets[token.chipKey] : null;
      const offsetStyle = offset && Number.isFinite(offset.x) && Number.isFinite(offset.y)
        ? `;translate:${offset.x.toFixed(2)}px ${offset.y.toFixed(2)}px`
        : '';
      return `<span class="seat-chip ${token.color}"${token.chipKey ? ` data-chip-key="${esc(token.chipKey)}"` : ''} style="--dx:${position.x.toFixed(3)};--dy:${position.y.toFixed(3)};--rot:${position.rotation.toFixed(1)}deg;z-index:${position.zIndex}${offsetStyle}"><span class="seat-chip-value">${fmt(token.amount)}</span></span>`;
    }).join('');
    const classes = ['seat-chip-pile', extraClass].filter(Boolean).join(' ');
    return `<div class="${classes}" style="--pile-w:${scatter.width.toFixed(3)};--pile-h:${scatter.height.toFixed(3)}" role="img" aria-label="${esc(`${label}：${summary}`)}" title="${esc(`${label}：${summary}`)}">${chips}</div>`;
  }

  function tableChipAmounts(state) {
    const amounts = [];
    for (const player of state.players || []) {
      if (Array.isArray(player.paidChips)) {
        player.paidChips.forEach((amount, index) => {
          amounts.push({ amount, chipKey: `${player.id}:${index}` });
        });
      }
    }
    return amounts;
  }

  function timeText(timestamp) {
    try {
      return new Date(timestamp).toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  }

  function dateTimeText(timestamp) {
    const date = new Date(Number(timestamp));
    if (Number.isNaN(date.getTime())) return '—';
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function cleanCodeInput(value) {
    return String(value || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 4);
  }

  function initialChar(name) {
    const characters = Array.from(String(name || '').trim());
    return characters.length ? characters[0] : '?';
  }

  function shareUrl(code) {
    return `${location.origin}/?room=${encodeURIComponent(code)}`;
  }

  function isResultPhase(state) {
    return state.phase === 'settling' || state.phase === 'betweenHands' || state.phase === 'matchEnd';
  }

  function isSettling(state) {
    return Boolean(state) && state.phase === 'settling';
  }

  function settlementStage(state = S.state) {
    if (!state || state.phase !== 'settling' || !state.result) return null;
    return serverNow() < Number(state.result.collectEndsAt) ? 'collect' : 'reveal';
  }

  function settlementResultKey(result) {
    return result ? `${result.handNo}:${result.settledAt}` : '';
  }

  function myPlayer(state) {
    return state.players.find((player) => player.id === state.myId) || null;
  }

  function playerById(state, id) {
    return state.players.find((player) => player.id === id) || null;
  }

  // ---------------------------------------------------------------------------
  // Storage
  // ---------------------------------------------------------------------------

  function readSessions() {
    try {
      const raw = localStorage.getItem(STORAGE.sessions);
      const parsed = raw ? JSON.parse(raw) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const valid = {};
      for (const [code, session] of Object.entries(parsed)) {
        if (
          /^[A-Z0-9]{4}$/.test(code)
          && session
          && typeof session.token === 'string'
          && typeof session.name === 'string'
        ) {
          valid[code] = session;
        }
      }
      return valid;
    } catch {
      return {};
    }
  }

  function saveSessions() {
    try {
      localStorage.setItem(STORAGE.sessions, JSON.stringify(S.sessions));
    } catch {
      // Storage can be unavailable (private browsing / quota). The game still
      // works for this page load.
    }
  }

  function getCurrentRoom() {
    try {
      return localStorage.getItem(STORAGE.current) || '';
    } catch {
      return '';
    }
  }

  function setCurrentRoom(code) {
    try {
      if (code) localStorage.setItem(STORAGE.current, code);
      else localStorage.removeItem(STORAGE.current);
    } catch {
      // Ignore.
    }
  }

  function getSavedName() {
    try {
      return localStorage.getItem(STORAGE.name) || '';
    } catch {
      return '';
    }
  }

  function saveName(name) {
    try {
      localStorage.setItem(STORAGE.name, name);
    } catch {
      // Ignore.
    }
  }

  // ---------------------------------------------------------------------------
  // API
  // ---------------------------------------------------------------------------

  async function api(path, body) {
    let response;
    try {
      response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      const error = new Error('网络连接失败，请检查网络');
      throw error;
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok || !data || data.ok !== true) {
      const error = new Error((data && data.error) || `请求失败（${response.status}）`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  // ---------------------------------------------------------------------------
  // Toasts and connection banner
  // ---------------------------------------------------------------------------

  function toast(message, kind = 'info') {
    const container = document.getElementById('toasts');
    if (!container) return;
    const element = document.createElement('div');
    element.className = `toast ${kind}`;
    element.textContent = message;
    container.appendChild(element);
    while (container.children.length > 4) container.removeChild(container.firstElementChild);
    setTimeout(() => {
      element.classList.add('is-leaving');
      setTimeout(() => element.remove(), 260);
    }, 3200);
  }

  function setConnectionLost(lost) {
    if (S.ui.connectionLost === lost) return;
    S.ui.connectionLost = lost;
    const banner = document.getElementById('conn-banner');
    if (banner) banner.classList.toggle('is-visible', lost);
  }

  async function copyText(text, successMessage) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        toast(successMessage, 'success');
        return;
      }
    } catch {
      // Fall through to the old copy path.
    }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.focus();
      area.select();
      area.setSelectionRange(0, text.length);
      const copied = document.execCommand('copy');
      area.remove();
      if (copied) {
        toast(successMessage, 'success');
        return;
      }
    } catch {
      // Ignore and show the manual-copy fallback below.
    }
    toast(`复制失败，请手动复制：${text}`, 'error');
  }

  // ---------------------------------------------------------------------------
  // Card rendering
  // ---------------------------------------------------------------------------

  function cardHTML(card, extraClass = '') {
    const rank = RANK_LABELS[card.r] || '?';
    const suit = SUIT_CHARS[card.s] || '';
    const red = card.s === 1 || card.s === 3;
    const wide = card.r === 10 ? ' is-wide-rank' : '';
    return `<span class="card ${red ? 'is-red' : 'is-black'} ${extraClass}">
      <span class="card-rank${wide}">${rank}</span>
      <span class="card-suit">${suit}</span>
    </span>`;
  }

  function cardBackHTML(extraClass = '') {
    return `<span class="card is-back ${extraClass}" aria-hidden="true"><span class="card-back-mark">♠</span></span>`;
  }

  function cardsRowHTML(cards, cardClass) {
    const ordered = [...(cards || [])].sort((a, b) => (b.r - a.r) || (a.s - b.s));
    return `<div class="mini-cards">${ordered.map((card) => cardHTML(card, cardClass)).join('')}</div>`;
  }

  function hiddenCardsRowHTML(cardClass, muted = false) {
    return `<div class="mini-cards ${muted ? 'is-muted' : ''}">${[0, 1, 2]
      .map(() => cardBackHTML(cardClass))
      .join('')}</div>`;
  }

  function avatarHTML(name, seat, extraClass = '') {
    const tone = Number(seat || 0) % 6;
    return `<span class="avatar avatar-tone-${tone} ${extraClass}" aria-hidden="true">${esc(initialChar(name))}</span>`;
  }

  function badgesFor(player, state) {
    const badges = [];
    if (!player.connected) badges.push(['离线', 'badge-offline']);
    const phase = state.phase;
    if (phase === 'playing') {
      if (player.folded) badges.push(['已弃牌', 'badge-muted']);
      else if (player.out) badges.push(['比牌失败', 'badge-danger']);
      else if (player.inHand) {
        badges.push(player.looked ? ['已看牌', 'badge-viewed'] : ['闷牌', 'badge-blind']);
      } else {
        badges.push(['本局旁观', 'badge-muted']);
      }
      if (state.hand && state.hand.turnId === player.id) {
        badges.push(['行动中', 'badge-turn']);
      }
    } else if (isResultPhase(state) && state.result) {
      if (state.result.winnerId === player.id) badges.push(['本局赢家', 'badge-win']);
      if (player.cards && player.handName) badges.push([player.handName, 'badge-hand']);
      else if (state.result.outIds && state.result.outIds.includes(player.id)) {
        badges.push(['比牌失败', 'badge-danger']);
      } else if (state.result.comparedIds && state.result.comparedIds.includes(player.id)) {
        badges.push(['手牌保密', 'badge-muted']);
      }
      else if (state.result.deltas[player.id] === undefined) {
        badges.push(['本局旁观', 'badge-muted']);
      } else {
        badges.push(['未亮牌', 'badge-muted']);
      }
    }
    return badges;
  }

  // ---------------------------------------------------------------------------
  // Seat and player rendering
  // ---------------------------------------------------------------------------

  function seatHTML(player, state) {
    const phase = state.phase;
    const resultPhase = isResultPhase(state);
    const isTurn = phase === 'playing' && state.hand && state.hand.turnId === player.id;
    const isWinner = resultPhase && state.result && state.result.winnerId === player.id;
    const isMe = player.id === state.myId;
    const classes = [
      'seat',
      isMe ? 'is-me' : '',
      isTurn ? 'is-turn' : '',
      player.connected ? '' : 'is-offline',
      isWinner ? 'is-winner' : '',
      player.folded ? 'is-folded' : '',
      player.out ? 'is-out' : '',
    ].filter(Boolean).join(' ');

    let cardsArea = '';
    if (phase === 'playing') {
      if (player.cards) cardsArea = cardsRowHTML(player.cards, 'mini');
      else if (player.inHand) cardsArea = hiddenCardsRowHTML('mini');
    } else if (resultPhase && state.result) {
      if (player.cards) cardsArea = cardsRowHTML(player.cards, 'mini');
      else if (state.result.deltas[player.id] !== undefined) cardsArea = hiddenCardsRowHTML('mini', true);
    }

    const badges = badgesFor(player, state);
    const badgeHTML = badges
      .map(([text, className]) => `<span class="badge ${className}">${esc(text)}</span>`)
      .join('');
    const delta = resultPhase && state.result ? state.result.deltas[player.id] : undefined;
    const deltaHTML = delta !== undefined
      ? `<span class="delta-chip ${scoreClass(delta)}">${fmtSigned(delta)}</span>`
      : '';

    return `<article class="${classes}">
      <div class="seat-head">
        ${avatarHTML(player.name, player.seat)}
        <div class="seat-identity">
          <div class="seat-name">${esc(player.name)}${isMe ? '<span class="you-tag">你</span>' : ''}${player.isHost ? '<span class="host-mark" title="房主">♛</span>' : ''}${state.dealerId === player.id ? '<span class="dealer-mark" title="庄家">庄</span>' : ''}</div>
          <div class="seat-score ${scoreClass(player.score)}" title="当前净积分">${fmtSigned(player.score)}</div>
        </div>
      </div>
      ${cardsArea ? `<div class="seat-cards">${cardsArea}</div>` : ''}
      <div class="seat-foot">
        <div class="badge-row">${badgeHTML}${deltaHTML}</div>
        ${phase === 'playing' && player.lastAction ? `<div class="last-action">${esc(player.lastAction)}</div>` : ''}
      </div>
    </article>`;
  }

  function seatsGridHTML(state) {
    return `<div class="seats seats-grid">${state.players.map((player) => seatHTML(player, state)).join('')}</div>`;
  }

  function opponentsHTML(state) {
    const others = state.players.filter((player) => player.id !== state.myId);
    return `<div class="seats opponents">${others.map((player) => seatHTML(player, state)).join('')}</div>`;
  }

  // ---------------------------------------------------------------------------
  // Table pieces
  // ---------------------------------------------------------------------------

  function progressLabel(state) {
    if (state.phase === 'lobby') return '未开局';
    if (state.phase === 'preparing') return state.handNo === 0 ? '等待开局' : '准备下一局';
    if (state.phase === 'playing') return `第 ${state.handNo}/${state.totalHands} 局`;
    if (state.phase === 'settling') return `第 ${state.handNo}/${state.totalHands} 局结算`;
    if (state.phase === 'betweenHands') return `第 ${state.handNo}/${state.totalHands} 局结束`;
    return `${state.totalHands} 局结束`;
  }

  function renderTopbar(state, isHost) {
    const showManage = isHost && state.phase !== 'playing';
    return `<header class="topbar">
      <div class="topbar-left">
        <div class="brand brand-small"><span class="brand-suit">♠</span><span>炸金花</span></div>
        <button class="room-chip" type="button" data-action="copy-code" title="点击复制房间号">
          <span class="room-chip-label">房间</span>
          <span class="room-code">${esc(state.code)}</span>
          <span class="room-chip-copy">复制</span>
        </button>
        <span class="progress-chip">${esc(progressLabel(state))}</span>
      </div>
      <div class="topbar-actions">
        <button class="btn btn-ghost btn-sm" type="button" data-action="copy-link">邀请</button>
        <button class="btn btn-ghost btn-sm" type="button" data-action="open-modal" data-modal="rules">规则</button>
        <button class="btn btn-ghost btn-sm" type="button" data-action="open-modal" data-modal="log">动态</button>
        ${showManage ? '<button class="btn btn-ghost btn-sm" type="button" data-action="open-modal" data-modal="manage">管理</button>' : ''}
        <button class="btn btn-ghost btn-sm" type="button" data-action="open-modal" data-modal="leave">离开</button>
      </div>
    </header>`;
  }

  function renderInvitePanel(state) {
    return `<section class="panel invite-panel">
      <div class="invite-head">
        <div>
          <div class="eyebrow">好友邀请</div>
          <h2 class="invite-title">房间号 <span class="invite-code-inline">${esc(state.code)}</span></h2>
        </div>
        <div class="invite-stamp">${state.onlineCount}/${state.maxPlayers} 在线</div>
      </div>
      <p class="invite-desc">把房间号或邀请链接发给朋友，对方打开链接输入昵称即可入座。一桌最多 ${state.maxPlayers} 人。</p>
      <div class="invite-actions">
        <button class="btn btn-primary" type="button" data-action="copy-link">复制邀请链接</button>
        <button class="btn btn-outline" type="button" data-action="copy-code">复制房间号</button>
      </div>
      <div class="invite-link-preview" title="邀请链接">${esc(shareUrl(state.code))}</div>
    </section>`;
  }

  function settingValue(draft, settings, key) {
    if (draft && Object.prototype.hasOwnProperty.call(draft, key)) return draft[key];
    return settings[key];
  }

  function inputValueAttr(value) {
    return esc(value === undefined || value === null ? '' : String(value));
  }

  function renderSettingsForm(state) {
    const settings = state.settings;
    const draft = S.ui.settingsDraft;
    const value = (key) => settingValue(draft, settings, key);
    const comparePolicy = String(value('comparePolicy'));
    const checked = (key) => (value(key) ? ' checked' : '');
    return `<form data-form="settings" class="settings-form" autocomplete="off" novalidate>
      <div class="setting-grid">
        <label class="field">
          <span>总局数</span>
          <input class="input" data-setting="totalHands" type="number" min="1" max="100" step="1" inputmode="numeric" value="${inputValueAttr(value('totalHands'))}">
        </label>
        <label class="field">
          <span>底注（每人每局）</span>
          <input class="input" data-setting="baseBet" type="number" min="1" max="1000000" step="1" inputmode="numeric" value="${inputValueAttr(value('baseBet'))}">
        </label>
        <label class="field">
          <span>奖池封顶</span>
          <input class="input" data-setting="potCap" type="number" min="1" max="1000000" step="1" inputmode="numeric" value="${inputValueAttr(value('potCap'))}">
        </label>
        <div class="field">
          <span>比牌费</span>
          <div class="input setting-readonly">按当前档位筹码</div>
        </div>
        <label class="field setting-wide">
          <span>比牌限制</span>
          <select class="select" data-setting="comparePolicy">
            <option value="any"${comparePolicy === 'any' ? ' selected' : ''}>任意玩家都可比牌</option>
            <option value="looked"${comparePolicy === 'looked' ? ' selected' : ''}>比牌前必须先看牌</option>
            <option value="separate"${comparePolicy === 'separate' ? ' selected' : ''}>多于两家时，只能与看牌状态相同的玩家比牌</option>
          </select>
        </label>
      </div>
      <div class="setting-checks">
        <label class="check"><input type="checkbox" data-setting="special235"${checked('special235')}><span>235 吃豹子（不同花的 2、3、5 可击败豹子）</span></label>
        <label class="check"><input type="checkbox" data-setting="a23High"${checked('a23High')}><span>A23 算第二大顺子（默认算最小顺子）</span></label>
      </div>
      <p class="hint warn dirty-hint"${S.ui.settingsDirty ? '' : ' hidden'}>有尚未保存的修改，请先保存设置。</p>
      <div class="settings-footer">
        <p class="hint">底注默认 <strong>10</strong> 分/人/局；奖池达到或超过封顶后立即自动开牌；比牌费按自己当前档位的筹码计算。房间设置只能在第 1 局开始前修改。</p>
        <button class="btn btn-primary" type="submit">保存设置</button>
      </div>
    </form>`;
  }

  function renderStartControls(state, options) {
    const { nextHandNo, blindValue, disabled } = options;
    const optionsHTML = [];
    for (let rounds = 0; rounds <= state.maxBlindRounds; rounds += 1) {
      const label = rounds === 0
        ? '0 轮 · 开局即可看牌'
        : `${rounds} 轮 · 前 ${rounds} 轮强制闷牌`;
      optionsHTML.push(`<option value="${rounds}"${rounds === Number(blindValue) ? ' selected' : ''}>${label}</option>`);
    }
    return `<div class="start-box">
      <div class="start-head">
        <div>
          <div class="eyebrow">第 ${nextHandNo} / ${state.totalHands} 局</div>
          <h3 class="start-title">本局强制闷牌轮数</h3>
        </div>
        <span class="start-badge">${Number(blindValue) === 0 ? '开局可看' : `强制闷 ${Number(blindValue)} 轮`}</span>
      </div>
      <div class="start-row">
        <select id="blind-select" class="select" aria-label="本局强制闷牌轮数">${optionsHTML.join('')}</select>
        <button id="start-hand-btn" class="btn btn-primary btn-lg" type="button" data-action="start-hand"${disabled ? ' disabled' : ''}>开始第 ${nextHandNo} 局</button>
      </div>
      <p class="hint">0 轮 = 开局即可看牌；N 轮 = 前 N 轮所有仍在局中的玩家必须闷牌。每轮指每名玩家各行动一次。</p>
      <p class="hint warn dirty-hint"${S.ui.settingsDirty ? '' : ' hidden'}>请先保存房间设置。</p>
      ${disabled ? '<p class="hint warn">至少需要 2 名在线玩家才能开局。</p>' : ''}
    </div>`;
  }

  function renderHostLobbyPanel(state) {
    return `<section class="panel host-panel">
      <div class="panel-title-row">
        <div>
          <div class="eyebrow">房主设置</div>
          <h2 class="panel-title">牌局设置</h2>
        </div>
        <span class="tag">仅房主可改</span>
      </div>
      ${renderSettingsForm(state)}
      ${renderStartControls(state, {
        nextHandNo: state.handNo + 1,
        blindValue: S.ui.blindDraft === null ? state.nextBlindRounds : S.ui.blindDraft,
        disabled: state.onlineCount < 2,
      })}
    </section>`;
  }

  function renderWaitingPanel(state, context) {
    const isLobby = context === 'lobby';
    return `<section class="panel waiting-panel">
      <div class="waiting-suit" aria-hidden="true">♠</div>
      <h2 class="panel-title">${isLobby ? '等待房主开始' : '等待房主开始下一局'}</h2>
      <p class="muted">${isLobby
        ? '房主可以设置总局数、底注、封顶与比牌规则，并把每局开始前的强制闷牌轮数设好。'
        : '下一局的强制闷牌轮数由房主在开始前设置。'}</p>
      <p class="hint">${state.onlineCount < 2
        ? '目前在线人数不足 2 人，等其他朋友加入。'
        : '你已就座，稍等片刻。'}</p>
    </section>`;
  }

  function renderLobbyColumn(state, isHost) {
    return `${renderInvitePanel(state)}
      <div class="panel seats-panel">
        <div class="section-label"><span>已入座</span><span>${state.onlineCount}/${state.maxPlayers} 在线</span></div>
        ${seatsGridHTML(state)}
      </div>
      ${isHost ? renderHostLobbyPanel(state) : renderWaitingPanel(state, 'lobby')}`;
  }

  function renderPotStrip(state) {
    const hand = state.hand;
    if (!hand) return '';
    const turnPlayer = playerById(state, hand.turnId);
    const amMe = hand.turnId === state.myId;
    let blindText;
    if (hand.forcedBlindRounds === 0) {
      blindText = '开局可看牌';
    } else if (hand.roundNo <= hand.forcedBlindRounds) {
      blindText = `强制闷牌 · 第 ${hand.roundNo}/${hand.forcedBlindRounds} 轮`;
    } else {
      blindText = '强制闷牌结束 · 可随时看牌';
    }
    const timerHTML = hand.turnDeadline
      ? `<span class="turn-timer${amMe ? ' is-me' : ''}">${amMe ? '轮到你了' : `${esc(turnPlayer ? turnPlayer.name : '玩家')} 行动中`} · <strong data-countdown="${hand.turnDeadline}">--</strong></span>`
      : '';
    return `<section class="pot-strip">
      <div class="pot-main">
        <span class="pot-label">底池</span>
        <strong class="pot-value">${fmt(hand.pot)}</strong>
      </div>
      <div class="pot-stats">
        <div class="pot-stat"><span>当前单注</span><strong>${fmt(hand.currentStake)}</strong></div>
        <div class="pot-stat"><span>轮次</span><strong>第 ${hand.roundNo} 轮</strong></div>
        <div class="pot-stat pot-stat-rule"><span>闷牌规则</span><strong>${esc(blindText)}</strong></div>
      </div>
      <div class="pot-turn">${timerHTML}</div>
    </section>`;
  }

  function renderSelfPanel(state, me) {
    if (!me) return '';
    const hand = state.hand;
    const mine = hand ? hand.me : null;
    const inHand = Boolean(mine && mine.inHand);
    const active = Boolean(mine && mine.active);
    const isTurn = Boolean(mine && mine.isTurn && active);
    const canLook = Boolean(mine && mine.canLook);
    let cardsHTML = '';
    if (me.cards && me.cards.length === 3) {
      cardsHTML = me.cards.map((card) => cardHTML(card, 'big')).join('');
    } else if (inHand) {
      cardsHTML = [0, 1, 2].map(() => cardBackHTML('big')).join('');
    }

    let handLabel = '本局旁观';
    if (inHand) {
      if (me.cards && me.handName) handLabel = me.handName;
      else handLabel = mine.looked ? '已看牌' : '闷牌中';
    }

    let info = '';
    if (!mine || !inHand) {
      info = '<p class="self-note">本局旁观，下一局会自动加入。</p>';
    } else if (!active) {
      info = `<p class="self-note">${mine.folded ? '你已弃牌' : '你已比牌出局'}，等待本局结束。</p>`;
    } else if (!mine.looked) {
      info = `<p class="self-note">闷牌跟注 <strong>${fmt(mine.callAmount)}</strong> 分，看牌后跟注 <strong>${fmt(hand.currentStake)}</strong> 分。</p>`;
    } else {
      info = `<p class="self-note">已看牌，跟注 <strong>${fmt(mine.callAmount)}</strong> 分；比牌费 <strong>${fmt(mine.compareFee)}</strong> 分。</p>`;
    }

    const lookControl = '';

    const cardsClass = inHand && active ? 'self-cards' : 'self-cards is-inactive';
    const lastActionHTML = active && me.lastAction
      ? `<span class="last-action">上一步：${esc(me.lastAction)}</span>`
      : '';

    return `<section class="self-panel${isTurn ? ' is-turn' : ''}">
      <div class="self-head">
        <div class="self-id">
          ${avatarHTML(me.name, me.seat, 'avatar-lg')}
          <div>
            <div class="self-name">${esc(me.name)}<span class="you-tag">你</span>${me.isHost ? '<span class="host-mark" title="房主">♛</span>' : ''}${state.dealerId === me.id ? '<span class="dealer-mark" title="庄家">庄</span>' : ''}</div>
            <div class="self-score">积分 <strong class="${scoreClass(me.score)}">${fmtSigned(me.score)}</strong></div>
          </div>
        </div>
        <div class="self-hand-name">${esc(handLabel)}${isTurn ? '<span class="your-turn">该你了</span>' : ''}</div>
      </div>
      <div class="self-cards-row">
        <div class="${cardsClass}">${cardsHTML || '<span class="muted">无手牌</span>'}</div>
        <div class="self-side">
          ${lookControl}
          ${lastActionHTML}
        </div>
      </div>
      ${info}
    </section>`;
  }

  function renderPlayingColumn(state, me) {
    return `<div class="felt table-felt">
      ${opponentsHTML(state)}
      ${renderPotStrip(state)}
      ${renderSelfPanel(state, me)}
    </div>`;
  }

  function renderResultPanel(state, isHost) {
    const result = state.result;
    if (!result) return '';
    const winnerReveal = result.reveals[result.winnerId];
    const winnerCards = winnerReveal
      ? `<div class="winner-cards">${winnerReveal.cards.map((card) => cardHTML(card, 'mini')).join('')}</div>`
      : '';
    const winnerHand = winnerReveal ? ` · ${winnerReveal.handName}` : '';
    const nextHandNo = result.handNo + 1;
    return `<section class="panel result-panel">
      <div class="result-glow" aria-hidden="true"></div>
      <div class="result-head">
        <div>
          <div class="eyebrow">第 ${result.handNo} / ${state.totalHands} 局结束</div>
          <h2 class="result-title"><span class="winner-spark" aria-hidden="true">✦</span>${esc(result.winnerName)} 赢得底池 <span class="result-pot">${fmt(result.pot)}</span></h2>
          <p class="result-sub">${esc(result.reason)}${esc(winnerHand)}</p>
        </div>
        ${winnerCards}
      </div>
      ${isHost
        ? `<div class="result-next">${renderStartControls(state, {
          nextHandNo,
          blindValue: S.ui.blindDraft === null ? state.nextBlindRounds : S.ui.blindDraft,
          disabled: state.onlineCount < 2,
        })}</div>`
        : `<div class="result-wait muted">等待房主开始第 ${nextHandNo} 局…</div>`}
    </section>`;
  }

  function renderFinalPanel(state, isHost) {
    const result = state.result;
    const ranking = [...state.players].sort((a, b) => b.score - a.score || a.seat - b.seat);
    const topScore = ranking.length ? ranking[0].score : 0;
    const champions = ranking.filter((player) => player.score === topScore);
    let title;
    if (champions.length > 1) {
      title = `并列第一：${champions.map((player) => player.name).join('、')}`;
    } else if (champions.length === 1) {
      title = `冠军：${champions[0].name}`;
    } else {
      title = '比赛结束';
    }

    let lastScore = null;
    let lastRank = 0;
    const rankItems = ranking.map((player, index) => {
      const rank = player.score === lastScore ? lastRank : index + 1;
      lastScore = player.score;
      lastRank = rank;
      const isTop = player.score === topScore;
      const tied = ranking.filter((other) => other.score === player.score).length > 1;
      const sub = tied ? (isTop ? '并列第一' : `并列第 ${rank}`) : (isTop ? '冠军' : '');
      return `<div class="rank-item${isTop ? ' is-top' : ''}">
        <span class="rank-number">${rank}</span>
        ${avatarHTML(player.name, player.seat)}
        <div class="rank-main">
          <span class="rank-name">${esc(player.name)}${player.id === state.myId ? '<span class="you-tag">你</span>' : ''}${player.isHost ? '<span class="host-mark" title="房主">♛</span>' : ''}</span>
          <span class="rank-sub">${esc(sub)}</span>
        </div>
        <span class="rank-score ${scoreClass(player.score)}">${fmtSigned(player.score)}</span>
      </div>`;
    }).join('');

    return `<section class="panel final-panel">
      <div class="eyebrow">全部 ${state.totalHands} 局结束</div>
      <h2 class="final-title">${esc(title)}</h2>
      <p class="final-sub">${result ? `最后一局：${esc(result.winnerName)} 赢得底池 ${fmt(result.pot)}` : '感谢参与'}</p>
      <div class="rank-list">${rankItems}</div>
      <div class="final-actions">
        ${isHost
          ? `<button class="btn btn-primary btn-lg" type="button" data-action="open-modal" data-modal="reset">重开 ${state.totalHands} 局</button>`
          : '<span class="muted">等待房主开启新一轮</span>'}
      </div>
      <p class="hint">重开会清空积分并从大厅重新开始，所有在座玩家保留。</p>
    </section>`;
  }

  function renderResultColumn(state, isHost) {
    return `${isResultPhase(state) && state.phase === 'matchEnd' ? renderFinalPanel(state, isHost) : renderResultPanel(state, isHost)}
      <div class="panel seats-panel">
        <div class="section-label"><span>${state.phase === 'matchEnd' ? '最终牌桌' : '本局结算'}</span><span>第 ${state.handNo} 局</span></div>
        ${seatsGridHTML(state)}
      </div>`;
  }

  function renderSidebar(state) {
    const settings = state.settings;
    const ruleRows = [
      ['局数', `${state.totalHands} 局`],
      ['底注', fmt(settings.baseBet)],
      ['单注封顶', fmt(settings.maxBet)],
      ['闷牌跟注', '看牌注的一半'],
      ['比牌费用', '按当前档位筹码'],
      ['比牌限制', COMPARE_POLICY_LABELS[settings.comparePolicy] || settings.comparePolicy],
      ['235 吃豹子', settings.special235 ? '开启' : '关闭'],
      ['A23 顺子', settings.a23High ? '第二大' : '最小'],
    ].map(([label, value]) => `<div class="rule-row"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join('');
    const logs = state.logs.slice(-6).reverse();
    const feed = logs.map((log) => `<div class="feed-item">
      <span class="feed-time">${timeText(log.ts)}</span>
      <span class="feed-text">${esc(log.text)}</span>
    </div>`).join('');
    return `<aside class="sidebar">
      <section class="side-card">
        <div class="side-head">
          <h3>本桌规则</h3>
          <button class="link-btn" type="button" data-action="open-modal" data-modal="rules">完整规则</button>
        </div>
        <div class="rule-list">${ruleRows}</div>
      </section>
      <section class="side-card">
        <div class="side-head">
          <h3>牌局动态</h3>
          <button class="link-btn" type="button" data-action="open-modal" data-modal="log">全部</button>
        </div>
        <div class="feed">${feed || '<p class="muted">暂无动态</p>'}</div>
      </section>
      <section class="side-card side-note">
        <p>房间由房主电脑提供服务。牌局期间请保持房主设备与页面服务运行。</p>
      </section>
    </aside>`;
  }

  function renderActionDock(state) {
    const hand = state.hand;
    if (!hand || !hand.me || !hand.me.isTurn || !hand.me.active) return '';
    const mine = hand.me;
    const forcedLocked = hand.roundNo <= hand.forcedBlindRounds;
    const chips = (mine.chips || []).map((chip) => {
      const label = `${mine.looked ? '看牌' : '闷牌'}${chip.isCall ? '跟注' : '加注'} ${fmt(chip.amount)} 分`;
      const classes = [
        'bet-chip',
        chip.isCall ? 'is-call' : 'is-raise',
        chip.enabled ? '' : 'is-disabled',
      ].filter(Boolean).join(' ');
      return `<button class="${classes}" type="button" data-action="bet" data-level="${chip.level}" aria-label="${esc(label)}" title="${esc(label)}"${chip.enabled ? '' : ' disabled'}>
        <span class="bet-chip-value">${fmt(chip.amount)}</span>
        <small>${chip.isCall ? '跟' : '加'}</small>
      </button>`;
    }).join('');
    const buttons = [];
    const targeting = Boolean(S.ui.compareTargeting && mine.canCompare);
    const compareNote = mine.canCompare
      ? `${fmt(mine.compareFee)} 分`
      : (forcedLocked
        ? '强制闷牌中'
        : (!mine.looked && state.settings.comparePolicy === 'looked' ? '先看牌' : '暂无比牌对象'));
    buttons.push(`<button class="action-btn action-compare${targeting ? ' is-targeting' : ''}" type="button" data-action="open-compare" aria-pressed="${targeting}"${mine.canCompare ? '' : ' disabled'}>
      <span>${targeting ? '取消比牌' : '比牌'}</span><small>${targeting ? '点选牌桌上框出的对手' : compareNote}</small>
    </button>`);
    buttons.push(`<button class="action-btn action-fold" type="button" data-action="fold">
      <span>弃牌</span><small>放弃本局</small>
    </button>`);
    return `<div class="action-dock">
      <div class="dock-inner">
        <div class="chip-row">${chips}</div>
        <div class="dock-buttons dock-buttons-actions">${buttons.join('')}</div>
      </div>
    </div>`;
  }

  function renderSidebarWrap(state) {
    return renderSidebar(state);
  }

  function renderTableColumn(state, isHost) {
    if (state.phase === 'lobby') return renderLobbyColumn(state, isHost);
    if (state.phase === 'playing') return renderPlayingColumn(state, myPlayer(state));
    return renderResultColumn(state, isHost);
  }

  const SEAT_CLOCKWISE = [7, 4, 3, 0, 1, 2, 5, 6, 8];
  const SEAT_CONSTELLATIONS = [
    '天秤座', '狮子座', '白羊座', '武仙座', '双子座',
    '巨蟹座', '处女座', '天蝎座', '射手座',
  ];
  const ICONS = {
    menu: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
    soundOn: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9v6h4l5 4V5L9 9H5z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/><path d="M19 6a8 8 0 0 1 0 12"/></svg>',
    soundOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9v6h4l5 4V5L9 9H5z"/><path d="M17 9l4 6M21 9l-4 6"/></svg>',
    invite: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 20a6 6 0 0 0-12 0"/><path d="M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z"/><path d="M19 8v6M16 11h6"/></svg>',
  };

  function seatStatusInfo(player, state) {
    let label = '';
    let className = '';
    if (state.phase === 'preparing') {
      if (!player.connected) {
        label = player.ready ? '已准备 · 离线' : '未准备 · 离线';
        className = player.ready ? 'status-ready is-offline' : 'status-unready is-offline';
      } else {
        label = player.ready ? '已准备' : '未准备';
        className = player.ready ? 'status-ready' : 'status-unready';
      }
    } else if (state.phase === 'playing') {
      if (player.folded) {
        label = '弃牌';
        className = 'status-fold';
      } else if (player.out) {
        label = '比牌失败';
        className = 'status-out';
      } else if (!player.inHand) {
        label = '未准备';
        className = 'status-unready';
      } else if (player.looked) {
        label = player.handName || '看牌';
        className = player.handName
          ? `status-hand ${handRankClass(player.handName)}`
          : 'status-look';
      } else {
        label = '闷牌';
        className = 'status-blind';
      }
    } else if (isResultPhase(state)) {
      const result = state.result;
      const foldedAtResult = Boolean(
        result && Array.isArray(result.foldedIds) && result.foldedIds.includes(player.id),
      );
      if (foldedAtResult) {
        label = '弃牌';
        className = 'status-fold';
      } else if (result && result.winnerId === player.id) {
        label = player.handName ? `赢家·${player.handName}` : '赢家';
        className = player.handName
          ? `status-hand ${handRankClass(player.handName)}`
          : 'status-win';
      } else if (player.handName) {
        label = player.handName;
        className = `status-hand ${handRankClass(player.handName)}`;
      } else if (result && Array.isArray(result.outIds) && result.outIds.includes(player.id)) {
        label = '比牌失败';
        className = 'status-out';
      } else if (result && Array.isArray(result.comparedIds) && result.comparedIds.includes(player.id)) {
        label = '手牌保密';
        className = 'status-secret';
      } else if (result && result.deltas && Object.prototype.hasOwnProperty.call(result.deltas, player.id)) {
        label = '未亮牌';
        className = 'status-wait';
      } else {
        label = '未准备';
        className = 'status-unready';
      }
    } else if (!player.connected) {
      label = '离线';
      className = 'status-offline';
    }
    return { label, className };
  }

  function seatAvatarStamp(player, state) {
    const result = isResultPhase(state) ? state.result : null;
    const out = state.phase === 'playing'
      ? Boolean(player.out)
      : Boolean(result && Array.isArray(result.outIds) && result.outIds.includes(player.id));
    if (out) return { kind: 'out', label: '比牌失败' };
    const folded = state.phase === 'playing'
      ? Boolean(player.folded)
      : Boolean(result && Array.isArray(result.foldedIds) && result.foldedIds.includes(player.id));
    if (folded) return { kind: 'folded', label: '弃牌' };
    return null;
  }

  function seatCardsHTML(player, state, isSelf) {
    if (state.phase === 'lobby' || state.phase === 'preparing') return '';
    let cardContent = '';
    if (state.phase === 'playing') {
      if (isSelf || !player.inHand) return '';
      if (player.cards) cardContent = cardsRowHTML(player.cards, 'mini');
      else cardContent = hiddenCardsRowHTML('mini');
    } else if (player.cards) {
      cardContent = cardsRowHTML(player.cards, 'mini');
    } else if (player.inHand || (state.result && player.id in state.result.deltas)) {
      cardContent = hiddenCardsRowHTML('mini', true);
    }
    const foldedAtResult = isResultPhase(state)
      && state.result
      && Array.isArray(state.result.foldedIds)
      && state.result.foldedIds.includes(player.id);
    const folded = Boolean(player.folded || foldedAtResult);
    if (!cardContent) return '';
    return `<div class="seat-cards-wrap">
      ${cardContent ? `<div class="seat-cards${folded ? ' is-mucked' : ''}">${cardContent}</div>` : ''}
    </div>`;
  }

  function renderSeatSlot(displaySlot, physicalSeat, player, state) {
    const isSelf = state.viewerRole === 'player' && player.id === state.myId;
    const isTurn = Boolean(
      state.phase === 'playing' && state.hand && state.hand.turnId === player.id,
    );
    const isWinner = Boolean(
      state.result && state.result.winnerId === player.id,
    );
    const status = seatStatusInfo(player, state);
    let action = '';
    if (
      state.phase === 'playing'
      && player.lastAction
      && !player.folded
      && !player.out
      && player.lastAction !== status.label
    ) {
      action = player.lastAction;
    }
    const showDelta = Boolean(
      isResultPhase(state) && state.result && Number(player.delta) !== 0,
    );
    const foldedAtResult = isResultPhase(state)
      && state.result
      && Array.isArray(state.result.foldedIds)
      && state.result.foldedIds.includes(player.id);
    const outAtResult = isResultPhase(state)
      && state.result
      && Array.isArray(state.result.outIds)
      && state.result.outIds.includes(player.id);
    const avatarStamp = seatAvatarStamp(player, state);
    const canTakeSeat = state.phase === 'preparing' && (!isSelf || state.viewerRole === 'spectator');
    const compareTargets = state.phase === 'playing'
      && S.ui.compareTargeting
      && state.hand
      && state.hand.me
      && state.hand.me.isTurn
      && Array.isArray(state.hand.me.compareTargets)
      ? state.hand.me.compareTargets
      : [];
    const canComparePick = compareTargets.some((target) => target.id === player.id);
    const classes = [
      'seat-slot',
      `slot-${displaySlot}`,
      isSelf ? 'is-self' : '',
      isTurn ? 'is-turn' : '',
      !player.connected ? 'is-offline' : '',
      player.folded || player.out || foldedAtResult || outAtResult ? 'is-folded' : '',
      avatarStamp ? 'has-avatar-stamp' : '',
      state.phase === 'preparing' ? (player.ready ? 'is-ready' : 'is-unready') : '',
      canTakeSeat ? 'is-seat-target' : '',
      canComparePick ? 'is-compare-target' : '',
      isWinner ? 'is-winner' : '',
    ].filter(Boolean).join(' ');
    const seatAction = canTakeSeat
      ? ` data-action="take-seat" role="button" tabindex="0" aria-label="点击座位 ${SEAT_CONSTELLATIONS[physicalSeat % SEAT_CONSTELLATIONS.length]}（${esc(player.name)}），该座位已有人" title="该座位已有人"`
      : (canComparePick ? ` data-action="do-compare" data-target="${esc(player.id)}" role="button" tabindex="0" aria-label="选择与 ${esc(player.name)} 比牌" title="点击与 ${esc(player.name)} 比牌"` : '');
    return `<article class="${classes}" data-player-id="${esc(player.id)}" data-seat="${physicalSeat}" data-display-slot="${displaySlot}"${seatAction}>
      <div class="seat-card">
        ${canComparePick ? '<span class="compare-pick-badge" aria-hidden="true">点击比牌</span>' : ''}
        <div class="seat-avatar">
          ${avatarHTML(player.name, player.seat)}
          ${isTurn ? '<span class="turn-ring" aria-hidden="true"></span>' : ''}
          ${player.isHost ? '<span class="host-crown" title="房主">♛</span>' : ''}
          ${state.dealerId === player.id ? '<span class="dealer-mark" title="庄家">庄</span>' : ''}
          ${avatarStamp ? `<span class="seat-avatar-stamp stamp-${avatarStamp.kind}" aria-label="${esc(avatarStamp.label)}">${esc(avatarStamp.label)}</span>` : ''}
        </div>
        <div class="seat-plate">
          <div class="seat-name">${esc(player.name)}${isSelf ? '<span class="self-tag">你</span>' : ''}</div>
          <div class="seat-score ${scoreClass(player.score)}" data-score-player="${esc(player.id)}">${fmtSigned(player.score)}</div>
        </div>
        ${seatCardsHTML(player, state, isSelf)}
        ${status.label && !avatarStamp ? `<div class="seat-status ${status.className}">${esc(status.label)}</div>` : ''}
        ${action ? `<div class="seat-action">${esc(action)}</div>` : ''}
        ${showDelta ? `<div class="seat-delta ${Number(player.delta) >= 0 ? 'is-plus' : 'is-minus'}">${fmtSigned(player.delta)}</div>` : ''}
        ${!player.connected ? '<span class="seat-offline-tag">离线</span>' : ''}
      </div>
    </article>`;
  }

  function renderEmptySeat(displaySlot, physicalSeat, state) {
    const constellation = SEAT_CONSTELLATIONS[physicalSeat % SEAT_CONSTELLATIONS.length];
    const preparing = state && state.phase === 'preparing';
    if (preparing) {
      return `<article class="seat-slot is-empty is-seat-target slot-${displaySlot}" data-seat="${physicalSeat}" data-display-slot="${displaySlot}">
        <button class="empty-seat empty-seat-action" type="button" data-action="take-seat" data-seat="${physicalSeat}" title="${constellation}空位 · 点击换座/入座" aria-label="${constellation}空位，点击换座或入座">
          <span class="empty-seat-icon" aria-hidden="true">↓</span>
          <span class="empty-seat-label">${constellation}</span>
          <span class="empty-seat-cta">${state.viewerRole === 'spectator' ? '点击入座' : '点击换座'}</span>
        </button>
      </article>`;
    }
    return `<article class="seat-slot is-empty slot-${displaySlot}" data-seat="${physicalSeat}" data-display-slot="${displaySlot}">
      <button class="empty-seat" type="button" data-action="copy-link" title="空位 · 点击复制邀请链接">
        <span class="empty-seat-icon" aria-hidden="true">↓</span>
        <span class="empty-seat-label">${constellation}</span>
      </button>
    </article>`;
  }

  function renderTableRing(state) {
    const bySeat = new Map(state.players.map((player) => [player.seat, player]));
    const maxPlayers = Math.min(state.maxPlayers || 9, SEAT_CLOCKWISE.length);
    const totalSlots = state.maxPlayers || 9;
    const own = myPlayer(state);
    const host = state.players.find((player) => player.id === state.hostId) || state.players[0];
    // Each seated player sees their own avatar at the front (bottom-centre)
    // of their own table, with everyone else arranged clockwise around it.
    // Spectators have no own seat and view from the host's seat instead.
    const anchorSeat = state.viewerRole === 'player' && own && Number.isInteger(own.seat)
      ? own.seat
      : (host && Number.isInteger(host.seat) ? host.seat : 0);
    const slots = [];
    for (let physicalSeat = 0; physicalSeat < maxPlayers; physicalSeat += 1) {
      // Physical seat/constellation stay attached to the player; only the
      // on-screen ring rotates for the current viewer.
      const displaySlot = (physicalSeat - anchorSeat + totalSlots) % totalSlots;
      const player = bySeat.get(physicalSeat);
      slots.push(player
        ? renderSeatSlot(displaySlot, physicalSeat, player, state)
        : renderEmptySeat(displaySlot, physicalSeat, state));
    }
    return slots.join('');
  }

  function youWonBannerHTML(state, result) {
    if (!result || state.viewerRole !== 'player' || result.winnerId !== state.myId) return '';
    return '<div class="you-won-banner" role="status" aria-live="assertive"><span class="you-won-text">你赢了！</span></div>';
  }

  function renderSettlementCenter(state) {
    const result = state.result;
    if (!result) return '';
    const stage = settlementStage(state);
    const winner = playerById(state, result.winnerId);
    const winnerSeat = winner ? winner.seat : 0;
    const award = Number.isFinite(Number(result.award)) ? Number(result.award) : (Number(result.pot) || 0);
    const scoreBefore = Number.isFinite(Number(result.winnerScoreBefore))
      ? Number(result.winnerScoreBefore)
      : (Number(result.pot) || 0) * -1;
    const scoreAfter = Number.isFinite(Number(result.winnerScoreAfter))
      ? Number(result.winnerScoreAfter)
      : 0;
    const banner = `<div class="settle-banner">
      <span class="settle-winner-name">${esc(result.winnerName)}</span>
      <span class="settle-banner-text">赢得本局</span>
      <strong class="settle-award">+${fmt(award)}</strong>
      <span class="settle-banner-text">积分</span>
    </div>`;
    const bonusHTML = settlementBonusHTML(result, state);
    if (stage === 'collect') {
      const pile = wagerChipPileHTML(result.chipAmounts || [], 'settle-chip-pile', '收池筹码');
      return `<div class="table-center is-settling is-collect" data-settle-key="${esc(settlementResultKey(result))}">
        ${banner}
        ${bonusHTML}
        <div class="table-chip-tray settle-chip-tray">${pile}</div>
        <div class="settle-roll-line">
          <span class="settle-roll-name">${esc(result.winnerName)} 积分</span>
          <strong class="settle-rolling-score" data-score-player="${esc(result.winnerId)}">${fmtSigned(scoreBefore)}</strong>
        </div>
      </div>`;
    }
    const reveal = result.reveals && result.reveals[result.winnerId]
      ? result.reveals[result.winnerId]
      : null;
    const finalHand = state.handNo >= state.totalHands;
    let handHTML = '';
    if (reveal) {
      handHTML = `<div class="settle-hand-title">
          <span>赢家手牌</span>
          <span class="hand-rank ${handRankClass(reveal.handName)}">${esc(reveal.handName)}</span>
        </div>
        <div class="settle-hand-cards">${cardsRowHTML(reveal.cards, 'big')}</div>`;
    } else {
      // The server guarantees a winner reveal for every settlement. Never
      // fall back to a card back or a “保密” message for the final winner.
      handHTML = '<div class="settle-hand-title"><span>赢家手牌</span></div>';
    }
    return `<div class="table-center is-settling is-reveal" data-settle-key="${esc(settlementResultKey(result))}">
      ${banner}
      <div class="settle-showcase">
        <div class="settle-champion">
          <div class="settle-champion-avatar">${avatarHTML(result.winnerName, winnerSeat)}</div>
          <strong class="settle-champion-name">${esc(result.winnerName)}</strong>
          <div class="settle-champion-score" title="结算前 → 结算后">
            <span class="settle-score-before">${fmtSigned(scoreBefore)}</span>
            <span class="settle-score-arrow" aria-hidden="true">→</span>
            <strong class="settle-score-after" data-score-player="${esc(result.winnerId)}">${fmtSigned(scoreAfter)}</strong>
          </div>
          <span class="settle-champion-tag">本局赢家</span>
        </div>
        <div class="settle-hand${reveal ? ' has-reveal' : ''}">${handHTML}</div>
        ${bonusHTML}
      </div>
      <div class="settle-next">${finalHand ? '荣耀榜即将揭晓' : '下一局即将自动开始'} · <span data-countdown="${result.revealEndsAt}">--</span></div>
    </div>`;
  }

  function compareFxHTML(state) {
    const fx = state.compareFx;
    if (!fx || state.phase !== 'playing') return '';
    const startedAt = Number(fx.startedAt) || 0;
    const endsAt = Number(fx.endsAt) || (startedAt + (Number(fx.durationMs) || 0));
    const duration = Math.max(1, Number(fx.durationMs) || (endsAt - startedAt) || 1);
    const elapsed = serverNow() - startedAt;
    // Mid-animation clients resume the same server-anchored CSS timeline via a
    // negative animation delay. A client that reconnects after the timeline has
    // elapsed gets the static final frame (winner / 比牌失败) until the server's
    // next tick clears compareFx and advances the hand.
    const timelineElapsed = Number.isFinite(elapsed)
      ? Math.min(duration, Math.max(0, elapsed))
      : duration;
    const actor = playerById(state, fx.actorId);
    const target = playerById(state, fx.targetId);
    const winner = playerById(state, fx.winnerId);
    const loser = playerById(state, fx.loserId);
    const actorName = actor ? actor.name : '发起方';
    const targetName = target ? target.name : '应战方';
    const winnerName = winner ? winner.name : '胜方';
    const loserName = loser ? loser.name : '败方';
    const leftWins = fx.winnerId === fx.actorId;
    const showdown = Boolean(fx.showdown && fx.hands);
    const seed = (value) => {
      const raw = Math.sin(value * 12.9898 + 78.233) * 43758.5453;
      return raw - Math.floor(raw);
    };
    const particles = [];
    for (let index = 0; index < 12; index += 1) {
      const angle = index * 30 + (seed(index + 101) - 0.5) * 18;
      const distance = 22 + seed(index + 131) * 34;
      const size = 3 + seed(index + 151) * 4;
      const tone = ['#ffe7a0', '#ffb347', '#9fe7ff', '#d5a7ff'][Math.floor(seed(index + 167) * 4)];
      particles.push(`<i class="compare-particle is-early" style="--angle:${angle.toFixed(1)}deg;--distance:${distance.toFixed(1)}px;--size:${size.toFixed(1)}px;--spin:${((seed(index + 173) - 0.5) * 300).toFixed(0)}deg;--drift:${((seed(index + 181) - 0.5) * 120).toFixed(0)}deg;--tone:${tone}"></i>`);
    }
    for (let index = 0; index < 28; index += 1) {
      const angle = index * (360 / 28) + (seed(index + 211) - 0.5) * 12;
      const distance = 30 + seed(index + 223) * 70;
      const size = 3 + seed(index + 239) * 7;
      const tone = ['#ffe7a0', '#ffb347', '#9fe7ff', '#d5a7ff', '#fff6d8', '#ff7b7b'][Math.floor(seed(index + 251) * 6)];
      particles.push(`<i class="compare-particle is-late" style="--angle:${angle.toFixed(1)}deg;--distance:${distance.toFixed(1)}px;--size:${size.toFixed(1)}px;--spin:${((seed(index + 257) - 0.5) * 520).toFixed(0)}deg;--drift:${((seed(index + 263) - 0.5) * 210).toFixed(0)}deg;--tone:${tone}"></i>`);
    }
    const handHTML = (playerId) => {
      if (!showdown) return '';
      const reveal = fx.hands[playerId];
      if (!reveal || !Array.isArray(reveal.cards) || reveal.cards.length !== 3) return '';
      return `<div class="compare-hand">
        <span class="compare-hand-rank hand-rank ${handRankClass(reveal.handName)}">${esc(reveal.handName)}</span>
        <div class="compare-hand-cards">${cardsRowHTML(reveal.cards, 'compare-card')}</div>
      </div>`;
    };
    const sideHTML = (sideClass, role, name, seat, isWinner, playerId) => `<div class="compare-side compare-${sideClass} ${isWinner ? 'is-winner' : 'is-loser'}">
        <div class="compare-fighter">
          <span class="compare-role">${role}</span>
          <div class="compare-avatar-wrap">
            ${avatarHTML(name, seat)}
            <span class="compare-burst" aria-hidden="true"></span>
          </div>
          <strong class="compare-name">${esc(name)}</strong>
          ${handHTML(playerId)}
          <span class="compare-verdict">${isWinner ? '胜利' : '比牌失败'}</span>
        </div>
      </div>`;
    const aria = showdown
      ? `${actorName} 与 ${targetName} 进行最后两人比牌，双方亮出真实手牌，${winnerName} 胜利，${loserName} 比牌失败`
      : `${actorName} 与 ${targetName} 比牌，${winnerName} 胜利，${loserName} 比牌失败`;
    return `<div class="compare-fx ${leftWins ? 'winner-left' : 'winner-right'}${showdown ? ' is-showdown' : ''}" data-fx-id="${esc(fx.id)}" style="--fx-delay:-${timelineElapsed.toFixed(1)}ms;--fx-duration:${duration}ms" role="img" aria-label="${esc(aria)}">
      <div class="compare-fx-title"><span>比牌对决</span><small>发起方在左 · 应战方在右</small></div>
      <span class="compare-flash" aria-hidden="true"></span>
      <div class="compare-arena">
        ${sideHTML('left', '发起方', actorName, actor ? actor.seat : 0, leftWins, fx.actorId)}
        <div class="compare-clash" aria-hidden="true">
          <span class="clash-ring"></span>
          <span class="clash-ring is-second"></span>
          <span class="clash-ring is-third"></span>
          <span class="clash-core"></span>
          <span class="clash-star">✦</span>
          <span class="compare-particles">${particles.join('')}</span>
        </div>
        ${sideHTML('right', '应战方', targetName, target ? target.seat : 1, !leftWins, fx.targetId)}
      </div>
      <div class="compare-result-line">${esc(winnerName)} <b>胜利</b> · ${esc(loserName)} <b>比牌失败</b></div>
    </div>`;
  }

  function renderTableCenter(state) {
    if (state.phase === 'playing' && state.hand) {
      const hand = state.hand;
      const turnPlayer = playerById(state, hand.turnId);
      const tableChips = wagerChipPileHTML(tableChipAmounts(state), 'table-chip-pile', '桌面筹码');
      const turnText = hand.turnId === state.myId
        ? '轮到你行动'
        : `${turnPlayer ? esc(turnPlayer.name) : '玩家'} 行动中`;
      return `<div class="table-center is-playing">
        <div class="pot-pill">
          <span class="pot-chip-icon" aria-hidden="true"></span>
          <span class="pot-caption">底池</span>
          <strong class="pot-value">${fmt(hand.pot)}</strong>
        </div>
        <div class="table-chip-tray">${tableChips}</div>
        <div class="table-turn">${turnText} · <span data-countdown="${hand.turnDeadline}">--</span></div>
      </div>`;
    }
    if (isSettling(state) && state.result) {
      return renderSettlementCenter(state);
    }
    if (state.phase === 'preparing') {
      const readyCount = Number(state.ready && state.ready.readyCount) || 0;
      const seatedCount = Number(state.ready && state.ready.seatedCount) || state.players.length;
      return `<div class="table-center is-preparing">
        <div class="prepare-plaque">
          <span class="prepare-plaque-kicker">${state.handNo === 0 ? '等待首局' : `第 ${state.handNo + 1} / ${state.totalHands} 局`}</span>
          <strong class="prepare-plaque-title">准备阶段</strong>
          <span class="prepare-plaque-count"><b>${readyCount}</b> / ${seatedCount} 人已准备</span>
          ${state.ready && state.ready.deadline ? `<span class="prepare-plaque-timer"><span class="prepare-countdown" data-countdown="${state.ready.deadline}">--</span> 后开始</span>` : ''}
        </div>
      </div>`;
    }
    if (isResultPhase(state) && state.result) {
      const result = state.result;
      return `<div class="table-center is-result">
        <div class="pot-pill">
          <span class="pot-chip-icon" aria-hidden="true"></span>
          <span class="pot-caption">${state.phase === 'matchEnd' ? '终局' : '本局底池'}</span>
          <strong class="pot-value">${fmt(result.pot)}</strong>
        </div>
        <div class="table-meta">${esc(result.winnerName)} 赢得本局</div>
      </div>`;
    }
    return `<div class="table-center is-lobby">
      <div class="center-plaque">
        <span class="center-plaque-title">炸金花</span>
        <span class="center-plaque-note">${state.players.length}/9 已入座 · 等待开局</span>
      </div>
    </div>`;
  }

  function renderTableStage(state) {
    return `<section class="table-stage" aria-label="炸金花牌桌">
      <div class="table-oval" aria-hidden="true">
        <div class="table-watermark">炸金花</div>
      </div>
      ${renderTableRing(state)}
      ${renderTableCenter(state)}
      ${state.phase === 'playing' ? compareFxHTML(state) : ''}
    </section>`;
  }

  function renderGameTopbar(state) {
    const spectating = state.viewerRole === 'spectator';
    const canStandUp = !spectating && state.phase === 'preparing';
    const soundEnabled = S.ui.soundEnabled !== false;
    const count = Number(state.spectatorCount) || 0;
    const roundText = state.phase === 'lobby'
      ? '等待开局'
      : (state.phase === 'matchEnd' ? `全部 ${state.totalHands} 局结束` : progressLabel(state));
    return `<header class="game-topbar">
      <button class="top-btn" type="button" data-action="open-modal" data-modal="menu" aria-label="菜单">${ICONS.menu}</button>
      <button class="top-center" type="button" data-action="copy-code" title="点击复制房间号">
        <span class="top-round">${esc(roundText)}</span>
        <span class="top-room">编号 ${esc(state.code)}</span>
      </button>
      <div class="top-actions">
        <button class="top-btn ${soundEnabled ? '' : 'is-muted'}" type="button" data-action="toggle-sound" aria-label="${soundEnabled ? '关闭音效' : '开启音效'}" title="${soundEnabled ? '关闭音效' : '开启音效'}">${soundEnabled ? ICONS.soundOn : ICONS.soundOff}</button>
        <button class="top-btn" type="button" data-action="copy-link" aria-label="复制邀请链接" title="邀请好友">${ICONS.invite}</button>
        <button class="spectator-pill${spectating ? ' is-self' : ''}${canStandUp ? ' can-stand-up' : ''}" type="button" data-action="${canStandUp ? 'become-spectator' : 'open-modal'}"${canStandUp ? '' : ' data-modal="watchers"'} title="${canStandUp ? '点击立即离开座位、转为旁观（准备阶段）' : '旁观者'}">${spectating ? '旁观中' : canStandUp ? `旁观 ${count}` : `旁观 ${count}`}</button>
      </div>
    </header>`;
  }

  function renderOwnHandTray(state) {
    const me = myPlayer(state);
    if (!me || state.viewerRole === 'spectator' || state.phase !== 'playing' || !state.hand) {
      return '';
    }
    const mine = state.hand.me;
    if (!mine) {
      return `<section class="hand-tray hand-tray-note">
        <span class="hand-note">你本局未准备，未上场也不能行动；请等待下一轮准备阶段。</span>
      </section>`;
    }
    const cardsHTML = me.cards
      ? cardsRowHTML(me.cards, 'big')
      : hiddenCardsRowHTML('big');
    const forcedLocked = state.hand.roundNo <= state.hand.forcedBlindRounds;
    const canLook = Boolean(mine.canLook && mine.active && mine.isTurn);
    let handLabel = forcedLocked ? '强制闷牌中' : '闷牌中';
    if (!mine.active) handLabel = mine.folded ? '你已弃牌' : '你已比牌失败';
    else if (mine.looked) handLabel = me.handName || (mine.compareHidden ? '比牌后手牌保密' : '已看牌');
    const rankName = mine.looked && me.handName ? me.handName : null;
    let eyebrowHTML = esc(handLabel);
    if (rankName) {
      const rankBadge = `<span class="hand-rank ${handRankClass(rankName)}">${esc(rankName)}</span>`;
      eyebrowHTML = mine.active
        ? `<span class="hand-type-prefix">你的牌型</span>${rankBadge}`
        : `${esc(handLabel)} ${rankBadge}`;
    }
    const callText = canLook
      ? `点击手牌看牌 · ${mine.looked ? '跟注' : '闷跟'} ${fmt(mine.callAmount)}`
      : mine.active
      ? `${mine.looked ? '跟注' : '闷跟'} ${fmt(mine.callAmount)}`
      : (mine.folded ? '等待本局结束' : '等待本局结束');
    const handCardsHTML = canLook
      ? `<button class="hand-cards hand-cards-lookable" type="button" data-action="look" aria-label="点击手牌看牌" title="轮到你行动，点击手牌看牌">${cardsHTML}</button>`
      : `<div class="hand-cards">${cardsHTML}</div>`;
    return `<section class="hand-tray${mine.isTurn ? ' is-turn' : ''}${mine.active ? '' : ' is-inactive'}${S.ui.lookReveal ? ' is-revealing' : ''}" aria-label="你的手牌">
      <div class="hand-head">
        <div class="hand-copy">
          <span class="hand-eyebrow">${eyebrowHTML}</span>
          <span class="hand-note">${esc(callText)}</span>
        </div>
      </div>
      ${handCardsHTML}
    </section>`;
  }

  function renderSpectatorNotice() {
    return `<section class="spectator-note">
      <span class="spectator-note-icon" aria-hidden="true">◉</span>
      <span>你正在旁观本局，不占座位、不参与下注，也看不到未公开的手牌。</span>
    </section>`;
  }

  function renderWaitingBlock(state, context) {
    const isLobby = context === 'lobby';
    return `<div class="waiting-box">
      <div class="waiting-suit" aria-hidden="true">♠</div>
      <div>
        <strong>${isLobby ? '等待房主开始' : '等待房主开始下一局'}</strong>
        <p>${isLobby
          ? '房主可在房间设置中调整局数、底注、封顶与比牌规则，并设置本局强制闷牌轮数。'
          : '下一局的强制闷牌轮数由房主在开始前设置。'}</p>
        <p class="hint">${state.onlineCount < 2
          ? '目前在线人数不足 2 人，等其他朋友加入。'
          : (state.viewerRole === 'spectator' ? '你正在旁观。' : '你已就座，稍等片刻。')}</p>
      </div>
    </div>`;
  }

  function renderLobbyControl(state, isHost) {
    const settings = state.settings;
    const summary = `共 ${state.totalHands} 局 · 底注 ${fmt(settings.baseBet)}/人 · 奖池封顶 ${fmt(settings.potCap)} · 比牌费按当前筹码`;
    return `<section class="panel control-card lobby-card">
      <div class="control-head">
        <div>
          <div class="eyebrow">房间准备</div>
          <h2 class="panel-title">${state.viewerRole === 'spectator' ? '正在旁观' : '等待开局'}</h2>
        </div>
        <span class="tag">${state.onlineCount}/${state.maxPlayers} 在线</span>
      </div>
      <p class="control-desc">把房间号 <b>${esc(state.code)}</b> 或邀请链接发给朋友；也可以让朋友以旁观身份进来观战。</p>
      <div class="invite-row">
        <button class="btn btn-primary" type="button" data-action="copy-link">复制邀请链接</button>
        <button class="btn btn-outline" type="button" data-action="copy-code">复制房间号</button>
        ${isHost ? '<button class="btn btn-ghost" type="button" data-action="open-modal" data-modal="settings">房间设置</button>' : ''}
      </div>
      <div class="settings-summary">${summary}</div>
      ${isHost
        ? renderStartControls(state, {
          nextHandNo: state.handNo + 1,
          blindValue: S.ui.blindDraft === null ? state.nextBlindRounds : S.ui.blindDraft,
          disabled: state.onlineCount < 2,
        })
        : renderWaitingBlock(state, 'lobby')}
    </section>`;
  }

  function renderBetweenControl(state, isHost) {
    const result = state.result;
    if (!result) return '';
    const winnerReveal = result.reveals && result.reveals[result.winnerId] ? result.reveals[result.winnerId] : null;
    const winnerCards = winnerReveal
      ? cardsRowHTML(winnerReveal.cards, 'mini')
      : '';
    const winnerRank = winnerReveal && winnerReveal.handName
      ? ` · <span class="result-winner-rank">赢家牌型 <span class="hand-rank ${handRankClass(winnerReveal.handName)}">${esc(winnerReveal.handName)}</span></span>`
      : '';
    const bonusHTML = settlementBonusHTML(result, state);
    const onlineEnough = state.onlineCount >= 2;
    const waitingTitle = onlineEnough ? '下一局即将自动开始' : '等待玩家上线后自动开始下一局';
    const waitingNote = onlineEnough
      ? '正在自动发牌，无需房主操作。'
      : `当前在线 ${state.onlineCount} 人，至少需要 2 名在线玩家。有人上线后会自动继续，无需房主操作。`;
    return `<section class="panel control-card result-card">
      <div class="result-head">
        <div class="winner-emblem" aria-hidden="true">✦</div>
        <div class="result-copy">
          <div class="eyebrow">第 ${result.handNo} 局结算</div>
          <h2 class="panel-title"><span class="winner-name">${esc(result.winnerName)}</span> 赢得底池 <strong class="win-pot">${fmt(result.pot)}</strong></h2>
          <div class="result-sub">${esc(result.reason)} · 共 ${result.roundsPlayed} 轮${result.forcedBlindRounds ? ` · 强制闷牌 ${result.forcedBlindRounds} 轮` : ' · 开局可看牌'}${winnerRank}</div>
        </div>
        ${winnerCards ? `<div class="winner-cards">${winnerCards}</div>` : ''}
      </div>
      ${bonusHTML}
      <div class="waiting-box auto-wait">
        <div class="waiting-suit" aria-hidden="true">♠</div>
        <div>
          <strong>${waitingTitle}</strong>
          <p>${waitingNote}</p>
          <p class="hint">下一局沿用上一局的强制闷牌轮数：${Number(state.nextBlindRounds) || 0} 轮。</p>
        </div>
      </div>
    </section>`;
  }

  function finalStandings(state) {
    const sorted = [...state.players].sort((a, b) => b.score - a.score);
    const topScore = sorted.length ? sorted[0].score : 0;
    const topCount = sorted.filter((player) => player.score === topScore).length;
    return { sorted, topScore, topCount };
  }

  function settlementStandingsHTML(state) {
    const { sorted, topScore, topCount } = finalStandings(state);
    const rows = sorted.map((player, index) => {
      const isTop = player.score === topScore;
      const isSelf = state.viewerRole === 'player' && player.id === state.myId;
      const badges = [
        isSelf ? '<span class="settlement-self-tag">你</span>' : '',
        player.id === state.hostId ? '<span class="settlement-host-tag">房主</span>' : '',
        isTop
          ? `<span class="settlement-winner-tag">${topCount > 1 ? '并列大赢家' : '大赢家'}</span>`
          : '',
      ].filter(Boolean).join('');
      const classes = [
        'settlement-row',
        isTop ? 'is-top' : '',
        isSelf ? 'is-self' : '',
      ].filter(Boolean).join(' ');
      return `<li class="${classes}">
        <span class="settlement-rank">${index + 1}</span>
        <span class="settlement-avatar-wrap">${avatarHTML(player.name, player.seat)}</span>
        <span class="settlement-person">
          <span class="settlement-name-line">
            <strong class="settlement-name">${esc(player.name)}</strong>
            ${badges}
          </span>
          ${player.connected ? '' : '<small class="settlement-offline">离线</small>'}
        </span>
        <strong class="settlement-score ${scoreClass(player.score)}">${fmtSigned(player.score)}</strong>
      </li>`;
    }).join('');
    return `<ol class="settlement-list">${rows}</ol>`;
  }

  function settlementModalHTML(state, isHost) {
    const endedAt = state.result && Number.isFinite(Number(state.result.endedAt))
      ? Number(state.result.endedAt)
      : serverNow();
    const footerNote = state.viewerRole === 'spectator'
      ? '你正在旁观本场结算。'
      : (isHost ? '你是房主，可以重新开始下一场。' : '等待房主重新开始下一场。');
    return `<div class="settlement">
      <div class="settlement-topline">
        <span>本场结算</span>
        <span>${state.totalHands} 局 · 积分定胜负</span>
      </div>
      <div class="settlement-meta">
        <div><span>房间号</span><strong>${esc(state.code)}</strong></div>
        <div><span>结束时间</span><strong>${esc(dateTimeText(endedAt))}</strong></div>
        <div><span>已完赛</span><strong>${state.handNo}/${state.totalHands} 局</strong></div>
      </div>
      ${settlementStandingsHTML(state)}
      <p class="settlement-note">${esc(footerNote)}</p>
      <div class="settlement-actions">
        <button class="btn btn-ghost" type="button" data-action="close-modal">查看牌桌</button>
        ${isHost ? '<button class="btn btn-primary" type="button" data-action="open-modal" data-modal="reset">重新开始</button>' : ''}
      </div>
    </div>`;
  }

  function renderFinalControl(state, isHost) {
    const { sorted } = finalStandings(state);
    const champion = sorted[0];
    return `<section class="panel control-card final-card">
      <div class="control-head">
        <div>
          <div class="eyebrow">比赛结束</div>
          <h2 class="panel-title">${state.totalHands} 局全部完成</h2>
        </div>
        ${champion ? `<span class="champion-badge">${esc(champion.name)} <b>${fmtSigned(champion.score)}</b></span>` : ''}
      </div>
      <ol class="final-ranking">
        ${sorted.map((player, index) => `<li class="${index === 0 ? 'is-first' : ''}">
          <span class="rank-no">${index + 1}</span>
          <span class="rank-name">${esc(player.name)}${player.id === state.hostId ? '<span class="rank-host">房主</span>' : ''}</span>
          <span class="rank-score ${scoreClass(player.score)}">${fmtSigned(player.score)}</span>
        </li>`).join('')}
      </ol>
      <div class="final-actions">
        <button class="btn btn-outline" type="button" data-action="open-modal" data-modal="settlement">查看荣耀榜</button>
        ${isHost ? '<button class="btn btn-primary" type="button" data-action="open-modal" data-modal="reset">重新开始</button>' : ''}
      </div>
      ${isHost ? '' : '<p class="hint">等待房主重新开始下一场。</p>'}
    </section>`;
  }

  function renderPrepareSettings(state) {
    const blindValue = S.ui.blindDraft === null ? state.nextBlindRounds : S.ui.blindDraft;
    const settings = state.settings;
    const optionsHTML = [];
    for (let rounds = 0; rounds <= state.maxBlindRounds; rounds += 1) {
      optionsHTML.push(`<option value="${rounds}"${rounds === Number(blindValue) ? ' selected' : ''}>${
        rounds === 0 ? '0 轮 · 开局即可看牌' : `${rounds} 轮 · 前 ${rounds} 轮强制闷牌`
      }</option>`);
    }
    const policyShort = {
      any: '任意 2 家可比',
      looked: '看牌后才能比',
      separate: '同状态才能比',
    }[settings.comparePolicy] || settings.comparePolicy;
    const extraRules = [
      settings.special235 ? '235 吃豹子' : null,
      settings.a23High ? 'A23 算大顺子' : null,
    ].filter(Boolean);
    return `<section class="panel host-panel prepare-host-panel prepare-dashboard">
      <div class="prepare-dashboard-head">
        <div>
          <div class="eyebrow">仅房主可改 · 首局开始前</div>
          <h2 class="panel-title">开局配置</h2>
        </div>
        <button class="btn btn-outline btn-sm prepare-edit-btn" type="button" data-action="open-modal" data-modal="settings">调整房间设置</button>
      </div>
      <div class="prepare-summary-grid">
        <div class="prepare-summary-item"><span>总局数</span><strong>${fmt(settings.totalHands)}<small>局</small></strong></div>
        <div class="prepare-summary-item"><span>每人底注</span><strong>${fmt(settings.baseBet)}<small>分</small></strong></div>
        <div class="prepare-summary-item"><span>奖池封顶</span><strong>${fmt(settings.potCap)}<small>分</small></strong></div>
        <div class="prepare-summary-item"><span>比牌限制</span><strong class="is-text">${esc(policyShort)}</strong></div>
      </div>
      ${extraRules.length ? `<div class="prepare-rule-tags">${extraRules.map((rule) => `<span>${esc(rule)}</span>`).join('')}</div>` : ''}
      <div class="prepare-blind-row">
        <div class="prepare-blind-label">
          <span class="prepare-step">第 1 局</span>
          <label for="blind-select">强制闷牌轮数</label>
        </div>
        <select id="blind-select" class="select prepare-blind-select" aria-label="首局强制闷牌轮数">${optionsHTML.join('')}</select>
      </div>
      <p class="hint prepare-dashboard-hint">首局同样无需手动开始；准备好后点“准备”。后续各局沿用这里的闷牌轮数。</p>
    </section>`;
  }

  function renderPreparingPanel(state, isHost) {
    const me = state.viewerRole === 'player' ? myPlayer(state) : null;
    const isReady = Boolean(me && me.ready);
    // The preparation footer is intentionally minimal: one button only.
    // Ready counts and the 15s countdown live on the centre plaque of the table.
    if (!me) return '';
    return `<section class="panel prepare-panel prepare-panel-minimal" aria-label="准备操作">
      <button class="prepare-btn${isReady ? ' is-ready' : ''}" type="button" data-action="toggle-ready"><span>${isReady ? '取消准备' : '准备'}</span></button>
    </section>`;
  }

  function renderControlArea(state, isHost) {
    if (state.phase === 'lobby') return renderLobbyControl(state, isHost);
    if (state.phase === 'preparing') {
      return `${isHost && state.handNo === 0 ? renderPrepareSettings(state) : ''}${renderPreparingPanel(state, isHost)}`;
    }
    if (state.phase === 'betweenHands') return renderBetweenControl(state, isHost);
    if (state.phase === 'matchEnd') return renderFinalControl(state, isHost);
    return '';
  }

  function renderSettleLower(state) {
    const finalHand = state.handNo >= state.totalHands;
    return `<section class="settle-lower" aria-live="polite">
      <span class="settle-lower-dot" aria-hidden="true"></span>
      <span>${finalHand ? '结算展示结束后自动打开荣耀榜' : '结算展示结束后进入准备阶段，全员重新准备'}${state.viewerRole === 'spectator' ? ' · 你正在旁观' : ''}</span>
    </section>`;
  }

  function renderGameRoom(state) {
    const me = myPlayer(state);
    const isHost = state.myId === state.hostId;
    const hasDock = Boolean(
      state.phase === 'playing'
      && state.hand
      && state.hand.me
      && state.hand.me.isTurn
      && state.hand.me.active,
    );
    const comparing = Boolean(state.compareFx);
    const dockVisible = hasDock && !comparing;
    const screenClasses = [
      'game-screen',
      dockVisible ? 'has-dock' : '',
      state.phase === 'preparing' ? 'is-preparing' : '',
      state.phase === 'settling' ? 'is-settling' : '',
      comparing ? 'is-comparing' : '',
    ].filter(Boolean).join(' ');
    let compareStyle = '';
    if (comparing) {
      const fx = state.compareFx;
      const duration = Math.max(1, Number(fx.durationMs) || 1);
      const elapsed = Number.isFinite(Number(fx.startedAt)) ? serverNow() - Number(fx.startedAt) : duration;
      const timeline = Math.min(duration, Math.max(0, elapsed));
      compareStyle = ` style="--fx-delay:-${timeline.toFixed(1)}ms;--fx-duration:${duration}ms"`;
    }
    let lower = '';
    if (state.phase === 'playing') {
      lower = state.viewerRole === 'spectator'
        ? renderSpectatorNotice()
        : renderOwnHandTray(state);
    } else if (state.phase === 'settling') {
      lower = renderSettleLower(state);
    } else {
      lower = renderControlArea(state, isHost);
    }
    const celebration = (isSettling(state) || isResultPhase(state))
      ? youWonBannerHTML(state, state.result)
      : '';
    return `<div class="${screenClasses}"${compareStyle}>
      ${renderGameTopbar(state)}
      <div id="conn-banner" class="conn-banner${S.ui.connectionLost ? ' is-visible' : ''}" role="status">连接中断，正在重连…</div>
      <main class="game-layout${S.ui.dealing ? ' is-dealing' : ''}">
        ${celebration}
        ${renderTableStage(state)}
        ${lower}
      </main>
      ${dockVisible ? renderActionDock(state) : ''}
      ${renderModals(state, isHost, me)}
    </div>`;
  }

  function renderRoom(state) {
    return renderGameRoom(state);
  }

  // ---------------------------------------------------------------------------
  // Landing screen
  // ---------------------------------------------------------------------------

  function renderLanding() {
    const createName = S.ui.createName !== undefined && S.ui.createName !== null
      ? S.ui.createName
      : S.ui.name;
    const joinName = S.ui.joinName !== undefined && S.ui.joinName !== null
      ? S.ui.joinName
      : S.ui.name;
    const joinCode = S.ui.joinCode || '';
    const heroCards = [
      cardHTML({ r: 14, s: 0 }, 'hero-card hero-card-left'),
      cardHTML({ r: 12, s: 1 }, 'hero-card hero-card-mid'),
      cardHTML({ r: 13, s: 3 }, 'hero-card hero-card-right'),
    ].join('');
    return `<div class="landing">
      <header class="landing-nav">
        <div class="brand">
          <span class="brand-suit">♠</span>
          <span>炸金花</span>
        </div>
        <span class="landing-nav-note">好友联机 · 三张牌</span>
      </header>
      <main class="landing-main">
        <section class="hero">
          <div class="hero-copy">
            <div class="eyebrow">♠ 好友联机 · 实时牌局 ♥</div>
            <h1 class="hero-title">炸金花</h1>
            <p class="hero-sub">闷牌有胆，看牌有谋。<br>二十四局，一决高下。</p>
            <div class="feature-chips">
              <span>每局可设强制闷牌轮数</span>
              <span>固定筹码 10/20/50/100</span>
              <span>奖池封顶 5000 分</span>
              <span>九座牌桌 · 可旁观观战</span>
            </div>
            <p class="hero-caption">创建房间，把链接发给朋友。各自打开网页、输入昵称，就能坐下开牌。</p>
          </div>
          <div class="hero-visual" aria-hidden="true">
            <div class="hero-halo"></div>
            <div class="hero-cards">${heroCards}</div>
          </div>
        </section>
        <section class="entry-panel">
          ${S.ui.bootError ? `<div class="notice notice-danger">${esc(S.ui.bootError)}</div>` : ''}
          <form class="entry-card" data-form="create" autocomplete="off" novalidate>
            <div class="entry-head">
              <div class="entry-icon">♠</div>
              <div>
                <h2>创建房间</h2>
                <p>当房主，逐局设置闷牌轮数</p>
              </div>
            </div>
            <label class="field">
              <span>你的昵称</span>
              <input id="create-name" class="input" type="text" maxlength="12" placeholder="例如：阿伟" value="${esc(createName)}" autocomplete="nickname">
            </label>
            <button class="btn btn-primary btn-lg btn-block" type="submit">创建房间</button>
          </form>
          <form class="entry-card entry-card-join" data-form="join" autocomplete="off" novalidate>
            <div class="entry-head">
              <div class="entry-icon entry-icon-red">♥</div>
              <div>
                <h2>加入房间</h2>
                <p>输入朋友发来的房间号</p>
              </div>
            </div>
            ${joinCode ? `<div class="invite-arrive">你正在加入房间 <strong>${esc(joinCode)}</strong></div>` : ''}
            <div class="entry-join-grid">
              <label class="field">
                <span>你的昵称</span>
                <input id="join-name" class="input" type="text" maxlength="12" placeholder="例如：小美" value="${esc(joinName)}" autocomplete="nickname">
              </label>
              <label class="field">
                <span>房间号</span>
                <input id="join-code" class="input input-code" type="text" maxlength="4" placeholder="ABCD" value="${esc(joinCode)}" autocapitalize="characters" spellcheck="false" autocomplete="off" inputmode="text">
              </label>
            </div>
            <div class="entry-button-row">
              <button class="btn btn-outline btn-lg btn-block" type="submit">加入房间</button>
              <button class="btn btn-ghost btn-lg entry-watch-btn" type="button" data-action="watch-room" title="不占座位，只看牌局">旁观</button>
            </div>
          </form>
          <p class="landing-note">这是私人牌局：没有账号、没有广告。房间由房主的电脑提供服务，牌局期间请保持房主设备运行。刷新网页会自动回到原席位。</p>
        </section>
      </main>
      <footer class="landing-footer">
        <span>♠ ♥ ♣ ♦</span>
        <span>闷牌 · 看牌 · 比牌 · 24 局定胜负</span>
      </footer>
    </div>`;
  }

  // ---------------------------------------------------------------------------
  // Modals
  // ---------------------------------------------------------------------------

  function modalShell(title, body, extraClass = '') {
    return `<div class="modal-backdrop">
      <div class="modal${extraClass ? ` ${esc(extraClass)}` : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <div class="modal-head">
          <h2 class="modal-title">${esc(title)}</h2>
          <button class="modal-close" type="button" data-action="close-modal" aria-label="关闭">×</button>
        </div>
        <div class="modal-body">${body}</div>
      </div>
    </div>`;
  }

  function rulesModalHTML(state) {
    const settings = state.settings;
    const policy = COMPARE_POLICY_LABELS[settings.comparePolicy] || settings.comparePolicy;
    const heroRule = settings.special235
      ? '开启。不同花的 2、3、5 可以击败豹子；遇到其他牌型仍按散牌比较。'
      : '关闭。不同花的 2、3、5 按普通散牌比较。';
    const a23Rule = settings.a23High
      ? 'A23 是第二大顺子（大于 JQK，小于 QKA）。'
      : 'A23 是最小顺子。';
    return modalShell('玩法规则', `<div class="rules">
      <section class="rules-section">
        <h3>基本流程</h3>
        <p>每桌 2–9 人，使用一副 52 张牌（无大小王），每人 3 张。首局也不再需要房主手动开始；所有在座玩家默认未准备，通过准备阶段自动开局。</p>
        <p>每小局结束后会完整播放收池动画、展示赢家真实手牌与牌型，展示结束后进入“准备阶段”。下一局沿用上一局的强制闷牌轮数。</p>
        <p>每局每人先交底注，随后从庄家下家开始依次行动。庄家每局轮换。下注档位固定从闷 10 / 看 20 开始，不受底注金额影响。</p>
      </section>
      <section class="rules-section">
        <h3>准备阶段与换座</h3>
        <p><strong>每小局结算结束后</strong>进入准备阶段，所有在座玩家默认“未准备”。设当前在座人数为 N：</p>
        <ul>
          <li>准备人数不足 2 人：不启动倒计时，继续等待。</li>
          <li>至少 2 人准备、但未全员准备：启动 15 秒倒计时。期间其他人仍可准备或取消准备；已有倒计时不因准备人数增加而重置。</li>
          <li>全部在座玩家都准备：立即开始下一局，不再等待倒计时。</li>
          <li>准备玩家取消准备或转为旁观，导致准备人数低于 2 人：倒计时取消；之后再次达到至少 2 人准备时重新开始 15 秒倒计时。</li>
          <li>倒计时结束：只给已准备玩家发牌并安排回合。未准备玩家仍留在座位并显示“未准备”，本局不发牌、不扣底注、没有回合，不能下注、看牌、比牌或弃牌，只能等下一轮准备阶段。</li>
        </ul>
        <p>只有准备阶段可执行准备、换座、旁观/入座操作，小轮进行中全部锁定。在座玩家点击任意空座位即可换座，准备状态保留；点击已占座位失败并提示“该座位已有人”，多人同抢一个空位由服务端先到先得。在座玩家点击右上角“旁观”立即离开座位、取消准备并成为旁观者，累计积分保留；旁观者点击任意空座位即可入座，入座默认未准备（需要有更多空位；满座不可入座）。准备阶段掉线的在座玩家：已准备的保留准备状态与资格，未准备的视为未准备并在倒计时结束后跳过。准备人数与截止时间由服务端统一判定，所有客户端倒计时只按服务端时间显示。</p>
      </section>
      <section class="rules-section">
        <h3>牌型大小</h3>
        <p class="rule-big">豹子 &gt; 同花顺 &gt; 金花（同花） &gt; 顺子 &gt; 对子 &gt; 散牌</p>
        <p>同牌型比较点数；点数相同再比较花色：黑桃 ♠ &gt; 红桃 ♥ &gt; 梅花 ♣ &gt; 方块 ♦。顺子按 A 高计算，${esc(a23Rule)}</p>
        <p>${esc(heroRule)}</p>
        <p class="rank-legend">牌型颜色：<span class="hand-rank rank-low">散牌 / 对子 / 顺子</span><span class="hand-rank rank-flush">金花（同花）</span><span class="hand-rank rank-straight-flush">同花顺</span><span class="hand-rank rank-triple">豹子</span><span class="hand-rank rank-special">235</span></p>
      </section>
      <section class="rules-section">
        <h3>闷牌与看牌</h3>
        <p>房主在首局开始前设置首局强制闷牌轮数 <strong>x</strong>，后续各局沿用：</p>
        <ul>
          <li><strong>x = 0</strong>：开局即可看牌；不看牌继续闷也可以。</li>
          <li><strong>x &gt; 0</strong>：前 x 轮所有仍在局中的玩家必须闷牌；一轮指每名仍在局中的玩家各行动一次。</li>
          <li>强制闷牌轮内只能使用闷牌筹码，点击手牌不会看牌，比牌按钮也锁定。</li>
          <li>强制闷牌结束后，轮到自己行动时直接点击自己的扑克牌即可看牌（界面不再提供看牌按钮）；看牌后改用看牌筹码，不能再回到闷牌。</li>
        </ul>
      </section>
      <section class="rules-section">
        <h3>下注筹码与等级</h3>
        <p>闷牌筹码：<strong>10 / 20 / 50 / 100</strong>；看牌筹码：<strong>20 / 50 / 100 / 200</strong>。两套筹码共分 4 个等级，一一对应：</p>
        <ul>
          <li>第 1 档：闷 10 / 看 20</li>
          <li>第 2 档：闷 20 / 看 50</li>
          <li>第 3 档：闷 50 / 看 100</li>
          <li>第 4 档：闷 100 / 看 200</li>
        </ul>
        <p>当前等级是所有人下注的下限：闷牌玩家只能选不低于当前等级的闷牌筹码；看牌玩家只能选不低于当前等级的看牌筹码。点当前等级＝跟注，点更高等级＝加注。</p>
        <p>例：上家闷 20（第 2 档）后，下一位闷牌可选 20 / 50 / 100，看牌可选 50 / 100 / 200。上家看牌后下 50（第 2 档）后，下一位闷牌按对应档位下 20（半价 25 没有对应筹码，取 20）。</p>
        <p>最高等级为闷 100 / 看 200；到顶后只能继续跟最高档，不能再加。</p>
      </section>
      <section class="rules-section">
        <h3>底注与奖池封顶</h3>
        <p>每人每局底注默认 <strong>${fmt(settings.baseBet)}</strong> 分（房主可在开局前修改，但不影响筹码档位）。本桌奖池封顶为 <strong>${fmt(settings.potCap)}</strong> 分；底注、下注和比牌费都会进入奖池。</p>
        <p>当奖池达到或超过封顶时立即自动开牌：所有仍在局中的玩家全部摊牌（包括参与过比牌的玩家），按牌型比大小，牌型最大者赢得全部奖池；弃牌或比牌出局的玩家不亮牌。最后一下按所选筹码足额扣除，所以实际奖池可能超过封顶。</p>
        <p>本玩法没有筹码余额限制，积分可以为负。所有下注立即从积分中扣除并进入底池。</p>
      </section>
      <section class="rules-section">
        <h3>比牌</h3>
        <p>轮到自己时可以选择一名仍在局中的其他玩家比牌，支付和自己当前档位相同的筹码作为比牌费：闷牌最高 100 分，看牌最高 200 分。比牌限制：<strong>${esc(policy)}</strong>。</p>
        <p>强制闷牌轮内比牌按钮锁定、不能比牌；强制闷牌结束后才按上面的比牌限制开放。</p>
        <p>比牌只公布发起方、应战方与胜负：牌型较小者出局，若只剩两人则直接分出本局胜负。主动比牌者仅在自己的回合可以发起。</p>
        <p><strong>比牌保密与最后两人亮牌：</strong>比牌总时长 <strong>2.5 秒</strong>，像斗牛一样：左右双方先冲到中间相撞（约 0.4 秒），顶在一起连续抖动对抗（约 0.4–1 秒），随后胜方蓄力把败方撞开（约 1.1–1.5 秒），同时有轻微闪光、星芒和牌桌震动；约 1.25 秒起“胜利 / 比牌失败”清楚显示并停留到 2.5 秒结束。场上仍有 3 名或以上在局玩家时，普通比牌在动画期间只显示动画与胜负，不展示任何一方的牌面、牌型或牌力。只有场上只剩最后两名在局玩家且双方比牌时，才在比牌动画期间于牌桌中心同时展示双方真实手牌与牌型（即使全程闷牌也亮牌），并由牌大者压制、击败牌小者；动画结束后仍按结算只亮唯一赢家，比牌失败者不亮牌。**动画结束、胜者确认仍留局后**：之前已看牌的胜者恢复看到自己的手牌和牌型；原本闷牌的胜者在轮到自己时可以点击自己的扑克牌看牌，再按看牌筹码行动。所有比牌动画期间牌桌操作锁定。</p>
      </section>
      <section class="rules-section">
        <h3>结算</h3>
        <p>弃牌后失去本局已下注积分。通常最后只剩一名未弃牌/未出局的玩家时，该玩家赢得底池；如果奖池达到或超过封顶，则所有仍在局中的玩家自动开牌，牌型最大者获胜。</p>
        <p>每局结束后先播放收池动画：桌面筹码飞向赢家、赢家积分从结算前滚动到结算后；随后展示赢家真实手牌、牌型与积分变化，然后进入准备阶段（不再自动发牌）。赢家是否看过牌、是否参与过比牌都不影响最终亮牌；比牌失败者和弃牌玩家的手牌不公开。</p>
        <p><strong>牌型奖励：</strong>赢家最终牌型是<strong>豹子</strong>时，除赢家外本局每名其他玩家（含已弃牌、比牌出局者）额外扣 <strong>50</strong> 分给赢家；是<strong>同花顺</strong>时每人额外扣 <strong>30</strong> 分。赢家共获得“每人扣分 × 其他玩家人数”，该奖励与底池叠加。积分不足时允许扣成负数，赢家仍获得完整奖励；每局只有唯一赢家。</p>
        <p>每局结束时显示本局积分变化。总共 ${state.totalHands} 局结束后，累计积分最高者获胜（同分则并列）。</p>
      </section>
      <section class="rules-section">
        <h3>超时、掉线与房主</h3>
        <p>每位玩家轮到后必须在 15 秒内行动，超时未操作会自动弃牌；被判定离线的玩家也同样只有 15 秒。房主被判定离线后会自动把房主移交给下一名在线玩家。</p>
        <p><strong>筹码语音：</strong>每次成功下注、跟注、加注或支付比牌费后，服务端会统一通知所有客户端用中文语音播报本次实际放下的筹码数（例如 10 读“十分”、20 读“二十分”、100 读“一百分”、200 读“两百分”）；同一次放置只播报一次，连续多次会依次朗读，底注自动扣除不播报。</p>
        <p>页面会定时同步牌局状态；手机切到后台或网络中断时，可能需要十几到几十秒才会被判定离线，回到页面后会自动恢复。刷新或重新打开邀请链接会自动回到原席位。座位离线后仍会保留，房主可在「管理」中移出。</p>
      </section>
      <section class="rules-section">
        <h3>旁观</h3>
        <p>在加入页面输入房间号后点击「旁观」，可以不占座位进入房间观战。旁观者看不到未公开的手牌，不能下注、比牌或管理房间；刷新页面会自动回到旁观席位。准备阶段内旁观者点击空座位可入座（默认未准备）；在座玩家点右上角“旁观”可转为旁观，原座位空出、准备取消、积分保留给同一玩家。</p>
      </section>
      <section class="rules-section rules-note">
        <p>房间数据保存在房主本机的服务进程里。牌局期间请保持房主电脑、服务进程与网络连接运行；服务重启后房间和积分会丢失。</p>
      </section>
    </div>`);
  }

  function logModalHTML(state) {
    const logs = [...state.logs].reverse();
    const list = logs.map((log) => `<div class="log-item">
      <span class="log-time">${timeText(log.ts)}</span>
      <span class="log-text">${esc(log.text)}</span>
    </div>`).join('');
    return modalShell('牌局动态', `<div class="log-list">${list || '<p class="muted">暂无动态</p>'}</div>`);
  }

  function compareModalHTML(state) {
    const hand = state.hand;
    const mine = hand ? hand.me : null;
    if (!mine || !mine.isTurn || !mine.active || !mine.canCompare) return '';
    const targets = mine.compareTargets.map((target) => {
      const player = playerById(state, target.id);
      return `<button class="target-btn" type="button" data-action="do-compare" data-target="${esc(target.id)}">
        ${player ? avatarHTML(player.name, player.seat) : '<span class="avatar">?</span>'}
        <span class="target-main">
          <strong>${esc(target.name)}</strong>
          <small>${target.looked ? '已看牌' : '闷牌'} · 积分 ${fmtSigned(player ? player.score : 0)}</small>
        </span>
        <span class="target-go">比牌</span>
      </button>`;
    }).join('');
      return modalShell('比牌', `<p class="modal-desc">选择这次比牌的对手。比牌费 <strong>${fmt(mine.compareFee)}</strong> 分将从你的积分中扣除；败者出局。比牌动画期间不公开双方手牌与牌型；动画结束后留局胜者可按正常规则查看自己的手牌。</p>
      <div class="target-list">${targets || '<p class="muted">当前没有可比牌的对手</p>'}</div>
      <div class="modal-actions">
        <button class="btn btn-ghost btn-block" type="button" data-action="close-modal">取消</button>
      </div>`);
  }

  function menuModalHTML(state, isHost) {
    const spectating = state.viewerRole === 'spectator';
    const items = [];
    if (isHost && state.phase === 'preparing' && state.handNo === 0) {
      items.push(`<button class="menu-item" type="button" data-action="open-modal" data-modal="settings">
        <span class="menu-item-main">房间设置</span>
        <span class="menu-item-note">局数、底注、封顶与规则</span>
      </button>`);
    }
    if (state.phase === 'matchEnd') {
      items.push(`<button class="menu-item" type="button" data-action="open-modal" data-modal="settlement">
        <span class="menu-item-main">荣耀榜</span>
        <span class="menu-item-note">查看本场最终排名</span>
      </button>`);
    }
    items.push(`<button class="menu-item" type="button" data-action="copy-link">
      <span class="menu-item-main">邀请好友</span>
      <span class="menu-item-note">复制邀请链接到剪贴板</span>
    </button>`);
    items.push(`<button class="menu-item" type="button" data-action="open-modal" data-modal="rules">
      <span class="menu-item-main">玩法规则</span>
      <span class="menu-item-note">牌型、下注、比牌与结算</span>
    </button>`);
    items.push(`<button class="menu-item" type="button" data-action="open-modal" data-modal="log">
      <span class="menu-item-main">牌局动态</span>
      <span class="menu-item-note">本局和下注记录</span>
    </button>`);
    if (isHost && state.phase !== 'playing' && state.phase !== 'settling') {
      items.push(`<button class="menu-item" type="button" data-action="open-modal" data-modal="manage">
        <span class="menu-item-main">玩家管理</span>
        <span class="menu-item-note">移出暂时离线的玩家</span>
      </button>`);
    }
    items.push(`<button class="menu-item is-danger" type="button" data-action="open-modal" data-modal="leave">
      <span class="menu-item-main">${spectating ? '退出旁观' : '离开房间'}</span>
      <span class="menu-item-note">${spectating ? '结束观战并回到首页' : '释放座位并回到首页'}</span>
    </button>`);
    return modalShell('菜单', `<div class="menu-list">${items.join('')}</div>`);
  }

  function settingsModalHTML(state) {
    return modalShell('房间设置', `<div class="settings-modal">
      ${renderSettingsForm(state)}
      <p class="hint">关闭弹窗或点右上角 × 不会保存未提交的修改。</p>
    </div>`);
  }

  function watchersModalHTML(state) {
    const viewers = state.spectators || [];
    const spectating = state.viewerRole === 'spectator';
    const rows = viewers.map((viewer, index) => `<div class="watcher-item">
      <span class="watcher-index">${index + 1}</span>
      <span class="watcher-name">${esc(viewer.name)}</span>
      ${viewer.id === state.myId ? '<span class="self-tag">你</span>' : ''}
    </div>`).join('');
    return modalShell('旁观', `<div class="watcher-list">${rows || '<p class="muted">暂时没有旁观者</p>'}</div>
      <p class="hint">朋友打开房间链接后，在加入页面点击“旁观”即可观战，不占座位，也不会看到未公开的手牌。刷新页面会自动回到旁观席位。</p>
      ${spectating ? `<div class="modal-actions">
        <button class="btn btn-danger btn-block" type="button" data-action="open-modal" data-modal="leave">退出旁观</button>
      </div>` : ''}`);
  }

  function renderModals(state, isHost, me) {
    const modal = S.ui.modal;
    if (!modal) return '';
    let content = '';
    if (modal.type === 'menu') content = menuModalHTML(state, isHost);
    else if (modal.type === 'settings') content = settingsModalHTML(state);
    else if (modal.type === 'watchers') content = watchersModalHTML(state);
    else if (modal.type === 'rules') content = rulesModalHTML(state);
    else if (modal.type === 'log') content = logModalHTML(state);
    else if (modal.type === 'leave') {
      const spectating = state.viewerRole === 'spectator';
      content = modalShell(spectating ? '退出旁观' : '离开房间', spectating
        ? `<p class="confirm-text">确定退出旁观吗？退出后需要重新输入房间号才能继续观看。</p>
        <div class="modal-actions">
          <button class="btn btn-ghost" type="button" data-action="close-modal">继续看</button>
          <button class="btn btn-danger" type="button" data-action="do-leave">退出旁观</button>
        </div>`
        : `<p class="confirm-text">确定离开房间吗？你的座位会被移除${state.phase === 'playing' ? '，本局如仍在进行则判负' : ''}。积分会一并离开本桌。</p>
        <div class="modal-actions">
          <button class="btn btn-ghost" type="button" data-action="close-modal">留下</button>
          <button class="btn btn-danger" type="button" data-action="do-leave">确认离开</button>
        </div>`);
    } else if (modal.type === 'manage') {
      const rows = state.players.filter((player) => player.id !== state.myId).map((player) => `<div class="manage-row">
        ${avatarHTML(player.name, player.seat)}
        <div class="manage-main">
          <strong>${esc(player.name)}</strong>
          <small>${player.connected ? '在线' : '离线'} · 积分 ${fmtSigned(player.score)}</small>
        </div>
        <button class="btn btn-danger btn-xs" type="button" data-action="open-kick" data-player="${esc(player.id)}">移出</button>
      </div>`).join('');
      content = modalShell('玩家管理', `<p class="modal-desc">移出玩家会释放座位。离线玩家也可以在这里移出；如果本局正在进行，请等本局结束后再管理。</p>
        <div class="manage-list">${rows || '<p class="muted">暂无其他玩家</p>'}</div>
        <div class="modal-actions"><button class="btn btn-ghost btn-block" type="button" data-action="close-modal">关闭</button></div>`);
    } else if (modal.type === 'kick') {
      const target = playerById(state, modal.targetId);
      const name = target ? target.name : (modal.targetName || '该玩家');
      content = modalShell('移出玩家', `<p class="confirm-text">确定把 <strong>${esc(name)}</strong> 移出房间吗？对方会立刻离开牌桌。</p>
        <div class="modal-actions">
          <button class="btn btn-ghost" type="button" data-action="open-modal" data-modal="manage">返回</button>
          <button class="btn btn-danger" type="button" data-action="do-kick" data-player="${esc(modal.targetId)}">确认移出</button>
        </div>`);
    } else if (modal.type === 'reset') {
      content = modalShell('重开比赛', `<p class="confirm-text">重开会清空所有积分，并从大厅开始新一轮 ${state.totalHands} 局。所有在座玩家保留。确定吗？</p>
        <div class="modal-actions">
          <button class="btn btn-ghost" type="button" data-action="close-modal">取消</button>
          <button class="btn btn-danger" type="button" data-action="do-reset">确认重开</button>
        </div>`);
    } else if (modal.type === 'settlement') {
      content = modalShell('荣耀榜', settlementModalHTML(state, isHost), 'settlement-modal');
    } else {
      S.ui.modal = null;
      return '';
    }
    return content;
  }

  // ---------------------------------------------------------------------------
  // State application and UI validation
  // ---------------------------------------------------------------------------

  let audioContext = null;
  const speechQueue = [];
  let speechBusy = false;
  let speechEpoch = 0;

  function speechEngine() {
    try {
      const synth = window.speechSynthesis;
      const Utterance = window.SpeechSynthesisUtterance || window.webkitSpeechSynthesisUtterance;
      if (!synth || typeof synth.speak !== 'function' || typeof Utterance !== 'function') return null;
      return { synth, Utterance };
    } catch {
      return null;
    }
  }

  function speakNextChip() {
    if (speechBusy) return;
    if (S.ui.soundEnabled === false) {
      speechQueue.length = 0;
      return;
    }
    const engine = speechEngine();
    if (!engine) {
      speechQueue.length = 0;
      speechBusy = false;
      return;
    }
    if (speechQueue.length === 0) {
      speechBusy = false;
      return;
    }
    const text = speechQueue.shift();
    const epoch = speechEpoch;
    let settled = false;
    let utterance;
    try {
      utterance = new engine.Utterance(text);
    } catch {
      speechBusy = false;
      speechQueue.length = 0;
      return;
    }
    utterance.lang = 'zh-CN';
    utterance.rate = 1.05;
    utterance.pitch = 1;
    utterance.volume = 1;
    try {
      const voices = typeof engine.synth.getVoices === 'function' ? engine.synth.getVoices() : [];
      const chineseVoice = (voices || []).find((voice) => /^zh([-_]|$)/i.test(String(voice.lang || '')))
        || (voices || []).find((voice) => /Chinese|中文|普通话|國語/i.test(String(voice.name || '')));
      if (chineseVoice) utterance.voice = chineseVoice;
    } catch {
      // The default voice with lang=zh-CN still works on Chromium/Edge.
    }
    const finish = () => {
      if (settled) return;
      settled = true;
      if (epoch !== speechEpoch) return;
      speechBusy = false;
      speakNextChip();
    };
    utterance.onend = finish;
    utterance.onerror = finish;
    speechBusy = true;
    try {
      engine.synth.speak(utterance);
    } catch {
      finish();
    }
  }

  function enqueueChipSpeech(text) {
    if (!text || S.ui.soundEnabled === false) return;
    speechQueue.push(String(text));
    speakNextChip();
  }

  function stopSpeech() {
    speechEpoch += 1;
    speechQueue.length = 0;
    speechBusy = false;
    try {
      const synth = window.speechSynthesis;
      if (synth && typeof synth.cancel === 'function') synth.cancel();
    } catch {
      // Ignore browsers without speech synthesis.
    }
  }

  function latestVoiceEventId(state) {
    let latest = 0;
    for (const event of (state && Array.isArray(state.voiceEvents) ? state.voiceEvents : [])) {
      const id = Number(event.id);
      if (Number.isFinite(id) && id > latest) latest = id;
    }
    return latest;
  }

  function handleVoiceEvents(state) {
    let last = S.ui.lastVoiceEventId;
    if (last === null || last === undefined) {
      S.ui.lastVoiceEventId = latestVoiceEventId(state);
      return;
    }
    const fresh = (Array.isArray(state.voiceEvents) ? state.voiceEvents : [])
      .filter((event) => Number(event.id) > last)
      .sort((a, b) => Number(a.id) - Number(b.id));
    for (const event of fresh) {
      last = Math.max(last, Number(event.id));
      enqueueChipSpeech(event.text);
    }
    S.ui.lastVoiceEventId = last;
  }

  function unlockAudio() {
    try {
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (!audioContext && AudioCtor) audioContext = new AudioCtor();
      if (audioContext && audioContext.state === 'suspended') {
        audioContext.resume().catch(() => {});
      }
      const engine = speechEngine();
      if (engine && typeof engine.synth.getVoices === 'function') engine.synth.getVoices();
    } catch {
      // Audio is a progressive enhancement; the game keeps working without it.
    }
  }

  function audioTone(freq, duration, options = {}) {
    if (!audioContext || S.ui.soundEnabled === false) return;
    try {
      const start = audioContext.currentTime + (options.delay || 0);
      const gain = audioContext.createGain();
      const oscillator = audioContext.createOscillator();
      oscillator.type = options.type || 'sine';
      oscillator.frequency.setValueAtTime(freq, start);
      if (options.to) {
        oscillator.frequency.exponentialRampToValueAtTime(Math.max(40, options.to), start + duration);
      }
      const peak = options.gain || 0.045;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(peak, start + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
      oscillator.connect(gain);
      gain.connect(audioContext.destination);
      oscillator.start(start);
      oscillator.stop(start + duration + 0.03);
    } catch {
      // Ignore transient audio errors.
    }
  }

  function playSound(kind) {
    if (S.ui.soundEnabled === false || !audioContext || audioContext.state !== 'running') return;
    if (kind === 'deal') {
      audioTone(520, 0.06, { type: 'triangle', gain: 0.035 });
      audioTone(640, 0.06, { type: 'triangle', gain: 0.035, delay: 0.07 });
      audioTone(760, 0.07, { type: 'triangle', gain: 0.035, delay: 0.14 });
    } else if (kind === 'chip') {
      audioTone(1180, 0.07, { type: 'triangle', gain: 0.035 });
      audioTone(1480, 0.06, { type: 'triangle', gain: 0.025, delay: 0.055 });
    } else if (kind === 'turn') {
      audioTone(660, 0.13, { type: 'sine', gain: 0.055 });
      audioTone(990, 0.18, { type: 'sine', gain: 0.05, delay: 0.14 });
    } else if (kind === 'look') {
      audioTone(520, 0.14, { type: 'triangle', gain: 0.035, to: 820 });
    } else if (kind === 'fold') {
      audioTone(260, 0.18, { type: 'sine', gain: 0.045, to: 160 });
    } else if (kind === 'compare') {
      audioTone(320, 0.16, { type: 'sawtooth', gain: 0.025 });
      audioTone(640, 0.12, { type: 'triangle', gain: 0.04, delay: 0.08 });
    } else if (kind === 'win') {
      [523, 659, 784, 1047].forEach((freq, index) => {
        audioTone(freq, 0.18, { type: 'sine', gain: 0.035, delay: index * 0.09 });
      });
    } else if (kind === 'settle') {
      audioTone(392, 0.16, { type: 'sine', gain: 0.04 });
      audioTone(294, 0.24, { type: 'sine', gain: 0.035, delay: 0.13 });
    }
  }

  function toggleSound() {
    S.ui.soundEnabled = S.ui.soundEnabled === false;
    try {
      localStorage.setItem(STORAGE.sound, S.ui.soundEnabled ? '1' : '0');
    } catch {
      // Ignore storage failures.
    }
    if (S.ui.soundEnabled) {
      unlockAudio();
      playSound('chip');
    } else {
      stopSpeech();
    }
    render();
  }

  function detectEffects(previous, next) {
    if (!previous || previous.code !== next.code) return null;
    const effects = {
      newHand: false,
      myTurn: false,
      actions: [],
      chips: [],
      lookReveal: false,
      settled: false,
      won: false,
    };
    if (next.phase === 'playing' && next.hand) {
      if (previous.phase !== 'playing' || previous.handNo !== next.handNo) {
        effects.newHand = true;
      }
      if (
        next.viewerRole === 'player'
        && next.hand.turnId === next.myId
        && (!previous.hand || previous.phase !== 'playing' || previous.hand.turnId !== next.hand.turnId)
      ) {
        effects.myTurn = true;
      }
      const lookedNow = Boolean(next.viewerRole === 'player' && next.hand.me && next.hand.me.looked);
      const lookedBefore = Boolean(previous.hand && previous.hand.me && previous.hand.me.looked);
      if (lookedNow && !lookedBefore) effects.lookReveal = true;
    }
    const previousPlayers = new Map((previous.players || []).map((player) => [player.id, player]));
    for (const player of next.players || []) {
      const before = previousPlayers.get(player.id);
      if (before && player.lastAction && player.lastAction !== before.lastAction) {
        effects.actions.push({ playerId: player.id, action: player.lastAction });
      }
      if (
        before
        && previous.phase === 'playing'
        && next.phase === 'playing'
        && previous.handNo === next.handNo
        && Array.isArray(player.paidChips)
      ) {
        const previousChips = Array.isArray(before.paidChips) ? before.paidChips : [];
        if (previousChips.length < player.paidChips.length) {
          for (let index = previousChips.length; index < player.paidChips.length; index += 1) {
            effects.chips.push({ playerId: player.id, amount: player.paidChips[index], chipKey: `${player.id}:${index}` });
          }
        }
      }
    }
    if (previous.phase === 'playing' && next.phase !== 'playing') {
      effects.settled = true;
      effects.won = Boolean(
        next.result && next.viewerRole === 'player' && next.result.winnerId === next.myId,
      );
    }
    return effects;
  }

  function findLandedChipElement(chipKey) {
    if (!chipKey) return null;
    const pile = document.querySelector('.table-chip-pile');
    if (!pile) return null;
    return [...pile.querySelectorAll('.seat-chip')].find((chip) => chip.dataset.chipKey === chipKey) || null;
  }

  function revealLandedChip(chipKey) {
    const landed = findLandedChipElement(chipKey);
    if (!landed) return;
    landed.style.visibility = '';
    if (typeof landed.animate === 'function') {
      landed.animate([
        { opacity: 0, filter: 'brightness(2.1)' },
        { opacity: 1, filter: 'brightness(1)', offset: 0.62 },
        { opacity: 1, filter: 'brightness(1)' },
      ], { duration: 210, easing: 'ease-out' });
    }
  }

  function knockNearbyChips(impactX, impactY, landedKey) {
    const pile = document.querySelector('.table-chip-pile');
    if (!pile || typeof Element.prototype.animate !== 'function') return;
    const chips = [...pile.querySelectorAll('.seat-chip')];
    const landed = chips.find((chip) => chip.dataset.chipKey === landedKey) || null;
    const landedRect = landed ? landed.getBoundingClientRect() : null;
    const chipDiameter = landedRect && landedRect.width ? landedRect.width : 32;
    const radius = chipDiameter / 2;
    if (chips.length < 2) return;
    const readTranslate = (chip) => {
      const raw = getComputedStyle(chip).translate;
      if (!raw || raw === 'none') return { x: 0, y: 0 };
      const values = (raw.match(/-?\d+(?:\.\d+)?px/g) || []).map((value) => parseFloat(value));
      return { x: values[0] || 0, y: values[1] || 0 };
    };
    const states = chips.map((chip) => {
      const rect = chip.getBoundingClientRect();
      const current = readTranslate(chip);
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      return {
        chip,
        x,
        y,
        baseX: x - current.x,
        baseY: y - current.y,
        vx: 0,
        vy: 0,
        moved: false,
        frames: [{ t: 0, x, y }],
      };
    });
    const striker = states.find((state) => state.chip === landed);
    const others = states.filter((state) => state !== striker);
    if (!striker || !others.length) return;
    // Invisible cushions around the pot/turn labels and tray edges: chips may
    // rebound off them like billiard rails, but can never slide over the UI.
    const trayRect = document.querySelector('.table-chip-tray')?.getBoundingClientRect();
    const potRect = document.querySelector('.table-center .pot-pill')?.getBoundingClientRect();
    const turnRect = document.querySelector('.table-center .table-turn')?.getBoundingClientRect();
    const cushionGap = 3;
    const rail = {
      left: trayRect ? trayRect.left + radius + cushionGap : -Infinity,
      right: trayRect ? trayRect.right - radius - cushionGap : Infinity,
      top: potRect ? potRect.bottom + radius + cushionGap : -Infinity,
      bottom: turnRect ? turnRect.top - radius - cushionGap : Infinity,
    };
    // The natural scatter positions are always legal resting spots.
    for (const state of states) {
      rail.left = Math.min(rail.left, state.x);
      rail.right = Math.max(rail.right, state.x);
      rail.top = Math.min(rail.top, state.y);
      rail.bottom = Math.max(rail.bottom, state.y);
    }
    // Aim from the landing spot into the pile centroid. This ensures the new
    // chip always drives into the cluster instead of sliding away from it.
    let targetX = 0;
    let targetY = 0;
    for (const other of others) {
      targetX += other.x;
      targetY += other.y;
    }
    targetX = targetX / others.length - striker.x;
    targetY = targetY / others.length - striker.y;
    let directionLength = Math.hypot(targetX, targetY);
    if (directionLength < 0.5) {
      const nearest = others.reduce((best, other) => {
        const distance = Math.hypot(other.x - striker.x, other.y - striker.y);
        return !best || distance < best.distance ? { other, distance } : best;
      }, null);
      targetX = nearest.other.x - striker.x;
      targetY = nearest.other.y - striker.y;
      directionLength = Math.max(0.001, nearest.distance);
    }
    const speed = 420 + Math.min(120, (states.length - 1) * 15);
    striker.vx = (targetX / directionLength) * speed;
    striker.vy = (targetY / directionLength) * speed;
    striker.moved = true;
    // Billiards-style equal-mass 2D collision:
    //  - every chip starts at rest except the just-landed chip;
    //  - only approaching pairs exchange momentum along their centre line;
    //  - tangential speed is preserved, so glancing hits glance off;
    //  - a struck chip becomes a moving ball and can hit the next one;
    //  - rolling friction exponentially slows all chips to a stop.
    const durationMs = 750;
    const steps = 90;
    const dt = (durationMs / 1000) / steps;
    const drag = Math.exp(-5.8 * dt);
    const collisionEvents = [];
    for (let step = 1; step <= steps; step += 1) {
      for (const state of states) {
        state.x += state.vx * dt;
        state.y += state.vy * dt;
        // Elastic cushion bounce with a little energy loss.
        if (state.x < rail.left) {
          state.x = rail.left;
          if (state.vx < 0) state.vx = -state.vx * 0.78;
        } else if (state.x > rail.right) {
          state.x = rail.right;
          if (state.vx > 0) state.vx = -state.vx * 0.78;
        }
        if (state.y < rail.top) {
          state.y = rail.top;
          if (state.vy < 0) state.vy = -state.vy * 0.78;
        } else if (state.y > rail.bottom) {
          state.y = rail.bottom;
          if (state.vy > 0) state.vy = -state.vy * 0.78;
        }
      }
      for (let iteration = 0; iteration < 3; iteration += 1) {
        for (let i = 0; i < states.length; i += 1) {
          for (let j = i + 1; j < states.length; j += 1) {
            const a = states[i];
            const b = states[j];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const distance = Math.hypot(dx, dy);
            if (distance >= chipDiameter || distance < 0.001) continue;
            const nx = dx / distance;
            const ny = dy / distance;
            const approaching = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny;
            if (approaching <= 0.001) continue;
            a.vx -= approaching * nx;
            a.vy -= approaching * ny;
            b.vx += approaching * nx;
            b.vy += approaching * ny;
            const overlap = chipDiameter - distance;
            a.x -= nx * overlap * 0.5;
            a.y -= ny * overlap * 0.5;
            b.x += nx * overlap * 0.5;
            b.y += ny * overlap * 0.5;
            a.moved = true;
            b.moved = true;
            if (iteration === 0 && approaching > 28) {
              collisionEvents.push({ x: a.x + nx * distance * 0.5, y: a.y + ny * distance * 0.5, t: step * dt, power: approaching });
            }
          }
        }
      }
      for (const state of states) {
        state.vx *= drag;
        state.vy *= drag;
        if (Math.hypot(state.vx, state.vy) < 3.2) {
          state.vx = 0;
          state.vy = 0;
        }
        state.frames.push({ t: step * dt, x: state.x, y: state.y });
      }
    }
    for (const state of states) {
      if (!state.moved) continue;
      const frames = state.frames.map((frame) => ({
        offset: Math.min(1, frame.t / (durationMs / 1000)),
        translate: `${(frame.x - state.baseX).toFixed(2)}px ${(frame.y - state.baseY).toFixed(2)}px`,
      }));
      const chipKey = state.chip.dataset.chipKey;
      if (chipKey) {
        // Remember the physical resting position across state re-renders. A
        // later chip render restores this independent translate instead of
        // resetting the scattered pile to its original heap layout.
        S.ui.chipOffsets[chipKey] = {
          x: Number((state.x - state.baseX).toFixed(2)),
          y: Number((state.y - state.baseY).toFixed(2)),
        };
      }
      state.chip.animate(frames, { duration: durationMs, easing: 'linear', fill: 'forwards' });
    }
    // Collision glints at the contact point make each billiard-like transfer
    // readable as a separate "clack" rather than a vague overall push.
    const layer = document.getElementById('fx-layer');
    if (layer && typeof Element.prototype.animate === 'function') {
      const color = CHIP_SPARK_COLORS[Number(landed ? landed.textContent.trim() : '')] || '#ffe083';
      for (const event of collisionEvents.slice(0, 14)) {
        window.setTimeout(() => {
          if (!layer.isConnected) return;
          const flash = document.createElement('span');
          flash.className = 'fx-chip-clack';
          flash.setAttribute('aria-hidden', 'true');
          flash.style.left = `${event.x.toFixed(2)}px`;
          flash.style.top = `${event.y.toFixed(2)}px`;
          flash.style.width = `${Math.max(12, Math.min(24, chipDiameter * 0.5)).toFixed(1)}px`;
          flash.style.height = flash.style.width;
          flash.style.setProperty('--clack-color', color);
          layer.appendChild(flash);
          const animation = flash.animate([
            { opacity: 0, transform: 'translate(-50%, -50%) scale(0.3) rotate(0deg)' },
            { opacity: 0.95, transform: 'translate(-50%, -50%) scale(1.15) rotate(25deg)', offset: 0.28 },
            { opacity: 0, transform: 'translate(-50%, -50%) scale(1.9) rotate(52deg)' },
          ], { duration: 230, easing: 'ease-out', fill: 'forwards' });
          animation.onfinish = () => flash.remove();
          animation.oncancel = () => flash.remove();
        }, Math.max(0, event.t * 1000));
      }
    }
  }

  function spawnChipFx(playerId, amount, chipKey) {
    const layer = document.getElementById('fx-layer')
      || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'fx-layer', className: 'fx-layer' }));
    const target = document.querySelector('.table-chip-tray') || document.querySelector('.table-center');
    if (!target || !layer) {
      revealLandedChip(chipKey);
      return;
    }
    const safeId = window.CSS && CSS.escape ? CSS.escape(playerId) : String(playerId).replace(/"/g, '\\"');
    const seat = document.querySelector(`.seat-slot[data-player-id="${safeId}"]`);
    if (!seat) {
      revealLandedChip(chipKey);
      return;
    }
    const startRect = seat.getBoundingClientRect();
    const endRect = target.getBoundingClientRect();
    const avatarRect = seat.querySelector('.seat-avatar')?.getBoundingClientRect();
    const source = avatarRect && avatarRect.width ? avatarRect : startRect;
    const startX = source.left + source.width / 2;
    const startY = source.top + source.height / 2;
    let endX = endRect.left + endRect.width / 2;
    let endY = endRect.top + endRect.height / 2;
    const landedChip = findLandedChipElement(chipKey);
    if (landedChip) {
      const landedRect = landedChip.getBoundingClientRect();
      if (landedRect.width) {
        // Finish at the exact centroid where the new chip will rest in the
        // pile, not at the middle of the whole tray.
        endX = landedRect.left + landedRect.width / 2;
        endY = landedRect.top + landedRect.height / 2;
      }
      landedChip.style.visibility = 'hidden';
    }
    const dx = endX - startX;
    const dy = endY - startY;
    const distance = Math.hypot(dx, dy);
    if (distance < 4) {
      revealLandedChip(chipKey);
      return;
    }
    // Billiard-style shot: launch the chip on a dead-straight line from the
    // bidder's avatar to its exact landing spot. The fast initial impulse then
    // eases like a ball losing speed on cloth; there is no arc, lift or tumble.
    const duration = 520;
    const pointAt = (t) => {
      const progress = 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 1.7);
      return {
        x: startX + dx * progress,
        y: startY + dy * progress,
      };
    };
    const sparkColor = CHIP_SPARK_COLORS[amount] || '#ffe083';
    // Particle trail: emit sparks along the straight shot, delayed to the
    // moment the chip passes each point. Sparks inherit the chip's colour,
    // drift straight backwards like cue chalk dust and fall slightly.
    const sparkCount = 36;
    for (let index = 0; index < sparkCount; index += 1) {
      const t = 0.05 + (index / (sparkCount - 1)) * 0.85;
      const point = pointAt(t);
      const beforePoint = pointAt(Math.max(0, t - 0.018));
      const afterPoint = pointAt(Math.min(1, t + 0.018));
      const vx = afterPoint.x - beforePoint.x;
      const vy = afterPoint.y - beforePoint.y;
      const vLength = Math.max(0.001, Math.hypot(vx, vy));
      const random = (salt) => {
        const value = Math.sin((index + 1) * salt + amount * 0.31) * 43758.5453;
        return value - Math.floor(value);
      };
      const size = index % 5 === 0 ? 10 + random(9.7) * 6 : 4.5 + random(8.3) * 5.5;
      const backDrift = 12 + random(18.1) * 26;
      const sideways = (random(22.7) - 0.5) * 24;
      const sparkDx = -(vx / vLength) * backDrift - (vy / vLength) * sideways + (random(33.1) - 0.5) * 8;
      const sparkDy = -(vy / vLength) * backDrift + (vx / vLength) * sideways + 7 + random(39.4) * 15;
      const sparkLife = 470 + random(51.3) * 300;
      const sparkSpin = (random(63.9) - 0.5) * 260;
      const spark = document.createElement('span');
      spark.className = `fx-chip-spark${index % 5 === 0 ? ' is-star' : (index % 4 === 0 ? ' is-streak' : '')}`;
      spark.setAttribute('aria-hidden', 'true');
      spark.style.left = `${point.x.toFixed(2)}px`;
      spark.style.top = `${point.y.toFixed(2)}px`;
      spark.style.setProperty('--spark-size', `${size.toFixed(2)}px`);
      spark.style.setProperty('--spark-color', sparkColor);
      spark.style.zIndex = String(8 + (index % 3));
      layer.appendChild(spark);
      const removeSpark = () => spark.remove();
      if (typeof spark.animate === 'function') {
        const animation = spark.animate([
          { opacity: 0, transform: 'translate(-50%, -50%) translate(0px, 0px) scale(0.24) rotate(0deg)' },
          {
            opacity: 1,
            transform: `translate(-50%, -50%) translate(${(sparkDx * 0.2).toFixed(2)}px, ${(sparkDy * 0.2).toFixed(2)}px) scale(1.24) rotate(${(sparkSpin * 0.18).toFixed(1)}deg)`,
            offset: 0.13,
          },
          { opacity: 0, transform: `translate(-50%, -50%) translate(${sparkDx.toFixed(2)}px, ${sparkDy.toFixed(2)}px) scale(0.15) rotate(${sparkSpin.toFixed(1)}deg)` },
        ], { duration: sparkLife, delay: t * duration, easing: 'cubic-bezier(0.2, 0.55, 0.35, 1)', fill: 'both' });
        animation.onfinish = removeSpark;
        animation.oncancel = removeSpark;
      } else {
        setTimeout(removeSpark, t * duration + sparkLife + 20);
      }
    }
    const chip = document.createElement('span');
    chip.className = `fx-chip fx-bet-chip ${WAGER_CHIP_CLASSES[amount] || 'chip-generic'}`;
    chip.textContent = amount ? fmt(amount) : '分';
    chip.setAttribute('aria-hidden', 'true');
    chip.style.left = `${startX}px`;
    chip.style.top = `${startY}px`;
    chip.style.zIndex = '10';
    layer.appendChild(chip);
    const spawnLanding = () => {
      if (!document.body.contains(layer)) return;
      const ring = document.createElement('span');
      ring.className = 'fx-chip-landing';
      ring.setAttribute('aria-hidden', 'true');
      ring.style.left = `${endX}px`;
      ring.style.top = `${endY}px`;
      ring.style.setProperty('--landing-color', sparkColor);
      layer.appendChild(ring);
      if (typeof ring.animate === 'function') {
        const animation = ring.animate([
          { transform: 'translate(-50%, -50%) scale(0.35)', opacity: 0.9 },
          { transform: 'translate(-50%, -50%) scale(1.45)', opacity: 0.35, offset: 0.55 },
          { transform: 'translate(-50%, -50%) scale(2.05)', opacity: 0 },
        ], { duration: 360, easing: 'cubic-bezier(0.2, 0.7, 0.25, 1)', fill: 'forwards' });
        animation.onfinish = () => ring.remove();
        animation.oncancel = () => ring.remove();
      } else {
        setTimeout(() => ring.remove(), 380);
      }
    };
    const remove = () => {
      if (!chip.isConnected) return;
      revealLandedChip(chipKey);
      knockNearbyChips(endX, endY, chipKey);
      spawnLanding();
      chip.remove();
    };
    if (typeof chip.animate === 'function') {
      const frames = [];
      const samples = 18;
      for (let index = 0; index <= samples; index += 1) {
        const t = index / samples;
        const point = pointAt(t);
        const enter = Math.min(1, t / 0.09);
        const leave = t <= 0.88 ? 1 : Math.max(0, (1 - t) / 0.12);
        const scale = t < 0.12
          ? 0.58 + (t / 0.12) * 0.54
          : 1.12 - Math.max(0, (t - 0.82) / 0.18) * 0.2;
        frames.push({
          offset: t,
          opacity: Math.min(enter, leave),
          transform: `translate(-50%, -50%) translate(${(point.x - startX).toFixed(2)}px, ${(point.y - startY).toFixed(2)}px) scale(${scale.toFixed(3)})`,
        });
      }
      const animation = chip.animate(frames, { duration, easing: 'linear', fill: 'forwards' });
      animation.onfinish = remove;
      animation.oncancel = remove;
    } else {
      setTimeout(remove, duration + 20);
    }
  }

  function runEffects(effects) {
    if (!effects) return;
    if (effects.newHand) {
      setTimeout(() => {
        S.ui.dealing = false;
        document.querySelectorAll('.game-layout.is-dealing').forEach((element) => {
          element.classList.remove('is-dealing');
        });
      }, 900);
      playSound('deal');
    }
    if (effects.myTurn) playSound('turn');
    const sounded = new Set();
    const once = (kind) => {
      if (sounded.has(kind)) return;
      sounded.add(kind);
      playSound(kind);
    };
    for (const effect of effects.actions) {
      if (/(跟注|闷跟|加注|闷加)/.test(effect.action)) {
        once('chip');
      } else if (/看牌/.test(effect.action)) {
        once('look');
      } else if (/弃牌/.test(effect.action)) {
        once('fold');
      } else if (/比牌/.test(effect.action)) {
        once('compare');
      }
    }
    for (const chip of effects.chips) {
      const landedChip = findLandedChipElement(chip.chipKey);
      if (landedChip) landedChip.style.visibility = 'hidden';
    }
    effects.chips.forEach((chip, index) => {
      // If a poll coalesces several actions, toss each chip in a short stagger
      // so every payment stays readable instead of stacking on one frame.
      window.setTimeout(() => spawnChipFx(chip.playerId, chip.amount, chip.chipKey), index * 95);
    });
    if (effects.settled) playSound(effects.won ? 'win' : 'settle');
  }

  // ---------------------------------------------------------------------------
  // Server-anchored compare / settlement presentation
  // ---------------------------------------------------------------------------

  function timelineEscape(value) {
    return window.CSS && typeof CSS.escape === 'function'
      ? CSS.escape(String(value))
      : String(value).replace(/["\\]/g, '\\$&');
  }

  function stopSettleRoll() {
    if (S.ui.settleRollFrame) {
      cancelAnimationFrame(S.ui.settleRollFrame);
      S.ui.settleRollFrame = null;
    }
    S.ui.settleRollKey = null;
  }

  function clearTimedFx() {
    if (S.ui.settleTimer) {
      clearTimeout(S.ui.settleTimer);
      S.ui.settleTimer = null;
    }
    if (S.ui.compareTimer) {
      clearTimeout(S.ui.compareTimer);
      S.ui.compareTimer = null;
    }
    stopSettleRoll();
    S.ui.collectFxKey = null;
    document.querySelectorAll('.fx-collect-chip').forEach((element) => element.remove());
  }

  function applyRollingScore(playerId, value) {
    const selector = `[data-score-player="${timelineEscape(playerId)}"]`;
    document.querySelectorAll(selector).forEach((element) => {
      element.textContent = fmtSigned(value);
    });
  }

  function startSettleRoll(key) {
    stopSettleRoll();
    S.ui.settleRollKey = key;
    const step = () => {
      S.ui.settleRollFrame = null;
      const state = S.state;
      if (
        !state
        || state.phase !== 'settling'
        || !state.result
        || settlementResultKey(state.result) !== key
      ) {
        S.ui.settleRollKey = null;
        return;
      }
      const result = state.result;
      const startAt = Number(result.settledAt);
      const endAt = Number(result.collectEndsAt);
      const now = serverNow();
      const progress = endAt > startAt
        ? Math.min(1, Math.max(0, (now - startAt) / (endAt - startAt)))
        : 1;
      const eased = 1 - Math.pow(1 - progress, 3);
      const from = Number(result.winnerScoreBefore);
      const to = Number(result.winnerScoreAfter);
      const value = Math.round(from + (to - from) * eased);
      applyRollingScore(result.winnerId, value);
      if (progress < 1) {
        S.ui.settleRollFrame = requestAnimationFrame(step);
      } else {
        S.ui.settleRollKey = null;
      }
    };
    step();
  }

  function spawnCollectChips(result) {
    const remaining = Number(result.collectEndsAt) - serverNow();
    if (!Number.isFinite(remaining) || remaining <= 40) return;
    const pile = document.querySelector('.settle-chip-pile');
    if (!pile) return;
    const chipElements = [...pile.querySelectorAll('.seat-chip')];
    if (!chipElements.length) return;
    const target = document.querySelector(
      `.seat-slot[data-player-id="${timelineEscape(result.winnerId)}"] .seat-avatar .avatar`,
    ) || document.querySelector('.settle-champion-avatar .avatar');
    if (!target) return;
    const targetRect = target.getBoundingClientRect();
    const targetX = targetRect.left + targetRect.width / 2;
    const targetY = targetRect.top + targetRect.height / 2;
    const layer = document.getElementById('fx-layer')
      || document.body.appendChild(Object.assign(document.createElement('div'), {
        id: 'fx-layer',
        className: 'fx-layer',
      }));
    chipElements.forEach((chip, index) => {
      const rect = chip.getBoundingClientRect();
      const startX = rect.left + rect.width / 2;
      const startY = rect.top + rect.height / 2;
      const dx = targetX - startX;
      const dy = targetY - startY;
      const colorMatch = String(chip.className).match(/chip-(silver|azure|violet|indigo|gold|generic)/);
      const flyer = document.createElement('span');
      flyer.className = `fx-chip fx-collect-chip ${colorMatch ? colorMatch[0] : 'chip-gold'}`;
      flyer.textContent = chip.textContent.trim();
      flyer.setAttribute('aria-hidden', 'true');
      flyer.style.left = `${startX}px`;
      flyer.style.top = `${startY}px`;
      layer.appendChild(flyer);
      const delay = Math.min(index * 12, 220);
      const duration = Math.max(220, remaining - delay);
      const remove = () => flyer.remove();
      if (typeof flyer.animate === 'function') {
        const animation = flyer.animate([
          { transform: 'translate(-50%, -50%) scale(1)', opacity: 1 },
          { transform: `translate(calc(-50% + ${dx * 0.16}px), calc(-50% + ${dy * 0.16}px - 10px)) scale(1.1)`, opacity: 1, offset: 0.25 },
          { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(0.28)`, opacity: 0.15 },
        ], {
          duration,
          delay,
          easing: 'cubic-bezier(0.3, 0.15, 0.25, 1)',
          fill: 'forwards',
        });
        animation.onfinish = remove;
        animation.oncancel = remove;
      } else {
        setTimeout(remove, duration + delay);
      }
    });
  }

  function syncTimedFx() {
    const state = S.state;
    if (S.ui.settleTimer) {
      clearTimeout(S.ui.settleTimer);
      S.ui.settleTimer = null;
    }
    if (S.ui.compareTimer) {
      clearTimeout(S.ui.compareTimer);
      S.ui.compareTimer = null;
    }
    if (!state) {
      stopSettleRoll();
      S.ui.collectFxKey = null;
      return;
    }
    const now = serverNow();
    if (state.phase === 'settling' && state.result) {
      const key = settlementResultKey(state.result);
      if (now < Number(state.result.collectEndsAt)) {
        if (S.ui.collectFxKey !== key) {
          S.ui.collectFxKey = key;
          spawnCollectChips(state.result);
        }
        const staticPile = document.querySelector('.settle-chip-pile');
        if (staticPile && S.ui.collectFxKey === key) staticPile.style.opacity = '0';
        startSettleRoll(key);
        S.ui.settleTimer = setTimeout(() => {
          S.ui.settleTimer = null;
          render();
        }, Math.max(16, Number(state.result.collectEndsAt) - now + 25));
      } else {
        stopSettleRoll();
      }
    } else {
      stopSettleRoll();
      S.ui.collectFxKey = null;
    }
    if (state.compareFx) {
      const remaining = Number(state.compareFx.endsAt) - now;
      if (Number.isFinite(remaining) && remaining > -100) {
        S.ui.compareTimer = setTimeout(() => {
          S.ui.compareTimer = null;
          render();
        }, Math.max(16, remaining + 35));
      }
    }
  }

  function validateUiAgainstState() {
    const state = S.state;
    if (!state) return;
    const isHost = state.myId === state.hostId;
    const mine = state.hand ? state.hand.me : null;

    const canEditSettings = isHost && state.phase === 'preparing' && state.handNo === 0 && !state.hand;
    if (!canEditSettings) {
      S.ui.settingsDraft = null;
      S.ui.settingsDirty = false;
      S.ui.blindDraft = null;
    }

    if (!isHost) {
      S.ui.settingsDraft = null;
      S.ui.settingsDirty = false;
      if (S.ui.modal && (S.ui.modal.type === 'manage' || S.ui.modal.type === 'kick' || S.ui.modal.type === 'reset' || S.ui.modal.type === 'settings')) {
        S.ui.modal = null;
      }
    }

    if (S.ui.compareTargeting) {
      const canStillPick = Boolean(
        mine
        && mine.isTurn
        && mine.active
        && mine.canCompare
        && !state.compareFx
        && Array.isArray(mine.compareTargets)
        && mine.compareTargets.length > 0,
      );
      if (!canStillPick) S.ui.compareTargeting = false;
    }

    if (!S.ui.modal) return;
    const type = S.ui.modal.type;
    if (type === 'compare') {
      if (!mine || !mine.isTurn || !mine.active || !mine.canCompare) S.ui.modal = null;
    } else if (type === 'manage') {
      if (!isHost || state.phase === 'playing' || state.phase === 'settling') S.ui.modal = null;
    } else if (type === 'kick') {
      const target = playerById(state, S.ui.modal.targetId);
      if (!isHost || !target || state.phase === 'playing' || state.phase === 'settling') S.ui.modal = null;
      else S.ui.modal.targetName = target.name;
    } else if (type === 'reset') {
      if (!isHost || state.phase === 'settling') S.ui.modal = null;
    } else if (type === 'settings') {
      if (!canEditSettings) S.ui.modal = null;
    } else if (type === 'settlement') {
      if (state.phase !== 'matchEnd') S.ui.modal = null;
    }
  }

  function fingerprintState(state) {
    const { serverNow: _serverNow, ...stable } = state;
    return JSON.stringify(stable);
  }

  function applyState(state) {
    if (!state || typeof state !== 'object') return;
    const serverTime = Number(state.serverNow);
    if (
      S.state
      && S.state.code === state.code
      && serverTime < Number(S.state.serverNow)
    ) {
      return;
    }
    S.clockOffset = serverTime - Date.now();
    const previousPhase = S.state && S.state.code === state.code ? S.state.phase : null;
    const enteringMatchEnd = state.phase === 'matchEnd' && previousPhase !== 'matchEnd';
    const fingerprint = fingerprintState(state);
    S.code = state.code;
    S.playerId = state.myId;
    handleVoiceEvents(state);
    if (
      S.state
      && S.state.code === state.code
      && fingerprint === S.stateFingerprint
    ) {
      // Nothing except the server clock changed. Keep the latest clock and
      // skip the DOM work so typing and open dialogs stay stable.
      S.state = state;
      return;
    }
    const samePlayingHand = Boolean(
      S.state
      && S.state.code === state.code
      && S.state.phase === 'playing'
      && state.phase === 'playing'
      && S.state.handNo === state.handNo,
    );
    if (!samePlayingHand) S.ui.chipOffsets = {};
    const previousState = S.state;
    const effects = detectEffects(previousState, state);
    if (effects && effects.newHand) S.ui.dealing = true;
    if (effects && effects.lookReveal) {
      window.clearTimeout(S.ui.lookRevealTimer);
      S.ui.lookReveal = true;
      S.ui.lookRevealTimer = window.setTimeout(() => {
        S.ui.lookReveal = false;
        document.querySelectorAll('.hand-tray.is-revealing').forEach((element) => {
          element.classList.remove('is-revealing');
        });
      }, 1100);
    }
    S.state = state;
    S.stateFingerprint = fingerprint;
    if (enteringMatchEnd) S.ui.modal = { type: 'settlement' };
    validateUiAgainstState();
    render();
    runEffects(effects);
  }

  // ---------------------------------------------------------------------------
  // Rendering entry point
  // ---------------------------------------------------------------------------

  function render() {
    const active = document.activeElement;
    let focusId = null;
    let selectionStart = null;
    let selectionEnd = null;
    if (active && active.id && document.getElementById('app') && document.getElementById('app').contains(active)) {
      focusId = active.id;
      if (typeof active.selectionStart === 'number') {
        selectionStart = active.selectionStart;
        selectionEnd = active.selectionEnd;
      }
    }

    const app = document.getElementById('app');
    if (!app) return;
    if (S.state) app.innerHTML = renderRoom(S.state);
    else app.innerHTML = renderLanding();
    document.body.classList.toggle('is-modal-open', Boolean(S.ui.modal));
    updateCountdowns();
    positionSeats();
    syncTimedFx();

    if (focusId) {
      const element = document.getElementById(focusId);
      if (element) {
        try {
          element.focus({ preventScroll: true });
          if (selectionStart !== null && typeof element.setSelectionRange === 'function') {
            element.setSelectionRange(selectionStart, selectionEnd);
          }
        } catch {
          // Ignore focus restoration errors.
        }
      }
    }
    updateDocumentTitle();
  }

  // Place all nine seats at equal arc-length steps on the actual oval rim.
  // The table is taller on phones and wider on desktops, so equal-angle
  // spacing would leave the sides crowded and the top/bottom sparse.
  function positionSeats() {
    const stage = document.querySelector('.table-stage');
    if (!stage) return;
    const oval = stage.querySelector('.table-oval');
    if (!oval) return;
    const stageRect = stage.getBoundingClientRect();
    const ovalRect = oval.getBoundingClientRect();
    if (!ovalRect.width || !ovalRect.height) return;
    // Measure the real rendered oval so responsive CSS changes (mobile vs
    // desktop insets) keep every avatar exactly on its rim.
    const radiusX = ovalRect.width / 2;
    const radiusY = ovalRect.height / 2;
    const centerX = ovalRect.left - stageRect.left + radiusX;
    const centerY = ovalRect.top - stageRect.top + radiusY;
    const steps = 720;
    const cumulative = new Float64Array(steps + 1);
    // Display slot 0 is always the front/bottom-centre seat. Increasing
    // display slots proceed clockwise (bottom -> left -> top -> right).
    const start = Math.PI / 2;
    let prevX = radiusX * Math.cos(start);
    let prevY = radiusY * Math.sin(start);
    let total = 0;
    for (let index = 1; index <= steps; index += 1) {
      const angle = start + index * (Math.PI * 2 / steps);
      const x = radiusX * Math.cos(angle);
      const y = radiusY * Math.sin(angle);
      total += Math.hypot(x - prevX, y - prevY);
      cumulative[index] = total;
      prevX = x;
      prevY = y;
    }
    const slots = stage.querySelectorAll('.seat-slot[data-seat]');
    const ringSize = Math.max(1, slots.length);
    for (const slot of slots) {
      const displaySlot = Number(slot.dataset.displaySlot);
      if (!Number.isInteger(displaySlot) || displaySlot < 0) continue;
      const target = total * (displaySlot / ringSize);
      let low = 1;
      let high = steps;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (cumulative[mid] < target) low = mid + 1;
        else high = mid;
      }
      const segmentStart = cumulative[low - 1];
      const segmentLength = Math.max(0.0001, cumulative[low] - segmentStart);
      const within = Math.max(0, Math.min(1, (target - segmentStart) / segmentLength));
      const angle = start + (low - 1 + within) * (Math.PI * 2 / steps);
      const x = centerX + radiusX * Math.cos(angle);
      const y = centerY + radiusY * Math.sin(angle);
      slot.style.left = `${x.toFixed(2)}px`;
      slot.style.top = `${y.toFixed(2)}px`;
      slot.dataset.rim = 'ellipse';
    }
  }

  let seatLayoutFrame = null;
  window.addEventListener('resize', () => {
    if (seatLayoutFrame !== null) return;
    seatLayoutFrame = window.requestAnimationFrame(() => {
      seatLayoutFrame = null;
      positionSeats();
    });
  });

  function updateDocumentTitle() {
    let title = '炸金花 · 好友牌局';
    const state = S.state;
    if (state) {
      if (state.phase === 'playing' && state.hand && state.hand.me && state.hand.me.isTurn) {
        title = '轮到你 · 炸金花';
      } else if (state.phase === 'playing') {
        title = `第 ${state.handNo}/${state.totalHands} 局 · 炸金花`;
      } else if (state.phase === 'preparing') {
        title = `${state.handNo === 0 ? '等待开局' : `准备第 ${state.handNo + 1} 局`} · 炸金花`;
      } else if (state.phase === 'lobby') {
        title = `房间 ${state.code} · 炸金花`;
      } else {
        title = `第 ${state.handNo}/${state.totalHands} 局 · 炸金花`;
      }
    }
    document.title = title;
  }

  function serverNow() {
    return Date.now() + S.clockOffset;
  }

  function updateCountdowns() {
    for (const element of document.querySelectorAll('[data-countdown]')) {
      const deadline = Number(element.dataset.countdown);
      if (!Number.isFinite(deadline)) continue;
      const remaining = Math.max(0, deadline - serverNow());
      const seconds = Math.ceil(remaining / 1000);
      element.textContent = `${seconds}s`;
      element.classList.toggle('is-urgent', remaining <= 3_000);
    }
  }

  // ---------------------------------------------------------------------------
  // State polling
  // ---------------------------------------------------------------------------

  const POLL_INTERVAL_MS = 300;
  const POLL_TIMEOUT_MS = 12_000;

  function stopPolling() {
    S.polling = false;
    if (S.pollTimer) {
      clearTimeout(S.pollTimer);
      S.pollTimer = null;
    }
  }

  async function getState(code, token) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), POLL_TIMEOUT_MS);
    try {
      let response;
      try {
        response = await fetch(
          `/api/state?code=${encodeURIComponent(code)}&token=${encodeURIComponent(token)}`,
          { cache: 'no-store', signal: controller.signal },
        );
      } catch (cause) {
        const error = new Error(
          cause && cause.name === 'AbortError'
            ? '请求超时，请检查网络'
            : '网络连接失败，请检查网络',
        );
        throw error;
      }
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (!response.ok || !data || data.ok !== true) {
        const error = new Error((data && data.error) || `请求失败（${response.status}）`);
        error.status = response.status;
        throw error;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async function pollOnce(code, token) {
    if (!S.polling || S.code !== code || S.token !== token) return;
    try {
      const data = await getState(code, token);
      if (!S.polling || S.code !== code || S.token !== token) return;
      setConnectionLost(false);
      applyState(data.state);
    } catch (error) {
      if (!S.polling || S.code !== code || S.token !== token) return;
      if (error.status === 403 || error.status === 404) {
        forcedExit(error.message || '房间已关闭');
        return;
      }
      setConnectionLost(true);
    }
    if (S.polling && S.code === code && S.token === token) {
      S.pollTimer = setTimeout(() => {
        pollOnce(code, token);
      }, POLL_INTERVAL_MS);
    }
  }

  function startPolling() {
    stopPolling();
    if (!S.code || !S.token) return;
    S.polling = true;
    S.pollTimer = null;
    setConnectionLost(false);
    pollOnce(S.code, S.token);
  }

  async function refreshFromServer() {
    if (!S.code || !S.token) return;
    const code = S.code;
    const token = S.token;
    try {
      const data = await getState(code, token);
      if (S.code !== code || S.token !== token) return;
      setConnectionLost(false);
      applyState(data.state);
    } catch (error) {
      if (S.code !== code || S.token !== token) return;
      if (error.status === 403 || error.status === 404) {
        forcedExit(error.message || '房间已关闭');
      }
    }
  }

  function clearRoomUi() {
    stopPolling();
    clearTimedFx();
    stopSpeech();
    S.code = null;
    S.token = null;
    S.playerId = null;
    S.state = null;
    S.stateFingerprint = null;
    S.ui.modal = null;
    S.ui.settingsDraft = null;
    S.ui.settingsDirty = false;
    S.ui.blindDraft = null;
    S.ui.compareTargeting = false;
    S.ui.chipOffsets = {};
    S.ui.connectionLost = false;
    S.ui.pending = false;
    S.ui.leaving = false;
    S.ui.dealing = false;
    S.ui.lastVoiceEventId = null;
    S.ui.joinCode = '';
  }

  function leaveCleanupUrl() {
    try {
      history.replaceState(null, '', '/');
    } catch {
      // Ignore.
    }
  }

  function forcedExit(message) {
    const code = S.code;
    if (code) {
      delete S.sessions[code];
      saveSessions();
      if (getCurrentRoom() === code) setCurrentRoom('');
    }
    stopPolling();
    clearRoomUi();
    leaveCleanupUrl();
    document.body.classList.remove('is-modal-open');
    render();
    if (message) toast(message, 'error');
    window.scrollTo(0, 0);
  }

  async function enterRoom(data, name) {
    stopPolling();
    clearTimedFx();
    stopSpeech();
    S.code = data.code;
    S.token = data.token;
    S.playerId = data.playerId || data.spectatorId || data.state?.myId || null;
    S.state = data.state || null;
    S.stateFingerprint = data.state ? fingerprintState(data.state) : null;
    S.clockOffset = data.state ? Number(data.state.serverNow) - Date.now() : 0;
    S.ui.modal = null;
    if (data.state && data.state.phase === 'matchEnd') {
      S.ui.modal = { type: 'settlement' };
    }
    S.ui.settingsDraft = null;
    S.ui.settingsDirty = false;
    S.ui.blindDraft = null;
    S.ui.compareTargeting = false;
    S.ui.chipOffsets = {};
    S.ui.connectionLost = false;
    S.ui.authBusy = false;
    S.ui.bootError = '';
    S.ui.leaving = false;
    S.ui.dealing = false;
    S.ui.lastVoiceEventId = latestVoiceEventId(data.state);
    S.ui.joinCode = '';
    const role = data.role || data.state?.viewerRole || 'player';
    const finalName = name
      || data.state?.viewerName
      || (role === 'spectator' ? '旁观者' : '玩家');
    S.sessions[S.code] = { token: S.token, name: finalName, playerId: S.playerId, role };
    saveSessions();
    setCurrentRoom(S.code);
    if (role !== 'spectator') saveName(finalName);
    S.ui.name = finalName;
    try {
      history.replaceState(null, '', `/?room=${encodeURIComponent(S.code)}`);
    } catch {
      // Ignore.
    }
    startPolling();
    validateUiAgainstState();
    render();
    window.scrollTo(0, 0);
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  function setBusy(busy) {
    const app = document.getElementById('app');
    if (app) {
      app.classList.toggle('is-busy', busy);
      app.querySelectorAll('.action-btn, .quick-btn, .target-btn').forEach((button) => {
        if (button.dataset.baseDisabled === undefined) {
          button.dataset.baseDisabled = button.disabled ? '1' : '0';
        }
        button.disabled = busy || button.dataset.baseDisabled === '1';
      });
    }
  }

  async function doAction(type, payload = {}, options = {}) {
    if (!S.code || !S.token) return null;
    if (S.ui.pending) return null;
    S.ui.pending = true;
    setBusy(true);
    try {
      const data = await api('/api/action', {
        code: S.code,
        token: S.token,
        type,
        ...payload,
      });
      if (data.state) applyState(data.state);
      return data;
    } catch (error) {
      if (!options.silent) toast(error.message || '操作失败', 'error');
      return null;
    } finally {
      S.ui.pending = false;
      setBusy(false);
    }
  }

  function validateSettings(settings) {
    if (!Number.isInteger(settings.totalHands) || settings.totalHands < 1 || settings.totalHands > 100) {
      return '总局数需为 1–100 的整数';
    }
    if (!Number.isInteger(settings.baseBet) || settings.baseBet < 1 || settings.baseBet > 1_000_000) {
      return '底注必须为 1–1000000 的整数';
    }
    if (!Number.isInteger(settings.potCap) || settings.potCap < 1 || settings.potCap > 1_000_000) {
      return '奖池封顶必须为 1–1000000 的整数';
    }
    if (!['any', 'looked', 'separate'].includes(settings.comparePolicy)) return '比牌限制不正确';
    return null;
  }

  function readSettingsFormRaw(form) {
    const raw = {};
    for (const field of form.querySelectorAll('[data-setting]')) {
      const key = field.dataset.setting;
      if (field.type === 'checkbox') raw[key] = field.checked;
      else raw[key] = field.value;
    }
    return raw;
  }

  function syncSettingsDirtyUi() {
    document.querySelectorAll('.dirty-hint').forEach((element) => {
      element.hidden = !S.ui.settingsDirty;
    });
    document.querySelectorAll('[data-form="settings"]').forEach((form) => {
      form.classList.toggle('is-dirty', S.ui.settingsDirty);
    });
  }

  function updateSettingsDraftFromForm() {
    const form = document.querySelector('[data-form="settings"]');
    if (!form) return;
    S.ui.settingsDraft = readSettingsFormRaw(form);
    S.ui.settingsDirty = true;
  }

  async function saveSettingsFromForm(form) {
    const raw = readSettingsFormRaw(form);
    const settings = {
      totalHands: Number(raw.totalHands),
      baseBet: Number(raw.baseBet),
      potCap: Number(raw.potCap),
      special235: Boolean(raw.special235),
      a23High: Boolean(raw.a23High),
      comparePolicy: raw.comparePolicy,
    };
    const validationError = validateSettings(settings);
    if (validationError) {
      toast(validationError, 'error');
      return;
    }
    const result = await doAction('updateSettings', { settings });
    if (result) {
      S.ui.settingsDraft = null;
      S.ui.settingsDirty = false;
      if (S.ui.modal && S.ui.modal.type === 'settings') S.ui.modal = null;
      syncSettingsDirtyUi();
      render();
      toast('设置已保存', 'success');
    }
  }

  async function startHandFromUi() {
    const state = S.state;
    if (!state) return;
    if (state.myId !== state.hostId) return;
    if (S.ui.settingsDirty) {
      toast('请先保存房间设置，再开始牌局', 'error');
      return;
    }
    if (state.onlineCount < 2) {
      toast('至少需要 2 名在线玩家才能开局', 'error');
      return;
    }
    if (state.phase !== 'lobby') return;
    const select = document.getElementById('blind-select');
    const rounds = select ? Number(select.value) : Number(state.nextBlindRounds);
    if (!Number.isInteger(rounds) || rounds < 0 || rounds > state.maxBlindRounds) {
      toast('强制闷牌轮数无效', 'error');
      return;
    }
    const result = await doAction('startHand', { blindRounds: rounds });
    if (result) {
      S.ui.blindDraft = null;
      if (S.ui.modal) S.ui.modal = null;
      render();
    }
  }

  async function toggleReadyFromUi() {
    const state = S.state;
    if (!state || state.phase !== 'preparing') return;
    const me = myPlayer(state);
    if (!me) return;
    if (!me.ready && state.handNo === 0 && state.myId === state.hostId) {
      if (S.ui.settingsDirty) {
        toast('请先保存房间设置，再准备开局', 'error');
        return;
      }
      const select = document.getElementById('blind-select');
      const rounds = select ? Number(select.value) : Number(state.nextBlindRounds);
      if (!Number.isInteger(rounds) || rounds < 0 || rounds > state.maxBlindRounds) {
        toast('强制闷牌轮数无效', 'error');
        return;
      }
      if (rounds !== Number(state.nextBlindRounds)) {
        const saved = await doAction('setBlindRounds', { rounds });
        if (!saved) return;
      }
    }
    const result = await doAction('toggleReady');
    if (result) {
      S.ui.blindDraft = null;
      if (!S.state || S.state.phase !== 'matchEnd') S.ui.modal = null;
      render();
    }
  }

  async function takeSeatFromUi(seat) {
    const state = S.state;
    if (!state || state.phase !== 'preparing') return;
    if (!Number.isInteger(seat) || seat < 0 || seat >= (state.maxPlayers || 9)) return;
    const target = state.players.find((player) => player.seat === seat);
    if (state.viewerRole === 'player' && target && target.id === state.myId) return;
    const wasSpectator = state.viewerRole === 'spectator';
    const result = await doAction('takeSeat', { seat });
    if (result) {
      S.ui.modal = null;
      if (S.sessions[S.code]) {
        S.sessions[S.code].role = S.state.viewerRole;
        S.sessions[S.code].playerId = S.state.myId;
        saveSessions();
      }
      render();
      toast(wasSpectator ? '已入座，默认未准备，请点击“准备”' : '已换座，准备状态已保留', 'success');
    }
  }

  async function becomeSpectatorFromUi() {
    const state = S.state;
    if (!state || state.phase !== 'preparing' || state.viewerRole !== 'player') return;
    const result = await doAction('becomeSpectator');
    if (result) {
      S.ui.modal = null;
      if (S.sessions[S.code]) {
        S.sessions[S.code].role = 'spectator';
        saveSessions();
      }
      render();
      toast('已转为旁观，原座位已空出，准备状态已取消', 'info');
    }
  }

  async function leaveCurrentRoom() {
    if (!S.code) return;
    const code = S.code;
    const token = S.token;
    const leavingMessage = S.state && S.state.viewerRole === 'spectator'
      ? '你已退出旁观'
      : '你已离开房间';
    S.ui.leaving = true;
    stopPolling();
    const result = await doAction('leave');
    S.ui.leaving = false;
    if (!result || !result.left) {
      if (S.code === code && S.token === token) startPolling();
      return;
    }
    delete S.sessions[code];
    saveSessions();
    if (getCurrentRoom() === code) setCurrentRoom('');
    clearRoomUi();
    leaveCleanupUrl();
    document.body.classList.remove('is-modal-open');
    render();
    toast(leavingMessage, 'info');
    window.scrollTo(0, 0);
  }

  async function onLandingCreate(form) {
    if (S.ui.authBusy) return;
    const input = form.querySelector('#create-name');
    const name = input ? input.value.trim() : '';
    if (!name) {
      toast('请输入昵称', 'error');
      if (input) input.focus();
      return;
    }
    S.ui.authBusy = true;
    try {
      const data = await api('/api/create', { name });
      await enterRoom(data, name);
    } catch (error) {
      toast(error.message || '创建房间失败', 'error');
    } finally {
      S.ui.authBusy = false;
    }
  }

  async function onLandingJoin(form) {
    if (S.ui.authBusy) return;
    const nameInput = form.querySelector('#join-name');
    const codeInput = form.querySelector('#join-code');
    const name = nameInput ? nameInput.value.trim() : '';
    const code = cleanCodeInput(codeInput ? codeInput.value : '');
    if (!name) {
      toast('请输入昵称', 'error');
      if (nameInput) nameInput.focus();
      return;
    }
    if (code.length !== 4) {
      toast('请输入 4 位房间号', 'error');
      if (codeInput) codeInput.focus();
      return;
    }
    S.ui.authBusy = true;
    try {
      const data = await api('/api/join', { code, name });
      await enterRoom(data, name);
    } catch (error) {
      toast(error.message || '加入房间失败', 'error');
    } finally {
      S.ui.authBusy = false;
    }
  }

  async function watchRoomFromLanding() {
    if (S.ui.authBusy) return;
    const nameInput = document.getElementById('join-name');
    const codeInput = document.getElementById('join-code');
    const code = cleanCodeInput(codeInput ? codeInput.value : '');
    const name = nameInput ? nameInput.value.trim() : '';
    if (code.length !== 4) {
      toast('请输入 4 位房间号', 'error');
      if (codeInput) codeInput.focus();
      return;
    }
    S.ui.authBusy = true;
    try {
      const data = await api('/api/watch', { code, name });
      await enterRoom(data, name || data.state?.viewerName || '旁观者');
    } catch (error) {
      toast(error.message || '进入旁观失败', 'error');
    } finally {
      S.ui.authBusy = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Event handlers
  // ---------------------------------------------------------------------------

  async function handleClick(event) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    unlockAudio();

    if (target.classList.contains('modal-backdrop')) {
      if (S.ui.modal && S.ui.modal.type === 'settings') {
        S.ui.settingsDraft = null;
        S.ui.settingsDirty = false;
      }
      S.ui.modal = null;
      render();
      return;
    }

    const actionElement = target.closest('[data-action]');
    if (!actionElement) return;
    const action = actionElement.dataset.action;
    if (
      S.state
      && S.state.compareFx
      && ['look', 'bet', 'open-compare', 'do-compare', 'fold', 'start-hand'].includes(action)
    ) {
      toast('比牌动画播放中，请稍候', 'info');
      return;
    }

    if (action === 'toggle-sound') {
      toggleSound();
      return;
    }
    if (action === 'watch-room') {
      await watchRoomFromLanding();
      return;
    }
    if (action === 'copy-code') {
      if (S.state) copyText(S.state.code, '房间号已复制');
      return;
    }
    if (action === 'copy-link') {
      if (S.state) copyText(shareUrl(S.state.code), '邀请链接已复制');
      return;
    }
    if (action === 'close-modal') {
      if (S.ui.modal && S.ui.modal.type === 'settings') {
        S.ui.settingsDraft = null;
        S.ui.settingsDirty = false;
      }
      S.ui.modal = null;
      render();
      return;
    }
    if (action === 'open-modal') {
      const modalType = actionElement.dataset.modal;
      if (!modalType) return;
      if (modalType === 'settlement' && (!S.state || S.state.phase !== 'matchEnd')) return;
      if (modalType === 'reset') S.ui.modal = { type: 'reset' };
      else if (modalType === 'leave') S.ui.modal = { type: 'leave' };
      else S.ui.modal = { type: modalType };
      render();
      return;
    }
    if (action === 'start-hand') {
      startHandFromUi();
      return;
    }
    if (action === 'toggle-ready') {
      await toggleReadyFromUi();
      return;
    }
    if (action === 'take-seat') {
      const seat = Number(actionElement.dataset.seat);
      await takeSeatFromUi(seat);
      return;
    }
    if (action === 'become-spectator') {
      await becomeSpectatorFromUi();
      return;
    }
    if (action === 'look') {
      doAction('look');
      return;
    }
    if (action === 'bet') {
      const level = Number(actionElement.dataset.level);
      if (!Number.isInteger(level)) return;
      await doAction('bet', { level });
      return;
    }
    if (action === 'open-compare') {
      const state = S.state;
      const mine = state && state.hand && state.hand.me;
      if (mine && mine.isTurn && mine.active && mine.canCompare) {
        const targets = Array.isArray(mine.compareTargets) ? mine.compareTargets : [];
        if (Number(state.hand.activeCount) === 2 && targets.length === 1) {
          // With only one valid opponent left there is nothing to choose:
          // the compare button itself submits the duel immediately.
          S.ui.compareTargeting = false;
          const result = await doAction('compare', { targetId: targets[0].id });
          if (result) {
            if (!S.ui.modal || S.ui.modal.type !== 'settlement') S.ui.modal = null;
            render();
          }
          return;
        }
        // Multiple opponents: stay on the table and frame every selectable
        // opponent's own avatar. Clicking the framed seat submits the compare;
        // clicking this button again (or Escape) cancels targeting.
        S.ui.compareTargeting = !S.ui.compareTargeting;
        S.ui.modal = null;
        render();
      }
      return;
    }
    if (action === 'do-compare') {
      const targetId = actionElement.dataset.target;
      if (!targetId) return;
      const state = S.state;
      const mine = state && state.hand && state.hand.me;
      const targets = mine && Array.isArray(mine.compareTargets) ? mine.compareTargets : [];
      if (!S.ui.compareTargeting || !mine || !mine.isTurn || !mine.active || !mine.canCompare
        || !targets.some((target) => target.id === targetId)) {
        return;
      }
      S.ui.compareTargeting = false;
      const result = await doAction('compare', { targetId });
      if (result) {
        if (!S.ui.modal || S.ui.modal.type !== 'settlement') S.ui.modal = null;
        render();
      }
      return;
    }
    if (action === 'fold') {
      const state = S.state;
      const mine = state && state.hand && state.hand.me;
      if (!mine || !mine.isTurn || !mine.active || !mine.canFold) return;
      // One click folds immediately: no confirmation modal or extra step.
      const result = await doAction('fold');
      if (result) {
        if (!S.ui.modal || S.ui.modal.type !== 'settlement') S.ui.modal = null;
        render();
      }
      return;
    }
    if (action === 'open-kick') {
      const targetId = actionElement.dataset.player;
      const state = S.state;
      const player = state ? playerById(state, targetId) : null;
      if (!targetId || !player) return;
      S.ui.modal = { type: 'kick', targetId, targetName: player.name };
      render();
      return;
    }
    if (action === 'do-kick') {
      const targetId = actionElement.dataset.player;
      if (!targetId) return;
      const result = await doAction('kick', { playerId: targetId });
      if (result) {
        S.ui.modal = { type: 'manage' };
        render();
        toast('已移出玩家', 'success');
      }
      return;
    }
    if (action === 'do-leave') {
      await leaveCurrentRoom();
      return;
    }
    if (action === 'do-reset') {
      const result = await doAction('startNewMatch');
      if (result) {
        S.ui.modal = null;
        render();
        toast('新的一轮已开始', 'success');
      }
    }
  }

  async function handleSubmit(event) {
    unlockAudio();
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const formType = form.dataset.form;
    if (!formType) return;
    event.preventDefault();
    if (formType === 'create') {
      await onLandingCreate(form);
    } else if (formType === 'join') {
      await onLandingJoin(form);
    } else if (formType === 'settings') {
      await saveSettingsFromForm(form);
    }
  }

  function handleInput(event) {
    const element = event.target;
    if (!(element instanceof HTMLElement)) return;
    if (element.id === 'create-name') {
      S.ui.createName = element.value;
      return;
    }
    if (element.id === 'join-name') {
      S.ui.joinName = element.value;
      return;
    }
    if (element.id === 'join-code') {
      const cleaned = cleanCodeInput(element.value);
      if (element.value !== cleaned) element.value = cleaned;
      S.ui.joinCode = cleaned;
      return;
    }
    if (element.closest('[data-form="settings"]')) {
      updateSettingsDraftFromForm();
      syncSettingsDirtyUi();
    }
  }

  function handleChange(event) {
    const element = event.target;
    if (!(element instanceof HTMLElement)) return;
    if (element.id === 'blind-select') {
      S.ui.blindDraft = Number(element.value);
      return;
    }
    if (element.closest('[data-form="settings"]')) {
      updateSettingsDraftFromForm();
      syncSettingsDirtyUi();
    }
  }

  function handleKeydown(event) {
    if (event.key === 'Escape' && S.ui.compareTargeting && !S.ui.modal) {
      S.ui.compareTargeting = false;
      render();
      return;
    }
    if (event.key === 'Escape' && S.ui.modal) {
      if (S.ui.modal.type === 'settings') {
        S.ui.settingsDraft = null;
        S.ui.settingsDirty = false;
      }
      S.ui.modal = null;
      render();
    }
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------

  async function boot() {
    S.sessions = readSessions();
    try {
      S.ui.soundEnabled = localStorage.getItem(STORAGE.sound) !== '0';
    } catch {
      S.ui.soundEnabled = true;
    }
    const savedName = getSavedName();
    S.ui.name = savedName;
    S.ui.createName = savedName;
    S.ui.joinName = savedName;

    const params = new URLSearchParams(location.search);
    const urlRoom = cleanCodeInput(params.get('room') || '');
    S.ui.joinCode = urlRoom;

    const currentRoom = getCurrentRoom();
    let resumeCode = '';
    if (urlRoom && S.sessions[urlRoom]) resumeCode = urlRoom;
    else if (!urlRoom && currentRoom && S.sessions[currentRoom]) resumeCode = currentRoom;

    if (resumeCode) {
      const session = S.sessions[resumeCode];
      try {
        const data = await api('/api/resume', { code: resumeCode, token: session.token });
        await enterRoom(data, session.name || savedName || '玩家');
        return;
      } catch (error) {
        if (error.status === 403 || error.status === 404) {
          delete S.sessions[resumeCode];
          saveSessions();
          if (getCurrentRoom() === resumeCode) setCurrentRoom('');
          S.ui.bootError = urlRoom
            ? '这个房间已失效，请重新加入或创建一个新房间。'
            : '上次的房间已失效，请创建或加入新房间。';
        } else {
          S.ui.bootError = error.message || '无法连接房间服务，请稍后重试。';
        }
      }
    }

    render();
  }

  function bindEvents() {
    document.addEventListener('click', (event) => {
      handleClick(event).catch((error) => {
        console.error(error);
        toast('操作失败，请稍后再试', 'error');
      });
    });
    document.addEventListener('submit', (event) => {
      handleSubmit(event).catch((error) => {
        console.error(error);
        toast('操作失败，请稍后再试', 'error');
      });
    });
    document.addEventListener('input', handleInput);
    document.addEventListener('change', handleChange);
    document.addEventListener('keydown', handleKeydown);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !S.code || !S.token) return;
      refreshFromServer();
    });
    window.addEventListener('popstate', () => {
      // Keep the experience simple: back/forward should not silently leave a live seat.
    });
  }

  function startTimers() {
    setInterval(updateCountdowns, 250);
  }

  bindEvents();
  startTimers();
  boot().catch((error) => {
    console.error(error);
    S.ui.bootError = '页面初始化失败，请刷新重试。';
    render();
  });
})();
