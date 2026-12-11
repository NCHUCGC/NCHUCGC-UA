/**
 * battle-v4.js — Union Arena V4 純核心驅動對戰室
 * 特性：
 *   - 100% 由 UAEngineV4 (engine/core.js) 驅動，零 DOM 狀態耦合
 *   - 兩段點擊（Tap Card → Tap Highlighted Slot），零拖拉、手機直向單手友善
 *   - 完整支援全 8,800+ 卡池（FULL / PARTIAL / MANUAL_ASSIST 無縫結算）
 *   - 完整支援 18 副排表牌組、自訂 localStorage 牌組、全卡池作品快組
 */
(function () {
  'use strict';

  const ENG = window.UAEngineV4;
  if (!ENG) {
    alert('載入 ua-engine-v4.js 失敗，請確認檔案是否存在。');
    return;
  }

  const { state: StateApi, computed: ComputedApi, core: CoreApi, ai: AiApi } = ENG;
  const IMG = window.UA_IMG_HELPER || null;

  const COLOR_EMOJI = {
    RED: '🔴', BLUE: '🔵', GREEN: '🟢', YELLOW: '🟡', PURPLE: '🟣', NONE: '⚪'
  };
  const COLOR_LABEL = {
    RED: '紅', BLUE: '藍', GREEN: '綠', YELLOW: '黃', PURPLE: '紫', NONE: '無'
  };
  const PHASE_LABEL = {
    MULLIGAN: '起手調度',
    START: '開始階段',
    MOVE: '移動階段',
    MAIN: '主要階段',
    ATTACK: '攻擊階段',
    END: '結束階段',
    GAME_OVER: '對戰結束'
  };
  const ZONE_LABEL = {
    FRONT: '前線', ENERGY: '能源線', HAND: '手牌', OUTSIDE: '場外',
    REMOVE: '移除區', DECK: '卡組', LIFE: '生命區'
  };

  // ==================== 全域狀態 ====================
  let catalog = null;
  let allSeriesIndex = new Map(); // series -> Map(color -> [cardDef])
  let matchState = null;
  let undoStack = [];
  let aiAgent = null;
  let aiTimer = null;
  let humanPid = 'P1';
  let aiPid = 'P2';
  let lang = 'zh'; // 'zh' | 'jp'
  let selectedCardId = null; // instanceId
  let pendingRaidMovePrompt = null; // { cardInstanceId, targetLine, targetSlot, moveOptions: [cmdStay, cmdMove] }
  let inspectedCard = null; // { cardId, instanceId }
  let battleLog = [];
  let lastMatchConfig = null;
  let choicePeekHidden = false;
  let toastTimer = null;

  // 選牌大廳狀態
  const setupSel = {
    p1: { tab: 'tier', tierIdx: 0, savedName: '', series: '', color: '' },
    p2: { tab: 'tier', tierIdx: 5, savedName: '', series: '', color: '' }
  };

  // ==================== 工具函式 ====================
  function $(id) { return document.getElementById(id); }

  function escHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function getCardDef(cardId) {
    return catalog ? catalog.get(cardId) : null;
  }

  function getCardName(def) {
    if (!def) return '未知卡片';
    return (lang === 'zh' && def.zhName) ? def.zhName : (def.name || def.id);
  }

  function getCardEffectText(def) {
    if (!def) return '';
    return (lang === 'zh' && def.zhEffectText) ? def.zhEffectText : (def.effectText || '');
  }

  function getCardTriggerText(def) {
    if (!def) return '';
    return (lang === 'zh' && def.zhTriggerText) ? def.zhTriggerText : (def.triggerText || '');
  }

  function getCardImgSrc(def) {
    if (!def) return '';
    const raw = def.imageUrl || def.rawId || def.id;
    if (IMG && typeof IMG.resolveCardImageUrl === 'function') {
      return IMG.resolveCardImageUrl(raw);
    }
    return raw;
  }

  function bindImgFallback(imgEl, def) {
    if (!imgEl || !def) return;
    imgEl.onerror = function () {
      if (IMG && typeof IMG.handleImgError === 'function') {
        IMG.handleImgError(imgEl, def, def.rawId || def.id);
      } else {
        imgEl.onerror = null;
      }
    };
  }

  function showToast(msg) {
    const el = $('v4-toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
  }

  function addLog(text, kind = 'my') {
    battleLog.unshift({ text, kind, turn: matchState ? matchState.turnNumber : 0 });
    if (battleLog.length > 80) battleLog.length = 80;
    renderLog();
  }

  function renderLog() {
    const box = $('insp-log-list');
    if (!box) return;
    box.innerHTML = battleLog.map(item =>
      `<div class="log-item ${item.kind}">[T${item.turn}] ${escHtml(item.text)}</div>`
    ).join('');
  }

  function formatEnergySummary(enObj) {
    if (!enObj || !enObj.ALL) return '⚡ 0';
    const parts = [];
    for (const col of ['RED', 'BLUE', 'GREEN', 'YELLOW', 'PURPLE']) {
      if (enObj[col] > 0) parts.push(`${COLOR_EMOJI[col]}${enObj[col]}`);
    }
    return parts.length ? parts.join(' ') : `⚡ ${enObj.ALL}`;
  }

  function autoBadgeHtml(def) {
    if (!def) return '';
    if (def._autoStatus === 'FULL' || def._autoStatus === 'VANILLA') {
      return '<span class="auto-pill full">⚡全自動</span>';
    }
    if (def._autoStatus === 'PARTIAL') {
      return '<span class="auto-pill partial">⚡半自動</span>';
    }
    return '<span class="auto-pill assist">🛠輔助結算</span>';
  }

  // ==================== 初始化卡池與作品索引 ====================
  function initCatalog() {
    const raw = (typeof masterCardCatalog !== 'undefined') ? masterCardCatalog : [];
    const v3 = window.UA_V3_CATALOG || {};
    const zh = window.UA_ZH_MAP || {};
    catalog = ENG.buildBrowserCatalog(raw, v3, zh);

    allSeriesIndex = new Map();
    for (const def of catalog.values()) {
      if (!def || def.type === 'AP' || !def.series || def.series.includes('AP 卡')) continue;
      if (!allSeriesIndex.has(def.series)) allSeriesIndex.set(def.series, new Map());
      const cMap = allSeriesIndex.get(def.series);
      const col = def.color || 'NONE';
      if (!cMap.has(col)) cMap.set(col, []);
      cMap.get(col).push(def);
    }

    const seriesNames = [...allSeriesIndex.keys()].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
    if (seriesNames.length > 0) {
      setupSel.p1.series = seriesNames[0];
      setupSel.p1.color = [...allSeriesIndex.get(seriesNames[0]).keys()][0] || 'RED';
      setupSel.p2.series = seriesNames[Math.min(1, seriesNames.length - 1)];
      setupSel.p2.color = [...allSeriesIndex.get(setupSel.p2.series).keys()][0] || 'BLUE';
    }
  }

  function getSavedDecks() {
    try {
      const obj = JSON.parse(localStorage.getItem('ua_all_decks') || '{}');
      return Object.entries(obj).filter(([, d]) => d && Array.isArray(d.main) && d.main.length > 0);
    } catch (_) {
      return [];
    }
  }

  function buildQuickDeckFromSeries(series, color) {
    const cMap = allSeriesIndex.get(series);
    if (!cMap) return [];
    let pool = (cMap.get(color) || []).slice();
    if (pool.length < 13) {
      for (const arr of cMap.values()) {
        for (const c of arr) if (!pool.includes(c)) pool.push(c);
      }
    }
    if (pool.length === 0) return [];

    // 按 UA 合理曲線挑選：優先 0費/1費產能、再補中費與高費核心、加入特別/最終事件
    const low = pool.filter(c => c.type === 'CHARACTER' && (c.requiredEnergy?.count || 0) <= 2);
    const mid = pool.filter(c => c.type === 'CHARACTER' && (c.requiredEnergy?.count || 0) >= 3 && (c.requiredEnergy?.count || 0) <= 4);
    const high = pool.filter(c => c.type === 'CHARACTER' && (c.requiredEnergy?.count || 0) >= 5);
    const events = pool.filter(c => c.type === 'EVENT');

    const picked = [];
    const counts = {};
    function addCards(list, targetTotal) {
      for (const c of list) {
        if (picked.length >= targetTotal) break;
        const cur = counts[c.id] || 0;
        const add = Math.min(4 - cur, targetTotal - picked.length);
        for (let i = 0; i < add; i++) picked.push(c.id);
        counts[c.id] = cur + add;
      }
    }

    addCards(low, 22);
    addCards(mid, 36);
    addCards(high, 44);
    addCards(events, 50);
    addCards(pool, 50);

    // 若不足 50 張仍保底補滿
    let idx = 0;
    while (picked.length < 50 && pool.length > 0) {
      picked.push(pool[idx % pool.length].id);
      idx++;
    }
    return picked.slice(0, 50);
  }

  function getSelectedDeckInfo(side) {
    const sel = setupSel[side];
    const tiers = window.UA_TIER_DECKS_18 || [];

    if (sel.tab === 'tier') {
      const d = tiers[sel.tierIdx] || tiers[0];
      if (!d) return { name: '無可用牌組', ids: [] };
      return { name: `[${d.tier}] ${d.name}`, ids: d.sampleDeck.slice(), series: d.series };
    }

    if (sel.tab === 'saved') {
      const saved = getSavedDecks();
      const found = saved.find(([n]) => n === sel.savedName) || saved[0];
      if (!found) return { name: '尚無存檔牌組', ids: [] };
      const mainIds = found[1].main.map(x => (typeof x === 'string' ? x : x.id)).filter(Boolean);
      return { name: `📂 ${found[0]}`, ids: mainIds };
    }

    const ids = buildQuickDeckFromSeries(sel.series, sel.color);
    return { name: `${sel.series} (${COLOR_LABEL[sel.color] || sel.color})`, ids };
  }

  function calcDeckCoverage(ids) {
    const uniq = [...new Set(ids.map(id => ENG.getBaseId(id)))];
    let full = 0, partial = 0, assist = 0;
    for (const id of uniq) {
      const d = getCardDef(id);
      if (!d) continue;
      if (d._autoStatus === 'FULL' || d._autoStatus === 'VANILLA') full++;
      else if (d._autoStatus === 'PARTIAL') partial++;
      else assist++;
    }
    return { total: ids.length, uniq: uniq.length, full, partial, assist };
  }

  // ==================== 選牌大廳渲染 ====================
  function renderSetupPicker(side) {
    const sel = setupSel[side];
    const box = $(`${side}-deck-picker`);
    const metaEl = $(`${side}-deck-meta`);
    if (!box) return;

    const tiers = window.UA_TIER_DECKS_18 || [];
    if (sel.tab === 'tier') {
      box.innerHTML = `<select class="v4-select" id="${side}-tier-sel">${tiers.map((d, i) =>
        `<option value="${i}" ${i === sel.tierIdx ? 'selected' : ''}>[${d.tier}] ${escHtml(d.name)} — ${escHtml(d.series)}</option>`
      ).join('')}</select>`;
      $(`${side}-tier-sel`).onchange = (e) => {
        sel.tierIdx = Number(e.target.value);
        renderDeckMeta(side);
      };
    } else if (sel.tab === 'saved') {
      const saved = getSavedDecks();
      if (saved.length === 0) {
        box.innerHTML = `<div style="font-size:12.5px; color:var(--text-dim); padding:10px; background:var(--bg-deep); border-radius:10px;">
          尚未在組牌器建立存檔牌組。可至舊大廳組牌，或改用「環境排表」／「全卡池快組」。
        </div>`;
      } else {
        if (!sel.savedName) sel.savedName = saved[0][0];
        box.innerHTML = `<select class="v4-select" id="${side}-saved-sel">${saved.map(([n, d]) =>
          `<option value="${escHtml(n)}" ${n === sel.savedName ? 'selected' : ''}>${escHtml(n)} (${d.main.length}張)</option>`
        ).join('')}</select>`;
        $(`${side}-saved-sel`).onchange = (e) => {
          sel.savedName = e.target.value;
          renderDeckMeta(side);
        };
      }
    } else {
      const seriesNames = [...allSeriesIndex.keys()].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
      if (!allSeriesIndex.has(sel.series) && seriesNames.length) sel.series = seriesNames[0];
      const colors = allSeriesIndex.has(sel.series) ? [...allSeriesIndex.get(sel.series).keys()] : [];
      if (!colors.includes(sel.color) && colors.length) sel.color = colors[0];

      box.innerHTML = `
        <select class="v4-select" id="${side}-series-sel">${seriesNames.map(s =>
          `<option value="${escHtml(s)}" ${s === sel.series ? 'selected' : ''}>${escHtml(s)}</option>`
        ).join('')}</select>
        <select class="v4-select" id="${side}-color-sel">${colors.map(c =>
          `<option value="${c}" ${c === sel.color ? 'selected' : ''}>${COLOR_EMOJI[c] || ''} ${COLOR_LABEL[c] || c}（${allSeriesIndex.get(sel.series).get(c).length}種卡）</option>`
        ).join('')}</select>
      `;
      $(`${side}-series-sel`).onchange = (e) => {
        sel.series = e.target.value;
        const nextCols = [...(allSeriesIndex.get(sel.series)?.keys() || [])];
        sel.color = nextCols[0] || 'RED';
        renderSetupPicker(side);
      };
      $(`${side}-color-sel`).onchange = (e) => {
        sel.color = e.target.value;
        renderDeckMeta(side);
      };
    }
    renderDeckMeta(side);
  }

  function renderDeckMeta(side) {
    const metaEl = $(`${side}-deck-meta`);
    const info = getSelectedDeckInfo(side);
    const cov = calcDeckCoverage(info.ids);
    if (cov.total === 0) {
      metaEl.innerHTML = `<span style="color:#fb7185;">請選擇有效牌組</span>`;
      return;
    }
    metaEl.innerHTML = `
      <span>共 <b>${cov.total}</b> 張（${cov.uniq} 種）</span>
      <span class="auto-pill full">全自動 ${cov.full}</span>
      ${cov.partial ? `<span class="auto-pill partial">半自動 ${cov.partial}</span>` : ''}
      ${cov.assist ? `<span class="auto-pill assist">輔助結算 ${cov.assist}</span>` : ''}
    `;
  }

  // ==================== 開局控制 ====================
  function startMatchFromSetup() {
    const p1 = getSelectedDeckInfo('p1');
    const p2 = getSelectedDeckInfo('p2');
    if (p1.ids.length < 10 || p2.ids.length < 10) {
      showToast('牌組張數不足，請重新選擇有效牌組');
      return;
    }
    const diff = $('sel-ai-diff').value;
    const fpSel = $('sel-first-player').value;
    const firstPlayer = fpSel === 'RANDOM' ? (Math.random() < 0.5 ? 'P1' : 'P2') : fpSel;

    lastMatchConfig = { p1, p2, diff, firstPlayer };
    launchMatch(lastMatchConfig);
  }

  function launchMatch(cfg) {
    clearTimeout(aiTimer);
    undoStack = [];
    selectedCardId = null;
    pendingRaidMovePrompt = null;
    battleLog = [];
    choicePeekHidden = false;

    const apIds = ['AP-1', 'AP-2', 'AP-3'];
    const seed = (Date.now() & 0xffffffff) >>> 0;
    matchState = StateApi.createMatchState({
      p1Deck: cfg.p1.ids,
      p1Ap: apIds,
      p2Deck: cfg.p2.ids,
      p2Ap: apIds,
      firstPlayer: cfg.firstPlayer,
      seed
    });

    aiAgent = new AiApi.UAAIAgent(aiPid, cfg.p2.ids, {
      difficulty: cfg.diff,
      seed: (seed ^ 0x9e3779b9) >>> 0
    });

    $('opp-name-label').textContent = `AI (${cfg.diff.toUpperCase()})`;
    $('setup-modal').classList.add('hidden');
    $('gameover-modal').classList.add('hidden');
    $('choice-modal').classList.add('hidden');
    $('btn-restore-choice').classList.add('hidden');

    addLog(`開戰！${cfg.p1.name} vs ${cfg.p2.name}（${cfg.firstPlayer === humanPid ? '我方先攻' : 'AI 先攻'}）`, 'sys');
    renderAll();
    scheduleAiIfNeeded();
  }

  // ==================== 引擎指令分派 ====================
  function describeCommand(cmd, prevState) {
    const isMe = cmd.player === humanPid;
    const who = isMe ? '我方' : 'AI';
    if (cmd.type === 'MULLIGAN') return `${who}${cmd.keep ? '保留起手' : '重抽 7 張'}`;
    if (cmd.type === 'EXTRA_DRAW') return `${who}執行額外抽卡 (+1)`;
    if (cmd.type === 'NEXT_PHASE') return `${who}結束【${PHASE_LABEL[prevState.phase] || prevState.phase}】`;
    if (cmd.type === 'MOVE_CARD') {
      const topId = StateApi.getSlotTop(prevState, cmd.player, cmd.fromLine, cmd.fromSlot);
      const def = topId ? getCardDef(prevState.cards[topId].cardId) : null;
      return `${who}移動【${getCardName(def)}】→ ${cmd.toLine === 'front' ? '前線' : '能源線'}#${cmd.toSlot + 1}`;
    }
    if (cmd.type === 'PLAY_CARD') {
      const def = getCardDef(prevState.cards[cmd.cardInstanceId]?.cardId);
      const modeStr = cmd.mode === 'EVENT' ? '發動事件' : (cmd.mode === 'RAID' ? '突襲 RAID' : '登場');
      const pos = cmd.targetLine ? ` → ${cmd.targetLine === 'front' ? '前線' : '能源線'}#${cmd.targetSlot + 1}` : '';
      return `${who}${modeStr}【${getCardName(def)}】${pos}`;
    }
    if (cmd.type === 'ACTIVATE_MAIN') {
      const def = getCardDef(prevState.cards[cmd.cardInstanceId]?.cardId);
      return `${who}發動【${getCardName(def)}】起動能力`;
    }
    if (cmd.type === 'DECLARE_ATTACK') {
      const topId = StateApi.getSlotTop(prevState, cmd.player, 'front', cmd.attackerSlot);
      const def = topId ? getCardDef(prevState.cards[topId].cardId) : null;
      const snipe = (cmd.snipeSlot !== null && cmd.snipeSlot !== undefined) ? `（狙擊前線#${cmd.snipeSlot + 1}）` : '';
      return `${who}以【${getCardName(def)}】宣告攻擊${snipe}`;
    }
    if (cmd.type === 'MANUAL_ATOMIC') return `${who}輔助結算：${cmd.action}`;
    return null;
  }

  function dispatchCmd(cmd, saveUndo = false) {
    if (!matchState) return false;
    const prev = matchState;
    if (saveUndo) {
      undoStack.push(StateApi.cloneState(prev));
      if (undoStack.length > 30) undoStack.shift();
    }
    const res = CoreApi.dispatch(prev, cmd, catalog);
    if (!res.ok) {
      if (saveUndo) undoStack.pop();
      showToast(`無法執行：${res.error}`);
      return false;
    }

    const desc = describeCommand(cmd, prev);
    matchState = res.state;
    if (desc) addLog(desc, cmd.player === humanPid ? 'my' : 'opp');

    selectedCardId = null;
    pendingRaidMovePrompt = null;
    choicePeekHidden = false;

    renderAll();
    scheduleAiIfNeeded();
    return true;
  }

  function undoLastMove() {
    if (undoStack.length === 0) return;
    clearTimeout(aiTimer);
    matchState = undoStack.pop();
    selectedCardId = null;
    pendingRaidMovePrompt = null;
    choicePeekHidden = false;
    showToast('已回復至上一步');
    addLog('悔棋回復至上一步', 'sys');
    renderAll();
    scheduleAiIfNeeded();
  }

  // ==================== AI 步進排程 ====================
  function getActorNeeded(st) {
    if (!st || st.phase === 'GAME_OVER') return null;
    if (st.phase === 'MULLIGAN') {
      if (!st.players[humanPid].mulliganDone) return humanPid;
      if (!st.players[aiPid].mulliganDone) return aiPid;
      return null;
    }
    if (st.pendingChoice) return st.pendingChoice.player;
    return st.activePlayer;
  }

  function scheduleAiIfNeeded() {
    clearTimeout(aiTimer);
    if (!matchState || matchState.phase === 'GAME_OVER') return;
    const actor = getActorNeeded(matchState);
    if (actor !== aiPid) return;

    aiTimer = setTimeout(() => {
      try {
        const cmd = aiAgent.chooseCommand(matchState, catalog);
        if (!cmd) return;
        dispatchCmd(cmd, false);
      } catch (err) {
        console.error('AI decision error:', err);
        showToast('AI 思考異常，已自動推進階段');
        const legal = CoreApi.getLegalCommands(matchState, aiPid, catalog);
        const fallback = legal.find(c => c.type === 'NEXT_PHASE') || legal[0];
        if (fallback) dispatchCmd(fallback, false);
      }
    }, 360);
  }

  // ==================== 合法動作查詢輔助 ====================
  function getHumanLegal() {
    if (!matchState || matchState.phase === 'GAME_OVER') return [];
    return CoreApi.getLegalCommands(matchState, humanPid, catalog);
  }

  function computeSlotHighlights(legalCmds) {
    // 回傳 Map("owner:line:slot" -> { kind: 'normal'|'raid'|'move'|'target', label, commands: [] })
    const hl = new Map();
    if (!matchState || !selectedCardId) return hl;
    const sc = matchState.cards[selectedCardId];
    if (!sc) return hl;

    if (sc.zone === 'HAND' && matchState.phase === 'MAIN') {
      for (const cmd of legalCmds) {
        if (cmd.type !== 'PLAY_CARD' || cmd.cardInstanceId !== selectedCardId) continue;
        if (cmd.mode === 'NORMAL') {
          const key = `${humanPid}:${cmd.targetLine}:${cmd.targetSlot}`;
          if (!hl.has(key)) hl.set(key, { kind: 'normal', label: '登場', commands: [] });
          hl.get(key).commands.push(cmd);
        } else if (cmd.mode === 'RAID') {
          const key = `${humanPid}:${cmd.targetLine}:${cmd.targetSlot}`;
          if (!hl.has(key)) hl.set(key, { kind: 'raid', label: 'RAID', commands: [] });
          hl.get(key).commands.push(cmd);
        }
      }
    } else if ((sc.zone === 'FRONT' || sc.zone === 'ENERGY') && sc.owner === humanPid) {
      const fromLine = sc.zone === 'FRONT' ? 'front' : 'energy';
      if (matchState.phase === 'MOVE') {
        for (const cmd of legalCmds) {
          if (cmd.type === 'MOVE_CARD' && cmd.fromLine === fromLine && cmd.fromSlot === sc.slotIndex) {
            const key = `${humanPid}:${cmd.toLine}:${cmd.toSlot}`;
            if (!hl.has(key)) hl.set(key, { kind: 'move', label: '移動', commands: [] });
            hl.get(key).commands.push(cmd);
          }
        }
      } else if (matchState.phase === 'ATTACK' && fromLine === 'front') {
        for (const cmd of legalCmds) {
          if (cmd.type === 'DECLARE_ATTACK' && cmd.attackerSlot === sc.slotIndex && cmd.snipeSlot !== null && cmd.snipeSlot !== undefined) {
            const key = `${aiPid}:front:${cmd.snipeSlot}`;
            if (!hl.has(key)) hl.set(key, { kind: 'target', label: '狙擊', commands: [] });
            hl.get(key).commands.push(cmd);
          }
        }
      }
    }

    return hl;
  }

  function getActionableCardSet(legalCmds) {
    const set = new Set();
    if (!matchState) return set;
    for (const cmd of legalCmds) {
      if (cmd.type === 'PLAY_CARD') set.add(cmd.cardInstanceId);
      else if (cmd.type === 'ACTIVATE_MAIN') set.add(cmd.cardInstanceId);
      else if (cmd.type === 'MOVE_CARD') {
        const topId = StateApi.getSlotTop(matchState, humanPid, cmd.fromLine, cmd.fromSlot);
        if (topId) set.add(topId);
      } else if (cmd.type === 'DECLARE_ATTACK') {
        const topId = StateApi.getSlotTop(matchState, humanPid, 'front', cmd.attackerSlot);
        if (topId) set.add(topId);
      }
    }
    return set;
  }

  // ==================== 主畫面渲染 ====================
  function renderAll() {
    if (!matchState) return;
    const legalCmds = getHumanLegal();
    const actionableSet = getActionableCardSet(legalCmds);
    const slotHighlights = computeSlotHighlights(legalCmds);

    renderHud();
    renderPhaseStrip(legalCmds, slotHighlights);
    renderBoardRow('opp-energy-row', aiPid, 'energy', actionableSet, slotHighlights);
    renderBoardRow('opp-front-row', aiPid, 'front', actionableSet, slotHighlights);
    renderBoardRow('my-front-row', humanPid, 'front', actionableSet, slotHighlights);
    renderBoardRow('my-energy-row', humanPid, 'energy', actionableSet, slotHighlights);
    renderHand(legalCmds, actionableSet);
    renderActionTray(legalCmds);
    renderDesktopInspector();
    renderChoiceOrGameOver();
  }

  function renderApDots(el, pid) {
    const apIds = matchState.players[pid].ap;
    el.innerHTML = apIds.map(id => {
      const c = matchState.cards[id];
      const cls = !c.apUnlocked ? 'locked' : (c.isRest ? 'rest' : 'active');
      return `<span class="ap-pip ${cls}"></span>`;
    }).join('');
  }

  function renderHud() {
    const pMe = matchState.players[humanPid];
    const pOpp = matchState.players[aiPid];
    const myEn = ComputedApi.computeEnergy(matchState, humanPid, catalog);
    const oppEn = ComputedApi.computeEnergy(matchState, aiPid, catalog);

    $('opp-life-num').textContent = pOpp.life.length;
    $('opp-energy-pill').textContent = formatEnergySummary(oppEn);
    $('opp-hand-num').textContent = pOpp.hand.length;
    $('opp-deck-num').textContent = pOpp.deck.length;
    $('opp-outside-num').textContent = pOpp.outside.length;
    $('opp-remove-num').textContent = pOpp.remove.length;
    renderApDots($('opp-ap-dots'), aiPid);

    $('my-life-num').textContent = pMe.life.length;
    $('my-energy-pill').textContent = formatEnergySummary(myEn);
    $('my-deck-num').textContent = pMe.deck.length;
    $('my-outside-num').textContent = pMe.outside.length;
    $('my-remove-num').textContent = pMe.remove.length;
    renderApDots($('my-ap-dots'), humanPid);

    $('btn-undo').disabled = undoStack.length === 0;
  }

  function renderPhaseStrip(legalCmds, slotHighlights) {
    const isMyTurn = matchState.activePlayer === humanPid;
    const tb = $('turn-badge');
    tb.textContent = `T${matchState.turnNumber}`;
    tb.classList.toggle('opp', !isMyTurn);

    document.querySelectorAll('#phase-pills .p-step').forEach(el => {
      el.classList.toggle('active', el.dataset.phase === matchState.phase);
    });

    const hasNext = legalCmds.some(c => c.type === 'NEXT_PHASE');
    const hasExtraDraw = legalCmds.some(c => c.type === 'EXTRA_DRAW');

    const btnExtra = $('btn-extra-draw');
    const btnCancel = $('btn-cancel-mode');
    const btnNext = $('btn-next-phase');

    btnExtra.classList.toggle('hidden', !hasExtraDraw);
    btnCancel.classList.toggle('hidden', !selectedCardId && !pendingRaidMovePrompt);

    if (matchState.phase === 'ATTACK') btnNext.textContent = '結束回合 ▶';
    else if (matchState.phase === 'START') btnNext.textContent = '移動階段 ▶';
    else if (matchState.phase === 'MOVE') btnNext.textContent = '主要階段 ▶';
    else if (matchState.phase === 'MAIN') btnNext.textContent = '攻擊階段 ▶';
    else btnNext.textContent = '下一步 ▶';
    btnNext.disabled = !hasNext;

    const hintEl = $('phase-hint');
    if (matchState.phase === 'GAME_OVER') {
      hintEl.textContent = matchState.winner === humanPid ? '🏆 我方勝利！' : '💀 對手勝利';
    } else if (getActorNeeded(matchState) === aiPid) {
      hintEl.textContent = '🤖 AI 思考行動中…';
    } else if (matchState.pendingChoice) {
      hintEl.textContent = matchState.pendingChoice.prompt || '請完成效果選擇';
    } else if (slotHighlights.size > 0) {
      hintEl.textContent = '✨ 直接點選發光格子執行！';
    } else if (matchState.phase === 'MOVE') {
      hintEl.textContent = '點選發光角色移動至前線，或進入主要階段';
    } else if (matchState.phase === 'MAIN') {
      hintEl.textContent = '點選發光手牌登場／發動，或點場上卡起動';
    } else if (matchState.phase === 'ATTACK') {
      hintEl.textContent = '點選前線活動角色發動攻擊';
    } else {
      hintEl.textContent = PHASE_LABEL[matchState.phase] || '';
    }
  }

  function renderBoardRow(containerId, pid, line, actionableSet, slotHighlights) {
    const rowEl = $(containerId);
    if (!rowEl) return;
    rowEl.innerHTML = '';

    const stacks = matchState.players[pid][line];
    const lineTag = line === 'front' ? '前線' : '能源';

    for (let i = 0; i < 4; i++) {
      const stack = stacks[i];
      const topId = stack.length > 0 ? stack[stack.length - 1] : null;
      const cell = document.createElement('div');
      cell.className = 'slot-cell';

      const hlKey = `${pid}:${line}:${i}`;
      const hl = slotHighlights.get(hlKey);
      if (hl) cell.classList.add(`hl-${hl.kind}`);
      if (topId && selectedCardId === topId) cell.classList.add('is-selected');

      if (!topId) {
        const emptyTag = document.createElement('span');
        emptyTag.className = 'slot-empty-tag';
        emptyTag.textContent = `${lineTag}${i + 1}`;
        cell.appendChild(emptyTag);
      } else {
        const card = matchState.cards[topId];
        const def = getCardDef(card.cardId);
        const view = ComputedApi.computeCardView(matchState, topId, catalog);
        const cardEl = document.createElement('div');
        cardEl.className = `field-card color-${def?.color || 'NONE'}`;
        if (card.isRest) cardEl.classList.add('is-rest');
        if (actionableSet.has(topId) && !hl) cardEl.classList.add('is-actionable');

        const img = document.createElement('img');
        img.alt = getCardName(def);
        img.src = getCardImgSrc(def);
        bindImgFallback(img, def);
        cardEl.appendChild(img);

        // Top badges (Raid / Stack / Gen Energy / Rest)
        const topB = document.createElement('div');
        topB.className = 'fc-top-badges';
        let leftTags = '';
        if (card.isRaided) leftTags += `<span class="fc-badge raid">RAID${stack.length > 1 ? `×${stack.length}` : ''}</span>`;
        else if (stack.length > 1) leftTags += `<span class="fc-badge">疊×${stack.length}</span>`;
        if (line === 'energy' && view.generatedEnergy?.count > 0) {
          leftTags += `<span class="fc-badge gen">${COLOR_EMOJI[view.generatedEnergy.color] || '⚡'}${view.generatedEnergy.count}</span>`;
        }
        const rightTag = card.isRest ? `<span class="fc-badge rest">休</span>` : '';
        topB.innerHTML = `<div style="display:flex;gap:2px;flex-wrap:wrap;">${leftTags}</div>${rightTag}`;
        cardEl.appendChild(topB);

        // Keyword chips
        const kws = [];
        if (view.impact > 0) kws.push(`衝擊${view.impact}`);
        if (view.damage > 1) kws.push(`傷害${view.damage}`);
        if (view.snipe) kws.push('狙擊');
        if (view.doubleAttack) kws.push('雙攻');
        if (view.doubleBlock) kws.push('雙防');
        if (view.step) kws.push('Step');
        if (view.impactNullify) kws.push('無衝');
        if (kws.length > 0) {
          const kwDiv = document.createElement('div');
          kwDiv.className = 'fc-keywords';
          kwDiv.innerHTML = kws.slice(0, 3).map(k => `<span class="kw-chip">${k}</span>`).join('');
          cardEl.appendChild(kwDiv);
        }

        // Bottom BP bar
        const bpBar = document.createElement('div');
        bpBar.className = 'fc-bp-bar';
        const baseBp = def?.bp || 0;
        const bpCls = view.bp > baseBp ? 'buffed' : (view.bp < baseBp ? 'debuffed' : '');
        const bpText = def?.type === 'FIELD' ? '場域' : (view.bp > 0 ? view.bp : '-');
        bpBar.innerHTML = `<span class="fc-name-mini">${escHtml(getCardName(def))}</span><span class="fc-bp-val ${bpCls}">${bpText}</span>`;
        cardEl.appendChild(bpBar);

        cell.appendChild(cardEl);
      }

      if (hl) {
        const pill = document.createElement('span');
        pill.className = 'slot-action-pill';
        pill.textContent = hl.label;
        cell.appendChild(pill);
      }

      cell.addEventListener('click', () => onSlotClicked(pid, line, i, topId, hl));
      rowEl.appendChild(cell);
    }
  }

  function renderHand(legalCmds, actionableSet) {
    const dock = $('my-hand-dock');
    if (!dock) return;
    dock.innerHTML = '';

    const hand = matchState.players[humanPid].hand;
    if (hand.length === 0) {
      dock.innerHTML = `<div style="margin:auto; color:var(--text-dim); font-size:12px;">手牌為空</div>`;
      return;
    }

    for (const iid of hand) {
      const card = matchState.cards[iid];
      const def = getCardDef(card.cardId);
      const canPlay = actionableSet.has(iid);
      const canRaid = legalCmds.some(c => c.type === 'PLAY_CARD' && c.cardInstanceId === iid && c.mode === 'RAID');

      const el = document.createElement('div');
      el.className = `hand-card color-${def?.color || 'NONE'}`;
      if (canPlay) el.classList.add('playable');
      if (canRaid) el.classList.add('playable-raid');
      if (selectedCardId === iid) el.classList.add('selected');

      const img = document.createElement('img');
      img.alt = getCardName(def);
      img.src = getCardImgSrc(def);
      bindImgFallback(img, def);
      el.appendChild(img);

      const reqEn = ComputedApi.computeEffectiveEnergyReq(matchState, humanPid, iid, catalog);
      const apInfo = ComputedApi.computeEffectiveApCost(matchState, humanPid, iid, catalog);
      const typeShort = def?.type === 'EVENT' ? '事件' : (def?.type === 'FIELD' ? '場域' : '');

      const top = document.createElement('div');
      top.className = 'hc-top';
      top.innerHTML = `<span class="hc-cost">${COLOR_EMOJI[reqEn.color] || '⚡'}${reqEn.count}</span><span class="hc-ap">${apInfo.cost}AP</span>`;
      el.appendChild(top);

      const bot = document.createElement('div');
      bot.className = 'hc-bottom';
      bot.innerHTML = `<span class="hc-type">${typeShort || (def?.trigger ? '★' : '')}</span><span class="hc-bp">${def?.bp ? def.bp : (typeShort || '-')}</span>`;
      el.appendChild(bot);

      el.addEventListener('click', () => onHandCardClicked(iid));
      dock.appendChild(el);
    }
  }

  function renderActionTray(legalCmds) {
    const tray = $('action-tray');
    const sumEl = $('tray-card-summary');
    const btnsEl = $('tray-buttons');

    if (pendingRaidMovePrompt) {
      const def = getCardDef(matchState.cards[pendingRaidMovePrompt.cardInstanceId]?.cardId);
      tray.classList.remove('hidden');
      sumEl.innerHTML = `
        <img class="tray-thumb" src="${escHtml(getCardImgSrc(def))}" alt="">
        <div class="tray-info">
          <div class="tray-title-row"><span class="tray-name">突襲【${escHtml(getCardName(def))}】</span></div>
          <div class="tray-sub">此卡在能源線突襲，是否同時移動至前線空位？</div>
        </div>
      `;
      btnsEl.innerHTML = '';
      const moveCmd = pendingRaidMovePrompt.moveOptions.find(c => c.moveToFrontSlot !== null && c.moveToFrontSlot !== undefined);
      const stayCmd = pendingRaidMovePrompt.moveOptions.find(c => c.moveToFrontSlot === null || c.moveToFrontSlot === undefined);
      if (moveCmd) {
        const b1 = document.createElement('button');
        b1.className = 'tray-btn raid';
        b1.textContent = `⚡ 突襲並移動至前線 #${moveCmd.moveToFrontSlot + 1}`;
        b1.onclick = () => dispatchCmd(moveCmd, true);
        btnsEl.appendChild(b1);
      }
      if (stayCmd) {
        const b2 = document.createElement('button');
        b2.className = 'tray-btn primary';
        b2.textContent = '留在能源線突襲';
        b2.onclick = () => dispatchCmd(stayCmd, true);
        btnsEl.appendChild(b2);
      }
      const bCancel = document.createElement('button');
      bCancel.className = 'tray-btn ghost';
      bCancel.textContent = '取消';
      bCancel.onclick = () => { pendingRaidMovePrompt = null; renderAll(); };
      btnsEl.appendChild(bCancel);
      return;
    }

    if (!selectedCardId || !matchState.cards[selectedCardId]) {
      tray.classList.add('hidden');
      return;
    }

    const card = matchState.cards[selectedCardId];
    const def = getCardDef(card.cardId);
    const onField = card.zone === 'FRONT' || card.zone === 'ENERGY';
    const view = onField ? ComputedApi.computeCardView(matchState, selectedCardId, catalog) : null;
    const bpInfo = onField ? `BP ${view.bp}` : (def?.bp ? `BP ${def.bp}` : def?.type || '');
    const effSnippet = (getCardEffectText(def) || '無效果文字').replace(/\n/g, ' ');

    tray.classList.remove('hidden');
    sumEl.innerHTML = `
      <img class="tray-thumb" id="tray-thumb-img" src="${escHtml(getCardImgSrc(def))}" alt="">
      <div class="tray-info">
        <div class="tray-title-row">
          <span class="tray-name">${escHtml(getCardName(def))}</span>
          <span class="pill" style="padding:1px 6px; font-size:10.5px;">${escHtml(bpInfo)}</span>
          ${autoBadgeHtml(def)}
        </div>
        <div class="tray-sub">${escHtml(effSnippet)}</div>
      </div>
      <button type="button" class="mini-pill" id="btn-tray-detail">詳情</button>
    `;
    bindImgFallback($('tray-thumb-img'), def);
    $('btn-tray-detail').onclick = () => openDetailModal(card.cardId, selectedCardId);

    btnsEl.innerHTML = '';

    // 1. 手牌事件直接發動
    const eventCmd = legalCmds.find(c => c.type === 'PLAY_CARD' && c.cardInstanceId === selectedCardId && c.mode === 'EVENT');
    if (eventCmd) {
      const b = document.createElement('button');
      b.className = 'tray-btn primary';
      b.textContent = '✨ 發動事件卡';
      b.onclick = () => dispatchCmd(eventCmd, true);
      btnsEl.appendChild(b);
    }

    // 2. 手牌角色/場域登場提示（格子已經在盤面發光）
    const playNormalCmds = legalCmds.filter(c => c.type === 'PLAY_CARD' && c.cardInstanceId === selectedCardId && c.mode === 'NORMAL');
    const playRaidCmds = legalCmds.filter(c => c.type === 'PLAY_CARD' && c.cardInstanceId === selectedCardId && c.mode === 'RAID');
    if (playNormalCmds.length > 0) {
      const quickEn = playNormalCmds.find(c => c.targetLine === 'energy');
      const quickFl = playNormalCmds.find(c => c.targetLine === 'front');
      if (quickEn) {
        const b = document.createElement('button');
        b.className = 'tray-btn primary';
        b.textContent = `快速登場・能源#${quickEn.targetSlot + 1}`;
        b.onclick = () => dispatchCmd(quickEn, true);
        btnsEl.appendChild(b);
      }
      if (quickFl) {
        const b = document.createElement('button');
        b.className = 'tray-btn primary';
        b.textContent = `快速登場・前線#${quickFl.targetSlot + 1}`;
        b.onclick = () => dispatchCmd(quickFl, true);
        btnsEl.appendChild(b);
      }
    }
    if (playRaidCmds.length > 0) {
      const b = document.createElement('button');
      b.className = 'tray-btn raid';
      b.textContent = `⚡ 點上方金色 RAID 格突襲 (${playRaidCmds.length})`;
      b.onclick = () => {
        if (playRaidCmds.length === 1) dispatchCmd(playRaidCmds[0], true);
        else showToast('請直接點選盤面上金色發光的 RAID 目標格');
      };
      btnsEl.appendChild(b);
    }

    // 3. 場上起動能力
    const actCmds = legalCmds.filter(c => c.type === 'ACTIVATE_MAIN' && c.cardInstanceId === selectedCardId);
    actCmds.forEach((cmd, idx) => {
      const ab = def?.activateMain?.[cmd.abilityIndex];
      const b = document.createElement('button');
      b.className = 'tray-btn skill';
      b.textContent = `⚡ ${ab?.label || `發動起動能力 #${idx + 1}`}`;
      b.onclick = () => dispatchCmd(cmd, true);
      btnsEl.appendChild(b);
    });

    // 4. 攻擊階段：直接攻擊 / 狙擊提示
    if (card.owner === humanPid && card.zone === 'FRONT' && matchState.phase === 'ATTACK') {
      const directAtk = legalCmds.find(c => c.type === 'DECLARE_ATTACK' && c.attackerSlot === card.slotIndex && (c.snipeSlot === null || c.snipeSlot === undefined));
      if (directAtk) {
        const b = document.createElement('button');
        b.className = 'tray-btn attack';
        b.textContent = '⚔ 宣告攻擊';
        b.onclick = () => dispatchCmd(directAtk, true);
        btnsEl.appendChild(b);
      }
      const snipeCmds = legalCmds.filter(c => c.type === 'DECLARE_ATTACK' && c.attackerSlot === card.slotIndex && c.snipeSlot !== null && c.snipeSlot !== undefined);
      if (snipeCmds.length > 0) {
        const b = document.createElement('button');
        b.className = 'tray-btn raid';
        b.textContent = `🎯 點對手紅光格狙擊 (${snipeCmds.length})`;
        b.onclick = () => showToast('請點選上方對手發紅光的前線目標進行狙擊');
        btnsEl.appendChild(b);
      }
    }

    // 5. 移動階段快捷按鈕
    if (onField && card.owner === humanPid && matchState.phase === 'MOVE') {
      const fromLine = card.zone === 'FRONT' ? 'front' : 'energy';
      const mvCmds = legalCmds.filter(c => c.type === 'MOVE_CARD' && c.fromLine === fromLine && c.fromSlot === card.slotIndex);
      if (mvCmds.length > 0) {
        const firstMv = mvCmds[0];
        const b = document.createElement('button');
        b.className = 'tray-btn primary';
        b.textContent = firstMv.toLine === 'front' ? `⬆ 移至前線 #${firstMv.toSlot + 1}` : `⬇ 退回能源 #${firstMv.toSlot + 1}`;
        b.onclick = () => dispatchCmd(firstMv, true);
        btnsEl.appendChild(b);
      }
    }

    const closeBtn = document.createElement('button');
    closeBtn.className = 'tray-btn ghost';
    closeBtn.textContent = '收起';
    closeBtn.onclick = () => { selectedCardId = null; renderAll(); };
    btnsEl.appendChild(closeBtn);
  }

  // ==================== 卡片與格子點擊事件 ====================
  function onHandCardClicked(iid) {
    const card = matchState.cards[iid];
    inspectedCard = { cardId: card.cardId, instanceId: iid };
    pendingRaidMovePrompt = null;
    if (selectedCardId === iid) {
      selectedCardId = null;
    } else {
      selectedCardId = iid;
    }
    renderAll();
  }

  function onSlotClicked(pid, line, slotIndex, topId, hl) {
    // 優先：如果此格正在發光（合法目標格），直接執行兩段點擊！
    if (hl && hl.commands && hl.commands.length > 0) {
      if (hl.kind === 'raid' && hl.commands.length > 1) {
        // 能源線 RAID 同時有「留能源線」和「移至前線」兩種合法指令
        pendingRaidMovePrompt = {
          cardInstanceId: selectedCardId,
          targetLine: line,
          targetSlot: slotIndex,
          moveOptions: hl.commands
        };
        renderAll();
        return;
      }
      dispatchCmd(hl.commands[0], true);
      return;
    }

    // 否則選中該格卡片（看詳情／展開操作列）
    if (topId) {
      const c = matchState.cards[topId];
      inspectedCard = { cardId: c.cardId, instanceId: topId };
      pendingRaidMovePrompt = null;
      if (selectedCardId === topId) {
        openDetailModal(c.cardId, topId);
      } else {
        selectedCardId = topId;
        renderAll();
      }
    } else {
      selectedCardId = null;
      renderAll();
    }
  }

  // ==================== 桌機檢視器與手機詳情彈窗 ====================
  function buildCardDetailHtml(cardId, instanceId) {
    const def = getCardDef(cardId);
    if (!def) return '<div class="insp-empty">找不到卡片資料</div>';
    const card = instanceId && matchState ? matchState.cards[instanceId] : null;
    const onField = card && (card.zone === 'FRONT' || card.zone === 'ENERGY');
    const view = onField ? ComputedApi.computeCardView(matchState, instanceId, catalog) : null;
    const effText = getCardEffectText(def) || '（無特殊效果）';
    const trigText = getCardTriggerText(def);

    return `
      <div class="detail-top">
        <img class="detail-art" id="detail-art-img" src="${escHtml(getCardImgSrc(def))}" alt="">
        <div class="detail-meta">
          <h3>${escHtml(getCardName(def))}</h3>
          <div class="detail-stat-row">
            <span class="pill">${COLOR_EMOJI[def.color] || ''} ${COLOR_LABEL[def.color] || def.color}</span>
            <span class="pill">需能 ${def.requiredEnergy?.count || 0}</span>
            <span class="pill">AP ${def.apCost ?? 1}</span>
            ${def.type === 'CHARACTER' ? `<span class="pill">BP ${view ? view.bp : (def.bp || 0)}${view && view.bp !== def.bp ? ` (原${def.bp})` : ''}</span>` : `<span class="pill">${def.type}</span>`}
          </div>
          <div class="detail-stat-row">
            ${autoBadgeHtml(def)}
            ${def.generatedEnergy?.count ? `<span class="pill">產能 +${def.generatedEnergy.count}</span>` : ''}
          </div>
          <div style="font-size:11px; color:var(--text-dim);">${escHtml(def.id)} · ${escHtml(def.series)}</div>
          ${def.traits?.length ? `<div style="font-size:11px; color:#93c5fd; margin-top:3px;">特徵：${escHtml(def.traits.join(' / '))}</div>` : ''}
        </div>
      </div>
      <div class="detail-text-box"><b>【卡片效果】</b>\n${escHtml(effText)}</div>
      ${trigText ? `<div class="detail-text-box" style="border-color:rgba(245,158,11,0.4);"><b>【Trigger 觸發】</b>\n${escHtml(trigText)}</div>` : ''}
    `;
  }

  function renderDesktopInspector() {
    const box = $('insp-card-view');
    if (!box) return;
    if (!inspectedCard) return;
    box.innerHTML = buildCardDetailHtml(inspectedCard.cardId, inspectedCard.instanceId);
    bindImgFallback(box.querySelector('#detail-art-img'), getCardDef(inspectedCard.cardId));
  }

  function openDetailModal(cardId, instanceId) {
    inspectedCard = { cardId, instanceId };
    const modal = $('detail-modal');
    const body = $('detail-body');
    const def = getCardDef(cardId);
    $('detail-status-badge').textContent = def ? `${def.type} · ${def.id}` : '卡片詳情';
    body.innerHTML = buildCardDetailHtml(cardId, instanceId);
    bindImgFallback(body.querySelector('#detail-art-img'), def);
    modal.classList.remove('hidden');
  }

  // ==================== 區域檢視抽屜（場外 / 移除區） ====================
  function openZoneDrawer(pid, zoneKey) {
    if (!matchState) return;
    const ids = matchState.players[pid][zoneKey] || [];
    const who = pid === humanPid ? '我方' : '對手';
    const titleMap = { outside: '場外（墓地）', remove: '移除區' };
    $('zone-drawer-title').textContent = `${who}${titleMap[zoneKey] || zoneKey}（共 ${ids.length} 張）`;
    const body = $('zone-drawer-body');

    if (ids.length === 0) {
      body.innerHTML = `<div style="text-align:center; padding:30px; color:var(--text-dim);">目前沒有卡片</div>`;
    } else {
      body.innerHTML = `<div class="choice-card-grid" id="zone-card-grid"></div>`;
      const grid = $('zone-card-grid');
      [...ids].reverse().forEach(iid => {
        const c = matchState.cards[iid];
        const def = getCardDef(c.cardId);
        const cardEl = makePickCardElement(iid, def);
        cardEl.onclick = () => openDetailModal(c.cardId, iid);
        grid.appendChild(cardEl);
      });
    }
    $('zone-drawer-modal').classList.remove('hidden');
  }

  function makePickCardElement(iid, def, subText = '') {
    const el = document.createElement('div');
    el.className = 'pick-card';
    const img = document.createElement('img');
    img.src = getCardImgSrc(def);
    img.alt = getCardName(def);
    bindImgFallback(img, def);
    el.appendChild(img);

    const cap = document.createElement('div');
    cap.className = 'pick-card-cap';
    const c = matchState?.cards?.[iid];
    const extra = subText || (c && (c.zone === 'FRONT' || c.zone === 'ENERGY')
      ? `${ZONE_LABEL[c.zone]}#${c.slotIndex + 1} · BP ${ComputedApi.computeCardView(matchState, iid, catalog).bp}`
      : `需${def?.requiredEnergy?.count || 0} · BP ${def?.bp || '-'}`);
    cap.innerHTML = `<div class="pick-card-name">${escHtml(getCardName(def))}</div><div class="pick-card-meta">${escHtml(extra)}</div>`;
    el.appendChild(cap);
    return el;
  }

  // ==================== PendingChoice / Mulligan / GameOver 統一渲染 ====================
  function renderChoiceOrGameOver() {
    const modal = $('choice-modal');
    const restoreFab = $('btn-restore-choice');

    if (matchState.phase === 'GAME_OVER') {
      modal.classList.add('hidden');
      restoreFab.classList.add('hidden');
      const win = matchState.winner === humanPid;
      $('gameover-icon').textContent = win ? '🏆' : '💀';
      $('gameover-title').textContent = win ? '對戰勝利！' : '對戰落敗';
      const reasonMap = {
        LIFE_ZERO: '生命區歸零',
        DECK_OUT: '卡組抽乾無法抽卡',
        SPECIAL_WIN: '達成特殊勝利條件'
      };
      $('gameover-reason').textContent = `結束於第 ${matchState.turnNumber} 回合 · ${reasonMap[matchState.winReason] || matchState.winReason || ''}`;
      $('gameover-modal').classList.remove('hidden');
      return;
    }

    // 1. 起手調度 Mulligan
    if (matchState.phase === 'MULLIGAN' && !matchState.players[humanPid].mulliganDone) {
      if (choicePeekHidden) {
        modal.classList.add('hidden');
        restoreFab.classList.remove('hidden');
        return;
      }
      restoreFab.classList.add('hidden');
      $('choice-badge').textContent = `起手調度 · ${matchState.firstPlayer === humanPid ? '我方先攻' : '我方後攻'}`;
      $('choice-badge').className = 'choice-badge';
      $('choice-title').textContent = '確認你的 7 張起始手牌';

      const body = $('choice-body');
      body.innerHTML = `<div class="choice-card-grid" id="mulligan-grid"></div>`;
      const grid = $('mulligan-grid');
      matchState.players[humanPid].hand.forEach(iid => {
        const def = getCardDef(matchState.cards[iid].cardId);
        const cardEl = makePickCardElement(iid, def);
        cardEl.onclick = () => openDetailModal(def.id, iid);
        grid.appendChild(cardEl);
      });

      const foot = $('choice-foot');
      foot.innerHTML = '';
      const btnKeep = document.createElement('button');
      btnKeep.className = 'btn-big btn-ok';
      btnKeep.textContent = '✅ 保留起手';
      btnKeep.onclick = () => dispatchCmd({ type: 'MULLIGAN', player: humanPid, keep: true }, false);

      const btnRedraw = document.createElement('button');
      btnRedraw.className = 'btn-big btn-secondary';
      btnRedraw.textContent = '🔄 全部重抽 (1次)';
      btnRedraw.onclick = () => dispatchCmd({ type: 'MULLIGAN', player: humanPid, keep: false }, false);

      foot.appendChild(btnRedraw);
      foot.appendChild(btnKeep);
      modal.classList.remove('hidden');
      return;
    }

    // 2. 引擎 pendingChoice
    const ch = matchState.pendingChoice;
    if (!ch || ch.player !== humanPid) {
      modal.classList.add('hidden');
      restoreFab.classList.add('hidden');
      return;
    }

    if (choicePeekHidden) {
      modal.classList.add('hidden');
      restoreFab.classList.remove('hidden');
      return;
    }

    restoreFab.classList.add('hidden');
    renderPendingChoiceModal(ch);
    modal.classList.remove('hidden');
  }

  function submitChoiceAnswer(answer) {
    dispatchCmd({ type: 'ANSWER_CHOICE', player: humanPid, answer }, true);
  }

  function renderPendingChoiceModal(ch) {
    const badge = $('choice-badge');
    const title = $('choice-title');
    const body = $('choice-body');
    const foot = $('choice-foot');
    badge.className = 'choice-badge';
    badge.textContent = ch.kind === 'MANUAL_ASSIST' ? '🛠 輔助結算能力' : '效果 / 規則選擇';
    if (ch.kind === 'MANUAL_ASSIST') badge.classList.add('assist');
    title.textContent = ch.prompt || '請做出選擇';
    body.innerHTML = '';
    foot.innerHTML = '';

    // --- MANUAL_ASSIST ---
    if (ch.kind === 'MANUAL_ASSIST') {
      const def = getCardDef(ch.cardId);
      const dispText = (lang === 'zh' && def?.zhEffectText) ? def.zhEffectText : (ch.text || def?.effectText || '');
      body.innerHTML = `
        <div class="assist-text-box"><b>【${escHtml(getCardName(def))}】</b>\n${escHtml(dispText)}</div>
        <div id="assist-inline-tools"></div>
      `;
      renderAtomicToolsInto($('assist-inline-tools'));

      const btnDone = document.createElement('button');
      btnDone.className = 'btn-big btn-ok';
      btnDone.textContent = '✅ 結算完成・繼續對戰';
      btnDone.onclick = () => submitChoiceAnswer({ done: true });
      foot.appendChild(btnDone);
      return;
    }

    // --- CHOOSE_BLOCKER ---
    if (ch.kind === 'CHOOSE_BLOCKER') {
      badge.textContent = '🛡 防禦階段';
      const frame = matchState.resolutionStack[matchState.resolutionStack.length - 1];
      const atkCard = frame?.attackerId ? matchState.cards[frame.attackerId] : null;
      const atkDef = atkCard ? getCardDef(atkCard.cardId) : null;
      const atkView = atkCard ? ComputedApi.computeCardView(matchState, frame.attackerId, catalog) : null;

      if (atkDef) {
        const info = document.createElement('div');
        info.className = 'assist-text-box';
        info.style.borderColor = 'rgba(244,63,94,0.6)';
        info.innerHTML = `對手攻擊角色：<b>${escHtml(getCardName(atkDef))}</b> ｜ BP <b>${atkView.bp}</b> ｜ 傷害 ${atkView.damage}${atkView.impact ? ` ｜ 衝擊(${atkView.impact})` : ''}`;
        body.appendChild(info);
      }

      const grid = document.createElement('div');
      grid.className = 'choice-card-grid';
      ch.candidates.forEach(iid => {
        const def = getCardDef(matchState.cards[iid].cardId);
        const cardEl = makePickCardElement(iid, def);
        cardEl.onclick = () => submitChoiceAnswer([iid]);
        grid.appendChild(cardEl);
      });
      body.appendChild(grid);

      if ((ch.min || 0) === 0) {
        const btnNo = document.createElement('button');
        btnNo.className = 'btn-big btn-danger';
        btnNo.textContent = '💔 不防禦（承受生命傷害）';
        btnNo.onclick = () => submitChoiceAnswer([]);
        foot.appendChild(btnNo);
      }
      return;
    }

    // --- CONFIRM_TRIGGER ---
    if (ch.kind === 'CONFIRM_TRIGGER') {
      badge.textContent = `✨ Trigger [${ch.triggerType}]`;
      const def = getCardDef(matchState.cards[ch.cardInstanceId]?.cardId);
      const wrap = document.createElement('div');
      wrap.innerHTML = buildCardDetailHtml(def?.id, ch.cardInstanceId);
      bindImgFallback(wrap.querySelector('#detail-art-img'), def);
      body.appendChild(wrap);

      // 若為 RAID 觸發，列出合法突襲目標按鈕
      if (ch.triggerType === 'RAID' && def) {
        const req = ComputedApi.computeEffectiveEnergyReq(matchState, humanPid, ch.cardInstanceId, catalog);
        const en = ComputedApi.computeEnergy(matchState, humanPid, catalog);
        if (ComputedApi.hasEnoughEnergy(en, req)) {
          const raidTargets = [];
          for (const line of ['front', 'energy']) {
            for (let i = 0; i < 4; i++) {
              const topId = StateApi.getSlotTop(matchState, humanPid, line, i);
              if (!topId) continue;
              const topDef = getCardDef(matchState.cards[topId].cardId);
              if (matchState.cards[topId].isRaided) continue;
              const rc = def.raidCondition;
              if (!rc) continue;
              let ok = false;
              if (rc.type === 'NAME') ok = ComputedApi.cardMatchesName(topDef, rc.target);
              else if (rc.type === 'TRAIT') ok = (topDef.traits || []).includes(rc.target);
              else if (rc.type === 'ANY') ok = true;
              if (ok) {
                const emptyFl = line === 'energy' ? matchState.players[humanPid].front.findIndex(s => s.length === 0) : null;
                raidTargets.push({ line, slotIndex: i, topDef, moveToFrontSlot: emptyFl === -1 ? null : emptyFl });
              }
            }
          }
          if (raidTargets.length > 0) {
            const list = document.createElement('div');
            list.className = 'choice-option-list';
            list.style.marginTop = '8px';
            raidTargets.forEach(rt => {
              const b = document.createElement('button');
              b.className = 'choice-opt-btn';
              b.innerHTML = `<span>⚡ 突襲至 ${rt.line === 'front' ? '前線' : '能源線'}#${rt.slotIndex + 1}【${escHtml(getCardName(rt.topDef))}】</span><span>RAID ▶</span>`;
              b.onclick = () => submitChoiceAnswer({ activate: true, raidChoice: { line: rt.line, slotIndex: rt.slotIndex, moveToFrontSlot: rt.moveToFrontSlot } });
              list.appendChild(b);
            });
            body.appendChild(list);
          }
        }
      }

      const btnSkip = document.createElement('button');
      btnSkip.className = 'btn-big btn-secondary';
      btnSkip.textContent = '不發動（置於場外）';
      btnSkip.onclick = () => submitChoiceAnswer({ activate: false });

      const btnYes = document.createElement('button');
      btnYes.className = 'btn-big btn-ok';
      btnYes.textContent = ch.triggerType === 'RAID' ? '加入手牌' : `⚡ 發動 [${ch.triggerType}]`;
      btnYes.onclick = () => submitChoiceAnswer({ activate: true, raidChoice: null });

      foot.appendChild(btnSkip);
      foot.appendChild(btnYes);
      return;
    }

    // --- CONFIRM_REPLACE_RETIRE / CONFIRM_LEAVE_REPLACE ---
    if (ch.kind === 'CONFIRM_REPLACE_RETIRE' || ch.kind === 'CONFIRM_LEAVE_REPLACE') {
      const bNo = document.createElement('button');
      bNo.className = 'btn-big btn-secondary';
      bNo.textContent = '不使用替換';
      bNo.onclick = () => submitChoiceAnswer({ replace: false });

      const bYes = document.createElement('button');
      bYes.className = 'btn-big btn-ok';
      bYes.textContent = '✅ 使用替換效果';
      bYes.onclick = () => submitChoiceAnswer({ replace: true });

      foot.appendChild(bNo);
      foot.appendChild(bYes);
      return;
    }

    // --- CONFIRM_OPTIONAL_COST ---
    if (ch.kind === 'CONFIRM_OPTIONAL_COST') {
      const bNo = document.createElement('button');
      bNo.className = 'btn-big btn-secondary';
      bNo.textContent = '不支付（跳過）';
      bNo.onclick = () => submitChoiceAnswer({ pay: false });

      const bYes = document.createElement('button');
      bYes.className = 'btn-big btn-ok';
      bYes.textContent = '✅ 支付代價發動';
      bYes.onclick = () => submitChoiceAnswer({ pay: true });

      foot.appendChild(bNo);
      foot.appendChild(bYes);
      return;
    }

    // --- CHOOSE_BRANCH ---
    if (ch.kind === 'CHOOSE_BRANCH') {
      const list = document.createElement('div');
      list.className = 'choice-option-list';
      (ch.options || []).forEach(opt => {
        const b = document.createElement('button');
        b.className = 'choice-opt-btn';
        b.innerHTML = `<span>${escHtml(opt.label || `選項 ${opt.index + 1}`)}</span><span>▶</span>`;
        b.onclick = () => submitChoiceAnswer(opt.index);
        list.appendChild(b);
      });
      body.appendChild(list);
      return;
    }

    // --- CHOOSE_MILL_COUNT ---
    if (ch.kind === 'CHOOSE_MILL_COUNT') {
      const list = document.createElement('div');
      list.className = 'assist-grid';
      (ch.options || []).forEach(opt => {
        const b = document.createElement('button');
        b.className = 'assist-btn';
        b.textContent = `送場外 ${opt.count} 張`;
        b.onclick = () => submitChoiceAnswer(opt.count);
        list.appendChild(b);
      });
      body.appendChild(list);
      return;
    }

    // --- CHOOSE_TOP_OR_BOTTOM ---
    if (ch.kind === 'CHOOSE_TOP_OR_BOTTOM') {
      if (ch.targetCardId && matchState.cards[ch.targetCardId]) {
        const def = getCardDef(matchState.cards[ch.targetCardId].cardId);
        const grid = document.createElement('div');
        grid.className = 'choice-card-grid';
        grid.appendChild(makePickCardElement(ch.targetCardId, def));
        body.appendChild(grid);
      }
      const bTop = document.createElement('button');
      bTop.className = 'btn-big btn-ok';
      bTop.textContent = '⬆ 放回牌組頂端';
      bTop.onclick = () => submitChoiceAnswer('TOP');

      const bBot = document.createElement('button');
      bBot.className = 'btn-big btn-secondary';
      bBot.textContent = '⬇ 放回牌組底端';
      bBot.onclick = () => submitChoiceAnswer('BOTTOM');

      foot.appendChild(bBot);
      foot.appendChild(bTop);
      return;
    }

    // --- HAND_TO_TOP_OR_OUTSIDE ---
    if (ch.kind === 'HAND_TO_TOP_OR_OUTSIDE') {
      let chosenId = null;
      const grid = document.createElement('div');
      grid.className = 'choice-card-grid';
      const bTop = document.createElement('button');
      bTop.className = 'btn-big btn-ok';
      bTop.textContent = '⬆ 置於牌組頂端';
      bTop.disabled = true;
      const bOut = document.createElement('button');
      bOut.className = 'btn-big btn-secondary';
      bOut.textContent = '🪦 置於場外';
      bOut.disabled = true;

      ch.candidates.forEach(iid => {
        const def = getCardDef(matchState.cards[iid].cardId);
        const el = makePickCardElement(iid, def);
        el.onclick = () => {
          chosenId = iid;
          grid.querySelectorAll('.pick-card').forEach(x => x.classList.remove('picked'));
          el.classList.add('picked');
          bTop.disabled = false;
          bOut.disabled = false;
        };
        grid.appendChild(el);
      });
      bTop.onclick = () => submitChoiceAnswer({ cardId: chosenId, dest: 'DECK' });
      bOut.onclick = () => submitChoiceAnswer({ cardId: chosenId, dest: 'OUTSIDE' });
      body.appendChild(grid);
      foot.appendChild(bOut);
      foot.appendChild(bTop);
      return;
    }

    // --- FORCE_REMOVE_FROM_ENERGY ---
    if (ch.kind === 'FORCE_REMOVE_FROM_ENERGY') {
      const grid = document.createElement('div');
      grid.className = 'choice-card-grid';
      ch.candidates.forEach(iid => {
        const def = getCardDef(matchState.cards[iid].cardId);
        const el = makePickCardElement(iid, def);
        el.onclick = () => submitChoiceAnswer(iid);
        grid.appendChild(el);
      });
      body.appendChild(grid);
      return;
    }

    // --- REVEAL_PLAY_OPTION / REVEAL_TOP_DECIDE ---
    if (ch.kind === 'REVEAL_PLAY_OPTION' || ch.kind === 'REVEAL_TOP_DECIDE') {
      if (ch.cardInstanceId && matchState.cards[ch.cardInstanceId]) {
        const def = getCardDef(matchState.cards[ch.cardInstanceId].cardId);
        const grid = document.createElement('div');
        grid.className = 'choice-card-grid';
        grid.style.marginBottom = '10px';
        grid.appendChild(makePickCardElement(ch.cardInstanceId, def));
        body.appendChild(grid);
      }
      const list = document.createElement('div');
      list.className = 'choice-option-list';
      (ch.options || []).forEach((opt, idx) => {
        const optCard = opt.cardId ? getCardDef(matchState.cards[opt.cardId]?.cardId) : null;
        const label = opt.label || `${opt.action}${optCard ? `【${getCardName(optCard)}】` : ''}${opt.line ? ` → ${opt.line === 'front' ? '前線' : '能源'}#${opt.slotIndex + 1}` : ''}`;
        const b = document.createElement('button');
        b.className = 'choice-opt-btn';
        b.innerHTML = `<span>${escHtml(label)}</span><span>▶</span>`;
        b.onclick = () => submitChoiceAnswer(idx);
        list.appendChild(b);
      });
      body.appendChild(list);
      return;
    }

    // --- SPECIAL_SUMMON_CHOICE ---
    if (ch.kind === 'SPECIAL_SUMMON_CHOICE') {
      let pickedCard = ch.candidates.length === 1 ? ch.candidates[0] : null;
      const grid = document.createElement('div');
      grid.className = 'choice-card-grid';
      const slotBox = document.createElement('div');
      slotBox.className = 'choice-option-list';
      slotBox.style.marginTop = '12px';

      function renderSlots() {
        slotBox.innerHTML = '';
        if (!pickedCard) return;
        (ch.emptySlots || []).forEach(s => {
          const b = document.createElement('button');
          b.className = 'choice-opt-btn';
          b.innerHTML = `<span>登場至 ${s.line === 'front' ? '前線' : '能源線'} #${s.slotIndex + 1}</span><span>▶</span>`;
          b.onclick = () => submitChoiceAnswer({ cardId: pickedCard, line: s.line, slotIndex: s.slotIndex });
          slotBox.appendChild(b);
        });
      }

      ch.candidates.forEach(iid => {
        const def = getCardDef(matchState.cards[iid].cardId);
        const el = makePickCardElement(iid, def);
        if (pickedCard === iid) el.classList.add('picked');
        el.onclick = () => {
          pickedCard = iid;
          grid.querySelectorAll('.pick-card').forEach(x => x.classList.remove('picked'));
          el.classList.add('picked');
          renderSlots();
        };
        grid.appendChild(el);
      });
      body.appendChild(grid);
      body.appendChild(slotBox);
      renderSlots();

      if ((ch.min || 0) === 0) {
        const bSkip = document.createElement('button');
        bSkip.className = 'btn-big btn-secondary';
        bSkip.textContent = '不登場（跳過）';
        bSkip.onclick = () => submitChoiceAnswer(null);
        foot.appendChild(bSkip);
      }
      return;
    }

    // --- ORDER_CARDS ---
    if (ch.kind === 'ORDER_CARDS') {
      let ordered = [];
      const grid = document.createElement('div');
      grid.className = 'choice-card-grid';
      const btnConfirm = document.createElement('button');
      btnConfirm.className = 'btn-big btn-ok';
      btnConfirm.disabled = true;

      function refreshOrderUI() {
        grid.innerHTML = '';
        ch.candidates.forEach(iid => {
          const def = getCardDef(matchState.cards[iid].cardId);
          const el = makePickCardElement(iid, def);
          const pos = ordered.indexOf(iid);
          if (pos !== -1) {
            el.classList.add('picked');
            const badgeNum = document.createElement('span');
            badgeNum.className = 'pick-order-badge';
            badgeNum.textContent = String(pos + 1);
            el.appendChild(badgeNum);
          }
          el.onclick = () => {
            if (pos !== -1) ordered.splice(pos, 1);
            else ordered.push(iid);
            refreshOrderUI();
          };
          grid.appendChild(el);
        });
        btnConfirm.textContent = `確認順序 (${ordered.length}/${ch.candidates.length})`;
        btnConfirm.disabled = ordered.length !== ch.candidates.length;
      }

      const btnReset = document.createElement('button');
      btnReset.className = 'btn-big btn-secondary';
      btnReset.textContent = '重置順序';
      btnReset.onclick = () => { ordered = []; refreshOrderUI(); };

      btnConfirm.onclick = () => submitChoiceAnswer(ordered);
      body.appendChild(grid);
      foot.appendChild(btnReset);
      foot.appendChild(btnConfirm);
      refreshOrderUI();
      return;
    }

    // --- SELECT_CARDS (通用多選 / 單選卡片) ---
    const selected = [];
    const min = ch.min ?? 0;
    const max = ch.max ?? 1;
    const grid = document.createElement('div');
    grid.className = 'choice-card-grid';

    const btnConfirm = document.createElement('button');
    btnConfirm.className = 'btn-big btn-ok';

    function refreshSelectUI() {
      grid.querySelectorAll('.pick-card').forEach(el => {
        el.classList.toggle('picked', selected.includes(el.dataset.iid));
      });
      const ok = selected.length >= min && selected.length <= max;
      btnConfirm.disabled = !ok;
      btnConfirm.textContent = selected.length === 0 && min === 0
        ? '跳過（不選取）'
        : `確認選取 (${selected.length}/${max})`;
    }

    (ch.candidates || []).forEach(iid => {
      const c = matchState.cards[iid];
      const def = c ? getCardDef(c.cardId) : null;
      const el = makePickCardElement(iid, def);
      el.dataset.iid = iid;
      el.onclick = () => {
        const idx = selected.indexOf(iid);
        if (idx !== -1) {
          selected.splice(idx, 1);
        } else {
          if (max === 1) selected.length = 0;
          if (selected.length < max) selected.push(iid);
        }
        refreshSelectUI();
      };
      grid.appendChild(el);
    });

    btnConfirm.onclick = () => submitChoiceAnswer(selected.slice());
    body.appendChild(grid);
    foot.appendChild(btnConfirm);
    refreshSelectUI();
  }

  // ==================== 確定性輔助裁判工具（MANUAL_ATOMIC） ====================
  function renderAtomicToolsInto(container) {
    container.innerHTML = `
      <div class="assist-grid">
        <button type="button" class="assist-btn" data-act="DRAW_ME">🃏 我方抽 1 張</button>
        <button type="button" class="assist-btn" data-act="ACTIVATE_AP">⚡ 回復我方 1 AP</button>
        <button type="button" class="assist-btn" data-act="MILL_ME">🪦 我方牌頂送場外</button>
        <button type="button" class="assist-btn" data-act="SHUFFLE_ME">🔀 我方洗牌</button>
        <button type="button" class="assist-btn" data-act="PICK_BP_UP">💪 選場上卡 BP+1000</button>
        <button type="button" class="assist-btn" data-act="PICK_BP_DOWN">📉 選場上卡 BP-1000</button>
        <button type="button" class="assist-btn" data-act="PICK_ACTIVE">⬆ 選場上卡置為活動</button>
        <button type="button" class="assist-btn" data-act="PICK_REST">⬇ 選場上卡置為休息</button>
        <button type="button" class="assist-btn" data-act="PICK_RETIRE">💥 選場上卡退場</button>
        <button type="button" class="assist-btn" data-act="PICK_BOUNCE">↩ 選場上卡回手</button>
        <button type="button" class="assist-btn" data-act="PICK_REMOVE">🚫 選卡移至移除區</button>
        <button type="button" class="assist-btn" data-act="PICK_HAND_OUT">🗑 選我方手牌棄置</button>
      </div>
      <div id="atomic-subpicker" class="assist-subpicker hidden"></div>
    `;

    const sub = container.querySelector('#atomic-subpicker');
    function openFieldPicker(titleText, candidates, onPick) {
      sub.classList.remove('hidden');
      sub.innerHTML = `<div style="font-size:12.5px; font-weight:800; margin-bottom:8px; color:var(--accent-cyan);">${escHtml(titleText)}</div><div class="choice-card-grid"></div>`;
      const grid = sub.querySelector('.choice-card-grid');
      if (candidates.length === 0) {
        grid.innerHTML = `<div style="color:var(--text-dim); font-size:12px;">目前沒有符合的目標卡片</div>`;
        return;
      }
      candidates.forEach(iid => {
        const def = getCardDef(matchState.cards[iid].cardId);
        const el = makePickCardElement(iid, def);
        el.onclick = () => {
          sub.classList.add('hidden');
          onPick(iid);
        };
        grid.appendChild(el);
      });
    }

    function allFieldCards() {
      return [
        ...StateApi.getAllFieldTopIds(matchState, humanPid, 'FIELD').map(x => x.instanceId),
        ...StateApi.getAllFieldTopIds(matchState, aiPid, 'FIELD').map(x => x.instanceId)
      ];
    }

    container.querySelectorAll('.assist-btn').forEach(btn => {
      btn.onclick = () => {
        const a = btn.dataset.act;
        if (a === 'DRAW_ME') dispatchCmd({ type: 'MANUAL_ATOMIC', player: humanPid, action: 'DRAW', targetPlayer: humanPid, count: 1 }, true);
        else if (a === 'ACTIVATE_AP') dispatchCmd({ type: 'MANUAL_ATOMIC', player: humanPid, action: 'ACTIVATE_AP', targetPlayer: humanPid, count: 1 }, true);
        else if (a === 'MILL_ME') dispatchCmd({ type: 'MANUAL_ATOMIC', player: humanPid, action: 'MILL_TOP', targetPlayer: humanPid, count: 1 }, true);
        else if (a === 'SHUFFLE_ME') dispatchCmd({ type: 'MANUAL_ATOMIC', player: humanPid, action: 'SHUFFLE_DECK', targetPlayer: humanPid }, true);
        else if (a === 'PICK_BP_UP') openFieldPicker('點選要 BP+1000 的角色', allFieldCards(), iid => dispatchCmd({ type: 'MANUAL_ATOMIC', player: humanPid, action: 'MODIFY_BP', targetInstanceId: iid, amount: 1000 }, true));
        else if (a === 'PICK_BP_DOWN') openFieldPicker('點選要 BP-1000 的角色', allFieldCards(), iid => dispatchCmd({ type: 'MANUAL_ATOMIC', player: humanPid, action: 'MODIFY_BP', targetInstanceId: iid, amount: -1000 }, true));
        else if (a === 'PICK_ACTIVE') openFieldPicker('點選要置為活動的卡片', allFieldCards(), iid => dispatchCmd({ type: 'MANUAL_ATOMIC', player: humanPid, action: 'SET_ACTIVE', targetInstanceId: iid }, true));
        else if (a === 'PICK_REST') openFieldPicker('點選要置為休息的卡片', allFieldCards(), iid => dispatchCmd({ type: 'MANUAL_ATOMIC', player: humanPid, action: 'SET_REST', targetInstanceId: iid }, true));
        else if (a === 'PICK_RETIRE') openFieldPicker('點選要退場的場上卡片', allFieldCards(), iid => dispatchCmd({ type: 'MANUAL_ATOMIC', player: humanPid, action: 'RETIRE_SLOT', targetInstanceId: iid }, true));
        else if (a === 'PICK_BOUNCE') openFieldPicker('點選要返回手牌的場上卡片', allFieldCards(), iid => dispatchCmd({ type: 'MANUAL_ATOMIC', player: humanPid, action: 'BOUNCE_SLOT', targetInstanceId: iid }, true));
        else if (a === 'PICK_REMOVE') openFieldPicker('點選要移至移除區的卡片', [...allFieldCards(), ...matchState.players[humanPid].outside.slice(-8)], iid => dispatchCmd({ type: 'MANUAL_ATOMIC', player: humanPid, action: 'MOVE_TO_ZONE', targetInstanceId: iid, dest: 'REMOVE' }, true));
        else if (a === 'PICK_HAND_OUT') openFieldPicker('點選要棄置至場外的手牌', matchState.players[humanPid].hand, iid => dispatchCmd({ type: 'MANUAL_ATOMIC', player: humanPid, action: 'MOVE_TO_ZONE', targetInstanceId: iid, dest: 'OUTSIDE' }, true));
      };
    });
  }

  function openJudgeModal() {
    if (!matchState) return;
    renderAtomicToolsInto($('judge-body'));
    $('judge-modal').classList.remove('hidden');
  }

  // ==================== 事件綁定 ====================
  function bindEvents() {
    document.querySelectorAll('.seg-tabs').forEach(tabs => {
      const side = tabs.dataset.side;
      tabs.querySelectorAll('.seg-btn').forEach(btn => {
        btn.onclick = () => {
          tabs.querySelectorAll('.seg-btn').forEach(x => x.classList.remove('active'));
          btn.classList.add('active');
          setupSel[side].tab = btn.dataset.tab;
          renderSetupPicker(side);
        };
      });
    });

    $('btn-start-match').onclick = startMatchFromSetup;
    $('btn-rematch').onclick = () => { if (lastMatchConfig) launchMatch(lastMatchConfig); };
    $('btn-open-setup').onclick = () => {
      $('gameover-modal').classList.add('hidden');
      $('setup-modal').classList.remove('hidden');
    };
    $('btn-menu').onclick = () => {
      renderSetupPicker('p1');
      renderSetupPicker('p2');
      $('setup-modal').classList.remove('hidden');
    };

    $('btn-next-phase').onclick = () => {
      const legal = getHumanLegal();
      const nextCmd = legal.find(c => c.type === 'NEXT_PHASE');
      if (nextCmd) dispatchCmd(nextCmd, true);
    };
    $('btn-extra-draw').onclick = () => {
      const legal = getHumanLegal();
      const exCmd = legal.find(c => c.type === 'EXTRA_DRAW');
      if (exCmd) dispatchCmd(exCmd, true);
    };
    $('btn-cancel-mode').onclick = () => {
      selectedCardId = null;
      pendingRaidMovePrompt = null;
      renderAll();
    };

    $('btn-undo').onclick = undoLastMove;
    $('btn-judge').onclick = openJudgeModal;
    $('btn-judge-close').onclick = () => $('judge-modal').classList.add('hidden');

    $('btn-opp-outside').onclick = () => openZoneDrawer(aiPid, 'outside');
    $('btn-opp-remove').onclick = () => openZoneDrawer(aiPid, 'remove');
    $('btn-my-outside').onclick = () => openZoneDrawer(humanPid, 'outside');
    $('btn-my-remove').onclick = () => openZoneDrawer(humanPid, 'remove');
    $('btn-zone-close').onclick = () => $('zone-drawer-modal').classList.add('hidden');

    $('btn-choice-peek').onclick = () => {
      choicePeekHidden = true;
      renderChoiceOrGameOver();
    };
    $('btn-restore-choice').onclick = () => {
      choicePeekHidden = false;
      renderChoiceOrGameOver();
    };

    $('btn-detail-close').onclick = () => $('detail-modal').classList.add('hidden');
    $('btn-detail-lang').onclick = () => {
      lang = lang === 'zh' ? 'jp' : 'zh';
      syncLangButtons();
      if (inspectedCard) openDetailModal(inspectedCard.cardId, inspectedCard.instanceId);
      renderAll();
    };

    $('btn-lang-zh').onclick = () => { lang = 'zh'; syncLangButtons(); renderAll(); };
    $('btn-lang-jp').onclick = () => { lang = 'jp'; syncLangButtons(); renderAll(); };
  }

  function syncLangButtons() {
    $('btn-lang-zh').classList.toggle('active', lang === 'zh');
    $('btn-lang-jp').classList.toggle('active', lang === 'jp');
  }

  // ==================== 啟動 ====================
  document.addEventListener('DOMContentLoaded', () => {
    initCatalog();
    bindEvents();
    renderSetupPicker('p1');
    renderSetupPicker('p2');
  });
})();
