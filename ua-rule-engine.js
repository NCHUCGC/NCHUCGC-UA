/**
 * Union Arena 全自動規則與全效果語義解讀引擎 (ua-rule-engine.js v2.0)
 * 升級重點：
 * 1. 廢除依賴舊爬蟲死板的 abilities 分類，改由引擎在執行期直接對 effectText 與 triggerText 進行完整 AST 語義解讀！
 * 2. 支援「複合時機」（如 [自分のターン中][登場時]、[登場時][アタック時]）。
 * 3. 支援「選發代價」（～てもよい。そうした場合、...）：自動彈出是否支付代價的確認視窗。
 * 4. 完整涵蓋 18 種原子動作（含 REZ 雷姆看3張選任意張放牌頂其餘放場外、手牌/場外特召登場、前線/能源線移動、冰凍鎖定等）。
 * 5. 內建「未知特殊句型半自動結算輔助視窗」，確保全卡池 100% 卡片登場時皆有反應！
 */
(function () {
    const U = window.UAUtils || {};
    const COLOR_NAMES = U.COLOR_ZH || { RED: '紅', BLUE: '藍', GREEN: '綠', YELLOW: '黃', PURPLE: '紫', NONE: '無' };
    const COLOR_HEX = U.COLOR_HEX || { RED: '#e74c3c', BLUE: '#3498db', GREEN: '#2ecc71', YELLOW: '#f1c40f', PURPLE: '#9b59b6', NONE: '#95a5a6' };
    const JP_COLOR_MAP = U.JP_COLOR_MAP || { '赤': 'RED', '青': 'BLUE', '緑': 'GREEN', '黄': 'YELLOW', '紫': 'PURPLE' };

    class UARuleEngine {
constructor() {
            this.enabled = true;
            this.catalogMap = new Map();
            this.baseIdMap = new Map();
            this.resolvedDefCache = new Map(); // 用於 Fix #7 快取衍生定義
            this.turnNumber = 1;
            this.isFirstPlayer = null;
            this.isMyTurn = false;
            this.hasTakenFirstTurn = false; // 追蹤是否已進行過自己的第 1 回合
            this.currentPhase = '起始';
            this.usedExtraDraw = false;
            this.cardRuntime = new Map();
            this.combatState = null;
            this.deckDominantColor = null;
            this.recentLogs = [];
            this.lastExecutedContext = null;
            this.bouncedCharThisTurn = false;
            this.playedFromDeckThisTurn = false;
            this.usedEventThisTurn = false;
            this.usedEventCountThisTurn = 0;
            this.pendingApDiscounts = [];
            this.pendingEnergyDiscounts = [];
            this.enteredCharNamesThisTurn = new Set();
            this.usedNamedAbilityThisTurn = new Set();
            this.waitingForOppTrigger = false;
            this.oppTriggerTimeoutId = null;
            this.isResolvingLifeTrigger = false;
            this.isResolvingRetire = false;
            this._queuedOppEvents = [];
            this.oppSyncedKeywords = {};
            this.oppSyncedEffectiveBp = {};
            this.oppSyncedProtections = {};
            this.triggerActivatedThisTurn = false;
            this.triggeredThisTurn = false;
            this.oppTriggeredThisTurn = false;
            this.oppFrontRetiredThisTurn = false;
            this.sakamotoHouseRuleActive = false;
            this.retiredCharNamesThisTurn = [];
            this.tempTreatAsTypeRules = [];
            this.targetTaxes = [];
            this.usedNamedBranches = new Set();
            this.v3DelayedTriggers = [];
            this.oppNextTurnMoveRule = null;
            this.myPendingMoveRule = null;
            this.myCurrentTurnMoveRule = null;
            this.currentBlockedTriggers = [];
            this.specialWinner = null;
            this.winReason = '';
            this.currentAttackInfo = null;
            this._rawFinalizeDrop = null;
            this.drawCountThisTurn = 0;
            this.discardedHandThisTurn = false;
            this.oppDiscardedHandThisTurn = false;
            this.enteredFromOutsideThisTurn = false;
            this.enteredFromRemoveThisTurn = false;
            this.enteredGetTriggerCharThisTurn = false;
            this.enteredCharsWithTraitsThisTurn = [];
            this.usedEventTraitsThisTurn = new Set();
            this.tookLifeToHandThisTurn = false;
            this.revealedMinEnergy5ThisTurn = false;
            this.dealtPlayerDamageThisTurn = false;
            this.nextBpRangeBonus = 0;
            this.replaceOppDrawWithSelf = false;
            this.usedFreeRaidNamesThisTurn = new Set();
            this.pendingMainApFree = [];
            this.retiredFieldThisTurn = false;
            this.usedEventNamesThisTurn = new Set();
            this.attackedCharNamesThisTurn = new Set();
            this.recoveredFromOutsideToHandThisTurn = false;
            this.cannotPlayHandThisTurn = false;
            this.milledFromDeckThisTurn = false;
            this.retiredByEffectOrZeroBpThisTurn = false;
            this.enteredByEffectThisTurn = false;
            this.myAttackCountThisTurn = 0;
            this.cannotTrashOwnLifeThisTurn = false;
            this.oppRetiredBaseBp4000ThisTurn = false;
            this.isSoloTestMode = false;
            this.soloTestBypass = false;
        }

        isCardSilenced(cardEl) {
            if (!cardEl) return false;
            const rt = this.getRuntime(cardEl);
            if (rt && (rt.silenced || rt.tempKeywords?.SILENCE || rt.persistentKeywords?.SILENCE)) return true;
            const slot = cardEl.parentElement;
            if (slot && slot.id && slot.id.startsWith('opp-') && this.oppSyncedProtections?.[slot.id]?.silenced) return true;
            return false;
        }

        getCardProtections(cardEl) {
            const out = {
                untargetableBy: [],
                targetTaxAp: 0,
                targetTaxDiscard: 0,
                targetTaxRestFrontMinBp: 0,
                immuneLeave: false,
                immuneRetire: false,
                immuneBpMinus: false,
                immuneRemove: false,
                immuneBounce: false,
                immuneOppMove: false,
                silenced: false
            };
            if (!cardEl) return out;
            const rt = this.getRuntime(cardEl);
            if (rt && (rt.silenced || rt.tempKeywords?.SILENCE || rt.persistentKeywords?.SILENCE)) {
                out.silenced = true;
                return out;
            }
            const v3View = window.UAV3Bridge ? window.UAV3Bridge.evalContinuousView(this, cardEl) : null;
            const script = this.getCardScript(cardEl);
            const sp = (script && typeof script.getProtections === 'function') ? (script.getProtections(this, cardEl) || {}) : {};
            const sources = new Set();
            if (rt?.tempKeywords?.UNTARGETABLE_BY_OPP || rt?.persistentKeywords?.UNTARGETABLE_BY_OPP || sp.untargetableByOpp) {
                sources.add('ALL');
            }
            if (Array.isArray(rt?.tempKeywords?.UNTARGETABLE_BY)) rt.tempKeywords.UNTARGETABLE_BY.forEach(s => sources.add(s));
            if (Array.isArray(rt?.persistentKeywords?.UNTARGETABLE_BY)) rt.persistentKeywords.UNTARGETABLE_BY.forEach(s => sources.add(s));
            if (Array.isArray(sp.untargetableBy)) sp.untargetableBy.forEach(s => sources.add(s));
            if (v3View?.untargetableByOpp) {
                if (Array.isArray(v3View.untargetableSources) && v3View.untargetableSources.length > 0) {
                    v3View.untargetableSources.forEach(s => sources.add(s));
                } else {
                    sources.add('ALL');
                }
            }
            // 我方前線/場上友軍光環（如 SMD-1-024、BCV-1-084、KJ8-1-023、SAO-2-064、GMR-1-049、MMM-1-036）
            const cardDef = this.getCardDef(cardEl);
            const cardTraits = Array.isArray(cardDef?.traits) ? cardDef.traits : [];
            const cardName = cardDef?.name || '';
            const myFieldPrefix = cardEl.closest?.('#opp-board') ? '#opp' : '#my';
            this.getSlotTopCards(`${myFieldPrefix}-front-line .slot, ${myFieldPrefix}-energy-line .slot`).forEach(ally => {
                if (this.isCardSilenced(ally)) return;
                const allyScr = this.getCardScript(ally);
                if (allyScr && typeof allyScr.getAllyProtections === 'function') {
                    const ap = allyScr.getAllyProtections(this, ally, cardEl, cardDef, cardTraits, cardName);
                    if (ap) {
                        if (ap.untargetableByOpp) sources.add('ALL');
                        if (Array.isArray(ap.untargetableBy)) ap.untargetableBy.forEach(s => sources.add(s));
                        if (ap.targetTaxAp) out.targetTaxAp = Math.max(out.targetTaxAp, ap.targetTaxAp);
                        if (ap.targetTaxDiscard) out.targetTaxDiscard = Math.max(out.targetTaxDiscard, ap.targetTaxDiscard);
                        if (ap.targetTaxRestFrontMinBp) out.targetTaxRestFrontMinBp = Math.max(out.targetTaxRestFrontMinBp, ap.targetTaxRestFrontMinBp);
                        if (ap.immuneLeave) out.immuneLeave = true;
                        if (ap.immuneRetire) out.immuneRetire = true;
                        if (ap.immuneBpMinus) out.immuneBpMinus = true;
                        if (ap.immuneRemove) out.immuneRemove = true;
                        if (ap.immuneBounce) out.immuneBounce = true;
                        if (ap.immuneOppMove) out.immuneOppMove = true;
                    }
                }
            });
            out.untargetableBy = Array.from(sources);
            out.targetTaxAp = Math.max(out.targetTaxAp, v3View?.targetTaxAp || 0, rt?.tempKeywords?.TARGET_TAX_AP || 0, rt?.persistentKeywords?.TARGET_TAX_AP || 0, sp.targetTaxAp || 0);
            out.targetTaxDiscard = Math.max(out.targetTaxDiscard, rt?.tempKeywords?.TARGET_TAX_DISCARD || 0, rt?.persistentKeywords?.TARGET_TAX_DISCARD || 0, sp.targetTaxDiscard || 0);
            out.targetTaxRestFrontMinBp = Math.max(out.targetTaxRestFrontMinBp, rt?.tempKeywords?.TARGET_TAX_REST_FRONT_MIN_BP || 0, rt?.persistentKeywords?.TARGET_TAX_REST_FRONT_MIN_BP || 0, sp.targetTaxRestFrontMinBp || 0);
            out.immuneLeave = !!(out.immuneLeave || v3View?.immuneToOppLeave || rt?.tempKeywords?.IMMUNE_TO_OPP_LEAVE || rt?.persistentKeywords?.IMMUNE_TO_OPP_LEAVE || sp.immuneLeave);
            out.immuneRetire = !!(out.immuneRetire || v3View?.immuneToOppRetire || rt?.tempKeywords?.IMMUNE_TO_OPP_RETIRE || rt?.persistentKeywords?.IMMUNE_TO_OPP_RETIRE || sp.immuneRetire);
            out.immuneBpMinus = !!(out.immuneBpMinus || v3View?.immuneToBpMinus || rt?.tempKeywords?.IMMUNE_TO_BP_MINUS || rt?.persistentKeywords?.IMMUNE_TO_BP_MINUS || sp.immuneBpMinus);
            out.immuneRemove = !!(out.immuneRemove || rt?.tempKeywords?.IMMUNE_REMOVE || rt?.persistentKeywords?.IMMUNE_REMOVE || sp.immuneRemove);
            out.immuneBounce = !!(out.immuneBounce || rt?.tempKeywords?.IMMUNE_BOUNCE || rt?.persistentKeywords?.IMMUNE_BOUNCE || sp.immuneBounce);
            out.immuneOppMove = !!(out.immuneOppMove || rt?.tempKeywords?.IMMUNE_OPP_MOVE || rt?.persistentKeywords?.IMMUNE_OPP_MOVE || sp.immuneOppMove);
            out.immuneOppRest = !!(out.immuneOppRest || rt?.tempKeywords?.IMMUNE_OPP_REST || rt?.persistentKeywords?.IMMUNE_OPP_REST || sp.immuneOppRest);
            out.immuneCannotAttackBlock = !!(out.immuneCannotAttackBlock || sp.immuneCannotAttackBlock);
            out.untargetableMinSourceBp = Math.max(out.untargetableMinSourceBp || 0, sp.untargetableMinSourceBp || 0);
            return out;
        }

        isOppCardUntargetable(oppCardEl, sourceCardEl = null, isTrigger = false) {
            if (!oppCardEl) return false;
            const slot = oppCardEl.parentElement;
            const synced = (slot && slot.id && this.oppSyncedProtections) ? this.oppSyncedProtections[slot.id] : null;
            const localProt = this.getCardProtections(oppCardEl);
            const allSources = new Set([...(synced?.untargetableBy || []), ...(localProt?.untargetableBy || [])]);
            const minSrcBp = Math.max(synced?.untargetableMinSourceBp || 0, localProt?.untargetableMinSourceBp || 0);
            if (allSources.has('ALL')) return true;
            const srcDef = sourceCardEl ? this.getCardDef(sourceCardEl) : null;
            const srcKind = isTrigger ? 'TRIGGER' : (srcDef?.type === 'EVENT' ? 'EVENT_FROM_HAND' : (srcDef?.type || 'CHARACTER'));
            if (minSrcBp > 0 && srcKind === 'CHARACTER' && sourceCardEl && this.getEffectiveCardBp(sourceCardEl) >= minSrcBp) return true;
            if (allSources.size === 0) return false;
            if (allSources.has(srcKind)) return true;
            if (srcKind === 'EVENT_FROM_HAND' && allSources.has('EVENT')) return true;
            if ((srcKind === 'CHARACTER' || srcKind === 'EVENT_FROM_HAND') && allSources.has('CHARACTER_OR_EVENT')) return true;
            return false;
        }

        getOppCardTargetTaxDetails(oppCardEl) {
            if (!oppCardEl) return { ap: 0, discard: 0, restFrontMinBp: 0 };
            const slot = oppCardEl.parentElement;
            const synced = (slot && slot.id && this.oppSyncedProtections) ? this.oppSyncedProtections[slot.id] : null;
            const localProt = this.getCardProtections(oppCardEl);
            return {
                ap: Math.max(synced?.targetTaxAp || 0, localProt?.targetTaxAp || 0),
                discard: Math.max(synced?.targetTaxDiscard || 0, localProt?.targetTaxDiscard || 0),
                restFrontMinBp: Math.max(synced?.targetTaxRestFrontMinBp || 0, localProt?.targetTaxRestFrontMinBp || 0)
            };
        }

        getOppCardTargetTax(oppCardEl) {
            return this.getOppCardTargetTaxDetails(oppCardEl).ap;
        }

        // C2: 統一結算選取對手角色時之額外選取稅（AP / 棄手牌 / 橫置前線 BP>=N）
        enforceOppTargetTaxes(selectedCards, onPaid, onFailed) {
            const list = Array.isArray(selectedCards) ? selectedCards : [];
            if (list.length === 0) { if (onPaid) onPaid(); return; }
            let totalAp = 0, totalDiscard = 0, restMinBp = 0;
            list.forEach(tc => {
                const det = this.getOppCardTargetTaxDetails(tc);
                totalAp += det.ap;
                totalDiscard += det.discard;
                if (det.restFrontMinBp > 0) restMinBp = Math.max(restMinBp, det.restFrontMinBp);
            });
            if (totalAp > 0 && this.getActiveApCards().length < totalAp) {
                showSysMsg(`AP 不足（選取目標需額外支付 ${totalAp} AP），無法選取該目標！`);
                if (onFailed) onFailed();
                return;
            }
            const handCards = Array.from(document.querySelectorAll('#my-hand-area .card'));
            if (totalDiscard > 0 && handCards.length < totalDiscard) {
                showSysMsg(`手牌不足（選取目標需額外棄置 ${totalDiscard} 張手牌），無法選取該目標！`);
                if (onFailed) onFailed();
                return;
            }
            const restCands = restMinBp > 0 ? this.getSlotTopCards('#my-front-line .slot').filter(c => !c.classList.contains('rest') && this.getEffectiveCardBp(c) >= restMinBp) : [];
            if (restMinBp > 0 && restCands.length === 0) {
                showSysMsg(`前線沒有活動的 BP ${restMinBp} 以上角色可供橫置作為選取代價！`);
                if (onFailed) onFailed();
                return;
            }
            if (totalAp > 0) {
                this.payAp(totalAp);
                showSysMsg(`已支付選取稅額外 ${totalAp} AP！`);
            }
            const payRestTax = () => {
                if (restMinBp <= 0) { if (onPaid) onPaid(); return; }
                this.promptModal({
                    title: `選取稅：橫置我方前線 BP ${restMinBp}+ 角色`,
                    desc: `選取該對手角色需額外將 1 張我方前線活動的 BP ${restMinBp} 以上角色轉為休息：`,
                    cards: restCands,
                    selectCount: 1,
                    upTo: false,
                    onConfirm: (sel) => {
                        if (sel.length === 0) { if (onFailed) onFailed(); return; }
                        sel[0].classList.add('rest');
                        this.updateEnergyHUD();
                        broadcastMyState();
                        if (onPaid) onPaid();
                    }
                });
            };
            if (totalDiscard > 0) {
                this.promptModal({
                    title: `選取稅：棄置 ${totalDiscard} 張手牌`,
                    desc: `選取該對手角色需額外將 ${totalDiscard} 張手牌置於場外：`,
                    cards: handCards,
                    selectCount: totalDiscard,
                    upTo: false,
                    onConfirm: (sel) => {
                        if (sel.length < totalDiscard) { if (onFailed) onFailed(); return; }
                        const out = document.getElementById('my-outside-area');
                        sel.forEach(c => this.moveCardToZone(c, out));
                        payRestTax();
                    }
                });
                return;
            }
            payRestTax();
        }

        hasFreeExtraDrawAura() {
            return this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').some(c => {
                if (this.isCardSilenced(c)) return false;
                const sc = this.getCardScript(c);
                if (sc && typeof sc.hasFreeExtraDraw === 'function' && sc.hasFreeExtraDraw(this, c)) return true;
                if (window.UAV3Bridge && window.UAV3Bridge.evalContinuousView(this, c).freeExtraDraw) return true;
                return false;
            });
        }

        getEffectiveDeckRequiredEnergy(def) {
            if (!def) return { color: 'NONE', count: 0 };
            const base = def.requiredEnergy || { color: 'NONE', count: 0 };
            let res = { color: base.color || 'NONE', count: base.count || 0 };
            const sc = this.getCardScriptById(def.id);
            if (sc && typeof sc.getDeckRequiredEnergy === 'function') {
                res = sc.getDeckRequiredEnergy(this, def) || res;
            } else if (window.UAV3Bridge) {
                const ir = window.UAV3Bridge.getV3IR(this, def);
                if (ir && ir.deckRequiredEnergy) res = { ...ir.deckRequiredEnergy };
            }
            // C5: 場上光環減免牌組卡片必要能源（如 EX16BT/MMM-2-017 巴マミ）
            let disc = 0;
            this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').forEach(ally => {
                if (this.isCardSilenced(ally)) return;
                const aScr = this.getCardScript(ally);
                if (aScr && typeof aScr.getDeckEnergyDiscount === 'function') {
                    disc += (aScr.getDeckEnergyDiscount(this, ally, def) || 0);
                }
            });
            if (disc > 0) res = { color: res.color, count: Math.max(0, (res.count || 0) - disc) };
            return res;
        }

        // C1/F1: 檢查是否允許從移除區直接使用指定卡片（全場光環如 MMM-1-002，或單卡當回合可使用如 KJN）
        canPlayCardFromRemove(cardEl, def) {
            if (!cardEl || !def) return false;
            const rt = this.getRuntime(cardEl);
            if (rt && rt.playableFromRemoveTurn === this.turnNumber) return true;
            return this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').some(ally => {
                if (this.isCardSilenced(ally)) return false;
                const aScr = this.getCardScript(ally);
                return !!(aScr && typeof aScr.canPlayFromRemove === 'function' && aScr.canPlayFromRemove(this, ally, cardEl, def));
            });
        }

        // C1: 統一記錄角色登場（供特徵種類數、GET 觸發、場外／移除登場、友軍登場監聽）
        recordCardEntered(cardEl, def, fromZoneId = '') {
            if (!def) return;
            const rt = cardEl ? this.getRuntime(cardEl) : null;
            if (fromZoneId === 'my-outside-area') this.enteredFromOutsideThisTurn = true;
            if (fromZoneId === 'my-remove-area' || rt?.enteredFromRemove) this.enteredFromRemoveThisTurn = true;
            if (rt?.enteredByEffect) this.enteredByEffectThisTurn = true;
            if (def.type === 'CHARACTER') {
                if (def.name) this.enteredCharNamesThisTurn.add(def.name);
                this.enteredCharsWithTraitsThisTurn = this.enteredCharsWithTraitsThisTurn || [];
                this.enteredCharsWithTraitsThisTurn.push({ name: def.name || '', traits: Array.isArray(def.traits) ? def.traits : [] });
                if (def.compiledRules?.trigger?.type === 'GET' || (def.triggerText || '').includes('[ゲット]')) {
                    this.enteredGetTriggerCharThisTurn = true;
                }
                this.dispatchFieldTiming('ON_ALLY_PLAY', 'onAllyPlay', null, { playedCardEl: cardEl, playedDef: def });
            }
        }

        recordUsedEvent(def) {
            this.usedEventThisTurn = true;
            this.usedEventCountThisTurn = (this.usedEventCountThisTurn || 0) + 1;
            if (def?.name) {
                this.usedEventNamesThisTurn = this.usedEventNamesThisTurn || new Set();
                this.usedEventNamesThisTurn.add(def.name);
            }
            if (def && Array.isArray(def.traits)) {
                this.usedEventTraitsThisTurn = this.usedEventTraitsThisTurn || new Set();
                def.traits.forEach(t => this.usedEventTraitsThisTurn.add(t));
            }
        }

        recordDeckReveal(cardEl) {
            if (!cardEl) return;
            const def = this.getCardDef(cardEl);
            if (!def) return;
            const effEn = this.getEffectiveDeckRequiredEnergy(def);
            if ((effEn?.count || 0) >= 5) this.revealedMinEnergy5ThisTurn = true;
            const sc = this.getCardScript(cardEl);
            if (sc && typeof sc.onDeckRevealed === 'function') {
                sc.onDeckRevealed(this, cardEl);
            }
        }

        recordRestedByMyCharEffect(cardEl) {
            if (!cardEl || cardEl.classList.contains('rest')) return;
            cardEl.classList.add('rest');
            const rt = this.getRuntime(cardEl);
            if (rt) {
                rt.restedByOwnEffectThisTurn = true;
                rt.restedFromActiveThisTurn = true;
            }
            const sc = this.getCardScript(cardEl);
            if (!this.isCardSilenced(cardEl) && sc && typeof sc.onRestedByMyCharEffect === 'function') {
                sc.onRestedByMyCharEffect(this, cardEl);
            }
            this.updateEnergyHUD();
            broadcastMyState();
        }

        consumeBpRangeBonus() {
            const b = this.nextBpRangeBonus || 0;
            if (b > 0) this.nextBpRangeBonus = 0;
            return b;
        }

        // Fix #6: 匯出我方場上所有角色的關鍵字徽章、有效 BP 與保護狀態（B6/B8/C2），讓對手端 100% 同步
        exportMyKeywordBadgesMap() {
            const map = {};
            if (!this.enabled) return map;
            const effBpMap = {};
            const protMap = {};
            document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot').forEach(slot => {
                const topCard = this.getTopCardInSlot(slot);
                if (!topCard || topCard.classList.contains('is-flipped')) return;
                const badges = this.computeBadgesForCard(topCard);
                if (badges.length > 0) map[slot.id] = badges;
                effBpMap[slot.id] = this.getEffectiveCardBp(topCard);
                const prot = this.getCardProtections(topCard);
                if (prot.untargetableBy.length > 0 || prot.targetTaxAp > 0 || prot.targetTaxDiscard > 0 || prot.targetTaxRestFrontMinBp > 0 || prot.immuneLeave || prot.immuneRetire || prot.immuneBpMinus || prot.immuneRemove || prot.immuneBounce || prot.immuneOppMove || prot.immuneOppRest || prot.untargetableMinSourceBp > 0 || prot.silenced) {
                    protMap[slot.id] = prot;
                }
            });
            map.__effBp = effBpMap;
            map.__protections = protMap;
            return map;
        }

        applyOpponentKeywordBadgesMap(kwStates) {
            this.oppSyncedKeywords = {};
            this.oppSyncedEffectiveBp = {};
            this.oppSyncedProtections = {};
            if (!kwStates || typeof kwStates !== 'object') return;
            for (const [mySlotId, badges] of Object.entries(kwStates)) {
                if (mySlotId === '__effBp' && badges && typeof badges === 'object') {
                    for (const [sId, bpVal] of Object.entries(badges)) {
                        this.oppSyncedEffectiveBp[sId.replace('my-', 'opp-')] = bpVal;
                    }
                    continue;
                }
                if (mySlotId === '__protections' && badges && typeof badges === 'object') {
                    for (const [sId, protVal] of Object.entries(badges)) {
                        this.oppSyncedProtections[sId.replace('my-', 'opp-')] = protVal;
                    }
                    continue;
                }
                const oppSlotId = mySlotId.replace('my-', 'opp-');
                this.oppSyncedKeywords[oppSlotId] = badges;
            }
        }

        computeBadgesForCard(cardEl) {
            const def = this.getCardDef(cardEl);
            if (!def || def.type !== 'CHARACTER') return [];
            const rt = this.getRuntime(cardEl);
            if (this.isCardSilenced(cardEl)) {
                return [{ text: '效果無效', bg: '#7f8c8d' }];
            }
            const innate = this.getInnateStaticKeywords(def);
            const v3View = window.UAV3Bridge ? window.UAV3Bridge.evalContinuousView(this, cardEl) : null;
            const badges = [];

            const impactVal = this.getCardImpactValue(cardEl);
            if (impactVal > 0) badges.push({ text: `衝擊(${impactVal})`, bg: '#c0392b' });

            const hasSnipe = innate.snipe || !!(v3View?.snipe) || !!(rt?.tempKeywords?.SNIPE) || !!(rt?.persistentKeywords?.SNIPE);
            if (hasSnipe) badges.push({ text: '狙擊', bg: '#8e44ad' });

            const hasDoubleBlock = innate.doubleBlock || !!(v3View?.doubleBlock) || !!(rt?.tempKeywords?.DOUBLE_BLOCK) || !!(rt?.persistentKeywords?.DOUBLE_BLOCK);
            if (hasDoubleBlock) badges.push({ text: '2回阻擋', bg: '#2980b9' });

            const hasDoubleAttack = innate.doubleAttack || !!(v3View?.doubleAttack) || !!(rt?.tempKeywords?.DOUBLE_ATTACK) || !!(rt?.persistentKeywords?.DOUBLE_ATTACK);
            if (hasDoubleAttack) badges.push({ text: '2回攻擊', bg: '#d35400' });

            if (innate.impactNullify || v3View?.impactNullify || rt?.tempKeywords?.IMPACT_NULLIFY || rt?.persistentKeywords?.IMPACT_NULLIFY) badges.push({ text: '衝擊無效', bg: '#2c3e50' });
            if (v3View?.mustBlock || rt?.tempKeywords?.MUST_BLOCK || rt?.persistentKeywords?.MUST_BLOCK) badges.push({ text: '強制防禦', bg: '#c0392b' });

            const prot = this.getCardProtections(cardEl);
            if (prot.untargetableBy.length > 0) badges.push({ text: '不可選取', bg: '#34495e' });
            if (prot.targetTaxAp > 0) badges.push({ text: `選取+${prot.targetTaxAp}AP`, bg: '#8e44ad' });
            if (rt?.tempKeywords?.CANNOT_MOVE || rt?.persistentKeywords?.CANNOT_MOVE || v3View?.cannotMove) badges.push({ text: '無法移動', bg: '#7f8c8d' });
            if (rt?.tempKeywords?.CANNOT_ATTACK || rt?.persistentKeywords?.CANNOT_ATTACK || v3View?.cannotAttack) badges.push({ text: '無法攻擊', bg: '#7f8c8d' });
            if (rt?.tempKeywords?.CANNOT_BLOCK || rt?.persistentKeywords?.CANNOT_BLOCK || v3View?.cannotBlock) badges.push({ text: '無法防禦', bg: '#7f8c8d' });

            const effUnbMinCands = [innate.unblockableMinBp, v3View?.unblockableMinBp, rt?.tempKeywords?.UNBLOCKABLE_MIN_BP, rt?.persistentKeywords?.UNBLOCKABLE_MIN_BP].filter(v => v && v > 0);
            const effUnbMin = effUnbMinCands.length > 0 ? Math.min(...effUnbMinCands) : 0;
            if (effUnbMin > 0) badges.push({ text: `${effUnbMin}+不可阻擋`, bg: '#16a085' });

            const effUnbMax = Math.max(innate.unblockableMaxBp || 0, v3View?.unblockableMaxBp || 0, rt?.tempKeywords?.UNBLOCKABLE_MAX_BP || 0, rt?.persistentKeywords?.UNBLOCKABLE_MAX_BP || 0);
            if (effUnbMax > 0) badges.push({ text: `${effUnbMax}↓不可阻擋`, bg: '#16a085' });

            if (rt?.persistentBp && rt.persistentBp !== 0) {
                badges.push({ text: `持續BP${rt.persistentBp > 0 ? '+' : ''}${rt.persistentBp}`, bg: '#27ae60' });
            }
            if (rt?.tempKeywords?.GENERATE_ENERGY_IN_FRONT || rt?.persistentKeywords?.GENERATE_ENERGY_IN_FRONT) {
                badges.push({ text: '前線產能', bg: '#2980b9' });
            }
            if (rt?.persistentKeywords?.REPLACE_LEAVE_WITH_BOUNCE || rt?.tempKeywords?.REPLACE_LEAVE_WITH_BOUNCE) {
                badges.push({ text: '離場代彈手', bg: '#8e44ad' });
            }
            return badges;
        }

        // 精準解析卡片「常駐自帶關鍵字」，排除「給予他人」「條件獲得」「衝擊無效被誤判為衝擊」等誤判
        getInnateStaticKeywords(def) {
            const res = { impact: 0, damage: 0, snipe: false, step: false, doubleAttack: false, doubleBlock: false, impactNullify: false, unblockableMinBp: 0, unblockableMaxBp: 0 };
            if (!def || !def.effectText || def.effectText === '-') return res;
            const lines = def.effectText.split('\n').map(l => l.trim()).filter(Boolean);
            for (const line of lines) {
                const clean = line
                    .replace(/］（[^）]*）/g, '］')
                    .replace(/\]（[^）]*）/g, ']')
                    .replace(/(?<!\[[^\]]*)（[^）]*）/g, '')
                    .trim();
                // 常駐「BP N 以上／以下不能阻擋」（排除帶時機標籤或「を得る」「を与える」的條件句）
                if (!/\[(登場時|アタック時|ブロック時|退場時|起動メイン)\]/.test(clean) && !clean.includes('を得る') && !clean.includes('を与える')) {
                    const minM = clean.match(/このキャラはBP(\d+)以上のキャラにブロックされない/);
                    if (minM) {
                        const v = parseInt(minM[1], 10) || 0;
                        if (v > 0) res.unblockableMinBp = res.unblockableMinBp ? Math.min(res.unblockableMinBp, v) : v;
                    }
                    const maxM = clean.match(/このキャラはBP(\d+)以下のキャラにブロックされない/);
                    if (maxM) {
                        const v = parseInt(maxM[1], 10) || 0;
                        if (v > 0) res.unblockableMaxBp = Math.max(res.unblockableMaxBp, v);
                    }
                }
                // 僅承認整行都是純靜態關鍵字標籤的行（不含條件句、不含「与える」「を得る」）
                if (!/^(\[[^\]]+\]\s*)+$/.test(clean)) continue;
                const tags = clean.match(/\[[^\]]+\]/g) || [];
                for (const tag of tags) {
                    if (tag.includes('インパクト無効')) res.impactNullify = true;
                    else if (tag.startsWith('[インパクト')) {
                        const m = tag.match(/(\d+)/);
                        res.impact = Math.max(res.impact, m ? parseInt(m[1], 10) : 1);
                    }
                    else if (tag.startsWith('[ダメージ')) {
                        const m = tag.match(/(\d+)/);
                        if (m) res.damage = Math.max(res.damage, parseInt(m[1], 10));
                    }
                    else if (tag === '[狙い撃ち]') res.snipe = true;
                    else if (tag === '[ステップ]') res.step = true;
                    else if (tag === '[2回アタック]') res.doubleAttack = true;
                    else if (tag === '[2回ブロック]') res.doubleBlock = true;
                }
            }
            return res;
        }

        // Fix #9: 讓玩家選擇要將角色登場在前線還是能源線（若兩邊都有空位）
        chooseEmptyFieldSlotAndPlace(cardEl, { allowFront = true, allowEnergy = true, enterRest = true } = {}, onPlaced = null) {
            const emptyFront = allowFront ? Array.from(document.querySelectorAll('#my-front-line .slot')).find(s => s.querySelectorAll('.card').length === 0) : null;
            const emptyEnergy = allowEnergy ? Array.from(document.querySelectorAll('#my-energy-line .slot')).find(s => s.querySelectorAll('.card').length === 0) : null;

            const placeInto = (slot) => {
                if (!slot) {
                    showSysMsg('場上沒有可用空位！');
                    if (onPlaced) onPlaced(null);
                    return;
                }
                this.moveCardToZone(cardEl, slot);
                if (enterRest) cardEl.classList.add('rest');
                else cardEl.classList.remove('rest');
                const placedDef = this.getCardDef(cardEl);
                if (placedDef && placedDef.type === 'CHARACTER' && placedDef.name) {
                    this.enteredCharNamesThisTurn.add(placedDef.name);
                }
                this.updateEnergyHUD();
                broadcastMyState();
                if (onPlaced) onPlaced(slot);
            };

            if (emptyFront && emptyEnergy) {
                const name = this.getCardDef(cardEl)?.name || '卡片';
                this.promptModal({
                    title: `選擇登場位置：【${name}】`,
                    desc: `請問要將【${name}】登場於【前線】還是【能源線】？`,
                    cards: [cardEl],
                    customButtons: [
                        { label: '⚔️ 登場於【前線 (FRONT LINE)】', color: '#c1596f', onClick: () => placeInto(emptyFront) },
                        { label: '⚡ 登場於【能源線 (ENERGY LINE)】', color: '#4f9678', onClick: () => placeInto(emptyEnergy) }
                    ]
                });
            } else {
                placeInto(emptyFront || emptyEnergy);
            }
        }

        isCardTreatedAsEvent(def) {
            if (!def) return false;
            if (def.type === 'EVENT') return true;
            if (def.effectText && def.effectText.includes('このカードは全ての場所でイベントカードとしても扱う')) return true;
            if (window.UAV3Bridge) {
                const ir = window.UAV3Bridge.getV3IR(this, def);
                if (ir && Array.isArray(ir.treatAsTypes) && ir.treatAsTypes.includes('EVENT')) return true;
            }
            const matchRule = (f) => {
                if (!f) return true;
                if (f.type && def.type !== f.type) return false;
                if (f.color && def.color !== f.color) return false;
                if (f.nameIncludes && !(def.name || '').includes(f.nameIncludes)) return false;
                if (f.excludeName && (def.name || '').includes(f.excludeName)) return false;
                if (f.traitIncludes && !(Array.isArray(def.traits) && def.traits.some(t => t.includes(f.traitIncludes)))) return false;
                return true;
            };
            // B5: 本回合臨時賦予的全區域「視為事件卡」規則（如 CSM-1-037 約會）
            for (const rule of (this.tempTreatAsTypeRules || [])) {
                if (Array.isArray(rule.treatAsTypes) && rule.treatAsTypes.includes('EVENT') && matchRule(rule.filter)) {
                    return true;
                }
            }
            // B5: 場上角色常駐光環 grantTreatAsTypesToCards（如 CSM-1-022 / CSM-1-024 真紀真）
            const fieldCards = this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot');
            for (const c of fieldCards) {
                if (this.isCardSilenced(c)) continue;
                const sc = this.getCardScript(c);
                if (sc && typeof sc.grantsTreatAsEvent === 'function' && sc.grantsTreatAsEvent(this, c, def)) return true;
                if (window.UAV3Bridge) {
                    const v3v = window.UAV3Bridge.evalContinuousView(this, c);
                    const gList = Array.isArray(v3v?.grantTreatAsTypesToCards) ? v3v.grantTreatAsTypesToCards : [];
                    for (const g of gList) {
                        if (Array.isArray(g.treatAsTypes) && g.treatAsTypes.includes('EVENT') && matchRule(g.filter)) return true;
                    }
                }
            }
            return false;
        }

        countEventsInMyOutside() {
            let cnt = 0;
            document.querySelectorAll('#my-outside-area .card').forEach(c => {
                const d = this.getCardDef(c);
                if (this.isCardTreatedAsEvent(d)) {
                    cnt++;
                }
            });
            // C5: 場上「場外事件數量視為多 N 張」不重複光環（如 EX16BT/MMM-2-007 巴マミ +1）
            let bonus = 0;
            this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').forEach(ally => {
                if (this.isCardSilenced(ally)) return;
                const aScr = this.getCardScript(ally);
                if (aScr && typeof aScr.getOutsideEventCountBonus === 'function') {
                    bonus = Math.max(bonus, aScr.getOutsideEventCountBonus(this, ally) || 0);
                }
            });
            return cnt + bonus;
        }

        hasOppLoweredBpChar() {
            return Array.from(document.querySelectorAll('#opp-front-line .slot, #opp-energy-line .slot')).some(slot => {
                const top = this.getTopCardInSlot(slot);
                if (!top) return false;
                const tracker = slot.querySelector('.bp-tracker');
                if (tracker && (parseInt(tracker.dataset.bp, 10) || 0) < 0) return true;
                const def = this.getCardDef(top);
                return !!(def && typeof def.bp === 'number' && this.getEffectiveCardBp(top) < def.bp);
            });
        }

        getEffectiveApCost(cardDef, opts = {}) {
            let cost = cardDef?.apCost !== undefined ? cardDef.apCost : 1;
            if (!cardDef) return cost;
            const script = this.getCardScriptById(cardDef.id);
            if (script && typeof script.getApDiscount === 'function') {
                cost = Math.max(0, cost - (script.getApDiscount(this, cardDef, opts) || 0));
            } else if (window.UAV3Bridge) {
                cost = Math.max(0, cost - window.UAV3Bridge.getHandApDiscount(this, cardDef));
            }
            if (!this.pendingApDiscounts || this.pendingApDiscounts.length === 0) return cost;
            for (const disc of this.pendingApDiscounts) {
                if (disc.matchFn && disc.matchFn(cardDef, opts)) {
                    cost = Math.max(0, cost - (disc.amount || 1));
                    break;
                }
            }
            return cost;
        }

        payApForCard(cardDef, opts = {}) {
            if (this.isSoloTestMode && this.soloTestBypass) return true;
            let cost = cardDef?.apCost !== undefined ? cardDef.apCost : 1;
            if (cardDef) {
                const script = this.getCardScriptById(cardDef.id);
                if (script && typeof script.getApDiscount === 'function') {
                    const sd = script.getApDiscount(this, cardDef, opts) || 0;
                    if (sd > 0) {
                        cost = Math.max(0, cost - sd);
                        if (opts.isRaid && cost === 0 && cardDef.name) {
                            this.usedFreeRaidNamesThisTurn = this.usedFreeRaidNamesThisTurn || new Set();
                            this.usedFreeRaidNamesThisTurn.add(cardDef.name);
                        }
                        showSysMsg(`已套用卡片常駐 AP 減免（-${sd}），實際支付 ${cost} AP！`);
                    }
                } else if (window.UAV3Bridge) {
                    const v3d = window.UAV3Bridge.getHandApDiscount(this, cardDef);
                    if (v3d > 0) {
                        cost = Math.max(0, cost - v3d);
                        showSysMsg(`已套用 v3 常駐 AP 減免（-${v3d}），實際支付 ${cost} AP！`);
                    }
                }
            }
            if (cardDef && this.pendingApDiscounts && this.pendingApDiscounts.length > 0) {
                const idx = this.pendingApDiscounts.findIndex(d => d.matchFn && d.matchFn(cardDef, opts));
                if (idx !== -1) {
                    const disc = this.pendingApDiscounts.splice(idx, 1)[0];
                    cost = Math.max(0, cost - (disc.amount || 1));
                    showSysMsg(`已套用 AP 減免效果（${disc.desc}），實際支付 ${cost} AP！`);
                }
            }
            return cost === 0 ? true : this.payAp(cost);
        }

        getCardScriptById(cardId) {
            if (!cardId || !window.UACardScripts) return null;
            return window.UACardScripts[this.getBaseCardId(cardId)] || window.UACardScripts[cardId] || null;
        }

        getCardScript(cardEl) {
            if (!cardEl || !cardEl.dataset?.cardId) return null;
            return this.getCardScriptById(cardEl.dataset.cardId);
        }

        resetMatchState() {
            this.clearCombatLock();
            this.turnNumber = 1;
            this.isFirstPlayer = null;
            this.isMyTurn = false;
            this.hasTakenFirstTurn = false;
            this.currentPhase = '起始';
            this.usedExtraDraw = false;
            this.bouncedCharThisTurn = false;
            this.playedFromDeckThisTurn = false;
            this.usedEventThisTurn = false;
            this.usedEventCountThisTurn = 0;
            this.pendingApDiscounts = [];
            this.pendingEnergyDiscounts = [];
            this.enteredCharNamesThisTurn = new Set();
            this.usedNamedAbilityThisTurn.clear();
            this.waitingForOppTrigger = false;
            if (this.oppTriggerTimeoutId) { clearTimeout(this.oppTriggerTimeoutId); this.oppTriggerTimeoutId = null; }
            this.isResolvingLifeTrigger = false;
            this.isResolvingRetire = false;
            this._queuedOppEvents = [];
            this._queuedOpponentAttacks = [];
            this.oppSyncedKeywords = {};
            this.oppSyncedEffectiveBp = {};
            this.oppSyncedProtections = {};
            this.triggerActivatedThisTurn = false;
            this.triggeredThisTurn = false;
            this.oppTriggeredThisTurn = false;
            this.oppFrontRetiredThisTurn = false;
            this.sakamotoHouseRuleActive = false;
            this.retiredCharNamesThisTurn = [];
            this.tempTreatAsTypeRules = [];
            this.targetTaxes = [];
            this.usedNamedBranches = new Set();
            this.v3DelayedTriggers = [];
            this.oppNextTurnMoveRule = null;
            this.myPendingMoveRule = null;
            this.myCurrentTurnMoveRule = null;
            this.currentBlockedTriggers = [];
            this.specialWinner = null;
            this.winReason = '';
            this.currentAttackInfo = null;
            this.drawCountThisTurn = 0;
            this.discardedHandThisTurn = false;
            this.oppDiscardedHandThisTurn = false;
            this.enteredFromOutsideThisTurn = false;
            this.enteredFromRemoveThisTurn = false;
            this.enteredGetTriggerCharThisTurn = false;
            this.enteredCharsWithTraitsThisTurn = [];
            this.usedEventTraitsThisTurn = new Set();
            this.tookLifeToHandThisTurn = false;
            this.revealedMinEnergy5ThisTurn = false;
            this.dealtPlayerDamageThisTurn = false;
            this.nextBpRangeBonus = 0;
            this.replaceOppDrawWithSelf = false;
            this.usedFreeRaidNamesThisTurn = new Set();
            this.pendingMainApFree = [];
            this.retiredFieldThisTurn = false;
            this.usedEventNamesThisTurn = new Set();
            this.attackedCharNamesThisTurn = new Set();
            this.recoveredFromOutsideToHandThisTurn = false;
            this.cannotPlayHandThisTurn = false;
            this.milledFromDeckThisTurn = false;
            this.retiredByEffectOrZeroBpThisTurn = false;
            this.enteredByEffectThisTurn = false;
            this.myAttackCountThisTurn = 0;
            this.cannotTrashOwnLifeThisTurn = false;
            this.oppRetiredBaseBp4000ThisTurn = false;
            this.cardRuntime.clear();
            this.deckDominantColor = null;
            this.resolvedDefCache.clear();
            this.lastExecutedContext = null;
            this._pendingDropCancel = null;
            const modal = document.getElementById('ua-prompt-modal');
            if (modal) modal.style.display = 'none';
            const btnFirst = document.getElementById('btn-claim-first');
            if (btnFirst) btnFirst.style.display = 'block';
            this.updateEnergyHUD();
        }

        recordLog(msg) {
            if (!msg) return;
            const time = new Date().toLocaleTimeString('zh-TW', { hour12: false });
            this.recentLogs.push(`[${time}] ${msg}`);
            if (this.recentLogs.length > 20) this.recentLogs.shift();
        }

copyBugReportToClipboard(overrideCardEl = null) {
            const targetCardEl = overrideCardEl || window.activeCard || this.lastExecutedContext?.cardEl || null;
            const def = targetCardEl ? this.getCardDef(targetCardEl) : (this.lastExecutedContext?.def || null);
            const rawText = def?.effectText || this.lastExecutedContext?.rawText || '';
            const rawActions = this.lastExecutedContext?.actions || (rawText ? this.compileSequentialClauses(rawText) : []);

            // 安全轉換 actions，避免帶有 getter 異常的測試物件在 JSON.stringify 時拋錯
            const safeActions = (rawActions || []).map(a => {
                try {
                    return JSON.parse(JSON.stringify(a));
                } catch (e) {
                    return { type: a?.type || 'CORRUPTED_ACTION', error: String(e?.message || e) };
                }
            });

            const fullSnap = this.exportEngineStateSnapshot();
            const compactRt = {};
            if (fullSnap && fullSnap.runtimeObj) {
                for (const [k, v] of Object.entries(fullSnap.runtimeObj)) {
                    if (v.enteredThisTurn || v.isRaided || v.usedOncePerTurn || v.attackCountThisTurn > 0 || v.blockCountThisTurn > 0 || v.retireAtEndOfMain || v.frozenNextTurn || (v.tempKeywords && Object.keys(v.tempKeywords).length > 0)) {
                        compactRt[k] = v;
                    }
                }
            }

            const report = {
                cardId: def?.id || targetCardEl?.dataset?.cardId || 'UNKNOWN',
                cardName: def?.name || '',
                phase: this.currentPhase,
                effectText: rawText,
                actions: safeActions,
                lastError: this.lastExecutedContext?.lastError || null,
                engineState: {
                    turn: fullSnap.turnNumber,
                    isFirst: fullSnap.isFirstPlayer,
                    isMyTurn: fullSnap.isMyTurn,
                    phase: fullSnap.currentPhase,
                    extraDraw: fullSnap.usedExtraDraw,
                    activeRt: compactRt
                },
                recentLogs: (this.recentLogs || []).slice(-20)
            };

            const jsonStr = JSON.stringify(report, null, 2);
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(jsonStr).then(() => {
                    showSysMsg('📋 已複製效果錯誤回報 JSON！（可直接貼給工程師）');
                }).catch(() => {
                    prompt('請手動複製以下錯誤回報 JSON：', jsonStr);
                });
            } else {
                prompt('請手動複製以下錯誤回報 JSON：', jsonStr);
            }
            console.log('🐞 [Bug Report JSON]', report);
            return report;
        }
        getBaseCardId(id) {
            return window.UAUtils ? window.UAUtils.getBaseCardId(id) : (id ? id.replace(/([\/_](p\d+|s|sp\d*)|★)+$/i, '') : '');
        }

        getZhEntry(defOrId) {
            return window.UAUtils ? window.UAUtils.getZhEntry(defOrId) : null;
        }

        getDisplayName(def) {
            return window.UAUtils ? window.UAUtils.getDisplayName(def) : (def?.name || def?.id || '');
        }

        getDisplayEffectText(def) {
            return window.UAUtils ? window.UAUtils.getDisplayEffectText(def) : (def?.effectText || '');
        }

        getDisplayTriggerText(def) {
            return window.UAUtils ? window.UAUtils.getDisplayTriggerText(def) : (def?.triggerText || '');
        }

// 極速索引初始化：只建 Map 參照，不修改原物件、不做深拷貝
        initCatalog() {
            this.resolvedDefCache.clear();
            if (window.UAUtils) {
                window.UAUtils.ensureCatalogIndex();
                this.catalogMap = window.UAUtils.catalogById;
                this.baseIdMap = window.UAUtils.catalogByBaseId;
                return;
            }
            if (typeof masterCardCatalog === 'undefined') return;
            this.catalogMap.clear();
            this.baseIdMap.clear();
            for (let i = 0; i < masterCardCatalog.length; i++) {
                const c = masterCardCatalog[i];
                this.catalogMap.set(c.id, c);
                if (c.color && c.color !== 'NONE' && (c.bp !== null || c.effectText)) {
                    const baseId = this.getBaseCardId(c.id);
                    if (!this.baseIdMap.has(baseId)) this.baseIdMap.set(baseId, c);
                }
            }
        }
        detectMyDeckDominantColor() {
            if (this.deckDominantColor) return this.deckDominantColor;
            const counts = { RED: 0, BLUE: 0, GREEN: 0, YELLOW: 0, PURPLE: 0 };
            document.querySelectorAll('#my-deck-area .card, #my-hand-area .card, #my-life-area .card').forEach(el => {
                const rawId = el.dataset.cardId;
                const d = this.catalogMap.get(rawId) || this.baseIdMap.get(this.getBaseCardId(rawId));
                if (d && d.color && counts[d.color] !== undefined) counts[d.color]++;
            });
            let bestColor = 'BLUE', max = 0;
            for (const [col, cnt] of Object.entries(counts)) {
                if (cnt > max) { max = cnt; bestColor = col; }
            }
            if (max > 0) this.deckDominantColor = bestColor;
            return bestColor;
        }

        // 取得卡片定義：回傳獨立複本並惰性解析效果，絕不覆寫 masterCardCatalog 原物件
        getCardDef(cardEl) {
            if (!cardEl) return null;
            if (this.catalogMap.size === 0) this.initCatalog();
            const rawId = cardEl.dataset?.cardId;
            if (!rawId) return null;

            const isOpponentCard = !!(cardEl.parentElement && cardEl.parentElement.id.startsWith('opp-'));
            const cacheKey = `${isOpponentCard ? 'opp' : 'my'}_${rawId}`;
            if (this.resolvedDefCache.has(cacheKey)) {
                return this.resolvedDefCache.get(cacheKey);
            }

            const rawCard = this.catalogMap.get(rawId);
            const baseCard = this.baseIdMap.get(this.getBaseCardId(rawId));
            const source = (rawCard && rawCard.color && rawCard.color !== 'NONE') ? rawCard : (baseCard || rawCard);
            if (!source) return null;

            // 建立淺拷貝複本，與 masterCardCatalog 徹底脫鉤
            const def = {
                ...source,
                id: rawId,
                imageUrl: rawCard ? rawCard.imageUrl : source.imageUrl,
                requiredEnergy: source.requiredEnergy ? { ...source.requiredEnergy } : { color: 'NONE', count: 0 },
                generatedEnergy: source.generatedEnergy ? { ...source.generatedEnergy } : { color: 'NONE', count: 0 },
                traits: source.traits ? [...source.traits] : [],
                keywords: source.keywords ? [...source.keywords] : []
            };

            const isAp = def.type === 'AP' || rawId.includes('-AP');
            if (!isAp) {
                // 自動修復 0 費角色
                if (def.type === 'CHARACTER' && def.requiredEnergy.count === 1 && def.apCost === 1) {
                    const isZeroCostPattern =
                        (def.bp === 1500 && (!def.effectText || def.effectText === '-' || def.effectText.includes('手札を1枚場外に置く') || def.effectText.includes('手札に戻す'))) ||
                        (def.bp === 1000 && (!def.effectText || def.effectText === '-' || def.effectText.includes('退場させる'))) ||
                        (def.bp === 2000 && (!def.effectText || def.effectText === '-') && (!def.triggerText || def.triggerText === ''));
                    if (isZeroCostPattern && def.generatedEnergy.count <= 1) {
                        def.requiredEnergy.count = 0;
                    }
                }

                // 若為自訂無色卡，僅針對我方卡片套用我方牌組主色，且不寫回全域 catalog
                if ((!def.color || def.color === 'NONE') && !isOpponentCard) {
                    const domColor = this.detectMyDeckDominantColor();
                    def.color = domColor;
                    if (def.requiredEnergy.color === 'NONE') def.requiredEnergy.color = domColor;
                    if (def.generatedEnergy.color === 'NONE' || def.generatedEnergy.count === 0) {
                        def.generatedEnergy = { color: domColor, count: 1 };
                    }
                } else if ((def.type === 'CHARACTER' || def.type === 'FIELD') && def.generatedEnergy.count === 0) {
                    def.generatedEnergy = { color: def.color, count: 1 };
                }

                def.parsedAbilities = this.parseCardEffectTextToAbilities(def.effectText);
            }

            this.resolvedDefCache.set(cacheKey, def);
            return def;
        }

        getRuntime(cardEl) {
            if (!cardEl) return null;
            const netId = cardEl.dataset.networkId;
            if (!this.cardRuntime.has(netId)) {
                this.cardRuntime.set(netId, {
                    enteredThisTurn: false,
                    enteredByEffect: false,
                    enteredByCharEffect: false,
                    enteredFromRemove: false,
                    movedThisTurn: false,
                    moveCountThisTurn: 0,
                    movedOutsideMovePhaseThisTurn: false,
                    isRaided: false,
                    usedOncePerTurn: false,
                    attackCountThisTurn: 0,
                    blockCountThisTurn: 0,
                    manualEnergyCount: null,
                    tempEnergyBoost: [],
                    tempKeywords: {},
                    persistentBp: 0,
                    persistentKeywords: {},
                    lastRaidBases: [],
                    hadFacedownUnder: false,
                    restedByOwnEffectThisTurn: false,
                    retireAtEndOfMain: false,
                    frozenNextTurn: false,
                    silenced: false,
                    cannotBeRaidedThisTurn: false
                });
            }
            return this.cardRuntime.get(netId);
        }
// 1. 匯出規則引擎狀態供 Ctrl+Z 快照存檔
        exportEngineStateSnapshot() {
            const runtimeObj = {};
            this.cardRuntime.forEach((val, key) => {
                runtimeObj[key] = JSON.parse(JSON.stringify(val));
            });
            return {
                turnNumber: this.turnNumber,
                isFirstPlayer: this.isFirstPlayer,
                isMyTurn: this.isMyTurn,
                hasTakenFirstTurn: this.hasTakenFirstTurn,
                currentPhase: this.currentPhase,
                usedExtraDraw: this.usedExtraDraw,
                runtimeObj
            };
        }

        // 2. 從 Ctrl+Z 快照還原規則引擎狀態
        importEngineStateSnapshot(snap) {
            if (!snap) return;
            this.turnNumber = snap.turnNumber;
            this.isFirstPlayer = snap.isFirstPlayer;
            this.isMyTurn = snap.isMyTurn;
            this.hasTakenFirstTurn = snap.hasTakenFirstTurn;
            this.currentPhase = snap.currentPhase;
            this.usedExtraDraw = snap.usedExtraDraw;
            this.cardRuntime.clear();
            if (snap.runtimeObj) {
                for (const [k, v] of Object.entries(snap.runtimeObj)) {
                    this.cardRuntime.set(k, JSON.parse(JSON.stringify(v)));
                }
            }
            this.updateEnergyHUD();
        }

        // 3. 全卡池 Regex 覆蓋率自動化測試套件 (隨時可在 Console 呼叫 window.uaEngine.runParserTestSuite())
        runParserTestSuite(seriesFilter = null) {
            if (typeof masterCardCatalog === 'undefined') return;
            const seenBase = new Set();
            let totalWithEffect = 0, fullAuto = 0, fallbackCount = 0;
            const patternCounts = new Map();

            masterCardCatalog.forEach(c => {
                if (c.type === 'AP' || c.id.includes('-AP')) return;
                if (seriesFilter && !c.series.includes(seriesFilter) && !c.id.includes(seriesFilter)) return;

                const baseId = this.getBaseCardId(c.id);
                if (seenBase.has(baseId)) return;
                seenBase.add(baseId);

                if (!c.effectText || c.effectText === '-') return;
                totalWithEffect++;

                const abs = this.parseCardEffectTextToAbilities(c.effectText);
                let hasFb = false;
                abs.forEach(ab => {
                    const acts = this.compileSequentialClauses(ab.rawText);
                    acts.forEach(a => {
                        if (a.type === 'INTERACTIVE_FALLBACK') {
                            hasFb = true;
                            const tpl = a.rawSentence
                                .replace(/〈[^〉]+〉/g, '〈卡名〉')
                                .replace(/［特徴：[^］]+］/g, '［特徴：X］')
                                .replace(/\d+/g, 'N');
                            if (!patternCounts.has(tpl)) {
                                patternCounts.set(tpl, { count: 0, example: `${c.id} (${c.name}): ${a.rawSentence}` });
                            }
                            patternCounts.get(tpl).count++;
                        }
                    });
                });
                if (hasFb) fallbackCount++; else fullAuto++;
            });

            const topUnparsed = Array.from(patternCounts.entries())
                .sort((a, b) => b[1].count - a[1].count)
                .slice(0, 25)
                .map(([tpl, info], i) => ({
                    排名: i + 1,
                    出現張數: info.count,
                    句型模板: tpl,
                    範例卡片: info.example
                }));

            const rate = totalWithEffect > 0 ? ((fullAuto / totalWithEffect) * 100).toFixed(1) : 0;
            console.log(`%c📊 【Regex 解析覆蓋率報告】(${seriesFilter || '全系列'})`, 'color:#00ffcc; font-size:15px; font-weight:bold;');
            console.log(`唯一基底效果卡數：${totalWithEffect} 張 | 🟢 100% 自動解析：${fullAuto} 張 (${rate}%) | 🟡 觸發半自動輔助：${fallbackCount} 張`);
            console.table(topUnparsed);
            window._lastTestReport = topUnparsed;
            return topUnparsed;
        }
        // ==================== v2.0 深度效果文解讀器 (Multi-Timing + Optional Cost + Sequential Clauses) ====================

        parseCardEffectTextToAbilities(effectText) {
            if (!effectText || effectText === '-') return [];
            const abilities = [];
            const rawLines = effectText.split('\n').map(l => l.trim()).filter(Boolean);
            const lines = [];
            for (let i = 0; i < rawLines.length; i++) {
                const l = rawLines[i];
                if (l.startsWith('・') && lines.length > 0 && /以下から『?1つ』?(?:まで)?(選ぶ|得る)/.test(lines[lines.length - 1])) {
                    lines[lines.length - 1] += '\n' + l;
                } else {
                    lines.push(l);
                }
            }

            lines.forEach(line => {
                // 跳過純突襲條件行、純登場狀態行與已由引擎常駐規則處理的被動敘述
                if (line.startsWith('[レイド]') && line.includes('移動できる')) return;
                if (line.includes('このフィールドはアクティブで場に登場させる')) return;
                if (line.includes('手札にあるこのカードの必要エナジーを') && line.includes('減らす') && !/\[(登場時|アタック時|ブロック時|退場時|起動メイン)\]/.test(line)) return;
                if (line.includes('このカードは全ての場所でイベントカードとしても扱う')) return;
                if (/^このカードは〈[^〉]+〉としても(?:〈[^〉]+〉としても)?扱う。?$/.test(line)) return;
                if (/^このキャラはフロントLに〔登場・移動〕できない。?$/.test(line)) return;
                if (/^このキャラはBP\d+以上のキャラにブロックされない。?$/.test(line)) return;
                if (/^このキャラはフロントLにある場合もエナジーを発生させる。?$/.test(line)) return;
                if (/^このキャラはBPをマイナスする効果を受けない。?$/.test(line)) return;
                if (/^このキャラはレイド以外で登場できない。?$/.test(line)) return;
                if (/^このキャラは相手の効果で場を離れない。?$/.test(line)) return;
                if (/^このカードの色と必要エナジーは、全ての色として扱う。?$/.test(line)) return;

                // 移除括號補充說明 (保留中括號內的括號如 [インパクト（1）])
                const cleanLine = line
                    .replace(/］（[^）]*）/g, '］')
                    .replace(/\]（[^）]*）/g, ']')
                    .replace(/(?<!\[[^\]]*)（[^）]*）/g, '')
                    .trim();

                // 若整行只有靜態關鍵字 (如 [ステップ] [インパクト（1）] [狙い撃ち]) 則跳過
                if (/^(\[[^\]]+\]\s*)+$/.test(cleanLine)) return;

                // 1. 提取多重觸發時機 (解決 [自分のターン中][登場時] 或 [登場時][アタック時] 漏觸發的問題！)
                const timings = [];
                if (cleanLine.includes('[登場時]')) timings.push('ON_PLAY');
                if (cleanLine.includes('[アタック時]')) timings.push('ON_ATTACK');
                if (cleanLine.includes('[ブロック時]')) timings.push('ON_BLOCK');
                if (cleanLine.includes('[退場時]')) timings.push('ON_RETIRE');
                if (cleanLine.includes('[起動メイン]')) timings.push('ACTIVATE_MAIN');
                if (timings.length === 0) timings.push('CONTINUOUS');

                // 2. 提取狀態限制條件
                const requireRaided = cleanLine.startsWith('[レイド]');
                const oncePerTurn = cleanLine.includes('[ターン1]');
                const duringMyTurnOnly = cleanLine.includes('[自分のターン中]');
                const duringOppTurnOnly = cleanLine.includes('[相手のターン中]');
                const requireFrontLine = cleanLine.includes('[フロントLにある場合]');
                const requireEnergyLine = cleanLine.includes('[エナジーLにある場合]');

                // 3. 提取啟動/發動標籤型代價 (如 [レストにする], [AP1], [手札を1枚場外に置く])
                const costs = [];
                if (cleanLine.includes('[レストにする]')) costs.push({ type: 'REST_SELF' });
                const apTagMatch = cleanLine.match(/\[AP(\d+)\]/);
                if (apTagMatch) costs.push({ type: 'PAY_AP', amount: parseInt(apTagMatch[1], 10) });
                const handCostTag = cleanLine.match(/\[手札を(\d+)枚場外に置く\]/);
                if (handCostTag) costs.push({ type: 'DISCARD_HAND', amount: parseInt(handCostTag[1], 10) });
                if (cleanLine.includes('[このキャラを退場させる]') || cleanLine.includes('[このカードを退場させる]')) {
                    costs.push({ type: 'RETIRE_SELF' });
                }

                abilities.push({
                    timings,
                    requireRaided,
                    oncePerTurn,
                    duringMyTurnOnly,
                    duringOppTurnOnly,
                    requireFrontLine,
                    requireEnergyLine,
                    costs,
                    rawText: line
                });
            });

            return abilities;
        }

        /**
         * 將單條效果文拆解為嚴格有序的執行步驟 (支援選發代價、牌頂操作、位置移動、特召登場等 18 種動作)
         */
/**
         * 依「。」切句，但忽略「」與『』內部的「。」（支援巢狀與多個引號）
         */
        splitSentencesOutsideQuotes(text) {
            const result = [];
            if (!text) return result;
            let current = '';
            let depth = 0;
            for (let i = 0; i < text.length; i++) {
                const ch = text[i];
                if (ch === '「' || ch === '『') {
                    depth++;
                    current += ch;
                } else if (ch === '」' || ch === '』') {
                    depth = Math.max(0, depth - 1);
                    current += ch;
                } else if (ch === '。' && depth === 0) {
                    const trimmed = current.trim();
                    if (trimmed) result.push(trimmed);
                    current = '';
                } else {
                    current += ch;
                }
            }
            const tail = current.trim();
            if (tail) result.push(tail);
            return result;
        }

        /**
         * 依「、」切子句，但忽略「」與『』內部的「、」（避免「メインフェイズ終了時、このキャラを退場させる。」被切斷誤判）
         */
        splitClausesOutsideQuotes(text) {
            const result = [];
            if (!text) return result;
            let current = '';
            let depth = 0;
            for (let i = 0; i < text.length; i++) {
                const ch = text[i];
                if (ch === '「' || ch === '『') {
                    depth++;
                    current += ch;
                } else if (ch === '」' || ch === '』') {
                    depth = Math.max(0, depth - 1);
                    current += ch;
                } else if (ch === '、' && depth === 0) {
                    const trimmed = current.trim();
                    if (trimmed) result.push(trimmed);
                    current = '';
                } else {
                    current += ch;
                }
            }
            const tail = current.trim();
            if (tail) result.push(tail);
            return result;
        }

        /**
         * 將單條效果文拆解為嚴格有序的執行步驟 (支援選發代價、牌頂操作、位置移動、特召登場等 18 種動作)
         */
/**
         * 將單條效果文拆解為嚴格有序的執行步驟 (支援選發代價、牌頂操作、位置移動、特召登場等 18 種動作)
         */
/**
         * 將單條效果文拆解為嚴格有序的執行步驟 (支援選發代價、牌頂操作、位置移動、特召登場等 18 種動作)
         */
        extractTargetFilters(clause) {
            const filters = {
                filterNames: [],
                filterTraits: [],
                filterColor: null,
                minBp: null,
                requireState: null
            };
            if (!clause) return filters;

            // 指定卡名：〈...〉 或 カード名に「...」を含む
            for (const m of clause.matchAll(/〈([^〉]+)〉/g)) {
                if (m[1]) filters.filterNames.push(m[1].trim());
            }
            for (const m of clause.matchAll(/カード名に「([^」]+)」を含む/g)) {
                if (m[1]) filters.filterNames.push(m[1].trim());
            }

            // 指定特徵：［特徴：...］ 或 特徴に「...」を持つ
            for (const m of clause.matchAll(/［特徴：([^］]+)］/g)) {
                if (m[1]) filters.filterTraits.push(m[1].trim());
            }
            for (const m of clause.matchAll(/特徴に「([^」]+)」を持つ/g)) {
                if (m[1]) filters.filterTraits.push(m[1].trim());
            }

            // 指定顏色：赤の / 青の / 緑の / 黄の / 紫の
            const colM = clause.match(/([赤青緑黄紫])の/);
            if (colM && JP_COLOR_MAP[colM[1]]) {
                filters.filterColor = JP_COLOR_MAP[colM[1]];
            }

            // BP 下限：BP(\d+)以上
            const minBpM = clause.match(/BP(\d+)以上/);
            if (minBpM) filters.minBp = parseInt(minBpM[1], 10);

            // 狀態：アクティブの / レストの
            if (clause.includes('アクティブの')) filters.requireState = 'ACTIVE';
            else if (clause.includes('レストの')) filters.requireState = 'REST';

            return filters;
        }

        matchesTargetFilters(cardEl, filters) {
            if (!cardEl || !filters) return true;
            const d = this.getCardDef(cardEl);
            if (!d) return false;

            if (filters.filterNames && filters.filterNames.length > 0) {
                const cname = (d.name || '').replace(/\s+/g, '');
                const ok = filters.filterNames.some(n => {
                    const target = n.replace(/\s+/g, '');
                    return cname.includes(target) || (d.name || '').includes(n);
                });
                if (!ok) return false;
            }

            if (filters.filterTraits && filters.filterTraits.length > 0) {
                const traits = Array.isArray(d.traits) ? d.traits : [];
                const ok = filters.filterTraits.some(t => traits.some(ct => ct.includes(t)));
                if (!ok) return false;
            }

            if (filters.filterColor && d.color && d.color !== 'NONE' && d.color !== filters.filterColor) {
                return false;
            }

            if (filters.minBp !== null && filters.minBp !== undefined) {
                const bp = cardEl.parentElement && cardEl.parentElement.classList.contains('slot')
                    ? this.getEffectiveCardBp(cardEl)
                    : (d.bp || 0);
                if (bp < filters.minBp) return false;
            }

            if (filters.requireState === 'ACTIVE' && cardEl.classList.contains('rest')) return false;
            if (filters.requireState === 'REST' && !cardEl.classList.contains('rest')) return false;

            return true;
        }

        promptOrderCardsToDeck(cards, dest = 'BOTTOM', onDone = null) {
            const deckArea = document.getElementById('my-deck-area');
            const list = (cards || []).filter(Boolean);
            const placeOrdered = (ordered) => {
                if (dest === 'TOP') {
                    // ordered[0] 為最頂端 -> 最後 appendChild
                    [...ordered].reverse().forEach(c => {
                        deckArea.appendChild(c);
                        c.classList.add('is-flipped');
                        c.classList.remove('rest', 'in-life');
                        c.style.position = 'absolute';
                    });
                } else {
                    // ordered[0] 為最上面（較靠近牌組中央），最後一張為最底端 -> 先放 ordered[0] 再依序 insertBefore firstChild
                    ordered.forEach(c => {
                        deckArea.insertBefore(c, deckArea.firstChild);
                        c.classList.add('is-flipped');
                        c.classList.remove('rest', 'in-life');
                        c.style.position = 'absolute';
                    });
                }
                recalcStacking(deckArea);
                updateSlotCounts();
                broadcastMyState();
                if (onDone) onDone();
            };

            if (list.length <= 1) {
                placeOrdered(list);
                return;
            }

            const isTop = dest === 'TOP';
            this.promptModal({
                title: `選擇放回牌組【${isTop ? '頂端' : '底部'}】的順序 (${list.length} 張)`,
                desc: isTop
                    ? `請依序點選卡片決定順序（1 = 最頂端，${list.length} = 最下面）：`
                    : `請依序點選卡片決定順序（1 = 較上方，${list.length} = 最底端）：`,
                cards: list,
                selectCount: list.length,
                upTo: false,
                showOrderNumbers: true,
                onConfirm: (ordered) => placeOrdered(ordered)
            });
        }

        compileSequentialClauses(rawLine) {
            const actions = [];
            if (!rawLine || rawLine === '-') return actions;

            let cleanText = rawLine
                .replace(/］（[^）]*）/g, '］')
                .replace(/\]（[^）]*）/g, ']')
                .replace(/(?<!\[[^\]]*)（[^）]*）/g, '')
                .replace(/\[(登場時|アタック時|ブロック時|退場時|起動メイン|自分のターン中|相手のターン中|フロントLにある場合|エナジーLにある場合|レイド|レストにする|ターン1|このキャラを退場させる|このカードを退場させる|手札を\d+枚場外に置く|AP\d+)\]/g, '')
                .trim();

            if (!cleanText) return actions;

            // ==================== 跨句號複合套餐優先提取 ====================

            // 套餐 0：多選一分支（「以下から1つ選ぶ / 得る」＋「・選項1」「・選項2」）
            if (cleanText.includes('\n・') && /以下から『?1つ』?(?:まで)?(選ぶ|得る)/.test(cleanText)) {
                const parts = cleanText.split(/\n(?=・)/);
                const headerPart = parts[0].trim();
                const optionLines = parts.slice(1).map(s => s.replace(/^・\s*/, '').trim()).filter(Boolean);

                // 將開頭的條件／前置動作與「以下から1つ選ぶ/得る」分離
                const cleanedHeader = headerPart
                    .replace(/このキャラはこのターン中、以下から1つを得る。?/g, '')
                    .replace(/(?:そうした場合、)?以下から『?1つ』?(?:まで)?(選ぶ|得る)。?/g, '')
                    .replace(/このターン中に〈[^〉]+〉が既に選んだ効果は選べない。?/g, '')
                    .replace(/このキャラが登場したターン中のみ発動できる。?/g, '')
                    .trim();

                const headerConditions = [];
                if (headerPart.includes('元々のBPよりBPが低いキャラがある場合')) {
                    headerConditions.push({ type: 'OPP_HAS_LOWERED_BP' });
                }
                if (cleanedHeader.length > 2) {
                    const preActs = this.compileSequentialClauses(cleanedHeader);
                    preActs.forEach(a => {
                        if (a.type !== 'INTERACTIVE_FALLBACK') actions.push(a);
                    });
                }

                const options = optionLines.map(optRaw => ({
                    label: optRaw.length > 42 ? optRaw.slice(0, 42) + '…' : optRaw,
                    rawText: optRaw,
                    actions: this.compileSequentialClauses(optRaw)
                }));

                if (options.length > 0) {
                    actions.push({
                        type: 'CHOOSE_ONE_BRANCH',
                        options,
                        conditions: headerConditions
                    });
                }
                return actions;
            }

            // 套餐 1：選發代價套餐（「～てもよい。そうした場合、...」）
            const optCostMatch = cleanText.match(/^((?:[^。]|「[^」]*」|『[^』]*』)+?てもよい)。そうした場合、([\s\S]+)$/);
            if (optCostMatch) {
                const costClause = optCostMatch[1].trim();
                const effectRemainder = optCostMatch[2].trim();
                let costObj = null;

                const discCost = costClause.match(/手札を(\d+)枚場外に置いてもよい/);
                const apCost = costClause.match(/APを(\d+)支払ってもよい/);
                const millCost = costClause.match(/山札の上から(\d+)枚(?:まで)?(?:を)?場外に置いてもよい/);

                const filteredHandDisc = costClause.match(/自分の手札(?:の|から)([^。]*?)を(\d+)枚(場外|リムーブエリア)に置いてもよい/);
                const outsideToRemove = costClause.match(/自分の場外(?:にある|の)[^。]*?を(\d+)枚(?:以上)?リムーブエリアに置いてもよい/);
                const outsideToBottom = costClause.match(/自分の場外(?:にある|の)[^。]*?を(\d+)枚(?:望む順で)?(?:自分の)?山札の下に置いてもよい/);
                const removeToOutside = costClause.match(/自分のリムーブエリア(?:にある|の)[^。]*?を(\d+)枚場外に置いてもよい/);
                const handToBottom = costClause.match(/自分の手札を(\d+)枚自分の山札の下に置いてもよい/);
                const retireFieldCond = costClause.match(/(?:自分の)?(?:場の|フロントLの|エナジーLの)([^。]*?(?:［特徴：[^］]+］|特徴に「[^」]+」を持つ|〈[^〉]+〉)[^。]*?)を(\d+)枚(?:選び、)?退場させてもよい/);
                const bounceMyField = !costClause.includes('相手') && costClause.match(/([^。]*?)を(\d+)枚(?:選び、)?手札に戻してもよい/);
                const drawCost = costClause.match(/カードを(\d+)枚引いてもよい/);
                const selfToBottom = costClause.match(/(?:アクティブの)?このキャラを自分の山札の下に置いてもよい/);
                const fieldToBottom = !costClause.includes('相手') && costClause.match(/自分の場の([^。]*?)を(\d+)枚自分の山札の下に置いてもよい/);
                const selfActiveCost = costClause.match(/(?:レストの)?このキャラをアクティブにしてもよい/);
                const selfMoveCost = costClause.match(/このキャラを(フロントL|エナジーL)に移動させてもよい/);
                const selfBpDownCost = costClause.match(/このキャラをこのターン中、BP-(\d+)してもよい/);
                const deckTopUnderSelf = costClause.match(/自分の山札の上から(\d+)枚を裏向きでこのキャラの下に置いてもよい/);

                if (discCost) costObj = { type: 'DISCARD_HAND', count: parseInt(discCost[1], 10), desc: `將 ${discCost[1]} 張手牌放置於場外` };
                else if (apCost) costObj = { type: 'PAY_AP', count: parseInt(apCost[1], 10), desc: `支付 ${apCost[1]} AP` };
                else if (millCost) costObj = { type: 'MILL_DECK', count: parseInt(millCost[1], 10), desc: `將牌組頂端 ${millCost[1]} 張放置於場外` };
                else if (filteredHandDisc) {
                    const spec = filteredHandDisc[1];
                    const enLe = spec.match(/必要エナジーが?(\d+)以下/);
                    const enGe = spec.match(/必要エナジーが?(\d+)以上/);
                    costObj = {
                        type: 'DISCARD_HAND_FILTERED',
                        count: parseInt(filteredHandDisc[2], 10),
                        toRemove: filteredHandDisc[3] === 'リムーブエリア',
                        filters: this.extractTargetFilters(spec),
                        wantEvent: spec.includes('イベントカード'),
                        wantField: spec.includes('フィールドカード'),
                        wantChar: spec.includes('キャラカード'),
                        noTrigger: spec.includes('[トリガー]を持たない'),
                        minEnergy: enGe ? parseInt(enGe[1], 10) : null,
                        maxEnergy: enLe ? parseInt(enLe[1], 10) : null,
                        desc: costClause
                    };
                } else if (outsideToRemove) {
                    costObj = {
                        type: 'OUTSIDE_TO_REMOVE',
                        count: parseInt(outsideToRemove[1], 10),
                        filters: this.extractTargetFilters(costClause),
                        desc: costClause
                    };
                } else if (outsideToBottom) {
                    costObj = {
                        type: 'OUTSIDE_TO_BOTTOM',
                        count: parseInt(outsideToBottom[1], 10),
                        filters: this.extractTargetFilters(costClause),
                        desc: costClause
                    };
                } else if (removeToOutside) {
                    costObj = {
                        type: 'REMOVE_TO_OUTSIDE',
                        count: parseInt(removeToOutside[1], 10),
                        filters: this.extractTargetFilters(costClause),
                        desc: costClause
                    };
                } else if (handToBottom) {
                    costObj = {
                        type: 'HAND_TO_BOTTOM_COST',
                        count: parseInt(handToBottom[1], 10),
                        desc: costClause
                    };
                } else if (retireFieldCond) {
                    costObj = {
                        type: 'RETIRE_FIELD_TRAIT',
                        count: parseInt(retireFieldCond[2], 10),
                        excludeSelf: costClause.includes('他の') || costClause.includes('以外の'),
                        zone: costClause.includes('フロントL') ? 'FRONT_LINE' : (costClause.includes('エナジーL') ? 'ENERGY_LINE' : 'FIELD'),
                        filters: this.extractTargetFilters(retireFieldCond[1]),
                        desc: costClause
                    };
                } else if (bounceMyField) {
                    const enLe = costClause.match(/必要エナジーが?(\d+)以下/);
                    costObj = {
                        type: 'BOUNCE_FIELD_COST',
                        count: parseInt(bounceMyField[2], 10),
                        excludeSelf: costClause.includes('他の') || costClause.includes('以外の'),
                        zone: costClause.includes('フロントL') ? 'FRONT_LINE' : (costClause.includes('エナジーL') ? 'ENERGY_LINE' : 'FIELD'),
                        maxEnergy: enLe ? parseInt(enLe[1], 10) : null,
                        filters: this.extractTargetFilters(bounceMyField[1]),
                        desc: costClause
                    };
                } else if (drawCost) {
                    costObj = {
                        type: 'DRAW_COST',
                        count: parseInt(drawCost[1], 10),
                        desc: costClause
                    };
                } else if (selfToBottom) {
                    costObj = {
                        type: 'SELF_TO_BOTTOM_COST',
                        requireActive: costClause.includes('アクティブのこのキャラ'),
                        desc: costClause
                    };
                } else if (fieldToBottom) {
                    costObj = {
                        type: 'FIELD_TO_BOTTOM_COST',
                        count: parseInt(fieldToBottom[2], 10),
                        excludeSelf: costClause.includes('他の') || costClause.includes('以外の'),
                        filters: this.extractTargetFilters(fieldToBottom[1]),
                        desc: costClause
                    };
                } else if (selfActiveCost) {
                    costObj = {
                        type: 'SELF_ACTIVE_COST',
                        requireRest: costClause.includes('レストのこのキャラ'),
                        desc: costClause
                    };
                } else if (selfMoveCost) {
                    costObj = {
                        type: 'SELF_MOVE_LINE_COST',
                        toZone: selfMoveCost[1] === 'フロントL' ? 'FRONT_LINE' : 'ENERGY_LINE',
                        desc: costClause
                    };
                } else if (selfBpDownCost) {
                    costObj = {
                        type: 'SELF_BP_DOWN_COST',
                        amount: parseInt(selfBpDownCost[1], 10),
                        desc: costClause
                    };
                } else if (deckTopUnderSelf) {
                    costObj = {
                        type: 'DECK_TOP_UNDER_SELF_COST',
                        count: parseInt(deckTopUnderSelf[1], 10),
                        desc: costClause
                    };
                } else if (
                    costClause.includes('このカードを退場させる') ||
                    costClause.includes('このキャラを退場させる') ||
                    costClause.includes('このキャラを退場させてもよい') ||
                    costClause.includes('このフィールドを退場させてもよい') ||
                    costClause.includes('他のキャラを1枚退場させてもよい') ||
                    costClause.includes('他のカードを1枚退場させてもよい') ||
                    costClause.includes('場のキャラを1枚退場させてもよい') ||
                    costClause.includes('場のフィールドを1枚退場させてもよい') ||
                    costClause.includes('レストにしてもよい') ||
                    (costClause.includes('手札を') && (costClause.includes('場外に置いてもよい') || costClause.includes('リムーブエリアに置いてもよい'))) ||
                    costClause.includes('ライフエリアにあるカードを1枚手札に加えてもよい') ||
                    costClause.includes('ライフを1枚手札に加えてもよい') ||
                    ((costClause.includes('下の裏向きのカードを') || costClause.includes('下に置かれた裏向きのカードを')) && costClause.includes('場外に置いてもよい'))
                ) {
                    costObj = { type: 'AUTO_GENERIC_COST', desc: costClause };
                } else {
                    costObj = { type: 'GENERIC_CONFIRM', desc: costClause };
                }

                actions.push({
                    type: 'OPTIONAL_COST_BRANCH',
                    cost: costObj,
                    thenActions: this.compileSequentialClauses(effectRemainder)
                });
                return actions;
            }

            // 套餐 2 & 3 整合升級：全方位「牌頂檢視 / 公開 / 檢索 / 排序」跨句複合效果擷取（排除對手與雙方同時操作，避免誤看我方牌頂）
            const isOppOrBothDeckTop = /(?:相手は自身の|相手の|自分と相手は自身の)山札の上から/.test(cleanText);
            const deckLookRegex = /(?:(自分の場に〈[^〉]+〉がある場合、|自分の場に(?:他の)?［特徴：[^］]+］(?:が\d+枚以上)?ある場合、))?(?:自分の)?山札の上から(?:『?(\d+)枚』?(?:を)?|[^。、]*?分(?:の)?カードを)(?:見る。|見て、|公開する。|公開し、?)([\s\S]*)/;
            const deckLookMatch = isOppOrBothDeckTop ? null : cleanText.match(deckLookRegex);
            if (deckLookMatch) {
                const preCondText = deckLookMatch[1] || '';
                const lookCount = deckLookMatch[2] ? parseInt(deckLookMatch[2], 10) : 4;
                const afterLook = deckLookMatch[3].trim();

                const preConditions = [];
                const charCondM = preCondText.match(/〈([^〉]+)〉/);
                if (charCondM) preConditions.push({ type: 'HAS_CHAR_ON_FIELD', name: charCondM[1] });
                const traitCondM = preCondText.match(/［特徴：([^］]+)］/);
                if (traitCondM) preConditions.push({ type: 'HAS_TRAIT_ON_FIELD', trait: traitCondM[1] });

                let consumedChars = 0;
                let deckAction = null;

                // 子型態 A：直接決定去向（上か下 / 上か場外 / 上かリムーブエリア / 望む順で山札の上 / 望む順で山札の下）
                const directChoiceM = afterLook.match(/^(?:(?:そのカード|公開したカード|それら)を)?(?:望む順で)?(?:自分の)?山札の(上か下|上か場外|上かリムーブエリア|上と下に望む枚数ずつ望む順|上|下)に置く。?/);
                // 子型態 B：先分流至牌頂，其餘送牌底或場外（その中から望む枚数/N枚まで山札の上に置き、残りを...下/場外に置く）
                const splitTopM = afterLook.match(/^(?:その中から|残りの)?(?:(望む枚数)|(\d+)枚(まで)?)を?(?:望む順で)?(?:自分の)?山札の上に置き、残りを(?:望む順で)?(?:自分の)?(?:山札の)?(下|場外|リムーブエリア)に置く。?/);
                // 子型態 C：從中挑選 N 張加入手牌或送場外，並處理「残りを...」（支援同句「に加え、残りを」與跨句「に加える。残りを」）
                const pickAndRemM = afterLook.match(/^([\s\S]*?(?:手札に加える|手札に加え|手札に加えてもよい|『手札に加える』|場外に置く|場外に置き|リムーブエリアに置く))(?:。|、)?\s*(?:(?:残りを|手札に加えない場合、そのカードを|手札に加えなかった場合、公開したカードを|そうしない場合、そのカードを)(?:望む順で)?(?:自分の)?(?:山札の)?(上か下|上か場外|上と下に望む枚数ずつ望む順|上|下|場外|リムーブエリア)に置く。?)?/);

                if (directChoiceM) {
                    consumedChars = directChoiceM[0].length;
                    const destRaw = directChoiceM[1];
                    if (destRaw === '上') {
                        deckAction = { type: 'LOOK_AND_ARRANGE_TOP', count: lookCount, keepUpTo: lookCount, remainderTo: 'TOP', conditions: preConditions };
                    } else if (destRaw === '下') {
                        deckAction = { type: 'LOOK_AND_ARRANGE_TOP', count: lookCount, keepUpTo: 0, remainderTo: 'BOTTOM', conditions: preConditions };
                    } else {
                        const remMap = {
                            '上か下': 'BOTTOM',
                            '上と下に望む枚数ずつ望む順': 'BOTTOM',
                            '上か場外': 'OUTSIDE',
                            '上かリムーブエリア': 'REMOVE'
                        };
                        deckAction = {
                            type: 'LOOK_AND_ARRANGE_TOP',
                            count: lookCount,
                            keepUpTo: lookCount,
                            remainderTo: remMap[destRaw] || 'BOTTOM',
                            conditions: preConditions
                        };
                    }
                } else if (splitTopM) {
                    consumedChars = splitTopM[0].length;
                    const isAnyCount = !!splitTopM[1];
                    const numCount = splitTopM[2] ? parseInt(splitTopM[2], 10) : lookCount;
                    const destMap = { '下': 'BOTTOM', '場外': 'OUTSIDE', 'リムーブエリア': 'REMOVE' };
                    deckAction = {
                        type: 'LOOK_AND_ARRANGE_TOP',
                        count: lookCount,
                        keepUpTo: isAnyCount ? lookCount : numCount,
                        upTo: isAnyCount ? true : !!splitTopM[3],
                        remainderTo: destMap[splitTopM[4]] || 'BOTTOM',
                        conditions: preConditions
                    };
                } else if (pickAndRemM) {
                    consumedChars = pickAndRemM[0].length;
                    const pickClause = pickAndRemM[1];
                    const remRaw = pickAndRemM[2] || '下';
                    const remMap = {
                        '下': 'BOTTOM',
                        '上': 'TOP',
                        '場外': 'OUTSIDE',
                        'リムーブエリア': 'REMOVE',
                        '上か下': 'TOP_OR_BOTTOM',
                        '上と下に望む枚数ずつ望む順': 'TOP_OR_BOTTOM',
                        '上か場外': 'OUTSIDE'
                    };
                    const isPickToOutside = pickClause.includes('場外に置') && !pickClause.includes('手札に加');
                    const countM = pickClause.match(/(\d+)枚(まで)?/);
                    const anyCount = pickClause.includes('望む枚数');
                    const pickCount = anyCount ? lookCount : (countM ? parseInt(countM[1], 10) : 1);
                    const isUpTo = anyCount || (countM ? !!countM[2] : true) || pickClause.includes('てもよい');

                    const traits = Array.from(pickClause.matchAll(/［特徴：([^］]+)］/g), m => m[1]);
                    const names = Array.from(pickClause.matchAll(/〈([^〉]+)〉/g), m => m[1]);

                    deckAction = {
                        type: 'LOOK_TOP_DECK',
                        count: lookCount,
                        pickAction: isPickToOutside ? 'OUTSIDE' : 'HAND',
                        pickUpTo: pickCount,
                        upTo: isUpTo,
                        filterTrait: traits[0] || null,
                        filterTraits: traits,
                        filterName: names[0] || null,
                        filterNames: names,
                        remainderTo: remMap[remRaw] || 'BOTTOM',
                        conditions: preConditions
                    };
                }

                if (deckAction) {
                    actions.push(deckAction);
                    const fullMatchedLen = deckLookMatch.index + (deckLookMatch[0].length - afterLook.length) + consumedChars;
                    cleanText = (cleanText.slice(0, deckLookMatch.index) + cleanText.slice(fullMatchedLen)).trim();
                }
            }

            // ==================== 逐句 (。) 與逐逗號 (、) 拆解 ====================

            const sentences = this.splitSentencesOutsideQuotes(cleanText);
            const abilityGateConditions = [];

            sentences.forEach(sentence => {
                const sentenceConditions = [...abilityGateConditions];
                let body = sentence.replace(/^・\s*/, '').trim();

                // 跳過「〈X〉のこの効果は1ターンに1回のみ発動できる/する」與純發動前提句
                if (/^〈[^〉]+〉のこの効果は1ターンに1回のみ発動/.test(body)) {
                    return;
                }
                if (body === 'このキャラがレストの場合のみ発動できる') {
                    abilityGateConditions.push({ type: 'SELF_IS_REST' });
                    return;
                }
                const useOnlyCharM = body.match(/^このカードは自分の場に〈([^〉]+)〉(?:と〈([^〉]+)〉)?がある場合のみ使用できる$/);
                if (useOnlyCharM) {
                    abilityGateConditions.push({ type: 'HAS_CHAR_ON_FIELD', name: useOnlyCharM[1] });
                    if (useOnlyCharM[2]) abilityGateConditions.push({ type: 'HAS_CHAR_ON_FIELD', name: useOnlyCharM[2] });
                    return;
                }
                // 手牌條件減費句與全色視為句（若與事件卡正文在同一段）直接略過
                if (body.includes('手札にあるこのカードの必要エナジーを') && body.includes('減らす')) {
                    return;
                }
                if (body === 'このカードの色と必要エナジーは、全ての色として扱う') {
                    return;
                }

                // 提取句子開頭條件
                let condLoop = true;
                while (condLoop) {
                    condLoop = false;
                    if (body.startsWith('手札に加えた場合、') || body.startsWith('加えた場合、')) {
                        sentenceConditions.push({ type: 'IF_ADDED_TO_HAND' });
                        body = body.replace(/^(手札に)?加えた場合、/, '').trim();
                        condLoop = true;
                    }
                    const charOrCond = body.match(/^自分の場に〈([^〉]+)〉か〈([^〉]+)〉がある場合、/);
                    if (charOrCond) {
                        sentenceConditions.push({ type: 'HAS_ANY_CHAR_ON_FIELD', names: [charOrCond[1], charOrCond[2]] });
                        body = body.slice(charOrCond[0].length).trim();
                        condLoop = true;
                    }
                    const charCond = body.match(/^自分の場に〈([^〉]+)〉(?:と〈([^〉]+)〉)?がある場合、/);
                    if (charCond) {
                        sentenceConditions.push({ type: 'HAS_CHAR_ON_FIELD', name: charCond[1] });
                        if (charCond[2]) sentenceConditions.push({ type: 'HAS_CHAR_ON_FIELD', name: charCond[2] });
                        body = body.slice(charCond[0].length).trim();
                        condLoop = true;
                    }
                    const traitCond = body.match(/^自分の場に(?:他の)?［特徴：([^］]+)］(?:が\d+枚以上)?ある場合、/);
                    if (traitCond) {
                        sentenceConditions.push({ type: 'HAS_TRAIT_ON_FIELD', trait: traitCond[1] });
                        body = body.slice(traitCond[0].length).trim();
                        condLoop = true;
                    }
                    if (body.startsWith('このキャラがアクティブの場合、')) {
                        sentenceConditions.push({ type: 'SELF_IS_ACTIVE' });
                        body = body.slice('このキャラがアクティブの場合、'.length).trim();
                        condLoop = true;
                    }
                    if (body.startsWith('その後、')) {
                        body = body.slice('その後、'.length).trim();
                        condLoop = true;
                    }
                }

                // Special 條件升級句 1：『BP5000以下』に代わる
                const bpUpgradeM = body.match(/^『BP(\d+)以下』に代わる$/);
                if (bpUpgradeM) {
                    for (let i = actions.length - 1; i >= 0; i--) {
                        if (actions[i].type === 'SELECT_TARGET') {
                            if (!actions[i].bpUpgrades) actions[i].bpUpgrades = [];
                            actions[i].bpUpgrades.push({ conditions: sentenceConditions, maxBp: parseInt(bpUpgradeM[1], 10) });
                            return;
                        }
                    }
                }

                // Special 條件升級句 2：『退場させる』に代わる（原本為レストにする）
                if (body === '『退場させる』に代わる') {
                    for (let i = actions.length - 1; i >= 0; i--) {
                        if (actions[i].type === 'SET_REST') {
                            actions[i].upgradeToRetireConditions = sentenceConditions;
                            return;
                        }
                    }
                }

                // 事件卡 AP 減免句（含場外事件張數擴張範圍）
                const evApDiscM = body.match(/次に手札から使用する必要エナジーが『?(\d+)』?以下のイベントカードの消費APを-(\d+)する/);
                if (evApDiscM) {
                    actions.push({
                        type: 'GRANT_EVENT_AP_DISCOUNT',
                        baseMaxEnergy: parseInt(evApDiscM[1], 10),
                        amount: parseInt(evApDiscM[2], 10),
                        perOutsideEvents: 0,
                        energyStep: 0,
                        conditions: sentenceConditions
                    });
                    return;
                }
                const evApScaleM = body.match(/自分の場外にあるイベントカード(\d+)枚につき、この効果で消費APを-\d+するイベントカードの必要エナジーの範囲\+(\d+)/);
                if (evApScaleM) {
                    for (let i = actions.length - 1; i >= 0; i--) {
                        if (actions[i].type === 'GRANT_EVENT_AP_DISCOUNT') {
                            actions[i].perOutsideEvents = parseInt(evApScaleM[1], 10);
                            actions[i].energyStep = parseInt(evApScaleM[2], 10);
                            return;
                        }
                    }
                }

                if (body.startsWith('メインフェイズ終了時、このキャラを退場させる')) {
                    actions.push({ type: 'DELAYED_SELF_RETIRE', timing: 'END_OF_MAIN', conditions: sentenceConditions });
                    return;
                }
                if (body.startsWith('戻せない場合、このキャラを手札に戻す')) {
                    return;
                }
                // 已被前句 LOOK_TOP_DECK / LOOK_AND_ARRANGE_TOP 涵蓋的「残りを...に置く」收尾句，直接歸併不進 Fallback
                if (/^(?:残りを|手札に加えない場合、そのカードを|手札に加えなかった場合、公開したカードを|そうしない場合、そのカードを)(?:望む順で)?(?:自分の)?(?:山札の)?(?:上か下|上か場外|上と下に望む枚数ずつ望む順|上|下|場外|リムーブエリア)に置く$/.test(body)) {
                    return;
                }
                // 單獨的「自分の山札の上からN枚を見る/公開する」句（後接條件分歧時）
                const standaloneLookM = body.match(/^(?:自分の)?山札の上から『?(\d+)枚』?(?:を)?(?:見る|見て|公開する)/);
                if (standaloneLookM && !body.includes('手札に加') && !body.includes('場外に置')) {
                    const cnt = parseInt(standaloneLookM[1], 10);
                    const toOut = body.includes('上か場外');
                    actions.push({
                        type: 'LOOK_AND_ARRANGE_TOP',
                        count: cnt,
                        keepUpTo: cnt,
                        remainderTo: toOut ? 'OUTSIDE' : 'BOTTOM',
                        conditions: sentenceConditions
                    });
                    return;
                }

                // 未支援條件攔截：若剩餘句子仍含條件標記且無已解析條件（亦非豁免句型），改走半自動結算，避免無條件執行
                const hasUnparsedCondMarker = /場合|なら|枚以上|枚以下|いる間|ある間/.test(body);
                const isExemptCondPhrase = /必要エナジーを満たしている場合|戻せない場合|に代わる|に代えて|そうした場合|それが裏向きの場合/.test(sentence);
                if (hasUnparsedCondMarker && sentenceConditions.length === 0 && !isExemptCondPhrase) {
                    actions.push({
                        type: 'INTERACTIVE_FALLBACK',
                        rawSentence: sentence,
                        conditions: []
                    });
                    return;
                }

                const sentenceAllTraitMatch = body.match(/自分の場の［特徴：([^］]+)］全て/);
                const clauses = this.splitClausesOutsideQuotes(body);
                let hasTargetSelectionInSentence = false;
                let apTargetConfig = null;
                let parsedAnyClauseInSentence = false;

                clauses.forEach(clause => {
                    // 0. 牌頂檢視/檢索子句（處理「・自分の山札の上からN枚見て...」或「その中から...手札に加える」）
                    const subLookM = !clause.includes('相手') ? clause.match(/(?:自分の)?山札の上から『?(\d+)枚』?(?:を)?(?:見て|公開し)/) : null;
                    if (subLookM) {
                        parsedAnyClauseInSentence = true;
                        const cnt = parseInt(subLookM[1], 10);
                        actions.push({
                            type: 'LOOK_TOP_DECK',
                            count: cnt,
                            pickAction: body.includes('場外に置') && !body.includes('手札に加') ? 'OUTSIDE' : 'HAND',
                            pickUpTo: 1,
                            upTo: true,
                            remainderTo: body.includes('山札の上') ? 'TOP' : (body.includes('場外') && !body.includes('手札') ? 'TOP' : 'BOTTOM'),
                            conditions: sentenceConditions
                        });
                        return;
                    }

                    // 1. 選擇目標（「～を選び」/「～を選ぶ」，排除手牌／生命／牌組與多選一）
                    if ((clause.includes('選び') || clause.includes('選ぶ'))
                        && !clause.includes('以下から')
                        && !clause.includes('効果は選べない')
                        && !clause.includes('手札')
                        && !clause.includes('ライフ')
                        && !clause.includes('山札')) {
                        parsedAnyClauseInSentence = true;
                        if (clause.includes('APカード')) {
                            const m = clause.match(/(\d+)枚(まで)?/);
                            apTargetConfig = { count: m ? parseInt(m[1], 10) : 1, upTo: clause.includes('まで') };
                        } else {
                            const isOpp = clause.includes('相手');
                            const isFrontOnly = clause.includes('フロントL');
                            const isEnergyOnly = clause.includes('エナジーL');
                            const bpLimit = clause.match(/BP(\d+)以下/);
                            const enLimit = clause.match(/必要エナジーが?(\d+)以下/);
                            const countM = clause.match(/(\d+)枚(まで)?/);
                            const excludeSelf = clause.includes('他のキャラ');
                            const extraFilters = this.extractTargetFilters(clause);
                            actions.push({
                                type: 'SELECT_TARGET',
                                owner: isOpp ? 'OPP' : 'MY',
                                zone: isFrontOnly ? 'FRONT_LINE' : (isEnergyOnly ? 'ENERGY_LINE' : 'FIELD'),
                                maxBp: bpLimit ? parseInt(bpLimit[1], 10) : null,
                                maxEnergy: enLimit ? parseInt(enLimit[1], 10) : null,
                                excludeSelf: excludeSelf,
                                ...extraFilters,
                                count: countM ? parseInt(countM[1], 10) : 1,
                                upTo: clause.includes('まで'),
                                conditions: sentenceConditions
                            });
                            hasTargetSelectionInSentence = true;
                        }
                        return;
                    }

                    // 2. 抽牌（嚴格區分「自分と相手は」「相手は」「自分は／無主詞」）
                    const bothDrawM = clause.match(/自分と相手はカードを『?(\d+)枚』?(?:まで)?引[きく]/);
                    if (bothDrawM) {
                        parsedAnyClauseInSentence = true;
                        const amt = parseInt(bothDrawM[1], 10);
                        actions.push({ type: 'DRAW', amount: amt, conditions: sentenceConditions });
                        actions.push({ type: 'OPP_DRAW', amount: amt, conditions: sentenceConditions });
                        return;
                    }
                    const oppDrawM = clause.match(/相手はカードを『?(\d+)枚』?(?:まで)?引[きく]/);
                    if (oppDrawM) {
                        parsedAnyClauseInSentence = true;
                        actions.push({ type: 'OPP_DRAW', amount: parseInt(oppDrawM[1], 10), conditions: sentenceConditions });
                        return;
                    }
                    const drawM = clause.match(/カードを『?(\d+)枚』?(?:まで)?引[きく]/);
                    if (drawM) {
                        parsedAnyClauseInSentence = true;
                        actions.push({ type: 'DRAW', amount: parseInt(drawM[1], 10), conditions: sentenceConditions });
                        return;
                    }

                    // 3. 盲堆墓（區分對手與我方）
                    const oppMillM = clause.match(/相手(?:は自身の?|の)山札の上から『?(\d+)枚』?(?:まで)?を?場外に置[きく]/);
                    if (oppMillM) {
                        parsedAnyClauseInSentence = true;
                        actions.push({ type: 'OPP_MILL_DECK', count: parseInt(oppMillM[1], 10), conditions: sentenceConditions });
                        return;
                    }
                    const millM = clause.match(/自分の山札の上から(\d+)枚(?:まで)?を?(?:自分の)?場外に置[きく]/);
                    if (millM) {
                        parsedAnyClauseInSentence = true;
                        actions.push({ type: 'MILL_DECK', count: parseInt(millM[1], 10), conditions: sentenceConditions });
                        return;
                    }

                    // 3.5 牌頂裏側置於自己下方（「自分の山札の上からX枚を裏向きでこのキャラの下に置く」）
                    const underM = clause.match(/自分の山札の上から(\d+)枚を裏向きでこの(?:キャラ|カード)の下に置[きく]/);
                    if (underM) {
                        parsedAnyClauseInSentence = true;
                        actions.push({ type: 'PUT_DECK_TOP_UNDER_SELF', count: parseInt(underM[1], 10), conditions: sentenceConditions });
                        return;
                    }

                    // 3.6 對手棄牌（「相手は(自身の)手札をX枚(選び、)場外に置く」）
                    const oppDiscM = clause.match(/相手は(?:自身の)?手札を『?(\d+)枚』?(?:まで)?(?:選び、?)?場外に置[きく]/);
                    if (oppDiscM) {
                        parsedAnyClauseInSentence = true;
                        actions.push({ type: 'OPP_DISCARD_HAND', count: parseInt(oppDiscM[1], 10), conditions: sentenceConditions });
                        return;
                    }

                    // 3.7 對手生命操作：直接傷害／生命送場外／翻為表側
                    const oppDmgM = clause.match(/相手(?:プレイヤー)?に『?(\d+)』?ダメージ/);
                    if (oppDmgM) {
                        parsedAnyClauseInSentence = true;
                        actions.push({ type: 'DAMAGE_OPP_LIFE', count: parseInt(oppDmgM[1], 10), conditions: sentenceConditions });
                        return;
                    }
                    const oppTrashLifeM = clause.match(/相手(?:は自身の?|の)ライフ(?:エリア(?:にある|の)カード)?を『?(\d+)枚』?(?:まで)?(?:選び、?)?場外に置[きく]/);
                    if (oppTrashLifeM) {
                        parsedAnyClauseInSentence = true;
                        actions.push({ type: 'OPP_TRASH_LIFE', count: parseInt(oppTrashLifeM[1], 10), conditions: sentenceConditions });
                        return;
                    }
                    if (/相手(?:は自身の?|の)ライフ/.test(sentence) && clause.includes('表向きにする')) {
                        parsedAnyClauseInSentence = true;
                        const cntM = sentence.match(/ライフを『?(\d+)枚』?/);
                        actions.push({ type: 'OPP_FLIP_LIFE', count: cntM ? parseInt(cntM[1], 10) : 1, conditions: sentenceConditions });
                        return;
                    }

                    // 4. 捨棄手牌（「自分の手札をX枚(選び、)場外に置く」）
                    const discM = clause.match(/自分の手札を『?(\d+)枚』?(?:まで)?(?:選び、?)?場外に置[きく]/);
                    if (discM) {
                        parsedAnyClauseInSentence = true;
                        actions.push({ type: 'DISCARD_HAND', count: parseInt(discM[1], 10), conditions: sentenceConditions });
                        return;
                    }

                    // 5. 從手牌或場外特召角色登場（「自分の手札/場外から...キャラカードを1枚まで自分の場に...登場させる」）
                    if (clause.includes('登場させる') || clause.includes('レイドさせる')) {
                        parsedAnyClauseInSentence = true;
                        const fromOutside = clause.includes('場外から');
                        const maxEn = clause.match(/必要エナジーが?(\d+)以下/);
                        const enterRest = clause.includes('レストで');
                        const extraFilters = this.extractTargetFilters(clause);
                        actions.push({
                            type: 'SPECIAL_SUMMON',
                            from: fromOutside ? 'OUTSIDE' : 'HAND',
                            maxEnergy: maxEn ? parseInt(maxEn[1], 10) : null,
                            enterRest: enterRest,
                            ...extraFilters,
                            conditions: sentenceConditions
                        });
                        return;
                    }

                    // 6. 轉為活動
                    if (clause.includes('アクティブにし') || clause.includes('アクティブにする')) {
                        parsedAnyClauseInSentence = true;
                        if (apTargetConfig) {
                            actions.push({
                                type: 'ACTIVATE_AP',
                                count: apTargetConfig.count,
                                upTo: apTargetConfig.upTo,
                                conditions: sentenceConditions
                            });
                            apTargetConfig = null;
                        } else {
                            actions.push({
                                type: 'SET_ACTIVE',
                                target: hasTargetSelectionInSentence ? 'SELECTED' : 'SELF',
                                conditions: sentenceConditions
                            });
                        }
                        return;
                    }

                    // 7. 轉為休息
                    if (clause.includes('レストにし') || clause.includes('レストにする')) {
                        parsedAnyClauseInSentence = true;
                        actions.push({
                            type: 'SET_REST',
                            target: hasTargetSelectionInSentence ? 'SELECTED' : 'SELF',
                            conditions: sentenceConditions
                        });
                        return;
                    }

                    // 8. 冰凍鎖定（「次の1回アクティブにならない」/「次のスタートフェイズにアクティブにならない」）
                    if (clause.includes('アクティブにならない')) {
                        parsedAnyClauseInSentence = true;
                        actions.push({
                            type: 'FREEZE_TARGET',
                            target: hasTargetSelectionInSentence ? 'SELECTED' : 'SELF',
                            conditions: sentenceConditions
                        });
                        return;
                    }

                    // 9. 移動線位（「フロントLに移動」/「エナジーLに移動」/「別のラインに移動」）
                    if (clause.includes('フロントLに移動') || clause.includes('エナジーLに移動') || clause.includes('別のラインに移動')) {
                        parsedAnyClauseInSentence = true;
                        const toFront = clause.includes('フロントL');
                        actions.push({
                            type: 'MOVE_LINE',
                            toZone: toFront ? 'FRONT_LINE' : 'ENERGY_LINE',
                            target: hasTargetSelectionInSentence ? 'SELECTED' : 'SELF',
                            conditions: sentenceConditions
                        });
                        return;
                    }

                    // 10. 產生能源加成（優先於「退場させる」，避免「発生エナジー+[X]と「メインフェイズ終了時、このキャラを退場させる。」」被誤判成立刻退場）
                    const enBoostM = clause.match(/発生エナジー\+\[([赤青緑黄紫]+)\]/);
                    if (enBoostM) {
                        parsedAnyClauseInSentence = true;
                        const cStr = enBoostM[1];
                        actions.push({
                            type: 'BOOST_GENERATED_ENERGY',
                            color: JP_COLOR_MAP[cStr[0]] || 'NONE',
                            count: cStr.length,
                            duration: sentence.includes('このターン中') ? 'TURN' : 'CONTINUOUS',
                            conditions: sentenceConditions
                        });
                        if (clause.includes('メインフェイズ終了時、このキャラを退場させる') || clause.includes('メインフェイズ終了時、このフィールドを退場させる')) {
                            actions.push({ type: 'DELAYED_SELF_RETIRE', timing: 'END_OF_MAIN', conditions: sentenceConditions });
                        }
                        return;
                    }

                    // 10.5 退場（「退場させる」）
                    if (clause.includes('退場させる')) {
                        parsedAnyClauseInSentence = true;
                        actions.push({
                            type: 'RETIRE_TARGET',
                            target: hasTargetSelectionInSentence ? 'SELECTED' : 'OPP_FRONT_SELECT',
                            conditions: sentenceConditions
                        });
                        return;
                    }

                    // 11. BP 增減（「BP+2000」「BP-3000」）
                    const bpM = clause.match(/BP([+-]\d+)/);
                    if (bpM) {
                        parsedAnyClauseInSentence = true;
                        const amount = parseInt(bpM[1], 10);
                        const isUntilNextTurn = sentence.includes('次の自分のターン開始時まで');
                        actions.push({
                            type: 'MODIFY_BP',
                            amount: amount,
                            duration: isUntilNextTurn ? 'NEXT_MY_TURN' : 'TURN',
                            target: sentenceAllTraitMatch ? 'ALL_MY_TRAIT' : (hasTargetSelectionInSentence ? 'SELECTED' : 'SELF'),
                            filterTrait: sentenceAllTraitMatch ? sentenceAllTraitMatch[1] : null,
                            conditions: sentenceConditions
                        });
                        return;
                    }

                    // 12. 賦予關鍵字
                    const kwMap = [
                        { tag: '[インパクト（1）]', alt: '[インパクト(1)]', kw: 'IMPACT', val: 1 },
                        { tag: 'インパクト（+1）', alt: 'インパクト(+1)', kw: 'IMPACT_PLUS', val: 1 },
                        { tag: '[ダメージ（2）]', alt: '[ダメージ(2)]', kw: 'DAMAGE', val: 2 },
                        { tag: '[ダメージ（+1）]', alt: '[ダメージ(+1)]', kw: 'DAMAGE_PLUS', val: 1 },
                        { tag: '[狙い撃ち]', alt: '[狙い撃ち]', kw: 'SNIPE', val: 1 },
                        { tag: '[ステップ]', alt: '[ステップ]', kw: 'STEP', val: 1 },
                        { tag: '[2回アタック]', alt: '[2回アタック]', kw: 'DOUBLE_ATTACK', val: 1 },
                        { tag: '[2回ブロック]', alt: '[2回ブロック]', kw: 'DOUBLE_BLOCK', val: 1 }
                    ];
                    for (const item of kwMap) {
                        if (clause.includes(item.tag) || clause.includes(item.alt)) {
                            parsedAnyClauseInSentence = true;
                            actions.push({
                                type: 'GRANT_KEYWORD',
                                keyword: item.kw,
                                value: item.val,
                                target: (hasTargetSelectionInSentence || body.includes('さらに')) ? 'SELECTED' : 'SELF',
                                conditions: sentenceConditions
                            });
                        }
                    }

                    const unblockM = clause.match(/BP(\d+)以下のキャラにブロックされない/);
                    if (unblockM) {
                        parsedAnyClauseInSentence = true;
                        actions.push({
                            type: 'GRANT_UNBLOCKABLE_BY_LOW_BP',
                            maxBp: parseInt(unblockM[1], 10),
                            target: hasTargetSelectionInSentence ? 'SELECTED' : 'SELF',
                            conditions: sentenceConditions
                        });
                        return;
                    }

                    const unblockHighM = clause.match(/BP(\d+)以上のキャラにブロックされない/);
                    if (unblockHighM) {
                        parsedAnyClauseInSentence = true;
                        actions.push({
                            type: 'GRANT_UNBLOCKABLE_BY_HIGH_BP',
                            minBp: parseInt(unblockHighM[1], 10),
                            target: hasTargetSelectionInSentence ? 'SELECTED' : 'SELF',
                            conditions: sentenceConditions
                        });
                        return;
                    }

                    if (/このキャラの\[登場時\]を発動する/.test(clause)) {
                        parsedAnyClauseInSentence = true;
                        actions.push({
                            type: 'RETRIGGER_ON_PLAY',
                            conditions: sentenceConditions
                        });
                        return;
                    }

                    // 14. 場外回收手牌
                    if (clause.includes('自分の場外から') && clause.includes('手札に加える')) {
                        parsedAnyClauseInSentence = true;
                        const cm = clause.match(/(\d+)枚(まで)?手札に加える/);
                        const extraFilters = this.extractTargetFilters(clause);
                        actions.push({
                            type: 'RECOVER_FROM_OUTSIDE',
                            count: cm ? parseInt(cm[1], 10) : 1,
                            upTo: cm ? !!cm[2] : true,
                            ...extraFilters,
                            conditions: sentenceConditions
                        });
                        return;
                    }

                    // 15. 彈回手牌 / 送回牌底 / 送移除區
                    if (clause.includes('手札に戻す')) {
                        parsedAnyClauseInSentence = true;
                        const reqEnM = clause.match(/必要エナジーが?(\d+)以下/);
                        actions.push({
                            type: 'BOUNCE_TO_HAND',
                            target: hasTargetSelectionInSentence ? 'SELECTED' : (clause.includes('相手') ? 'OPP_FRONT' : 'MY_OTHER'),
                            maxRequiredEnergy: reqEnM ? parseInt(reqEnM[1], 10) : null,
                            selfFallback: cleanText.includes('戻せない場合、このキャラを手札に戻す'),
                            conditions: sentenceConditions
                        });
                        return;
                    }
                    if (clause.includes('山札の下に置く') && hasTargetSelectionInSentence) {
                        parsedAnyClauseInSentence = true;
                        actions.push({ type: 'SEND_TARGET_TO_BOTTOM', conditions: sentenceConditions });
                        return;
                    }
                    if (clause.includes('リムーブエリアに置く') && hasTargetSelectionInSentence) {
                        parsedAnyClauseInSentence = true;
                        actions.push({ type: 'SEND_TARGET_TO_REMOVE', conditions: sentenceConditions });
                        return;
                    }
                    if (clause.includes('相手のライフエリアに表向きで置く') && hasTargetSelectionInSentence) {
                        parsedAnyClauseInSentence = true;
                        actions.push({ type: 'SEND_TARGET_TO_OPP_LIFE_FACEUP', conditions: sentenceConditions });
                        return;
                    }
                });

                // 🌟 萬用保底：若該句為特殊專屬效果（未匹配上述 18 種通用句型），自動推入 INTERACTIVE_FALLBACK，絕不讓卡片無反應！
                if (!parsedAnyClauseInSentence && body.length > 2) {
                    actions.push({
                        type: 'INTERACTIVE_FALLBACK',
                        rawSentence: sentence,
                        conditions: sentenceConditions
                    });
                }
            });

            return actions;
        }

        // ==================== 零重疊內嵌式 UI ====================

injectEngineUI() {
            // 自動攔截 showSysMsg 與 sendSystemChat，保存最近 20 行系統訊息
            if (!window._uaLogHooked) {
                window._uaLogHooked = true;
                if (typeof window.showSysMsg === 'function') {
                    const origShowSys = window.showSysMsg;
                    window.showSysMsg = (msg) => {
                        this.recordLog(`SYS: ${msg}`);
                        return origShowSys(msg);
                    };
                }
                if (typeof window.sendSystemChat === 'function') {
                    const origSendChat = window.sendSystemChat;
                    window.sendSystemChat = (msg) => {
                        this.recordLog(`CHAT: ${msg}`);
                        return origSendChat(msg);
                    };
                }
            }

            const modeSelect = document.getElementById('game-mode-selector');
            const applyModeFromVal = (val) => {
                this.enabled = (val === 'auto' || val === 'strict');
                this.strictMode = (val === 'strict');
                if (document.body) {
                    document.body.classList.toggle('ua-mode-strict', this.strictMode);
                    document.body.classList.toggle('ua-mode-auto', this.enabled && !this.strictMode);
                    document.body.classList.toggle('ua-mode-sandbox', !this.enabled);
                }
            };
            if (modeSelect) {
                modeSelect.style.display = 'inline-block';
                if (!modeSelect.value) modeSelect.value = 'auto';
                applyModeFromVal(modeSelect.value);
                modeSelect.addEventListener('change', (e) => {
                    applyModeFromVal(e.target.value);
                    const msg = this.strictMode
                        ? '已切換為【嚴格競技全自動模式】（禁止反悔、鎖定手動干擾）'
                        : (this.enabled ? '已切換為【標準全自動規則引擎模式】' : '已切換為【沙盒手動模式】');
                    showSysMsg(msg);
                    this.updateEnergyHUD();
                });
            }

            const oldHud = document.getElementById('ua-engine-hud');
            if (oldHud) oldHud.remove();

            const sidebar = document.querySelector('.hud-sidebar');
            if (sidebar && !document.getElementById('eng-sidebar-panel')) {
                sidebar.style.gap = '8px';
                sidebar.style.padding = '10px';
                sidebar.style.width = '140px';
                sidebar.querySelectorAll('.phase-step').forEach(p => {
                    p.style.padding = '6px';
                    p.style.fontSize = '13px';
                });

                const engPanel = document.createElement('div');
                engPanel.id = 'eng-sidebar-panel';
                engPanel.style.cssText = `
                    display: flex; flex-direction: column; gap: 6px;
                    background: rgba(0, 255, 204, 0.08); border: 1px solid rgba(0, 255, 204, 0.4);
                    border-radius: 8px; padding: 8px; text-align: center;
                `;
                engPanel.innerHTML = `
                    <div id="eng-turn-badge" style="background:#313456; color:#00ffcc; padding:3px 6px; border-radius:4px; font-size:12px; font-weight:bold;">自由/未定先攻</div>
                    <button id="btn-claim-first" class="ctrl-btn" style="background:#8d7cc4; padding:6px 4px; font-size:12px; width:100%;">設我方先攻</button>
                    <button id="btn-extra-draw" class="ctrl-btn" style="background:#4f9678; padding:6px 4px; font-size:12px; width:100%; display:none;">額外抽卡 (1AP)</button>
                `;
                sidebar.insertBefore(engPanel, sidebar.firstChild);

                document.getElementById('btn-claim-first').onclick = () => this.startMatchAsFirstPlayer();
                document.getElementById('btn-extra-draw').onclick = () => this.executeExtraDraw();
            }

            const myEnergyRow = document.getElementById('my-energy-line');
            if (myEnergyRow && myEnergyRow.previousElementSibling && !document.getElementById('eng-inline-energy')) {
                const labelEl = myEnergyRow.previousElementSibling;
                labelEl.style.pointerEvents = 'auto';
                labelEl.innerHTML = `ENERGY LINE <span id="eng-inline-energy" style="margin-left:8px; color:#00ffcc;"></span>`;
            }

            const myApRow = document.getElementById('my-ap-area');
            if (myApRow && myApRow.previousElementSibling && !document.getElementById('eng-inline-ap')) {
                const labelEl = myApRow.previousElementSibling;
                labelEl.style.pointerEvents = 'auto';
                labelEl.innerHTML = `ACTION POINT <span id="eng-inline-ap" style="margin-left:8px; color:#f1c40f;"></span>`;
            }

            if (!document.getElementById('ua-public-info-hud')) {
                const infoHud = document.createElement('div');
                infoHud.id = 'ua-public-info-hud';
                infoHud.style.cssText = `
                    position: absolute; top: 435px; right: 20px; z-index: 10008;
                    background: rgba(15, 18, 32, 0.86); border: 1px solid rgba(108, 147, 199, 0.55);
                    border-radius: 10px; padding: 8px 10px; font-size: 12px; color: #eee;
                    backdrop-filter: blur(4px); box-shadow: 0 6px 20px rgba(0,0,0,0.7);
                    pointer-events: auto; width: 140px; box-sizing: border-box; line-height: 1.45;
                `;
                infoHud.innerHTML = `<div style="color:#b39ddb; font-weight:bold; border-bottom:1px solid rgba(255,255,255,0.15); padding-bottom:3px; margin-bottom:4px; text-align:center;">公開資訊</div><div id="ua-pub-info-body">載入中...</div>`;
                const stack = document.getElementById('hud-right-stack') || document.getElementById('board-viewport');
                if (stack) stack.appendChild(infoHud);
            }

            if (!document.getElementById('ua-prompt-modal')) {
                const modal = document.createElement('div');
                modal.id = 'ua-prompt-modal';
                modal.style.cssText = `
                    display: none; position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%);
                    background: rgba(15, 18, 32, 0.97); border: 3px solid #00ffcc; border-radius: 14px;
                    padding: 22px 28px; z-index: 100600; min-width: 380px; max-width: 750px;
                    text-align: center; box-shadow: 0 0 50px rgba(0, 255, 204, 0.4); color: white;
                `;
                modal.innerHTML = `
                    <h3 id="ua-prompt-title" style="margin:0 0 10px 0; color:#00ffcc; font-size:20px;">系統詢問</h3>
                    <div id="ua-prompt-desc" style="font-size:15px; color:#ddd; margin-bottom:18px; line-height:1.5; white-space:pre-wrap;"></div>
                    <div id="ua-prompt-cards" style="display:flex; flex-wrap:wrap; gap:12px; justify-content:center; max-height:320px; overflow-y:auto; margin-bottom:18px;"></div>
                    <div id="ua-prompt-actions" style="display:flex; gap:12px; justify-content:center; flex-wrap:wrap;"></div>
                `;
                document.getElementById('app-canvas').appendChild(modal);
            }
        }

        // ==================== 能源與 AP 計算 ====================

        canCardGenerateEnergyInFront(cardEl, def, slot) {
            if (!cardEl || !def) return false;
            const rt = this.getRuntime(cardEl);
            if (rt?.tempKeywords?.GENERATE_ENERGY_IN_FRONT || rt?.persistentKeywords?.GENERATE_ENERGY_IN_FRONT) return true;
            const script = this.getCardScript(cardEl);
            if (script && typeof script.canGenerateEnergyInFront === 'function') {
                const raidOk = !script.requireRaided || !!rt?.isRaided;
                if (raidOk && script.canGenerateEnergyInFront(this, cardEl, slot)) return true;
            }
            if (window.UAV3Bridge) {
                const v3v = window.UAV3Bridge.evalContinuousView(this, cardEl);
                if (v3v && v3v.generateEnergyInFront) return true;
            }
            const effText = (def.effectText && def.effectText !== '-') ? def.effectText : '';
            if (effText) {
                const lines = effText.split('\n').map(l => l.trim()).filter(Boolean);
                for (const line of lines) {
                    if (line.includes('を与える')) continue;
                    if (line.includes('フロントLにある場合もエナジーを発生させる') || line.includes('フロントLでもエナジーを発生させる')) {
                        if (!/\[(登場時|起動メイン|アタック時|ブロック時|退場時)\]/.test(line)) return true;
                    }
                }
            }
            return false;
        }

        calculateMyEnergy() {
            const totals = { RED: 0, BLUE: 0, GREEN: 0, YELLOW: 0, PURPLE: 0, ALL: 0 };
            const energySlots = Array.from(document.querySelectorAll('#my-energy-line .slot'));
            const frontSlots = Array.from(document.querySelectorAll('#my-front-line .slot'));
            const domColor = this.detectMyDeckDominantColor();

            const evalSlot = (slot, isFront) => {
                slot.querySelectorAll('.eng-slot-en-badge').forEach(b => b.remove());

                const cards = slot.querySelectorAll('.card');
                if (cards.length === 0) return;
                const topCard = this.getTopCardInSlot(slot) || cards[cards.length - 1];
                const def = this.getCardDef(topCard);
                const rt = this.getRuntime(topCard);
                if (isFront && !this.canCardGenerateEnergyInFront(topCard, def, slot)) return;
                const isActive = !topCard.classList.contains('rest');

                let col = (def?.generatedEnergy?.color && def.generatedEnergy.color !== 'NONE')
                    ? def.generatedEnergy.color
                    : (def?.color && def.color !== 'NONE' ? def.color : domColor);

                // cards.js 已正規化為官方實際印刷產能（0 / 1 / 2），條件式 発生エナジー+ 由下方動態加成計算
                const rawBase = (def?.generatedEnergy?.count !== undefined && def?.generatedEnergy?.count !== null) ? def.generatedEnergy.count : 1;
                const baseCnt = Math.max(0, rawBase);

                let cnt;
                if (rt && rt.manualEnergyCount !== null) {
                    cnt = rt.manualEnergyCount;
                } else {
                    cnt = baseCnt + this.computeContinuousGeneratedEnergyBonus(topCard, def, slot, isActive);
                }

                if (rt && rt.tempEnergyBoost.length > 0) {
                    rt.tempEnergyBoost.forEach(b => { cnt += (b.count ?? b.amount ?? 1); });
                }

                if (cnt <= 0 && isFront) return;

                totals[col] = (totals[col] || 0) + cnt;
                totals.ALL += cnt;

                if (this.enabled) {
                    const badge = document.createElement('div');
                    badge.className = 'eng-slot-en-badge';
                    badge.title = isFront ? '前線產能生效中（點擊可手動切換 1 / 2 / 3 顆能源）' : '點擊可循環切換此卡產生 1 / 2 / 3 顆能源';
                    badge.innerText = isFront ? `前線 ${COLOR_NAMES[col]}×${cnt}` : `${COLOR_NAMES[col]}×${cnt}`;
                    badge.style.cssText = `
                        position: absolute; bottom: -10px; left: 50%; transform: translateX(-50%);
                        background: #14162a; color: ${COLOR_HEX[col]}; border: 2px solid ${COLOR_HEX[col]};
                        border-radius: 10px; padding: 1px 8px; font-size: 12px; font-weight: 900;
                        z-index: 1100; cursor: pointer; box-shadow: 0 2px 6px rgba(0,0,0,0.9);
                        white-space: nowrap; pointer-events: auto;
                    `;
                    badge.onclick = (e) => {
                        e.stopPropagation();
                        rt.manualEnergyCount = (cnt >= 3) ? 1 : (cnt + 1);
                        showSysMsg(`已將【${def?.name || '此卡'}】的產生能源切換為 ${rt.manualEnergyCount} 顆！`);
                        this.updateEnergyHUD();
                    };
                    slot.appendChild(badge);
                }
            };

            energySlots.forEach(slot => evalSlot(slot, false));
            frontSlots.forEach(slot => evalSlot(slot, true));

            return totals;
        }


        computeContinuousGeneratedEnergyBonus(cardEl, def, slot, isActive) {
            if (this.isCardSilenced(cardEl)) return 0;
            const sc = this.getCardScript(cardEl);
            const rt = this.getRuntime(cardEl);
            const raidOk = !sc?.requireRaided || !!rt?.isRaided;
            if (sc && raidOk && typeof sc.getContinuousEnergyBoost === 'function') {
                const res = sc.getContinuousEnergyBoost(this, cardEl, slot, isActive);
                if (typeof res === 'number') return res;
                if (res && typeof res === 'object') return res.count || res.amount || 0;
                return 0;
            }
            const eff = (def?.effectText && def.effectText !== '-') ? def.effectText : '';
            if (!eff || !eff.includes('発生エナジー+')) return 0;

            let bonus = 0;
            const lines = eff.split('\n').map(l => l.trim()).filter(Boolean);
            for (const line of lines) {
                if (!line.includes('発生エナジー+')) continue;
                // 起動メイン／登場時／アタック時／ブロック時／退場時 為觸發或啟動型，交由 tempEnergyBoost 處理，不常駐加總
                if (/\[(起動メイン|登場時|アタック時|ブロック時|退場時)\]/.test(line)) continue;
                if (line.includes('を与える') || line.includes('このターン中') || line.includes('次の自分のターン開始時まで')) continue;

                const boostMatch = line.match(/発生エナジー\+\[([赤青緑黄紫]+)\]/);
                if (!boostMatch) continue;
                const val = boostMatch[1].length;

                // 1. 此角色為活動狀態
                if (line.includes('このキャラがアクティブの場合')) {
                    if (isActive) bonus += val;
                    continue;
                }
                // 2. 我方前線有〈指定卡名〉
                const flNameM = line.match(/自分のフロントLに〈([^〉]+)〉がある場合/);
                if (flNameM) {
                    const target = flNameM[1].replace(/\s+/g, '');
                    const hasFl = this.getSlotTopCards('#my-front-line .slot').some(c => (this.getCardDef(c)?.name || '').replace(/\s+/g, '').includes(target));
                    if (hasFl) bonus += val;
                    continue;
                }
                // 3. 我方場上有〈指定卡名〉
                const fieldNameM = line.match(/自分の場に〈([^〉]+)〉がある場合/);
                if (fieldNameM) {
                    if (this.hasCharacterOnMyField(fieldNameM[1])) bonus += val;
                    continue;
                }
                // 4. 我方場上（其他）［特徴：X］有 N 張以上
                const traitCntM = line.match(/自分の場に(他の)?［特徴：([^］]+)］が(\d+)枚以上ある場合/);
                if (traitCntM) {
                    const exclSelf = !!traitCntM[1];
                    const trait = traitCntM[2];
                    const need = parseInt(traitCntM[3], 10) || 1;
                    const cnt = this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').filter(c => {
                        if (exclSelf && c === cardEl) return false;
                        const d = this.getCardDef(c);
                        return d && Array.isArray(d.traits) && d.traits.some(t => t.includes(trait));
                    }).length;
                    if (cnt >= need) bonus += val;
                    continue;
                }
                // 5. 此卡下方有裏側卡片（每 1 張 或 存在時）
                if (line.includes('下に裏向きのカード')) {
                    const allInSlot = slot ? Array.from(slot.querySelectorAll('.card')) : [];
                    const faceDownUnder = allInSlot.filter(c => c !== cardEl && c.classList.contains('is-flipped')).length;
                    if (line.includes('1枚につき')) bonus += faceDownUnder * val;
                    else if (faceDownUnder > 0) bonus += val;
                    continue;
                }
                // 6. 純常駐（例如突襲後常駐 発生エナジー+[緑]）
                if (/^(?:\[レイド\])?この(?:キャラ|カード|フィールド)の発生エナジー\+\[/.test(line)) {
                    const rt = this.getRuntime(cardEl);
                    if (!line.startsWith('[レイド]') || (rt && rt.isRaided)) {
                        bonus += val;
                    }
                }
            }
            const script = this.getCardScript(cardEl);
            if (script && typeof script.getContinuousEnergyBonus === 'function') {
                const sBonus = script.getContinuousEnergyBonus(this, cardEl, slot) || 0;
                if (sBonus > bonus) bonus = sBonus;
            }
            if (window.UAV3Bridge) {
                const v3View = window.UAV3Bridge.evalContinuousView(this, cardEl);
                if (v3View && v3View.genEnergyBonus > bonus) bonus = v3View.genEnergyBonus;
            }
            return bonus;
        }

        computeAutoEnergyDiscount(cardDef) {
            const eff = (cardDef?.effectText && cardDef.effectText !== '-') ? cardDef.effectText : '';
            if (!eff || !eff.includes('必要エナジーを')) return 0;

            let totalDiscount = 0;
            const lines = eff.split('\n').map(l => l.trim()).filter(Boolean);
            for (const line of lines) {
                if (!line.includes('手札にあるこのカードの必要エナジーを') || !line.includes('減らす')) continue;
                const valM = line.match(/必要エナジーを\[[^\]]*?(\d+)\]減らす/);
                if (!valM) continue;
                const val = parseInt(valM[1], 10) || 0;
                if (val <= 0) continue;

                // 1. 自己場上沒有任何卡片（66 張卡）
                if (line.includes('自分の場にカードが1枚もない場合') || line.includes('自分の場にカードがない場合')) {
                    if (this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').length === 0) {
                        totalDiscount += val;
                    }
                    continue;
                }
                // 2. 對手場上有指定顏色卡片（101 張卡）
                const oppColM = line.match(/相手の場に([赤青緑黄紫])(?:か([赤青緑黄紫]))?のカードがある場合/);
                if (oppColM) {
                    const wantCols = [JP_COLOR_MAP[oppColM[1]], oppColM[2] ? JP_COLOR_MAP[oppColM[2]] : null].filter(Boolean);
                    const hasOppCol = this.getSlotTopCards('#opp-front-line .slot, #opp-energy-line .slot').some(c => {
                        if (c.classList.contains('is-flipped')) return false;
                        const d = this.getCardDef(c);
                        return d && wantCols.includes(d.color);
                    });
                    if (hasOppCol) totalDiscount += val;
                    continue;
                }
                // 3. 自己場上沒有場域卡
                if (line.includes('自分の場にフィールドがない場合')) {
                    const hasField = this.getSlotTopCards('#my-energy-line .slot').some(c => this.getCardDef(c)?.type === 'FIELD');
                    if (!hasField) totalDiscount += val;
                    continue;
                }
                // 4. 自己場上有〈指定卡名〉
                const myNameM = line.match(/自分の場に〈([^〉]+)〉がある場合/);
                if (myNameM) {
                    if (this.hasCharacterOnMyField(myNameM[1])) totalDiscount += val;
                    continue;
                }
                // 5. 自己場上有［特徴：X］
                const myTraitM = line.match(/自分の場に［特徴：([^］]+)］がある場合/);
                if (myTraitM) {
                    if (this.hasTraitOnMyField(myTraitM[1])) totalDiscount += val;
                    continue;
                }
                // 6. 自己場外有〈指定卡名〉
                const outNameM = line.match(/自分の場外に〈([^〉]+)〉がある場合/);
                if (outNameM) {
                    const target = outNameM[1].replace(/\s+/g, '');
                    const hasOut = Array.from(document.querySelectorAll('#my-outside-area .card')).some(c => (this.getCardDef(c)?.name || '').replace(/\s+/g, '').includes(target));
                    if (hasOut) totalDiscount += val;
                    continue;
                }
                // 7. 場外每 N 張減 X
                const outPerM = line.match(/自分の場外にあるカード(\d+)枚につき/);
                if (outPerM) {
                    const per = parseInt(outPerM[1], 10) || 1;
                    const outCnt = document.querySelectorAll('#my-outside-area .card').length;
                    totalDiscount += Math.floor(outCnt / per) * val;
                    continue;
                }
                // 8. 雙方生命合計 <= N
                const lifeSumM = line.match(/自分と相手のライフの合計が(\d+)以下の場合/);
                if (lifeSumM) {
                    const lim = parseInt(lifeSumM[1], 10) || 0;
                    const myL = document.querySelectorAll('#my-life-area .card').length;
                    const oppL = document.querySelectorAll('#opp-life-area .card').length;
                    if (myL + oppL <= lim) totalDiscount += val;
                    continue;
                }
                // 8.5 自己場外有事件卡 N 張以上
                const outEvM = line.match(/自分の場外にイベントカードが(\d+)枚以上ある場合/);
                if (outEvM) {
                    if (this.countEventsInMyOutside() >= (parseInt(outEvM[1], 10) || 1)) totalDiscount += val;
                    continue;
                }
                // 9. 無條件手牌減費
                if (/^手札にあるこのカードの必要エナジーを/.test(line)) {
                    totalDiscount += val;
                }
            }
            if (window.UAV3Bridge) {
                const v3Disc = window.UAV3Bridge.getHandEnergyDiscount(this, cardDef);
                if (v3Disc > totalDiscount) totalDiscount = v3Disc;
            }
            return totalDiscount;
        }

        getActiveApCards() {
            const apCards = [];
            document.querySelectorAll('#my-ap-area .slot .card').forEach(c => {
                if (!c.classList.contains('is-flipped') && !c.classList.contains('rest')) apCards.push(c);
            });
            return apCards;
        }

        getTotalUnlockedApCards() {
            const unlocked = [];
            document.querySelectorAll('#my-ap-area .slot .card').forEach(c => {
                if (!c.classList.contains('is-flipped')) unlocked.push(c);
            });
            return unlocked;
        }

        payAp(amount) {
            const activeAps = this.getActiveApCards();
            if (activeAps.length < amount) return false;
            for (let i = 0; i < amount; i++) activeAps[i].classList.add('rest');
            this.updateEnergyHUD();
            broadcastMyState();
            return true;
        }

        activateMyApCards(maxCount) {
            const restedAps = [];
            document.querySelectorAll('#my-ap-area .slot .card').forEach(c => {
                if (!c.classList.contains('is-flipped') && c.classList.contains('rest')) restedAps.push(c);
            });
            let activated = 0;
            for (let i = 0; i < Math.min(maxCount, restedAps.length); i++) {
                restedAps[i].classList.remove('rest');
                activated++;
            }
            if (activated > 0) {
                showSysMsg(`效果發動：已將 ${activated} 張 AP 卡轉為活動狀態！`);
                this.updateEnergyHUD();
                broadcastMyState();
            }
        }

        updateEnergyHUD() {
            const panel = document.getElementById('eng-sidebar-panel');
            const inlineEn = document.getElementById('eng-inline-energy');
            const inlineAp = document.getElementById('eng-inline-ap');

            if (panel) panel.style.display = this.enabled ? 'flex' : 'none';
            if (!this.enabled) {
                if (inlineEn) inlineEn.innerHTML = '';
                if (inlineAp) inlineAp.innerHTML = '';
                document.querySelectorAll('.eng-card-btn, .eng-slot-en-badge').forEach(b => b.remove());
                document.querySelectorAll('.ua-hint-playable, .ua-hint-raidable, .ua-hint-can-attack').forEach(c => {
                    c.classList.remove('ua-hint-playable', 'ua-hint-raidable', 'ua-hint-can-attack');
                });
                this.refreshAllSlotBpDisplays();
                if (typeof window.refreshBattleTacticalBar === 'function') window.refreshBattleTacticalBar();
                return;
            }

            const en = this.calculateMyEnergy();
            const enParts = [];
            ['RED', 'BLUE', 'GREEN', 'YELLOW', 'PURPLE'].forEach(c => {
                if (en[c] > 0) enParts.push(`${COLOR_NAMES[c]}×${en[c]}`);
            });
            if (inlineEn) {
                inlineEn.innerHTML = enParts.length > 0 ? `[產生能源: ${enParts.join(' ')}]` : '[產生能源: 0]';
            }

            const activeAp = this.getActiveApCards().length;
            const maxAp = this.getTotalUnlockedApCards().length;
            if (inlineAp) {
                inlineAp.innerHTML = `[可用 AP: ${activeAp} / ${maxAp}]`;
            }

            const badge = document.getElementById('eng-turn-badge');
            if (badge) {
                if (this.isFirstPlayer === null) {
                    badge.innerText = '自由/未定先攻';
                    badge.style.background = '#313456';
                    badge.style.color = '#00ffcc';
                } else {
                    badge.innerText = `${this.isFirstPlayer ? '先攻' : '後攻'} T${this.turnNumber} (${this.isMyTurn ? '我方' : '對手'})`;
                    badge.style.background = this.isMyTurn ? '#2ecc71' : '#c1596f';
                    badge.style.color = this.isMyTurn ? '#000' : '#fff';
                }
            }

            const hasFreeExtraDraw = this.hasFreeExtraDrawAura();
            const showExtraDraw = (this.isMyTurn && this.currentPhase === '起始' && !this.usedExtraDraw && (activeAp >= 1 || hasFreeExtraDraw));
            const extraDrawBtn = document.getElementById('btn-extra-draw');
            if (extraDrawBtn) {
                extraDrawBtn.innerText = hasFreeExtraDraw ? '額外抽卡 (0AP)' : '額外抽卡 (1AP)';
                extraDrawBtn.style.display = showExtraDraw ? 'block' : 'none';
            }
            const quickExtraDrawBtn = document.getElementById('btn-quick-extra-draw');
            if (quickExtraDrawBtn) {
                quickExtraDrawBtn.innerText = hasFreeExtraDraw ? '額外抽卡 (0AP) [E]' : '額外抽卡 (1AP) [E]';
                quickExtraDrawBtn.style.display = showExtraDraw ? 'inline-flex' : 'none';
            }

            this.renderFieldActionOverlayButtons();
            this.updatePublicInfoHUD();
            try {
                this.updateBattleVisualHints(en, activeAp, maxAp);
            } catch (e) {
                console.warn('[BattleVisualHints]', e);
            }
        }

        updateBattleVisualHints(en, activeAp, maxAp) {
            // 1. 清除舊高亮
            document.querySelectorAll('.ua-hint-playable, .ua-hint-raidable, .ua-hint-can-attack').forEach(c => {
                c.classList.remove('ua-hint-playable', 'ua-hint-raidable', 'ua-hint-can-attack');
            });

            // 2. 更新頂部即時戰況資訊列
            if (typeof window.refreshBattleTacticalBar === 'function') {
                window.refreshBattleTacticalBar({
                    enabled: this.enabled,
                    isFirstPlayer: this.isFirstPlayer,
                    isMyTurn: this.isMyTurn,
                    turnNumber: this.turnNumber,
                    phase: this.currentPhase,
                    energy: en,
                    activeAp,
                    maxAp
                });
            }

            if (!this.enabled || !this.isMyTurn) return;

            // 3. 主要階段：標記手牌可登場 / 可突襲
            if (this.currentPhase === '主要' && activeAp >= 0) {
                const handCards = document.querySelectorAll('#my-hand-area .card');
                const allSlots = Array.from(document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot'));
                const hasEmptySlot = allSlots.some(s => s.querySelectorAll('.card').length === 0);

                handCards.forEach(cardEl => {
                    const def = this.getCardDef(cardEl);
                    if (!def || def.type === 'AP') return;
                    const apNeed = this.getEffectiveApCost(def);
                    if (apNeed > activeAp) return;

                    const reqCol = def.requiredEnergy?.color || 'NONE';
                    const scriptDisc = (this.getCardScriptById(def.id)?.getEnergyDiscount?.(this, def)) || 0;
                    const pendingDisc = (this.pendingEnergyDiscounts || []).reduce((sum, d) => {
                        if (!d || (d.color && reqCol && d.color !== reqCol)) return sum;
                        return (d.matchFn && d.matchFn(def)) ? (sum + (d.amount || 1)) : sum;
                    }, 0);
                    let reqCnt = Math.max(0, (def.requiredEnergy?.count || 0) - Math.max(scriptDisc, this.computeAutoEnergyDiscount(def)) - pendingDisc);
                    const isAllColor = !!(def.allColor || (window.UAV3Bridge && window.UAV3Bridge.getV3IR(this, def)?.allColor));
                    const haveEn = (isAllColor || reqCol === 'NONE' || reqCol === 'ANY') ? (en.ALL || 0) : (en[reqCol] || 0);
                    if (haveEn < reqCnt) return;

                    const canRaid = !!(def.compiledRules?.raidCondition && allSlots.some(s => this.canRaidOntoSlot(def, s)));
                    if (canRaid) {
                        cardEl.classList.add('ua-hint-raidable');
                    } else if (def.type === 'EVENT' || hasEmptySlot) {
                        const ir = window.UAV3Bridge ? window.UAV3Bridge.getV3IR(this, def) : null;
                        if (!(ir && ir.raidOnly)) cardEl.classList.add('ua-hint-playable');
                    }
                });
            }

            // 4. 戰鬥階段：標記前線可發動攻擊之角色
            if (this.currentPhase === '戰鬥') {
                const isFirstTurnNoAtk = (this.isFirstPlayer === true && this.turnNumber === 1);
                if (!isFirstTurnNoAtk) {
                    const frontTops = this.getSlotTopCards('#my-front-line .slot');
                    frontTops.forEach(cardEl => {
                        if (cardEl.classList.contains('rest')) return;
                        const def = this.getCardDef(cardEl);
                        if (!def || def.type !== 'CHARACTER') return;
                        const rt = this.getRuntime(cardEl);
                        if (rt?.tempKeywords?.CANNOT_ATTACK) return;
                        if (window.UAV3Bridge) {
                            const v3 = window.UAV3Bridge.evalContinuousView(this, cardEl);
                            if (v3 && v3.cannotAttack) return;
                        }
                        cardEl.classList.add('ua-hint-can-attack');
                    });
                }
            }
        }

        updatePublicInfoHUD() {
            const body = document.getElementById('ua-pub-info-body');
            if (!body) return;

            const countSide = (prefix) => {
                const handCnt = document.querySelectorAll(`#${prefix}-hand-area .card`).length;
                const deckCnt = document.querySelectorAll(`#${prefix}-deck-area .card`).length;
                const outCnt = document.querySelectorAll(`#${prefix}-outside-area .card`).length;

                let seenFinal = 0, seenSpecial = 0, seenColor = 0;
                const publicZones = [
                    `#${prefix}-outside-area .card`,
                    `#${prefix}-remove-area .card`,
                    `#${prefix}-public-area .card`,
                    `#${prefix}-front-line .card`,
                    `#${prefix}-energy-line .card`,
                    `#${prefix}-deck-area .card`,
                    `#${prefix}-life-area .card`
                ].join(', ');

                const faceupDeck = Array.from(document.querySelectorAll(`#${prefix}-deck-area .card`)).filter(c => !c.classList.contains('is-flipped')).length;
                const faceupLife = Array.from(document.querySelectorAll(`#${prefix}-life-area .card`)).filter(c => !c.classList.contains('is-flipped')).length;

                document.querySelectorAll(publicZones).forEach(c => {
                    if (c.classList.contains('is-flipped')) return;
                    const d = this.getCardDef(c);
                    if (!d) return;
                    const tType = d.compiledRules?.trigger?.type || '';
                    const tTxt = d.triggerText || '';
                    if (tType === 'FINAL' || tTxt.includes('[ファイナル]')) seenFinal++;
                    else if (tType === 'SPECIAL' || tTxt.includes('[スペシャル]')) seenSpecial++;
                    else if (tType === 'COLOR' || tTxt.includes('[カラー]')) seenColor++;
                });

                return {
                    handCnt, deckCnt, outCnt,
                    faceupDeck, faceupLife,
                    remFinal: Math.max(0, 4 - seenFinal),
                    remSpecial: Math.max(0, 4 - seenSpecial),
                    remColor: Math.max(0, 4 - seenColor)
                };
            };

            const opp = countSide('opp');
            const my = countSide('my');
            const totalFaceupDL = opp.faceupDeck + opp.faceupLife + my.faceupDeck + my.faceupLife;
            const faceupHtml = totalFaceupDL > 0
                ? `<div style="margin-top:6px; padding-top:5px; border-top:1px dashed rgba(255,255,255,0.15); font-size:11px; color:#f1c40f;">表側牌頂/生命：共 <b>${totalFaceupDL}</b>（我 ${my.faceupDeck + my.faceupLife} / 敵 ${opp.faceupDeck + opp.faceupLife}）</div>`
                : '';
            body.innerHTML = `
                <div style="margin-bottom:6px; padding-bottom:5px; border-bottom:1px dashed rgba(255,255,255,0.15);">
                    <div style="color:#ff8a80; font-weight:bold;">對手</div>
                    <div style="font-size:11px; color:#ddd;">手牌 ${opp.handCnt} / 牌組 ${opp.deckCnt} / 場外 ${opp.outCnt}</div>
                    <div style="font-size:11px; color:#ddd;">F:<b style="color:#f1c40f;">${opp.remFinal}</b> S:<b style="color:#ff7675;">${opp.remSpecial}</b> C:<b style="color:#74b9ff;">${opp.remColor}</b></div>
                </div>
                <div>
                    <div style="color:#6fb897; font-weight:bold;">我方</div>
                    <div style="font-size:11px; color:#ddd;">手牌 ${my.handCnt} / 牌組 ${my.deckCnt} / 場外 ${my.outCnt}</div>
                    <div style="font-size:11px; color:#ddd;">F:<b style="color:#f1c40f;">${my.remFinal}</b> S:<b style="color:#ff7675;">${my.remSpecial}</b> C:<b style="color:#74b9ff;">${my.remColor}</b></div>
                </div>
                ${faceupHtml}
            `;
        }

        // ==================== 先後攻與階段控制 ====================

        startMatchAsFirstPlayer() {
            this.isFirstPlayer = true;
            this.turnNumber = 1;
            this.hasTakenFirstTurn = true; // 先攻立即開始第 1 回合
            document.getElementById('btn-claim-first').style.display = 'none';
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'SET_SECOND_PLAYER' });
            }
            sendSystemChat('[規則引擎] 對局開始！由先攻玩家進行第 1 回合（先攻 T1 起始階段不抽牌，AP 上限為 1）。');
            this.beginMyTurn();
        }

        setAsSecondPlayer() {
            this.isFirstPlayer = false;
            this.turnNumber = 1;
            this.hasTakenFirstTurn = false; // 後攻尚未進行自己的第 1 回合！
            this.isMyTurn = false;
            const btn = document.getElementById('btn-claim-first');
            if (btn) btn.style.display = 'none';
            document.querySelectorAll('#my-ap-area .slot .card').forEach(c => c.classList.add('is-flipped'));
            this.updateEnergyHUD();
            broadcastMyState();
        }

        getMaxApForCurrentTurn() {
            if (this.isFirstPlayer) {
                if (this.turnNumber === 1) return 1;
                if (this.turnNumber === 2) return 2;
                return 3;
            } else {
                if (this.turnNumber === 1) return 2;
                if (this.turnNumber === 2) return 2;
                return 3;
            }
        }

        beginMyTurn() {
            this.isMyTurn = true;
            this.usedExtraDraw = false;
            this.bouncedCharThisTurn = false;
            this.playedFromDeckThisTurn = false;
            this.usedEventThisTurn = false;
            this.usedEventCountThisTurn = 0;
            this.pendingApDiscounts = [];
            this.pendingEnergyDiscounts = [];
            this.enteredCharNamesThisTurn = new Set();
            this.usedNamedAbilityThisTurn.clear();
            this.triggerActivatedThisTurn = false;
            this.triggeredThisTurn = false;
            this.oppTriggeredThisTurn = false;
            this.oppFrontRetiredThisTurn = false;
            this.sakamotoHouseRuleActive = false;
            this.retiredCharNamesThisTurn = [];
            this.tempTreatAsTypeRules = [];
            this.usedNamedBranches = new Set();
            this.targetTaxes = [];
            this.v3DelayedTriggers = [];
            this.myCurrentTurnMoveRule = this.myPendingMoveRule || null;
            this.myPendingMoveRule = null;
            this.drawCountThisTurn = 0;
            this.discardedHandThisTurn = false;
            this.oppDiscardedHandThisTurn = false;
            this.enteredFromOutsideThisTurn = false;
            this.enteredFromRemoveThisTurn = false;
            this.enteredGetTriggerCharThisTurn = false;
            this.enteredCharsWithTraitsThisTurn = [];
            this.usedEventTraitsThisTurn = new Set();
            this.tookLifeToHandThisTurn = false;
            this.revealedMinEnergy5ThisTurn = false;
            this.dealtPlayerDamageThisTurn = false;
            this.nextBpRangeBonus = 0;
            this.replaceOppDrawWithSelf = false;
            this.usedFreeRaidNamesThisTurn = new Set();
            this.pendingMainApFree = [];
            this.retiredFieldThisTurn = false;
            this.usedEventNamesThisTurn = new Set();
            this.attackedCharNamesThisTurn = new Set();
            this.recoveredFromOutsideToHandThisTurn = false;
            this.cannotPlayHandThisTurn = false;
            this.milledFromDeckThisTurn = false;
            this.retiredByEffectOrZeroBpThisTurn = false;
            this.enteredByEffectThisTurn = false;
            this.myAttackCountThisTurn = 0;
            this.cannotTrashOwnLifeThisTurn = false;
            this.oppRetiredBaseBp4000ThisTurn = false;

            this.cardRuntime.forEach(rt => {
                rt.enteredThisTurn = false;
                rt.enteredByEffect = false;
                rt.enteredByCharEffect = false;
                rt.enteredFromRemove = false;
                rt.movedThisTurn = false;
                rt.moveCountThisTurn = 0;
                rt.movedOutsideMovePhaseThisTurn = false;
                rt.usedOncePerTurn = false;
                rt.attackCountThisTurn = 0;
                rt.blockCountThisTurn = 0;
                rt.tempEnergyBoost = [];
                rt.tempKeywords = {};
                rt.retireAtEndOfMain = false;
                rt.persistentBp = 0;
                rt.persistentKeywords = {};
                rt.restedByOwnEffectThisTurn = false;
                rt.restedFromActiveThisTurn = false;
                rt.silenced = false;
                rt.cannotBeRaidedThisTurn = false;
                if (rt.usedV3Abilities) rt.usedV3Abilities.clear();
                rt.v3TempAbilities = [];
            });

            // 輪到我方新回合開始時，清除所有殘留與「至下次我方回合開始為止」的 BP 增減（前線與能源線）
            document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot').forEach(slot => updateBpDisplay(slot, 0));

            document.querySelectorAll('#my-board .card').forEach(c => {
                const rt = this.getRuntime(c);
                const cSc = this.getCardScript(c);
                if (cSc?.noAutoUnrest && !this.isCardSilenced(c)) return;
                if (rt && rt.frozenNextTurn) {
                    rt.frozenNextTurn = false;
                    showSysMsg(`️ 【${this.getCardDef(c)?.name || '角色'}】受凍結效果影響，本回合起始階段無法轉為活動！`);
                } else {
                    c.classList.remove('rest');
                }
            });

            const targetApCount = this.getMaxApForCurrentTurn();
            const apSlots = document.querySelectorAll('#my-ap-area .slot');
            apSlots.forEach((slot, idx) => {
                const c = slot.querySelector('.card');
                if (!c) return;
                if (idx < targetApCount) c.classList.remove('is-flipped', 'rest');
                else c.classList.add('is-flipped');
            });

            if (!(this.isFirstPlayer && this.turnNumber === 1)) {
                const drew = this.drawCards(1);
                if (!drew) {
                    alert('💀 牌組已無卡可抽！根據官方規則，我方落敗！');
                    sendSystemChat('[規則引擎] 對手在起始階段牌組為 0 無法抽卡，由你獲得勝利！');
                    return;
                }
            }

            const firstPhaseBtn = document.querySelector('.phase-step:first-child');
            if (firstPhaseBtn) window.setPhase(firstPhaseBtn, '起始');
            this.currentPhase = '起始';
            // B2: 派發「自己回合開始時」時機（如 BCV-1-075、CSM-1-056）
            this.dispatchFieldTiming('ON_TURN_START', 'onTurnStart', () => {
                this.updateEnergyHUD();
                broadcastMyState();
            });
        }

        dispatchFieldTiming(v3Timing, scriptHook, onComplete = null, extraCtx = null) {
            const topCards = this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot');
            const runAt = (idx) => {
                if (idx >= topCards.length) {
                    if (onComplete) onComplete();
                    return;
                }
                const c = topCards[idx];
                if (!c || !c.parentElement || this.isCardSilenced(c)) { runAt(idx + 1); return; }
                const rt = this.getRuntime(c);
                const sc = this.getCardScript(c);
                const raidOk = !sc?.requireRaided || !!rt?.isRaided;
                const fn = sc ? (
                    scriptHook === 'onTurnStart' ? sc.onTurnStart
                    : scriptHook === 'onAttackPhaseStart' ? sc.onAttackPhaseStart
                    : scriptHook === 'onOppAttackPhaseEnd' ? sc.onOppAttackPhaseEnd
                    : scriptHook === 'onAllyBattleWin' ? sc.onAllyBattleWin
                    : scriptHook === 'onAllyAttackEnd' ? sc.onAllyAttackEnd
                    : scriptHook === 'onOppActivatedMain' ? sc.onOppActivatedMain
                    : scriptHook === 'onAllyPlay' ? sc.onAllyPlay
                    : scriptHook === 'onAllyRetired' ? sc.onAllyRetired
                    : scriptHook === 'onAllyNonPhaseMove' ? sc.onAllyNonPhaseMove
                    : scriptHook === 'onAllyUnblockedAttack' ? sc.onAllyUnblockedAttack
                    : scriptHook === 'onNoTriggerLifeToOutside' ? sc.onNoTriggerLifeToOutside
                    : scriptHook === 'onAllyAttack' ? sc.onAllyAttack
                    : scriptHook === 'onDrawTriggerLifeToOutside' ? sc.onDrawTriggerLifeToOutside
                    : scriptHook === 'onAllyBouncedToHand' ? sc.onAllyBouncedToHand
                    : scriptHook === 'onAllyHandDiscarded' ? sc.onAllyHandDiscarded
                    : scriptHook === 'onOppAttackPhaseStart' ? sc.onOppAttackPhaseStart
                    : sc[scriptHook]
                ) : null;
                if (sc && raidOk && typeof fn === 'function') {
                    let doneCalled = false;
                    const done = () => { if (doneCalled) return; doneCalled = true; runAt(idx + 1); };
                    if (fn.length >= 3) {
                        fn.call(sc, this, c, done, extraCtx);
                    } else {
                        fn.call(sc, this, c);
                        done();
                    }
                    return;
                }
                if (window.UAV3Bridge) {
                    let doneCalled = false;
                    const done = () => { if (doneCalled) return; doneCalled = true; runAt(idx + 1); };
                    const handled = extraCtx
                        ? window.UAV3Bridge.tryTriggerV3(this, c, v3Timing, extraCtx, done)
                        : window.UAV3Bridge.tryTriggerV3(this, c, v3Timing, done);
                    if (handled) return;
                }
                runAt(idx + 1);
            };
            runAt(0);
        }

        runDelayedV3Triggers(timing, onComplete = null) {
            const list = (this.v3DelayedTriggers || []).filter(t => t.timing === timing);
            this.v3DelayedTriggers = (this.v3DelayedTriggers || []).filter(t => t.timing !== timing);
            const runAt = (idx) => {
                if (idx >= list.length) { if (onComplete) onComplete(); return; }
                const item = list[idx];
                if (window.UAV3Bridge && Array.isArray(item.steps) && item.steps.length > 0) {
                    window.UAV3Bridge.runV3Steps(this, item.sourceCardEl, item.steps, { vars: { ...(item.vars || {}) } }, () => runAt(idx + 1));
                } else {
                    runAt(idx + 1);
                }
            };
            runAt(0);
        }

        handleOppAttackPhaseStart() {
            this.dispatchFieldTiming('ON_OPP_ATTACK_PHASE_START', 'onOppAttackPhaseStart', () => {
                this.updateEnergyHUD();
                broadcastMyState();
            });
        }

        handleOppAttackPhaseEnd() {
            this.runDelayedV3Triggers('OPP_ATTACK_PHASE_END', () => {
                this.dispatchFieldTiming('ON_OPP_ATTACK_PHASE_END', 'onOppAttackPhaseEnd', () => {
                    this.updateEnergyHUD();
                    broadcastMyState();
                });
            });
        }

        executeExtraDraw() {
            if (!this.isMyTurn || this.currentPhase !== '起始' || this.usedExtraDraw) return;
            const hasFree = this.hasFreeExtraDrawAura();
            if (!hasFree && !this.payAp(1)) {
                showSysMsg('AP 不足，無法進行額外抽卡！');
                return;
            }
            this.usedExtraDraw = true;
            this.drawCards(1);
            sendSystemChat(hasFree ? '[規則引擎] 對手藉由場上角色效果免費進行了「額外抽卡 (0 AP)」。' : '[規則引擎] 對手支付 1 AP 進行了「額外抽卡 (Extra Draw)」。');
            this.updateEnergyHUD();
        }

        onPhaseChanged(newPhase) {
            const oldPhase = this.currentPhase;
            this.currentPhase = newPhase;
            if (!this.enabled) return;

            if (oldPhase !== '戰鬥' && newPhase === '戰鬥') {
                // B2: 攻擊階段開始時機（如 STG-1-044）
                this.dispatchFieldTiming('ON_ATTACK_PHASE_START', 'onAttackPhaseStart', () => {
                    this.updateEnergyHUD();
                    broadcastMyState();
                });
            }

            if (oldPhase === '主要' && newPhase !== '主要') {
                document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot').forEach(slot => {
                    const topCard = this.getTopCardInSlot(slot);
                    if (topCard) {
                        const rt = this.getRuntime(topCard);
                        if (rt && rt.retireAtEndOfMain) {
                            rt.retireAtEndOfMain = false;
                            showSysMsg(`【主要階段結束】${this.getCardDef(topCard)?.name || ''} 因自身效果退場！`);
                            this.retireCardFromSlot(slot);
                        }
                    }
                });
                this.runDelayedV3Triggers('MAIN_PHASE_END');
            }
            if (oldPhase === '戰鬥' && newPhase !== '戰鬥') {
                document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot').forEach(slot => {
                    const topCard = this.getTopCardInSlot(slot);
                    if (topCard) {
                        const rt = this.getRuntime(topCard);
                        if (rt && rt.bounceAtEndOfBattle) {
                            rt.bounceAtEndOfBattle = false;
                            showSysMsg(`【戰鬥階段結束】${this.getCardDef(topCard)?.name || ''} 返回手牌！`);
                            this.bounceSlotTopCardToHand(slot);
                        }
                        if (this.isCardSilenced(topCard)) return;
                        const sc = this.getCardScript(topCard);
                        const raidOk = !sc?.requireRaided || !!rt?.isRaided;
                        if (sc && raidOk && typeof sc.onAttackPhaseEnd === 'function') {
                            sc.onAttackPhaseEnd(this, topCard);
                        } else if (window.UAV3Bridge) {
                            window.UAV3Bridge.tryTriggerV3(this, topCard, 'ON_ATTACK_PHASE_END');
                        }
                    }
                });
                this.runDelayedV3Triggers('ATTACK_PHASE_END');
                if (conn && isConnected) {
                    conn.send({ type: 'ENGINE_EVENT', subType: 'OPP_ATTACK_PHASE_END' });
                }
                if (this.sakamotoHouseRuleActive) {
                    this.sakamotoHouseRuleActive = false;
                    if (!this.oppFrontRetiredThisTurn) {
                        this.promptModal({
                            title: '坂本家家訓（戰鬥階段結束）',
                            desc: '本回合對手前線角色未退場！請選擇要抽取的張數（最多 4 張）：',
                            cards: [],
                            customButtons: [4, 3, 2, 1, 0].map(n => ({
                                label: n === 0 ? '不抽牌' : `抽 ${n} 張`,
                                color: n === 0 ? '#7f8c8d' : '#4f9678',
                                onClick: () => { if (n > 0) this.drawCards(n); }
                            }))
                        });
                    }
                }
            }
            this.updateEnergyHUD();
        }

        handleEndTurnIntercept(originalEndTurnFn) {
            if (!this.enabled) {
                originalEndTurnFn();
                return;
            }

            this.onPhaseChanged('結束');
            document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot').forEach(slot => {
                const topCard = this.getTopCardInSlot(slot);
                if (!topCard || this.isCardSilenced(topCard)) return;
                const rt = this.getRuntime(topCard);
                const sc = this.getCardScript(topCard);
                const raidOk = !sc?.requireRaided || !!rt?.isRaided;
                if (sc && raidOk && typeof sc.onTurnEnd === 'function') {
                    sc.onTurnEnd(this, topCard);
                } else if (window.UAV3Bridge) {
                    window.UAV3Bridge.tryTriggerV3(this, topCard, 'ON_TURN_END');
                }
            });

            const handCards = Array.from(document.querySelectorAll('#my-hand-area .card'));
            if (handCards.length > 8) {
                const excess = handCards.length - 8;
                // B4: 檢查場上是否有「超額手牌改置場外」替換規則（如 STG-1-011）
                let excessDest = 'REMOVE';
                this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').forEach(fc => {
                    if (this.isCardSilenced(fc)) return;
                    const fDef = this.getCardDef(fc);
                    const fIr = window.UAV3Bridge ? window.UAV3Bridge.getV3IR(this, fDef) : null;
                    const fSc = this.getCardScript(fc);
                    if (fIr?.excessDiscardDest === 'OUTSIDE' || (fSc && typeof fSc.getExcessDiscardDest === 'function' && fSc.getExcessDiscardDest(this, fc) === 'OUTSIDE')) {
                        excessDest = 'OUTSIDE';
                    }
                });
                const destLabel = excessDest === 'OUTSIDE' ? '場外' : '移除區';
                const destAreaId = excessDest === 'OUTSIDE' ? 'my-outside-area' : 'my-remove-area';
                this.promptModal({
                    title: `手牌超過上限 (${handCards.length}/8)`,
                    desc: `結束階段手牌有 9 張以上時，請點選 ${excess} 張手牌放置於【${destLabel}】後結束回合。`,
                    cards: handCards,
                    selectCount: excess,
                    upTo: false,
                    onConfirm: (selectedCards) => {
                        const destArea = document.getElementById(destAreaId);
                        selectedCards.forEach(c => this.moveCardToZone(c, destArea));
                        sendSystemChat(`[規則引擎] 對手在結束階段將 ${excess} 張超額手牌放置於${destLabel}。`);
                        this.finalizeEndTurn();
                    }
                });
                return;
            }
            this.finalizeEndTurn();
        }

        finalizeEndTurn() {
            // 1. 回合結束時，將未受凍結／不可重整效果影響的場上角色轉為活動（AP 卡維持休息，待下回合起始階段重置）
            document.querySelectorAll('#my-front-line .card, #my-energy-line .card').forEach(c => {
                const rt = this.getRuntime(c);
                const cSc = this.getCardScript(c);
                if (cSc?.noAutoUnrest && !this.isCardSilenced(c)) return;
                if (rt && rt.frozenNextTurn) {
                    rt.frozenNextTurn = false;
                    showSysMsg(`【${this.getCardDef(c)?.name || '角色'}】受凍結效果影響，無法轉為活動！`);
                } else if (rt && rt.tempKeywords?.NO_END_PHASE_UNREST) {
                    showSysMsg(`【${this.getCardDef(c)?.name || '角色'}】本回合結束階段無法轉為活動！`);
                } else {
                    c.classList.remove('rest');
                }
            });

            // 2. 重置本回合限定 BP（前線與能源線），但保留「持續至下次我方回合開始」的 BP (persistentBp)
            document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot').forEach(slot => {
                const top = this.getTopCardInSlot(slot);
                const rt = top ? this.getRuntime(top) : null;
                const keepBp = (rt && rt.persistentBp) ? rt.persistentBp : 0;
                updateBpDisplay(slot, keepBp);
            });
            // 單人測試模式無對手連線時才直接歸零對手場上 BP；連線／人機對戰改由對手回合開始的同步封包更新，避免覆蓋對手的跨回合 BP
            if (!(conn && isConnected)) {
                document.querySelectorAll('#opp-front-line .slot, #opp-energy-line .slot').forEach(slot => updateBpDisplay(slot, 0));
            }

            this.tempTreatAsTypeRules = [];
            this.myCurrentTurnMoveRule = null;
            this.nextBpRangeBonus = 0;
            this.replaceOppDrawWithSelf = false;
            this.cannotPlayHandThisTurn = false;
            this.pendingMainApFree = [];
            this.targetTaxes = (this.targetTaxes || []).filter(t => t.expiresAt === 'NEXT_OWNER_TURN_START');
            this.v3DelayedTriggers = (this.v3DelayedTriggers || []).filter(t => t.expiresAt === 'NEXT_OWNER_TURN_START');
            this.cardRuntime.forEach(rt => {
                rt.tempEnergyBoost = [];
                rt.tempKeywords = {};
                rt.cannotBeRaidedThisTurn = false;
                if (!rt.persistentKeywords?.SILENCE) rt.silenced = false;
            });

            this.isMyTurn = false;
            this.currentPhase = '等待中';

            document.querySelectorAll('.phase-step').forEach(btn => btn.classList.remove('active'));
            const firstPhaseBtn = document.querySelector('.phase-step:first-child');
            if (firstPhaseBtn) firstPhaseBtn.classList.add('active');
            document.querySelectorAll('.slot.marked').forEach(s => s.classList.remove('marked'));

            showCenterAlert('', '回合結束', '換對手回合', '#c1596f');
            this.updateEnergyHUD();
            // 先廣播保留 persistentBp 與持續關鍵字後的最新盤面，再通知對手／AI 開始回合，避免競態讀到舊狀態
            broadcastMyState();
            if (conn && isConnected) {
                conn.send({ type: 'PHASE_BROADCAST', phase: '結束' });
                conn.send({ type: 'ENGINE_EVENT', subType: 'YOUR_TURN_START' });
            }
        }

        // ==================== 出牌與突襲判定 ====================

        getTopCardInSlot(slot) {
            if (!slot) return null;
            const cards = Array.from(slot.querySelectorAll('.card'));
            if (cards.length === 0) return null;
            if (cards.length === 1) return cards[0];
            let best = cards[0];
            let bestZ = parseInt(best.style.zIndex, 10);
            if (isNaN(bestZ)) bestZ = 0;
            for (let i = 1; i < cards.length; i++) {
                let z = parseInt(cards[i].style.zIndex, 10);
                if (isNaN(z)) z = i;
                if (z >= bestZ) {
                    bestZ = z;
                    best = cards[i];
                }
            }
            return best;
        }

        hasCharacterOnMyField(targetName) {
            let found = false;
            document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot').forEach(slot => {
                const top = this.getTopCardInSlot(slot);
                const def = this.getCardDef(top);
                if (def && def.type === 'CHARACTER' && def.name.includes(targetName)) found = true;
            });
            return found;
        }

        hasTraitOnMyField(targetTrait) {
            let found = false;
            document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot').forEach(slot => {
                const top = this.getTopCardInSlot(slot);
                const def = this.getCardDef(top);
                if (def && def.traits && def.traits.includes(targetTrait)) found = true;
            });
            return found;
        }

        checkPlayRequirements(cardDef, opts = {}) {
            if (!cardDef) return { ok: true };
            if (this.isSoloTestMode && this.soloTestBypass) return { ok: true };
            if (this.isFirstPlayer !== null && !this.isMyTurn) {
                return { ok: false, reason: '目前是對手的回合！' };
            }
            if (this.currentPhase !== '主要') {
                return { ok: false, reason: `只能在【主要階段】使用卡片！（請先點選右側「主要階段」）` };
            }

            const script = this.getCardScriptById(cardDef.id);
            if (this.cannotPlayHandThisTurn && !opts?.fromRemove) {
                return { ok: false, reason: '本回合受卡片效果限制，無法使用手牌的卡片！' };
            }
            if (script?.raidOnly && !opts?.isRaid) {
                return { ok: false, reason: `【${cardDef.name}】僅能以突襲（レイド）方式登場！` };
            }
            if (script && typeof script.canPlayCard === 'function') {
                const res = script.canPlayCard(this, cardDef, opts);
                if (res === false) return { ok: false, reason: `【${cardDef.name}】未滿足卡片效果的使用／登場限制！` };
                if (res && res.ok === false) return { ok: false, reason: res.reason || `【${cardDef.name}】未滿足使用／登場限制！` };
            }

            const activeAp = this.getActiveApCards().length;
            const costAp = this.getEffectiveApCost(cardDef, opts);
            if (activeAp < costAp) {
                return { ok: false, reason: `行動值 (AP) 不足！需要 ${costAp} AP，目前可用 ${activeAp} AP。（提示：點擊 AP 卡可翻面/轉直立）` };
            }

            const req = cardDef.requiredEnergy || { color: 'NONE', count: 0 };
            const scriptDiscount = (script && typeof script.getEnergyDiscount === 'function') ? (script.getEnergyDiscount(this, cardDef, opts) || 0) : 0;
            const autoDiscount = this.computeAutoEnergyDiscount(cardDef);
            let fieldAuraDiscount = 0;
            this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').forEach(ally => {
                if (this.isCardSilenced(ally)) return;
                const aScr = this.getCardScript(ally);
                if (aScr && typeof aScr.getHandEnergyDiscount === 'function') {
                    fieldAuraDiscount += (aScr.getHandEnergyDiscount(this, ally, cardDef, opts) || 0);
                }
            });
            const pendingDiscount = (this.pendingEnergyDiscounts || []).reduce((sum, d) => {
                if (!d || (d.color && req.color && d.color !== req.color)) return sum;
                return (d.matchFn && d.matchFn(cardDef)) ? (sum + (d.amount || 1)) : sum;
            }, 0);
            const discount = Math.max(scriptDiscount, autoDiscount) + fieldAuraDiscount + pendingDiscount;
            const neededCount = Math.max(0, req.count - discount);
            if (neededCount > 0 && req.color !== 'NONE') {
                const myEn = this.calculateMyEnergy();
                const isAllColor = !!(cardDef.allColor || (window.UAV3Bridge && window.UAV3Bridge.getV3IR(this, cardDef)?.allColor));
                const colorCount = isAllColor ? (myEn.ALL || 0) : (myEn[req.color] || 0);
                if (colorCount < neededCount) {
                    return {
                        ok: false,
                        reason: `能源不足！【${cardDef.name}】需要 ${COLOR_NAMES[req.color]}×${neededCount}，目前僅產生 ${COLOR_NAMES[req.color]}×${colorCount}。（若能源線有雙球卡，可點擊卡槽下方的能源徽章切換為 ×2）`
                    };
                }
            }
            return { ok: true };
        }

        canRaidOntoSlot(raidCardDef, targetSlot, opts = {}) {
            const raidCond = raidCardDef?.compiledRules?.raidCondition;
            if (!raidCond) return false;
            const baseCard = this.getTopCardInSlot(targetSlot);
            if (!baseCard) return false;

            const baseDef = this.getCardDef(baseCard);
            const baseRt = this.getRuntime(baseCard);
            if (!baseDef || baseDef.type !== 'CHARACTER') return false;

            if (baseRt && baseRt.isRaided && targetSlot.querySelectorAll('.card').length > 1) return false;
            if (baseRt && baseRt.cannotBeRaidedThisTurn) return false;
            if (baseRt && baseRt.anyRaidTargetThisTurn) return true;

            const silenced = this.isCardSilenced(baseCard);
            if (!silenced) {
                const baseIr = window.UAV3Bridge ? window.UAV3Bridge.getV3IR(this, baseDef) : null;
                const baseView = window.UAV3Bridge ? window.UAV3Bridge.evalContinuousView(this, baseCard) : null;
                const baseScr = this.getCardScript(baseCard);
                // B1: 通用 Trigger 直接突襲目標旗標（如 UA43BT/SMD-1-058、UAPR/SMD-1-058）
                if (opts.isTrigger && (baseIr?.canBeRaidedByTrigger || baseView?.canBeRaidedByTrigger || baseScr?.canBeRaidedByTrigger)) {
                    return true;
                }
                // 通用「特定角色可突襲於此卡」（如 UA20BT/BCV-1-072 リーベ：〈アスタ〉可突襲）
                const extraRaiders = baseIr?.canBeRaidedBy || baseScr?.canBeRaidedBy;
                if (extraRaiders) {
                    const list = Array.isArray(extraRaiders) ? extraRaiders : [extraRaiders];
                    const rName = (raidCardDef.name || '').replace(/\s+/g, '');
                    const rTraits = Array.isArray(raidCardDef.traits) ? raidCardDef.traits : [];
                    if (list.some(spec => {
                        if (spec && typeof spec === 'object' && spec.traitIncludes) {
                            return rTraits.some(t => String(t).includes(spec.traitIncludes));
                        }
                        const tName = typeof spec === 'string' ? spec : spec?.nameIncludes;
                        return tName && rName.includes(String(tName).replace(/\s+/g, ''));
                    })) return true;
                }
            }

            const baseIr = window.UAV3Bridge ? window.UAV3Bridge.getV3IR(this, baseDef) : null;
            const baseNames = [baseDef.name, ...(Array.isArray(baseIr?.aliases) ? baseIr.aliases : []), ...(Array.isArray(baseDef.aliases) ? baseDef.aliases : [])].filter(Boolean);
            if (raidCond.type === 'NAME') {
                const want = raidCond.target.replace(/\s+/g, '');
                return baseNames.some(n => {
                    const clean = String(n).replace(/\s+/g, '');
                    return clean === want || clean.includes(want);
                });
            }
            if (raidCond.type === 'TRAIT') {
                return Array.isArray(baseDef.traits) && baseDef.traits.includes(raidCond.target);
            }
            return true;
        }

        // B3: 統一場上移動原語（保留突襲堆疊與 BP、記錄 movedThisTurn / movedOutsideMovePhaseThisTurn 並觸發 ON_NON_PHASE_MOVE）
        moveSlotCard(fromSlot, toSlot, { isMovePhase = false } = {}) {
            if (!fromSlot || !toSlot || fromSlot === toSlot) return false;
            const cards = Array.from(fromSlot.querySelectorAll('.card'));
            if (cards.length === 0) return false;
            const topCard = this.getTopCardInSlot(fromSlot) || cards[cards.length - 1];
            const rt = this.getRuntime(topCard);
            const oldTracker = fromSlot.querySelector('.bp-tracker');
            const oldBp = oldTracker ? (parseInt(oldTracker.dataset.bp, 10) || 0) : 0;
            const carryBp = oldBp || (rt?.persistentBp || 0);
            if (oldTracker) updateBpDisplay(fromSlot, 0);

            cards.forEach(c => {
                toSlot.appendChild(c);
                c.style.position = 'absolute';
                c.style.left = '0px';
                c.style.top = '0px';
            });
            if (typeof recalcStacking === 'function') { recalcStacking(fromSlot); recalcStacking(toSlot); }
            if ((toSlot.closest('#my-front-line') || toSlot.closest('#my-energy-line')) && carryBp !== 0) updateBpDisplay(toSlot, carryBp);
            if (rt) {
                rt.movedThisTurn = true;
                rt.moveCountThisTurn = (rt.moveCountThisTurn || 0) + 1;
                if (!isMovePhase) rt.movedOutsideMovePhaseThisTurn = true;
            }
            if (fromSlot.closest('#my-energy-line') && toSlot.closest('#my-front-line') && !this.isCardSilenced(topCard)) {
                const mvSc = this.getCardScript(topCard);
                if (mvSc && typeof mvSc.onMovedToFront === 'function') mvSc.onMovedToFront(this, topCard);
            }
            if (!isMovePhase) {
                this.triggerCardAbilities(topCard, 'ON_NON_PHASE_MOVE');
                this.dispatchFieldTiming('ON_ALLY_NON_PHASE_MOVE', 'onAllyNonPhaseMove', null, { movedCardEl: topCard });
            }
            this.updateEnergyHUD();
            broadcastMyState();
            return true;
        }

        // B3: 統一前後線／雙卡槽換位原語（保留兩側堆疊與 BP 並於非移動階段觸發 ON_NON_PHASE_MOVE）
        swapSlotCards(slotA, slotB, { isMovePhase = false } = {}) {
            if (!slotA || !slotB || slotA === slotB) return false;
            const cardsA = Array.from(slotA.querySelectorAll('.card'));
            const cardsB = Array.from(slotB.querySelectorAll('.card'));
            if (cardsA.length === 0 && cardsB.length === 0) return false;
            const topA = cardsA.length > 0 ? (this.getTopCardInSlot(slotA) || cardsA[cardsA.length - 1]) : null;
            const topB = cardsB.length > 0 ? (this.getTopCardInSlot(slotB) || cardsB[cardsB.length - 1]) : null;
            const rtA = topA ? this.getRuntime(topA) : null;
            const rtB = topB ? this.getRuntime(topB) : null;
            const tA = slotA.querySelector('.bp-tracker');
            const tB = slotB.querySelector('.bp-tracker');
            const bpA = tA ? (parseInt(tA.dataset.bp, 10) || 0) : (rtA?.persistentBp || 0);
            const bpB = tB ? (parseInt(tB.dataset.bp, 10) || 0) : (rtB?.persistentBp || 0);
            if (tA) updateBpDisplay(slotA, 0);
            if (tB) updateBpDisplay(slotB, 0);

            cardsA.forEach(c => { slotB.appendChild(c); c.style.position = 'absolute'; c.style.left = '0px'; c.style.top = '0px'; });
            cardsB.forEach(c => { slotA.appendChild(c); c.style.position = 'absolute'; c.style.left = '0px'; c.style.top = '0px'; });
            if (typeof recalcStacking === 'function') { recalcStacking(slotA); recalcStacking(slotB); }
            if ((slotB.closest('#my-front-line') || slotB.closest('#my-energy-line')) && bpA !== 0) updateBpDisplay(slotB, bpA);
            if ((slotA.closest('#my-front-line') || slotA.closest('#my-energy-line')) && bpB !== 0) updateBpDisplay(slotA, bpB);
            if (rtA) { rtA.movedThisTurn = true; rtA.moveCountThisTurn = (rtA.moveCountThisTurn || 0) + 1; if (!isMovePhase) rtA.movedOutsideMovePhaseThisTurn = true; }
            if (rtB) { rtB.movedThisTurn = true; rtB.moveCountThisTurn = (rtB.moveCountThisTurn || 0) + 1; if (!isMovePhase) rtB.movedOutsideMovePhaseThisTurn = true; }
            if (topA && slotA.closest('#my-energy-line') && slotB.closest('#my-front-line') && !this.isCardSilenced(topA)) {
                const scA = this.getCardScript(topA);
                if (scA && typeof scA.onMovedToFront === 'function') scA.onMovedToFront(this, topA);
            }
            if (topB && slotB.closest('#my-energy-line') && slotA.closest('#my-front-line') && !this.isCardSilenced(topB)) {
                const scB = this.getCardScript(topB);
                if (scB && typeof scB.onMovedToFront === 'function') scB.onMovedToFront(this, topB);
            }
            if (!isMovePhase) {
                if (topA) this.triggerCardAbilities(topA, 'ON_NON_PHASE_MOVE');
                if (topB) this.triggerCardAbilities(topB, 'ON_NON_PHASE_MOVE');
                this.dispatchFieldTiming('ON_ALLY_NON_PHASE_MOVE', 'onAllyNonPhaseMove', null, { movedCardEl: topA || topB });
            }
            this.updateEnergyHUD();
            broadcastMyState();
            return true;
        }

        interceptCardDrop(cards, dropZone, action, originalParent, endX, defaultFinalizeFn) {
            if (!this.enabled || !cards || cards.length === 0 || !dropZone || action === 'cancel') {
                defaultFinalizeFn(cards, dropZone, action, originalParent, endX);
                this.updateEnergyHUD();
                return;
            }

            const fromHand = originalParent && originalParent.id === 'my-hand-area';
            const fromRemove = originalParent && originalParent.id === 'my-remove-area';
            const fromFront = originalParent && originalParent.closest('#my-front-line');
            const fromEnergy = originalParent && originalParent.closest('#my-energy-line');
            const toFront = dropZone.closest('#my-front-line');
            const toEnergy = dropZone.closest('#my-energy-line');
            const toOutside = dropZone.id === 'my-outside-area';
            const toRemove = dropZone.id === 'my-remove-area';

            // 若從場上拖曳多張疊牌（突襲堆疊），頂部卡片才是代表該角色的 mainCard（而非底部突襲元）
            const mainCard = ((fromFront || fromEnergy) && cards.length > 1) ? cards[cards.length - 1] : cards[0];
            const def = this.getCardDef(mainCard);
            if (!def) {
                defaultFinalizeFn(cards, dropZone, action, originalParent, endX);
                this.updateEnergyHUD();
                return;
            }
            const allowRemovePlay = fromRemove && this.canPlayCardFromRemove(mainCard, def);

            // 嚴格競技模式防護：禁止從牌組／場外／生命區／移除區手動拉牌（允許規則授權之移除區登場），並禁止非移動階段手動移動場上角色
            if (this.strictMode) {
                const fromRestricted = originalParent && (
                    originalParent.id === 'my-deck-area' ||
                    originalParent.id === 'my-outside-area' ||
                    originalParent.id === 'my-life-area' ||
                    (originalParent.id === 'my-remove-area' && !allowRemovePlay)
                );
                if (fromRestricted) {
                    showSysMsg('嚴格競技模式：禁止直接從牌組／場外／生命／移除區手動拉牌');
                    defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                    return;
                }
                if ((fromFront || fromEnergy) && (toFront || toEnergy) && originalParent !== dropZone && this.currentPhase !== '移動') {
                    showSysMsg('嚴格競技模式：只能在【移動階段】移動場上角色');
                    defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                    return;
                }
                if ((fromFront || fromEnergy) && !toFront && !toEnergy) {
                    showSysMsg('嚴格競技模式：禁止手動將場上角色拖離場地（請由規則效果處理）');
                    defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                    return;
                }
            }

            // A. 場上移動（解除階段硬鎖，確保主要/戰鬥階段的移動效果與手動換位皆可順利操作）
            if ((fromFront || fromEnergy) && (toFront || toEnergy) && originalParent !== dropZone) {
                // 確保同一卡槽內的突襲基底／裏側墊底卡一律跟著頂部角色一起移動，絕不分離
                const leftoverUnder = Array.from(originalParent.querySelectorAll('.card')).filter(c => !cards.includes(c));
                const moveStack = leftoverUnder.length > 0 ? [...leftoverUnder, ...cards] : cards;
                const stackTop = moveStack[moveStack.length - 1];
                const stackDef = this.getCardDef(stackTop) || def;
                const moveRt = this.getRuntime(stackTop);
                const moveV3 = window.UAV3Bridge ? window.UAV3Bridge.evalContinuousView(this, stackTop) : null;
                if (moveV3?.cannotMove || moveRt?.tempKeywords?.CANNOT_MOVE || moveRt?.persistentKeywords?.CANNOT_MOVE) {
                    showSysMsg(`【${stackDef.name}】目前受「無法移動」效果影響！`);
                    defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                    return;
                }
                if (this.currentPhase === '移動' && this.myCurrentTurnMoveRule?.forbidEnergyToFront && fromEnergy && toFront) {
                    showSysMsg('本回合受對手效果限制，移動階段無法從能源線移動至前線！');
                    defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                    return;
                }

                if (toFront && !fromFront && this.isCardBlockedFromFront(stackTop, stackDef)) {
                    showSysMsg(`【${stackDef.name}】依卡片效果無法移動至前線！`);
                    defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                    return;
                }
                if (toEnergy && !fromEnergy && this.getCardScript(stackTop)?.cannotPlayEnergy) {
                    showSysMsg(`【${stackDef.name}】依卡片效果無法移動至能源線！`);
                    defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                    return;
                }
                const moveGuardScr = this.isCardSilenced(stackTop) ? null : this.getCardScript(stackTop);
                if (moveGuardScr && typeof moveGuardScr.canMoveNow === 'function' && !moveGuardScr.canMoveNow(this, stackTop, this.currentPhase === '移動')) {
                    showSysMsg(`【${stackDef.name}】依卡片效果目前無法移動！`);
                    defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                    return;
                }
                const allyGrantsStep = this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').some(ally => {
                    if (ally === stackTop || this.isCardSilenced(ally)) return false;
                    const aScr = this.getCardScript(ally);
                    if (aScr && typeof aScr.grantsStepToOthers === 'function' && aScr.grantsStepToOthers(this, ally, stackTop)) return true;
                    if (window.UAV3Bridge && window.UAV3Bridge.evalContinuousView(this, ally).grantStepToOthers) return true;
                    return false;
                });
                const hasStep = !!(stackDef.keywords?.includes('ステップ') || stackDef.compiledRules?.staticKeywords?.step || moveV3?.step || moveRt?.tempKeywords?.STEP || moveRt?.persistentKeywords?.STEP || allyGrantsStep || this.myCurrentTurnMoveRule?.allowFrontToEnergy);
                const existingCards = Array.from(dropZone.querySelectorAll('.card'));
                if (existingCards.length > 0) {
                    // 目標卡槽已有卡片：若是 [ステップ] 退回能源線則自動互換；否則開啟疊牌／交換選單
                    if (fromFront && toEnergy && hasStep && this.currentPhase === '移動') {
                        const targetTop = this.getTopCardInSlot(dropZone);
                        if (this.getCardDef(targetTop)?.type === 'CHARACTER') {
                            if (this.isCardBlockedFromFront(targetTop, this.getCardDef(targetTop))) {
                                showSysMsg(`【${this.getCardDef(targetTop)?.name}】無法移動至前線！`);
                                defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                                return;
                            }
                            const oldTr = originalParent.querySelector('.bp-tracker');
                            const dstTr = dropZone.querySelector('.bp-tracker');
                            const bpFrom = oldTr ? (parseInt(oldTr.dataset.bp, 10) || 0) : (moveRt?.persistentBp || 0);
                            const tgtRt = this.getRuntime(targetTop);
                            const bpDst = dstTr ? (parseInt(dstTr.dataset.bp, 10) || 0) : (tgtRt?.persistentBp || 0);
                            if (oldTr) updateBpDisplay(originalParent, 0);
                            if (dstTr) updateBpDisplay(dropZone, 0);
                            existingCards.forEach(ec => originalParent.appendChild(ec));
                            recalcStacking(originalParent);
                            showSysMsg('發動 [ステップ]：已與能源線的角色互換位置！');
                            defaultFinalizeFn(moveStack, dropZone, 'default', originalParent, endX);
                            if (bpFrom !== 0) updateBpDisplay(dropZone, bpFrom);
                            if (bpDst !== 0) updateBpDisplay(originalParent, bpDst);
                            if (moveRt) moveRt.movedThisTurn = true;
                            if (tgtRt) tgtRt.movedThisTurn = true;
                            this.updateEnergyHUD();
                            return;
                        }
                    }
                    this.promptOverlayPlacementMenu(moveStack, stackTop, stackDef, dropZone, originalParent, endX, defaultFinalizeFn, false);
                    return;
                }

                const isMovePhase = (this.currentPhase === '移動');
                if (!isMovePhase) {
                    showSysMsg(`非移動階段移動：【${stackDef.name}】（視為效果移動）`);
                } else if (fromFront && toEnergy) {
                    if (!hasStep) {
                        showSysMsg(`【${stackDef.name}】已退回能源線（若非卡片效果，請注意需具備 [ステップ]）`);
                    }
                }
                const oldTracker = originalParent.querySelector('.bp-tracker');
                const oldBp = oldTracker ? (parseInt(oldTracker.dataset.bp, 10) || 0) : 0;
                const carryBp = oldBp || (moveRt?.persistentBp || 0);
                if (oldTracker) updateBpDisplay(originalParent, 0);
                defaultFinalizeFn(moveStack, dropZone, 'default', originalParent, endX);
                if ((toFront || toEnergy) && carryBp !== 0) updateBpDisplay(dropZone, carryBp);
                if (moveRt) {
                    moveRt.movedThisTurn = true;
                    moveRt.moveCountThisTurn = (moveRt.moveCountThisTurn || 0) + 1;
                    if (!isMovePhase) moveRt.movedOutsideMovePhaseThisTurn = true;
                }
                if (fromEnergy && toFront && !this.isCardSilenced(stackTop)) {
                    const mvSc = this.getCardScript(stackTop);
                    if (mvSc && typeof mvSc.onMovedToFront === 'function') mvSc.onMovedToFront(this, stackTop);
                }
                if (!isMovePhase) {
                    this.triggerCardAbilities(stackTop, 'ON_NON_PHASE_MOVE');
                    this.dispatchFieldTiming('ON_ALLY_NON_PHASE_MOVE', 'onAllyNonPhaseMove', null, { movedCardEl: stackTop });
                }
                this.updateEnergyHUD();
                return;
            }

            // B. 場上移至移除區（允許效果移至移除區，並自動拆解底下突襲元至場外）
            if ((fromFront || fromEnergy) && toRemove) {
                const leftoverUnder = Array.from(originalParent.querySelectorAll('.card')).filter(c => !cards.includes(c));
                const fullStack = [...leftoverUnder, ...cards];
                if (fullStack.length > 1) {
                    const topCard = fullStack[fullStack.length - 1];
                    const underCards = fullStack.slice(0, fullStack.length - 1);
                    const outsideArea = document.getElementById('my-outside-area');
                    underCards.forEach(uc => this.moveCardToZone(uc, outsideArea));
                    defaultFinalizeFn([topCard], dropZone, action, originalParent, endX);
                } else {
                    defaultFinalizeFn(cards, dropZone, action, originalParent, endX);
                }
                this.updateEnergyHUD();
                return;
            }

            // C. 突襲疊牌離場拆解（無論單卡或整疊拖離場上，底下卡片皆依規則送至場外）
            if ((fromFront || fromEnergy) && !toFront && !toEnergy) {
                if (dropZone.id === 'my-hand-area' && def.type === 'CHARACTER') {
                    this.bouncedCharThisTurn = true;
                }
                const leftoverUnder = Array.from(originalParent.querySelectorAll('.card')).filter(c => !cards.includes(c));
                const fullStack = [...leftoverUnder, ...cards];
                if (fullStack.length > 1) {
                    const topCard = fullStack[fullStack.length - 1];
                    const underCards = fullStack.slice(0, fullStack.length - 1);
                    const outsideArea = document.getElementById('my-outside-area');
                    underCards.forEach(uc => this.moveCardToZone(uc, outsideArea));
                    defaultFinalizeFn([topCard], dropZone, action, originalParent, endX);
                    this.updateEnergyHUD();
                    return;
                }
            }

            // D. 從非場上區域（手牌／場外／檢索等）覆蓋到已有卡片的場上卡槽：統一跳出「突襲／正表放上／背表放下／正表放下」選單
            if ((toFront || toEnergy) && dropZone.querySelectorAll('.card').length > 0) {
                this.promptOverlayPlacementMenu(cards, mainCard, def, dropZone, originalParent, endX, defaultFinalizeFn, fromHand || allowRemovePlay);
                return;
            }

            // E. 從手牌（或受規則授權之移除區，如 MMM-1-002 圓神）打出至空白卡槽或場外（事件卡）
            if ((fromHand || allowRemovePlay) && (toFront || toEnergy || toOutside)) {
                const playOpts = { fromRemove: allowRemovePlay };
                if (def.type === 'EVENT') {
                    const check = this.checkPlayRequirements(def, playOpts);
                    if (!check.ok) {
                        showSysMsg(`${check.reason}`);
                        defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                        return;
                    }
                    this.payApForCard(def, playOpts);
                    this.recordUsedEvent(def);
                    const outsideArea = document.getElementById('my-outside-area');
                    defaultFinalizeFn(cards, outsideArea, 'default', originalParent, endX);
                    sendSystemChat(`[規則引擎] 對手使用了事件卡【${def.name}】！`);
                    this.triggerCardAbilities(mainCard, 'CONTINUOUS');
                    this.updateEnergyHUD();
                    return;
                }

                if (def.type === 'FIELD' && toFront) {
                    showSysMsg('根據規則：場域卡（Field）無法在前線登場，請放置於能源線！');
                    defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                    return;
                }

                if (toFront && this.isCardBlockedFromFront(mainCard, def)) {
                    showSysMsg(`【${def.name}】依卡片效果無法於前線登場，請放置於能源線！`);
                    defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                    return;
                }
                if (toEnergy && this.getCardScriptById(def.id)?.cannotPlayEnergy) {
                    showSysMsg(`【${def.name}】依卡片效果無法於能源線登場，請放置於前線！`);
                    defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                    return;
                }

                const check = this.checkPlayRequirements(def, playOpts);
                if (!check.ok) {
                    showSysMsg(`${check.reason}`);
                    defaultFinalizeFn(cards, null, 'cancel', originalParent, endX);
                    return;
                }

                this.completeNormalPlay(cards, mainCard, def, dropZone, originalParent, endX, defaultFinalizeFn, playOpts);
                return;
            }

            defaultFinalizeFn(cards, dropZone, action, originalParent, endX);
            this.updateEnergyHUD();
        }

        promptOverlayPlacementMenu(cards, mainCard, def, dropZone, originalParent, endX, defaultFinalizeFn, isFromHand) {
            const toFront = !!dropZone.closest('#my-front-line');
            const isEnergySlot = !!dropZone.closest('#my-energy-line');
            const existingCards = Array.from(dropZone.querySelectorAll('.card'));
            const emptyFrontSlot = Array.from(document.querySelectorAll('#my-front-line .slot')).find(s => s.querySelectorAll('.card').length === 0);
            const canRaid = isFromHand && this.canRaidOntoSlot(def, dropZone);
            const playCheck = isFromHand ? this.checkPlayRequirements(def) : { ok: false };

            const buttons = [];

            // 1. 突襲選項：只要此卡具備突襲條件（或為突襲角色），都提供突襲選項
            const isRaidCard = !!(def?.compiledRules?.raidCondition || (def?.effectText && def.effectText.includes('[レイド]')));
            if (canRaid && playCheck.ok) {
                if (isEnergySlot && emptyFrontSlot) {
                    buttons.push({
                        label: '突襲並移至前線（支付 AP）',
                        color: '#e67e22',
                        onClick: () => this.executeRaidSummon(mainCard, def, dropZone, true, originalParent, endX, defaultFinalizeFn)
                    });
                }
                buttons.push({
                    label: '突襲（支付 AP）',
                    color: '#c1596f',
                    onClick: () => this.executeRaidSummon(mainCard, def, dropZone, false, originalParent, endX, defaultFinalizeFn)
                });
            } else if (isRaidCard) {
                if (isEnergySlot && emptyFrontSlot) {
                    buttons.push({
                        label: '突襲並移至前線（不支付 AP）',
                        color: '#e67e22',
                        onClick: () => this.executeRaidSummon(mainCard, def, dropZone, true, originalParent, endX, defaultFinalizeFn, true)
                    });
                }
                buttons.push({
                    label: '突襲（不支付 AP）',
                    color: '#c1596f',
                    onClick: () => this.executeRaidSummon(mainCard, def, dropZone, false, originalParent, endX, defaultFinalizeFn, true)
                });
            }

            // 2. 滿 4 張覆蓋登場選項
            if (isFromHand && playCheck.ok) {
                const lineSelector = toFront ? '#my-front-line .slot' : '#my-energy-line .slot';
                let occupied = 0;
                document.querySelectorAll(lineSelector).forEach(s => {
                    if (s.querySelectorAll('.card').length > 0) occupied++;
                });
                if (occupied >= 4) {
                    buttons.push({
                        label: '移除原卡並登場（支付 AP）',
                        color: '#d35400',
                        onClick: () => {
                            const removeArea = document.getElementById('my-remove-area');
                            const topOld = existingCards[existingCards.length - 1];
                            const underOld = existingCards.slice(0, existingCards.length - 1);
                            this.moveCardToZone(topOld, removeArea);
                            underOld.forEach(uc => this.moveCardToZone(uc, document.getElementById('my-outside-area')));
                            this.completeNormalPlay(cards, mainCard, def, dropZone, originalParent, endX, defaultFinalizeFn);
                        }
                    });
                }
            }

            // 3. 場上卡片互相交換位置（若從場上另一格拖來）
            if (!isFromHand && originalParent && (originalParent.closest('#my-front-line') || originalParent.closest('#my-energy-line'))) {
                buttons.push({
                    label: '與此格角色互換位置',
                    color: '#4f9678',
                    onClick: () => {
                        existingCards.forEach(ec => originalParent.appendChild(ec));
                        recalcStacking(originalParent);
                        defaultFinalizeFn(cards, dropZone, 'default', originalParent, endX);
                        this.updateEnergyHUD();
                    }
                });
            }

            // 4. 完整保留原本的疊牌選項（正表放上／背表放下／正表放下，不扣 AP，供各種效果使用）
            buttons.push({
                label: '表側置於上方',
                color: '#6c93c7',
                onClick: () => {
                    defaultFinalizeFn(cards, dropZone, 'top-faceup', originalParent, endX);
                    this.updateEnergyHUD();
                }
            });
            buttons.push({
                label: '裏側置於下方',
                color: '#5c6bc0',
                onClick: () => {
                    defaultFinalizeFn(cards, dropZone, 'bottom-facedown', originalParent, endX);
                    this.updateEnergyHUD();
                }
            });
            buttons.push({
                label: '表側置於下方',
                color: '#7e57c2',
                onClick: () => {
                    defaultFinalizeFn(cards, dropZone, 'bottom-faceup', originalParent, endX);
                    this.updateEnergyHUD();
                }
            });
            const rawFinalize = this._rawFinalizeDrop || defaultFinalizeFn;
            const doCancelDrop = () => {
                this._pendingDropCancel = null;
                rawFinalize(cards, null, 'cancel', originalParent, endX);
                this.updateEnergyHUD();
            };

            buttons.push({
                label: '取消',
                color: '#7f8c8d',
                onClick: doCancelDrop
            });

            const wrappedButtons = buttons.map(b => ({
                ...b,
                onClick: () => {
                    this._pendingDropCancel = null;
                    b.onClick();
                }
            }));

            this.promptModal({
                title: `放置方式：${def?.name || '卡片'}`, 
                desc: canRaid && !playCheck.ok
                    ? `（提示：目前無法消耗 AP 突襲：${playCheck.reason}，仍可選擇下方手動疊放方式）`
                    : `請選擇要如何將此卡放置於該卡槽：`,
                cards: [],
                customButtons: wrappedButtons
            });
            cards.forEach(c => { if (c && c.style) c.style.pointerEvents = 'none'; });
            this._pendingDropCancel = doCancelDrop;
        }

        isCardBlockedFromFront(cardEl, def) {
            if (!def) return false;
            const script = this.getCardScriptById(def.id);
            if (script && script.cannotPlayFront) return true;
            if (def.effectText && /フロントLに〔登場・移動〕できない/.test(def.effectText)) return true;
            if (window.UAV3Bridge) {
                const v3v = cardEl ? window.UAV3Bridge.evalContinuousView(this, cardEl) : null;
                if (v3v && v3v.cannotMoveToFront) return true;
                const ir = window.UAV3Bridge.getV3IR(this, def);
                if (ir && ir.cannotPlayFront) return true;
            }
            return false;
        }

        consumePendingEnergyDiscount(cardDef) {
            if (!cardDef || !this.pendingEnergyDiscounts || this.pendingEnergyDiscounts.length === 0) return;
            const reqCol = cardDef.requiredEnergy?.color || 'NONE';
            const idx = this.pendingEnergyDiscounts.findIndex(d => (!d.color || d.color === reqCol) && d.matchFn && d.matchFn(cardDef));
            if (idx !== -1) {
                const disc = this.pendingEnergyDiscounts.splice(idx, 1)[0];
                if (disc.desc) showSysMsg(`已套用能源減免效果（${disc.desc}）`);
            }
        }

        completeNormalPlay(cards, mainCard, def, dropZone, originalParent, endX, defaultFinalizeFn, playOpts = {}) {
            this.consumePendingEnergyDiscount(def);
            this.payApForCard(def, playOpts);
            if (this.isCardTreatedAsEvent(def)) {
                this.recordUsedEvent(def);
            }
            defaultFinalizeFn(cards, dropZone, 'default', originalParent, endX);

            const rt = this.getRuntime(mainCard);
            rt.enteredThisTurn = true;
            rt.isRaided = false;
            if (playOpts.fromRemove || originalParent?.id === 'my-remove-area') rt.enteredFromRemove = true;
            this.recordCardEntered(mainCard, def, originalParent?.id || '');

            if ((def.compiledRules && def.compiledRules.entersActive) || (window.UAV3Bridge && window.UAV3Bridge.cardEntersActive(this, def))) {
                mainCard.classList.remove('rest');
            } else {
                mainCard.classList.add('rest');
            }

            sendSystemChat(`[規則引擎] 對手消耗 ${def.apCost} AP 登場了【${def.name}】。`);
            this.triggerCardAbilities(mainCard, 'ON_PLAY');
            this.updateEnergyHUD();
            broadcastMyState();
        }

        promptRaidConfirmation(cardEl, def, targetSlot, originalParent, endX, defaultFinalizeFn) {
            const isEnergySlot = !!targetSlot.closest('#my-energy-line');
            const emptyFrontSlot = Array.from(document.querySelectorAll('#my-front-line .slot')).find(s => s.querySelectorAll('.card').length === 0);

            const buttons = [
                {
                    label: '⚡ 發動突襲 (レイド：活動狀態疊放)',
                    color: '#c1596f',
                    onClick: () => {
                        this.executeRaidSummon(cardEl, def, targetSlot, false, originalParent, endX, defaultFinalizeFn);
                    }
                }
            ];

            if (isEnergySlot && emptyFrontSlot) {
                buttons.unshift({
                    label: '🚀 突襲並直接移至【前線】！',
                    color: '#e67e22',
                    onClick: () => {
                        this.executeRaidSummon(cardEl, def, targetSlot, true, originalParent, endX, defaultFinalizeFn);
                    }
                });
            }

            const rawFinalize = this._rawFinalizeDrop || defaultFinalizeFn;
            const doCancelRaid = () => {
                this._pendingDropCancel = null;
                rawFinalize([cardEl], null, 'cancel', originalParent, endX);
                this.updateEnergyHUD();
            };

            buttons.push({
                label: '✋ 不突襲，取消放置',
                color: '#7f8c8d',
                onClick: doCancelRaid
            });

            const wrappedButtons = buttons.map(b => ({
                ...b,
                onClick: () => {
                    this._pendingDropCancel = null;
                    b.onClick();
                }
            }));

            this.promptModal({
                title: `突襲宣言：【${def.name}】`,
                desc: `偵測到合法突襲目標！請選擇登場方式：\n（規則：突襲後將轉為活動狀態，且基底卡原有的效果與BP增減將失效）`,
                cards: [],
                customButtons: wrappedButtons
            });
            if (cardEl && cardEl.style) cardEl.style.pointerEvents = 'none';
            this._pendingDropCancel = doCancelRaid;
        }

        executeRaidSummon(cardEl, def, targetSlot, moveToFront, originalParent, endX, defaultFinalizeFn, isFreeFromTrigger = false, onComplete = null) {
            const baseCardUnder = this.getTopCardInSlot(targetSlot);
            if (!isFreeFromTrigger) {
                this.consumePendingEnergyDiscount(def);
                this.payApForCard(def, { isRaid: true, fromRemove: originalParent?.id === 'my-remove-area' });
                if (this.isCardTreatedAsEvent(def)) {
                    this.recordUsedEvent(def);
                }
            }
            updateBpDisplay(targetSlot, 0);

            const rawFinalize = this._rawFinalizeDrop || defaultFinalizeFn;
            rawFinalize([cardEl], targetSlot, 'top-faceup', originalParent, endX);
            if (baseCardUnder) {
                const baseScript = this.getCardScript(baseCardUnder);
                if (!this.isCardSilenced(baseCardUnder) && baseScript && typeof baseScript.onRaided === 'function') {
                    baseScript.onRaided(this, baseCardUnder, cardEl);
                }
            }
            cardEl.classList.remove('rest', 'is-flipped');

            const rt = this.getRuntime(cardEl);
            rt.enteredThisTurn = true;
            rt.isRaided = true;
            if (originalParent?.id === 'my-remove-area') rt.enteredFromRemove = true;
            this.recordCardEntered(cardEl, def, originalParent?.id || '');

            if (moveToFront) {
                const emptyFrontSlot = Array.from(document.querySelectorAll('#my-front-line .slot')).find(s => s.querySelectorAll('.card').length === 0);
                if (emptyFrontSlot) {
                    Array.from(targetSlot.querySelectorAll('.card')).forEach(c => emptyFrontSlot.appendChild(c));
                    recalcStacking(emptyFrontSlot);
                }
            }

            sendSystemChat(`[規則引擎] 對手發動了【${def.name}】的突襲（レイド）！`);
            if (typeof window.playCardEffectAnim === 'function') {
                const displayName = window.UAUtils ? window.UAUtils.getDisplayName(def) : def.name;
                window.playCardEffectAnim({
                    cardEl,
                    cardName: displayName,
                    badgeText: 'RAID 突襲',
                    subText: moveToFront ? '直立登場並進駐前線' : '直立突襲登場',
                    accentColor: '#ffd166',
                    isOpponent: false
                });
            }
            this.updateEnergyHUD();
            broadcastMyState();
            this.triggerCardAbilities(cardEl, 'ON_PLAY', onComplete);
        }

        // ==================== 逗號時序效果佇列執行器 ====================

        renderKeywordBadgesOnBoard() {
            document.querySelectorAll('.eng-kw-badges').forEach(b => b.remove());
            if (!this.enabled) return;

            document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot, #opp-front-line .slot, #opp-energy-line .slot').forEach(slot => {
                const isOppSlot = slot.id.startsWith('opp-');
                const topCard = this.getTopCardInSlot(slot);
                if (!topCard) return;

                let badges = [];
                if (isOppSlot && this.oppSyncedKeywords && Array.isArray(this.oppSyncedKeywords[slot.id])) {
                    badges = this.oppSyncedKeywords[slot.id];
                } else {
                    if (topCard.classList.contains('is-flipped')) return;
                    const def = this.getCardDef(topCard);
                    if (!def || def.type !== 'CHARACTER') return;
                    badges = this.computeBadgesForCard(topCard);
                }

                if (badges.length === 0) return;

                const wrap = document.createElement('div');
                wrap.className = 'eng-kw-badges';
                wrap.style.cssText = `
                    position: absolute; bottom: 4px; left: 2px; right: 2px;
                    display: flex; flex-wrap: wrap; gap: 2px; justify-content: center;
                    z-index: 1120; pointer-events: none;
                `;
                badges.forEach(b => {
                    const tag = document.createElement('span');
                    tag.innerText = b.text;
                    tag.style.cssText = `
                        background: ${b.bg}; color: #fff; font-size: 10px; font-weight: 900;
                        padding: 1px 4px; border-radius: 4px; border: 1px solid rgba(255,255,255,0.7);
                        box-shadow: 0 1px 3px rgba(0,0,0,0.9); white-space: nowrap;
                    `;
                    wrap.appendChild(tag);
                });
                slot.appendChild(wrap);
            });
            this.refreshAllSlotBpDisplays();
        }

        renderFieldActionOverlayButtons() {
            document.querySelectorAll('.eng-card-btn').forEach(b => b.remove());
            this.renderKeywordBadgesOnBoard();
            if (!this.enabled || !this.isMyTurn) return;

            if (this.currentPhase === '主要') {
                document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot').forEach(slot => {
                    const topCard = this.getTopCardInSlot(slot);
                    if (!topCard || this.isCardSilenced(topCard)) return;
                    const def = this.getCardDef(topCard);
                    const rt = this.getRuntime(topCard);
                    if (!def || !def.parsedAbilities) return;

                    const isFront = !!slot.closest('#my-front-line');
                    const isEnergy = !!slot.closest('#my-energy-line');

                    const script = this.getCardScript(topCard);
                    if (script && typeof script.onActivateMain === 'function') {
                        const raidOk = !script.requireRaided || !!rt.isRaided;
                        const canAct = raidOk && (typeof script.canActivateMain === 'function' ? script.canActivateMain(this, topCard, slot) : true);
                        if (canAct) {
                            const btn = document.createElement('button');
                            btn.className = 'eng-card-btn';
                            btn.innerText = '起動メイン';
                            btn.style.cssText = `
                                position: absolute; top: 10px; left: 50%; transform: translateX(-50%);
                                width: 92%; background: linear-gradient(135deg, #f39c12, #d35400); color: #fff;
                                border: 2px solid #fff; border-radius: 8px; padding: 8px 6px;
                                font-size: 14px; font-weight: 900; cursor: pointer; z-index: 1200;
                                box-shadow: 0 4px 12px rgba(0,0,0,0.9); white-space: nowrap;
                            `;
                            btn.onclick = (e) => {
                                e.stopPropagation();
                                this.notifyActivatedMain();
                                script.onActivateMain(this, topCard, slot, () => {
                                    this.updateEnergyHUD();
                                    broadcastMyState();
                                });
                            };
                            slot.appendChild(btn);
                        }
                        return;
                    }

                    if (window.UAV3Bridge) {
                        const v3Mains = window.UAV3Bridge.getV3MainAbilities(this, topCard);
                        if (Array.isArray(v3Mains)) {
                            v3Mains.forEach((item) => {
                                const btn = document.createElement('button');
                                btn.className = 'eng-card-btn';
                                btn.innerText = '起動メイン';
                                btn.style.cssText = `
                                    position: absolute; top: 10px; left: 50%; transform: translateX(-50%);
                                    width: 92%; background: linear-gradient(135deg, #f39c12, #d35400); color: #fff;
                                    border: 2px solid #fff; border-radius: 8px; padding: 8px 6px;
                                    font-size: 14px; font-weight: 900; cursor: pointer; z-index: 1200;
                                    box-shadow: 0 4px 12px rgba(0,0,0,0.9); white-space: nowrap;
                                `;
                                btn.onclick = (e) => {
                                    e.stopPropagation();
                                    this.notifyActivatedMain();
                                    window.UAV3Bridge.activateV3MainAbility(this, topCard, item);
                                };
                                slot.appendChild(btn);
                            });
                            return;
                        }
                    }

                    const mainAbilities = def.parsedAbilities.filter(a => {
                        if (!a.timings.includes('ACTIVATE_MAIN')) return false;
                        if (a.requireRaided && !rt.isRaided) return false;
                        if (a.requireFrontLine && !isFront) return false;
                        if (a.requireEnergyLine && !isEnergy) return false;
                        return true;
                    });

                    if (mainAbilities.length === 0 && window.UAV3Bridge && typeof window.UAV3Bridge.getV3MainAbilitiesFallback === 'function') {
                        const fbMains = window.UAV3Bridge.getV3MainAbilitiesFallback(this, topCard);
                        if (Array.isArray(fbMains) && fbMains.length > 0) {
                            fbMains.forEach((item) => {
                                const btn = document.createElement('button');
                                btn.className = 'eng-card-btn';
                                btn.innerText = '起動メイン';
                                btn.style.cssText = `
                                    position: absolute; top: 10px; left: 50%; transform: translateX(-50%);
                                    width: 92%; background: linear-gradient(135deg, #f39c12, #d35400); color: #fff;
                                    border: 2px solid #fff; border-radius: 8px; padding: 8px 6px;
                                    font-size: 14px; font-weight: 900; cursor: pointer; z-index: 1200;
                                    box-shadow: 0 4px 12px rgba(0,0,0,0.9); white-space: nowrap;
                                `;
                                btn.onclick = (e) => {
                                    e.stopPropagation();
                                    this.notifyActivatedMain();
                                    window.UAV3Bridge.activateV3MainAbility(this, topCard, item);
                                };
                                slot.appendChild(btn);
                            });
                            return;
                        }
                    }

                    mainAbilities.forEach((ab) => {
                        if (ab.oncePerTurn && rt.usedOncePerTurn) return;
                        if (ab.costs.some(c => c.type === 'REST_SELF') && topCard.classList.contains('rest')) return;
                        const btn = document.createElement('button');
                        btn.className = 'eng-card-btn';
                        btn.innerText = '起動メイン';
                        btn.style.cssText = `
                            position: absolute; top: 10px; left: 50%; transform: translateX(-50%);
                            width: 92%; background: linear-gradient(135deg, #f39c12, #d35400); color: #fff;
                            border: 2px solid #fff; border-radius: 8px; padding: 8px 6px;
                            font-size: 14px; font-weight: 900; cursor: pointer; z-index: 1200;
                            box-shadow: 0 4px 12px rgba(0,0,0,0.9); white-space: nowrap;
                        `;
                        btn.onclick = (e) => {
                            e.stopPropagation();
                            this.activateMainAbility(topCard, ab, slot);
                        };
                        slot.appendChild(btn);
                    });
                });

                // 手牌［起動メイン］卡片（如 UA40BT/REZ-1-047 リカード・ウェルキン）
                document.querySelectorAll('#my-hand-area .card').forEach(cardEl => {
                    const script = this.getCardScript(cardEl);
                    if (!script || typeof script.onActivateFromHand !== 'function') return;
                    const canAct = typeof script.canActivateFromHand === 'function' ? script.canActivateFromHand(this, cardEl) : true;
                    if (!canAct) return;
                    const btn = document.createElement('button');
                    btn.className = 'eng-card-btn';
                    btn.innerText = '手牌起動';
                    btn.style.cssText = `
                        position: absolute; top: 6px; left: 50%; transform: translateX(-50%);
                        width: 92%; background: linear-gradient(135deg, #2980b9, #1f618d); color: #fff;
                        border: 2px solid #fff; border-radius: 8px; padding: 5px 4px;
                        font-size: 12px; font-weight: 900; cursor: pointer; z-index: 1200;
                        box-shadow: 0 4px 10px rgba(0,0,0,0.9); white-space: nowrap;
                    `;
                    btn.onclick = (e) => {
                        e.stopPropagation();
                        script.onActivateFromHand(this, cardEl, () => {
                            this.updateEnergyHUD();
                            broadcastMyState();
                        });
                    };
                    cardEl.appendChild(btn);
                });

                // 場外［起動メイン］卡片（如 UA51BT/SLG-1-019 水篠 旬）
                const outsideAreaEl = document.getElementById('my-outside-area');
                if (outsideAreaEl) {
                    const outsideActCards = Array.from(outsideAreaEl.querySelectorAll('.card')).filter(cardEl => {
                        const script = this.getCardScript(cardEl);
                        if (!script || typeof script.onActivateFromOutside !== 'function') return false;
                        return typeof script.canActivateFromOutside === 'function' ? script.canActivateFromOutside(this, cardEl) : true;
                    });
                    if (outsideActCards.length > 0) {
                        const btn = document.createElement('button');
                        btn.className = 'eng-card-btn';
                        btn.innerText = '場外起動';
                        btn.style.cssText = `
                            position: absolute; top: 6px; left: 50%; transform: translateX(-50%);
                            width: 92%; background: linear-gradient(135deg, #8e44ad, #5b2c6f); color: #fff;
                            border: 2px solid #fff; border-radius: 8px; padding: 5px 4px;
                            font-size: 12px; font-weight: 900; cursor: pointer; z-index: 1200;
                            box-shadow: 0 4px 10px rgba(0,0,0,0.9); white-space: nowrap;
                        `;
                        btn.onclick = (e) => {
                            e.stopPropagation();
                            const runOutside = (c) => {
                                const sc = this.getCardScript(c);
                                if (sc && typeof sc.onActivateFromOutside === 'function') {
                                    sc.onActivateFromOutside(this, c, () => {
                                        this.updateEnergyHUD();
                                        broadcastMyState();
                                    });
                                }
                            };
                            if (outsideActCards.length === 1) {
                                runOutside(outsideActCards[0]);
                            } else {
                                this.promptModal({
                                    title: '場外［起動メイン］',
                                    desc: '請選擇 1 張要從場外發動的卡片：',
                                    cards: outsideActCards,
                                    selectCount: 1,
                                    upTo: false,
                                    onConfirm: (sel) => { if (sel.length > 0) runOutside(sel[0]); }
                                });
                            }
                        };
                        outsideAreaEl.appendChild(btn);
                    }
                }
            }

            if (this.currentPhase === '戰鬥') {
                if (this.waitingForOppTrigger) {
                    const firstSlot = document.querySelector('#my-front-line .slot');
                    if (firstSlot) {
                        const waitBadge = document.createElement('button');
                        waitBadge.className = 'eng-card-btn';
                        waitBadge.innerText = '對手處理觸發中（點此手動解除）';
                        waitBadge.style.cssText = `
                            position: absolute; top: -44px; left: 0;
                            background: rgba(241, 196, 15, 0.95); color: #000; border: 2px solid #fff;
                            padding: 6px 14px; border-radius: 8px; font-size: 13px; font-weight: 900;
                            cursor: pointer; z-index: 1300; white-space: nowrap; box-shadow: 0 4px 12px rgba(0,0,0,0.8);
                        `;
                        waitBadge.onclick = (e) => {
                            e.stopPropagation();
                            this.waitingForOppTrigger = false;
                            if (this.oppTriggerTimeoutId) { clearTimeout(this.oppTriggerTimeoutId); this.oppTriggerTimeoutId = null; }
                            this.updateEnergyHUD();
                        };
                        firstSlot.appendChild(waitBadge);
                    }
                    return;
                }
                document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot').forEach(slot => {
                    const topCard = this.getTopCardInSlot(slot);
                    if (!topCard || topCard.classList.contains('rest')) return;
                    const def = this.getCardDef(topCard);
                    const rt = this.getRuntime(topCard);
                    if (!def || def.type !== 'CHARACTER') return;
                    const isEnSlot = !!slot.closest('#my-energy-line');
                    if (isEnSlot && !(rt?.tempKeywords?.CAN_ATTACK_FROM_ENERGY || rt?.persistentKeywords?.CAN_ATTACK_FROM_ENERGY)) return;

                    const innateKw = this.isCardSilenced(topCard) ? {} : this.getInnateStaticKeywords(def);
                    const v3Atk = (!this.isCardSilenced(topCard) && window.UAV3Bridge) ? window.UAV3Bridge.evalContinuousView(this, topCard) : null;
                    const atkScrHint = this.isCardSilenced(topCard) ? null : this.getCardScript(topCard);
                    if (atkScrHint && typeof atkScrHint.canAttack === 'function' && !atkScrHint.canAttack(this, topCard)) return;
                    if (v3Atk?.cannotAttack || rt?.tempKeywords?.CANNOT_ATTACK || rt?.persistentKeywords?.CANNOT_ATTACK) return;
                    const hasSnipe = !this.isCardSilenced(topCard) && !!(innateKw.snipe || v3Atk?.snipe || rt?.tempKeywords?.SNIPE);
                    const atkBtn = document.createElement('button');
                    atkBtn.className = 'eng-card-btn';
                    atkBtn.innerText = '攻擊';
                    atkBtn.style.cssText = `
                        position: absolute; ${hasSnipe ? 'top: 24%;' : 'top: 50%;'} left: 50%; transform: translate(-50%, -50%);
                        width: 94%; background: linear-gradient(135deg, #e74c3c, #c0392b); color: #fff; border: 2px solid #fff;
                        border-radius: 8px; padding: 12px 6px; font-size: 16px; font-weight: 900; letter-spacing: 1px;
                        cursor: pointer; z-index: 1200; box-shadow: 0 6px 16px rgba(0,0,0,0.9); white-space: nowrap;
                    `;
                    atkBtn.onclick = (e) => {
                        e.stopPropagation();
                        this.declareAttack(slot, topCard, null);
                    };
                    slot.appendChild(atkBtn);

                    if (hasSnipe) {
                        const snipeBtn = document.createElement('button');
                        snipeBtn.className = 'eng-card-btn';
                        snipeBtn.innerText = '狙擊';
                        snipeBtn.style.cssText = `
                            position: absolute; top: 68%; left: 50%; transform: translate(-50%, -50%);
                            width: 94%; background: linear-gradient(135deg, #9b59b6, #6c3483); color: #fff; border: 2px solid #fff;
                            border-radius: 8px; padding: 11px 6px; font-size: 15px; font-weight: 900; letter-spacing: 1px;
                            cursor: pointer; z-index: 1200; box-shadow: 0 6px 16px rgba(0,0,0,0.9); white-space: nowrap;
                        `;
                        snipeBtn.onclick = (e) => {
                            e.stopPropagation();
                            this.promptSnipeTarget(slot, topCard);
                        };
                        slot.appendChild(snipeBtn);
                    }
                });
            }
        }

        activateMainAbility(cardEl, ability, slot) {
            const def = this.getCardDef(cardEl);
            const rt = this.getRuntime(cardEl);

            for (const cost of ability.costs) {
                if (cost.type === 'REST_SELF' && cardEl.classList.contains('rest')) {
                    showSysMsg('此卡片已經是休息狀態，無法支付 [レストにする] 代價！');
                    return;
                }
                if (cost.type === 'PAY_AP' && this.getActiveApCards().length < cost.amount) {
                    showSysMsg(`AP 不足，需要支付 ${cost.amount} AP！`);
                    return;
                }
                if (cost.type === 'DISCARD_HAND' && document.querySelectorAll('#my-hand-area .card').length < cost.amount) {
                    showSysMsg(`手牌不足 ${cost.amount} 張，無法支付代價！`);
                    return;
                }
            }

            const runMainBody = () => {
                if (ability.oncePerTurn) rt.usedOncePerTurn = true;
                this.notifyActivatedMain();
                sendSystemChat(`[規則引擎] 對手發動了【${def.name}】的 [起動メイン] 效果！`);
                const orderedActions = this.compileSequentialClauses(ability.rawText || def.effectText);
                this.executeAbilityActions(cardEl, orderedActions, 0, { selectedTargets: [], addedFromLook: false });
                this.updateEnergyHUD();
                broadcastMyState();
            };

            let needDiscardCost = 0;
            ability.costs.forEach(cost => {
                if (cost.type === 'REST_SELF') cardEl.classList.add('rest');
                if (cost.type === 'PAY_AP') this.payAp(cost.amount);
                if (cost.type === 'RETIRE_SELF') this.retireCardFromSlot(slot);
                if (cost.type === 'DISCARD_HAND') needDiscardCost = cost.amount;
            });

            if (needDiscardCost > 0) {
                const handCards = Array.from(document.querySelectorAll('#my-hand-area .card'));
                this.promptModal({
                    title: `️ 支付啟動代價：捨棄 ${needDiscardCost} 張手牌`,
                    desc: `請選擇 ${needDiscardCost} 張手牌放置於場外以發動【${def.name}】的效果：`,
                    cards: handCards,
                    selectCount: needDiscardCost,
                    upTo: false,
                    onConfirm: (selected) => {
                        const outside = document.getElementById('my-outside-area');
                        selected.forEach(c => this.moveCardToZone(c, outside));
                        runMainBody();
                    }
                });
            } else {
                runMainBody();
            }
        }

        triggerCardAbilities(cardEl, timing, onComplete = null) {
            const def = this.getCardDef(cardEl);
            const rt = this.getRuntime(cardEl);
            if (!def || this.isCardSilenced(cardEl)) {
                if (onComplete) onComplete();
                return;
            }

            if (typeof window.playCardEffectAnim === 'function' && def.effectText && def.effectText !== '-') {
                const tagMap = {
                    ON_PLAY: ['登場時發動', '#00ffcc'],
                    ON_ATTACK: ['攻擊時發動', '#ff7b54'],
                    ON_BLOCK: ['防禦時發動', '#6c93c7'],
                    ON_RETIRE: ['退場時發動', '#b388ff'],
                    CONTINUOUS: [def.type === 'EVENT' ? '事件卡發動' : '效果發動', '#f1c40f']
                };
                const hasTimingText =
                    (timing === 'CONTINUOUS' && def.type === 'EVENT') ||
                    (timing === 'ON_PLAY' && def.effectText.includes('[登場時]')) ||
                    (timing === 'ON_ATTACK' && def.effectText.includes('[アタック時]')) ||
                    (timing === 'ON_BLOCK' && def.effectText.includes('[ブロック時]')) ||
                    (timing === 'ON_RETIRE' && def.effectText.includes('[退場時]'));
                if (hasTimingText && tagMap[timing]) {
                    const [badgeText, accentColor] = tagMap[timing];
                    const displayName = window.UAUtils ? window.UAUtils.getDisplayName(def) : def.name;
                    window.playCardEffectAnim({ cardEl, cardName: displayName, badgeText, accentColor, isOpponent: false });
                }
            }

            const script = this.getCardScript(cardEl);
            if (script) {
                const raidBlocked = !!script.requireRaided && !rt.isRaided;
                if (raidBlocked) {
                    if (onComplete) onComplete();
                    return;
                }
                if (timing === 'ON_PLAY' && typeof script.onPlay === 'function') {
                    script.onPlay(this, cardEl, () => { this.updateEnergyHUD(); broadcastMyState(); if (onComplete) onComplete(); });
                    return;
                }
                if (timing === 'ON_ATTACK' && typeof script.onAttack === 'function') {
                    script.onAttack(this, cardEl, () => { this.updateEnergyHUD(); broadcastMyState(); if (onComplete) onComplete(); });
                    return;
                }
                if (timing === 'ON_BLOCK' && typeof script.onBlock === 'function') {
                    script.onBlock(this, cardEl, this.currentAttackInfo, () => { this.updateEnergyHUD(); broadcastMyState(); if (onComplete) onComplete(); });
                    return;
                }
                if (timing === 'ON_RETIRE' && typeof script.onRetire === 'function') {
                    script.onRetire(this, cardEl, () => { this.updateEnergyHUD(); broadcastMyState(); if (onComplete) onComplete(); });
                    return;
                }
                if (timing === 'ON_NON_PHASE_MOVE' && typeof script.onNonPhaseMove === 'function') {
                    script.onNonPhaseMove(this, cardEl, () => { this.updateEnergyHUD(); broadcastMyState(); if (onComplete) onComplete(); });
                    return;
                }
                if (timing === 'CONTINUOUS' && def.type === 'EVENT' && typeof script.onEventPlay === 'function') {
                    script.onEventPlay(this, cardEl, () => { this.updateEnergyHUD(); broadcastMyState(); if (onComplete) onComplete(); });
                    return;
                }
            }

            if (window.UAV3Bridge && window.UAV3Bridge.tryTriggerV3(this, cardEl, timing, onComplete)) {
                return;
            }

            if (!def.parsedAbilities) {
                if (onComplete) onComplete();
                return;
            }

            const isFront = !!cardEl.closest('#my-front-line');
            const isEnergy = !!cardEl.closest('#my-energy-line');

            const matched = def.parsedAbilities.filter(ab => {
                if (!ab.timings.includes(timing)) return false;
                if (ab.oncePerTurn && rt.usedOncePerTurn) return false;
                if (ab.requireRaided && !rt.isRaided) return false;
                if (ab.duringMyTurnOnly && this.isFirstPlayer !== null && !this.isMyTurn) return false;
                if (ab.duringOppTurnOnly && this.isFirstPlayer !== null && this.isMyTurn) return false;
                if (ab.requireFrontLine && !isFront) return false;
                if (ab.requireEnergyLine && !isEnergy) return false;
                return true;
            });

            const runNextAbility = (idx) => {
                if (idx >= matched.length) {
                    if (onComplete) onComplete();
                    return;
                }
                const ab = matched[idx];
                if (ab.oncePerTurn) rt.usedOncePerTurn = true;
                const orderedActions = this.compileSequentialClauses(ab.rawText || def.effectText);
                if (orderedActions.length === 0) {
                    if (window.UAV3Bridge && typeof window.UAV3Bridge.tryTriggerV3Fallback === 'function'
                        && window.UAV3Bridge.tryTriggerV3Fallback(this, cardEl, timing, () => runNextAbility(idx + 1))) {
                        return;
                    }
                    const rawSnippet = (ab.rawText || def.effectText || '').trim();
                    const isRealManualAbility = rawSnippet && rawSnippet !== '-' && !/^\[レイド\]/.test(rawSnippet) && !/^(\[[^\]]+\]\s*)+$/.test(rawSnippet.replace(/（[^）]*）/g, '').trim());
                    const isInteractiveHuman = typeof document !== 'undefined' && !!document.getElementById('ua-prompt-modal') && !(window.uaAI && window.uaAI.isThinking);
                    if (isRealManualAbility && isInteractiveHuman && typeof this.promptModal === 'function') {
                        const U = window.UAUtils || {};
                        const dispName = U.getDisplayName ? U.getDisplayName(def) : def.name;
                        const dispEff = (U.getDisplayEffectText ? U.getDisplayEffectText(def) : rawSnippet) || rawSnippet;
                        this.promptModal({
                            title: `【${dispName}】輔助結算提示`,
                            desc: `此條能力尚未完全自動化，請依卡片效果使用下方快捷鍵或手動調整後點擊完成：\n\n${dispEff}`,
                            customButtons: [
                                {
                                    label: '我方抽 1 張',
                                    color: '#322e29',
                                    onClick: () => {
                                        if (typeof executeGlobalTouch === 'function') executeGlobalTouch('d');
                                        if (typeof showSysMsg === 'function') showSysMsg('已抽取 1 張卡片（請於結算完後點「結算完成」）');
                                    },
                                    keepOpen: true
                                },
                                {
                                    label: '回復 1 AP',
                                    color: '#322e29',
                                    onClick: () => {
                                        this.activateApCards(1);
                                        this.updateEnergyHUD();
                                        if (typeof broadcastMyState === 'function') broadcastMyState();
                                        if (typeof showSysMsg === 'function') showSysMsg('已回復 1 點 AP');
                                    },
                                    keepOpen: true
                                },
                                {
                                    label: '結算完成',
                                    className: 'start-btn',
                                    onClick: () => runNextAbility(idx + 1)
                                }
                            ]
                        });
                        return;
                    }
                }
                this.executeAbilityActions(
                    cardEl,
                    orderedActions,
                    0,
                    { selectedTargets: [], addedFromLook: false },
                    () => runNextAbility(idx + 1)
                );
            };
            runNextAbility(0);
        }

        checkActionConditions(sourceCardEl, conditions, taskContext) {
            if (!conditions || conditions.length === 0) return true;
            return conditions.every(cond => {
                if (cond.type === 'SELF_IS_ACTIVE') return !sourceCardEl.classList.contains('rest');
                if (cond.type === 'SELF_IS_REST') return sourceCardEl.classList.contains('rest');
                if (cond.type === 'OPP_HAS_LOWERED_BP') return this.hasOppLoweredBpChar();
                if (cond.type === 'HAS_CHAR_ON_FIELD') return this.hasCharacterOnMyField(cond.name);
                if (cond.type === 'HAS_ANY_CHAR_ON_FIELD') return (cond.names || []).some(n => this.hasCharacterOnMyField(n));
                if (cond.type === 'HAS_TRAIT_ON_FIELD') return this.hasTraitOnMyField(cond.trait);
                if (cond.type === 'IF_ADDED_TO_HAND') return !!taskContext.addedFromLook;
                return true;
            });
        }

        executeAbilityActions(sourceCardEl, actions, index = 0, taskContext = { selectedTargets: [], addedFromLook: false }, onComplete = null) {
            const sourceDef = this.getCardDef(sourceCardEl);
            if (!this.recentLogs) this.recentLogs = [];

            if (index === 0 && actions && actions.length > 0) {
                this.lastExecutedContext = {
                    cardEl: sourceCardEl,
                    def: sourceDef,
                    rawText: sourceDef?.effectText || '',
                    actions: actions,
                    lastError: null
                };
            }

            if (!actions || index >= actions.length) {
                this.updateEnergyHUD();
                broadcastMyState();
                if (onComplete) onComplete();
                return;
            }

            const next = () => this.executeAbilityActions(sourceCardEl, actions, index + 1, taskContext, onComplete);
            let act = null;

            try {
                act = actions[index];
                const rt = this.getRuntime(sourceCardEl);

                if (!this.checkActionConditions(sourceCardEl, act.conditions, taskContext)) {
                    next();
                    return;
                }

                switch (act.type) {
                    // 🌟 多選一分支（「以下から1つ選ぶ / 得る」）
                    case 'CHOOSE_ONE_BRANCH': {
                        const opts = act.options || [];
                        if (opts.length === 0) { next(); break; }
                        const btns = opts.map((opt, idx) => ({
                            label: `選項 ${idx + 1}：${opt.label}`,
                            color: idx % 2 === 0 ? '#4f739e' : '#8d7cc4',
                            onClick: () => {
                                this.executeAbilityActions(sourceCardEl, opt.actions, 0, taskContext, next);
                            }
                        }));
                        btns.push({ label: '略過', color: '#7f8c8d', onClick: () => next() });
                        this.promptModal({
                            title: `多選一效果：【${this.getDisplayName(sourceDef) || '卡片效果'}】`,
                            desc: `請從以下效果中選擇 1 項發動：`,
                            cards: sourceCardEl ? [sourceCardEl] : [],
                            customButtons: btns
                        });
                        break;
                    }

                    // 🌟 選發代價分支（「～てもよい。そうした場合、...」）
                    case 'OPTIONAL_COST_BRANCH': {
                        const cost = act.cost;
                        this.promptModal({
                            title: `選發效果確認：【${this.getDisplayName(sourceDef) || '卡片效果'}】`,
                            desc: `${this.getDisplayEffectText(sourceDef)}\n\n請問是否要支付代價【${cost.desc}】來發動後續效果？`,
                            cards: [sourceCardEl],
                            customButtons: [
                                {
                                    label: `✅ 支付代價並發動 (${cost.desc})`,
                                    color: '#2ecc71',
                                    onClick: () => {
                                        const outsideArea = document.getElementById('my-outside-area');
                                        const removeArea = document.getElementById('my-remove-area');
                                        const handArea = document.getElementById('my-hand-area');
                                        const deckArea = document.getElementById('my-deck-area');

                                        if (cost.type === 'DISCARD_HAND') {
                                            const handCards = Array.from(document.querySelectorAll('#my-hand-area .card'));
                                            if (handCards.length < cost.count) {
                                                showSysMsg(`手牌不足 ${cost.count} 張，無法支付代價！`);
                                                next();
                                                return;
                                            }
                                            this.promptModal({
                                                title: `️ 請選擇 ${cost.count} 張手牌捨棄`,
                                                desc: `選擇 ${cost.count} 張手牌放置於場外：`,
                                                cards: handCards,
                                                selectCount: cost.count,
                                                upTo: false,
                                                onConfirm: (sel) => {
                                                    sel.forEach(c => this.moveCardToZone(c, outsideArea));
                                                    this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                }
                                            });
                                        } else if (cost.type === 'PAY_AP') {
                                            if (!this.payAp(cost.count)) {
                                                showSysMsg(`可用 AP 不足 ${cost.count} 點！`);
                                                next();
                                                return;
                                            }
                                            this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                        } else if (cost.type === 'MILL_DECK') {
                                            if (this.millDeckCards(cost.count) < cost.count) {
                                                showSysMsg(`牌組不足 ${cost.count} 張，無法支付代價！`);
                                                next();
                                                return;
                                            }
                                            this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                        } else if (cost.type === 'BOUNCE_OTHER' || cost.type === 'BOUNCE_FIELD_COST') {
                                            const cnt = cost.count || 1;
                                            const zoneSel = cost.zone === 'FRONT_LINE' ? '#my-front-line .slot' : (cost.zone === 'ENERGY_LINE' ? '#my-energy-line .slot' : '#my-front-line .slot, #my-energy-line .slot');
                                            const cands = this.getSlotTopCards(zoneSel).filter(c => {
                                                if ((cost.type === 'BOUNCE_OTHER' || cost.excludeSelf) && c === sourceCardEl) return false;
                                                const d = this.getCardDef(c);
                                                if (!d || d.type !== 'CHARACTER') return false;
                                                if (cost.maxEnergy !== null && cost.maxEnergy !== undefined && (d.requiredEnergy?.count || 0) > cost.maxEnergy) return false;
                                                if (cost.filters && !this.matchesTargetFilters(c, cost.filters)) return false;
                                                return true;
                                            });
                                            if (cands.length < cnt) {
                                                showSysMsg(`場上符合條件可退回手牌的角色不足 ${cnt} 張！`);
                                                next();
                                                return;
                                            }
                                            this.promptModal({
                                                title: `選擇退回手牌的角色代價 (${cnt} 張)`,
                                                desc: `請選擇 ${cnt} 張符合條件的我方角色退回手牌：`,
                                                cards: cands,
                                                selectCount: cnt,
                                                upTo: false,
                                                onConfirm: (sel) => {
                                                    if (sel.length < cnt) { next(); return; }
                                                    sel.forEach(c => {
                                                        if (c.parentElement) this.bounceSlotTopCardToHand(c.parentElement);
                                                    });
                                                    this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                }
                                            });
                                        } else if (cost.type === 'DISCARD_HAND_FILTERED') {
                                            const cnt = cost.count || 1;
                                            const cands = Array.from(document.querySelectorAll('#my-hand-area .card')).filter(c => {
                                                const d = this.getCardDef(c);
                                                if (!d) return false;
                                                if (cost.wantEvent && cost.wantField) {
                                                    if (d.type !== 'EVENT' && d.type !== 'FIELD') return false;
                                                } else if (cost.wantEvent && d.type !== 'EVENT') return false;
                                                else if (cost.wantField && d.type !== 'FIELD') return false;
                                                else if (cost.wantChar && d.type !== 'CHARACTER') return false;
                                                if (cost.noTrigger && d.triggerText && d.triggerText !== '-') return false;
                                                if (cost.minEnergy !== null && cost.minEnergy !== undefined && (d.requiredEnergy?.count || 0) < cost.minEnergy) return false;
                                                if (cost.maxEnergy !== null && cost.maxEnergy !== undefined && (d.requiredEnergy?.count || 0) > cost.maxEnergy) return false;
                                                if (cost.filters && !this.matchesTargetFilters(c, cost.filters)) return false;
                                                return true;
                                            });
                                            if (cands.length < cnt) {
                                                showSysMsg(`符合條件的手牌不足 ${cnt} 張，無法支付代價！`);
                                                next();
                                                return;
                                            }
                                            this.promptModal({
                                                title: `支付代價：選擇 ${cnt} 張指定手牌`,
                                                desc: `請選擇 ${cnt} 張符合條件的手牌放置於${cost.toRemove ? '移除區' : '場外'}：`,
                                                cards: cands,
                                                selectCount: cnt,
                                                upTo: false,
                                                onConfirm: (sel) => {
                                                    if (sel.length < cnt) { next(); return; }
                                                    sel.forEach(c => this.moveCardToZone(c, cost.toRemove ? removeArea : outsideArea));
                                                    this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                }
                                            });
                                        } else if (cost.type === 'OUTSIDE_TO_REMOVE') {
                                            const cnt = cost.count || 1;
                                            const cands = Array.from(document.querySelectorAll('#my-outside-area .card')).filter(c => this.matchesTargetFilters(c, cost.filters));
                                            if (cands.length < cnt) {
                                                showSysMsg(`場外符合條件的卡片不足 ${cnt} 張，無法支付代價！`);
                                                next();
                                                return;
                                            }
                                            this.promptModal({
                                                title: `支付代價：從場外移除 ${cnt} 張卡片`,
                                                desc: `請選擇 ${cnt} 張場外卡片放置於移除區：`,
                                                cards: cands,
                                                selectCount: cnt,
                                                upTo: false,
                                                onConfirm: (sel) => {
                                                    if (sel.length < cnt) { next(); return; }
                                                    sel.forEach(c => this.moveCardToZone(c, removeArea));
                                                    this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                }
                                            });
                                        } else if (cost.type === 'OUTSIDE_TO_BOTTOM') {
                                            const cnt = cost.count || 1;
                                            const cands = Array.from(document.querySelectorAll('#my-outside-area .card')).filter(c => this.matchesTargetFilters(c, cost.filters));
                                            if (cands.length < cnt) {
                                                showSysMsg(`場外符合條件的卡片不足 ${cnt} 張，無法支付代價！`);
                                                next();
                                                return;
                                            }
                                            this.promptModal({
                                                title: `支付代價：從場外將 ${cnt} 張卡片置於牌組底部`,
                                                desc: `請選擇 ${cnt} 張場外卡片置於牌組底部：`,
                                                cards: cands,
                                                selectCount: cnt,
                                                upTo: false,
                                                onConfirm: (sel) => {
                                                    if (sel.length < cnt) { next(); return; }
                                                    this.promptOrderCardsToDeck(sel, 'BOTTOM', () => {
                                                        this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                    });
                                                }
                                            });
                                        } else if (cost.type === 'REMOVE_TO_OUTSIDE') {
                                            const cnt = cost.count || 1;
                                            const cands = Array.from(document.querySelectorAll('#my-remove-area .card')).filter(c => this.matchesTargetFilters(c, cost.filters));
                                            if (cands.length < cnt) {
                                                showSysMsg(`移除區符合條件的卡片不足 ${cnt} 張，無法支付代價！`);
                                                next();
                                                return;
                                            }
                                            this.promptModal({
                                                title: `支付代價：從移除區將 ${cnt} 張卡片置於場外`,
                                                desc: `請選擇 ${cnt} 張移除區卡片放置於場外：`,
                                                cards: cands,
                                                selectCount: cnt,
                                                upTo: false,
                                                onConfirm: (sel) => {
                                                    if (sel.length < cnt) { next(); return; }
                                                    sel.forEach(c => this.moveCardToZone(c, outsideArea));
                                                    this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                }
                                            });
                                        } else if (cost.type === 'HAND_TO_BOTTOM_COST') {
                                            const cnt = cost.count || 1;
                                            const cands = Array.from(document.querySelectorAll('#my-hand-area .card'));
                                            if (cands.length < cnt) {
                                                showSysMsg(`手牌不足 ${cnt} 張，無法支付代價！`);
                                                next();
                                                return;
                                            }
                                            this.promptModal({
                                                title: `支付代價：將 ${cnt} 張手牌置於牌組底部`,
                                                desc: `請選擇 ${cnt} 張手牌置於牌組底部：`,
                                                cards: cands,
                                                selectCount: cnt,
                                                upTo: false,
                                                onConfirm: (sel) => {
                                                    if (sel.length < cnt) { next(); return; }
                                                    this.promptOrderCardsToDeck(sel, 'BOTTOM', () => {
                                                        this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                    });
                                                }
                                            });
                                        } else if (cost.type === 'RETIRE_FIELD_TRAIT') {
                                            const cnt = cost.count || 1;
                                            const zoneSel = cost.zone === 'FRONT_LINE' ? '#my-front-line .slot' : (cost.zone === 'ENERGY_LINE' ? '#my-energy-line .slot' : '#my-front-line .slot, #my-energy-line .slot');
                                            const cands = this.getSlotTopCards(zoneSel).filter(c => {
                                                if (cost.excludeSelf && c === sourceCardEl) return false;
                                                return this.matchesTargetFilters(c, cost.filters);
                                            });
                                            if (cands.length < cnt) {
                                                showSysMsg(`場上符合條件的卡片不足 ${cnt} 張，無法支付代價！`);
                                                next();
                                                return;
                                            }
                                            this.promptModal({
                                                title: `支付代價：選擇 ${cnt} 張指定卡片退場`,
                                                desc: `請選擇 ${cnt} 張場上符合條件的卡片退場：`,
                                                cards: cands,
                                                selectCount: cnt,
                                                upTo: false,
                                                onConfirm: (sel) => {
                                                    if (sel.length < cnt) { next(); return; }
                                                    sel.forEach(c => {
                                                        if (c.parentElement) this.retireCardFromSlot(c.parentElement);
                                                    });
                                                    this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                }
                                            });
                                        } else if (cost.type === 'DRAW_COST') {
                                            const cnt = cost.count || 1;
                                            if (!this.drawCards(cnt)) {
                                                showSysMsg('牌組卡片不足，無法抽牌！');
                                                next();
                                                return;
                                            }
                                            this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                        } else if (cost.type === 'SELF_TO_BOTTOM_COST') {
                                            const slot = sourceCardEl?.parentElement;
                                            if (!slot || !slot.classList.contains('slot') || (cost.requireActive && sourceCardEl.classList.contains('rest'))) {
                                                showSysMsg('此角色狀態不符合置於牌組底部的代價條件！');
                                                next();
                                                return;
                                            }
                                            const cardsInSlot = Array.from(slot.querySelectorAll('.card'));
                                            const under = cardsInSlot.filter(c => c !== sourceCardEl);
                                            updateBpDisplay(slot, 0);
                                            under.forEach(uc => this.moveCardToZone(uc, outsideArea));
                                            this.promptOrderCardsToDeck([sourceCardEl], 'BOTTOM', () => {
                                                this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                            });
                                        } else if (cost.type === 'FIELD_TO_BOTTOM_COST') {
                                            const cnt = cost.count || 1;
                                            const cands = this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').filter(c => {
                                                if (cost.excludeSelf && c === sourceCardEl) return false;
                                                return this.matchesTargetFilters(c, cost.filters);
                                            });
                                            if (cands.length < cnt) {
                                                showSysMsg(`場上符合條件可置於牌組底部的卡片不足 ${cnt} 張！`);
                                                next();
                                                return;
                                            }
                                            this.promptModal({
                                                title: `支付代價：將 ${cnt} 張場上卡片置於牌組底部`,
                                                desc: `請選擇 ${cnt} 張場上卡片置於牌組底部：`,
                                                cards: cands,
                                                selectCount: cnt,
                                                upTo: false,
                                                onConfirm: (sel) => {
                                                    if (sel.length < cnt) { next(); return; }
                                                    sel.forEach(c => {
                                                        const s = c.parentElement;
                                                        if (s && s.classList.contains('slot')) {
                                                            updateBpDisplay(s, 0);
                                                            Array.from(s.querySelectorAll('.card')).filter(u => u !== c).forEach(uc => this.moveCardToZone(uc, outsideArea));
                                                        }
                                                    });
                                                    this.promptOrderCardsToDeck(sel, 'BOTTOM', () => {
                                                        this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                    });
                                                }
                                            });
                                        } else if (cost.type === 'SELF_ACTIVE_COST') {
                                            if (!sourceCardEl || (cost.requireRest && !sourceCardEl.classList.contains('rest'))) {
                                                showSysMsg('此角色目前不符合轉為活動的代價條件！');
                                                next();
                                                return;
                                            }
                                            sourceCardEl.classList.remove('rest');
                                            this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                        } else if (cost.type === 'SELF_MOVE_LINE_COST') {
                                            const destSel = cost.toZone === 'FRONT_LINE' ? '#my-front-line .slot' : '#my-energy-line .slot';
                                            const emptySlot = Array.from(document.querySelectorAll(destSel)).find(s => s.querySelectorAll('.card').length === 0);
                                            if (!emptySlot || !sourceCardEl?.parentElement) {
                                                showSysMsg('目標區域沒有空位，無法移動！');
                                                next();
                                                return;
                                            }
                                            const prevSlot = sourceCardEl.parentElement;
                                            Array.from(prevSlot.querySelectorAll('.card')).forEach(c => emptySlot.appendChild(c));
                                            recalcStacking(emptySlot);
                                            this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                        } else if (cost.type === 'SELF_BP_DOWN_COST') {
                                            if (sourceCardEl?.parentElement) {
                                                this.addSlotBp(sourceCardEl.parentElement, -(cost.amount || 0));
                                            }
                                            this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                        } else if (cost.type === 'DECK_TOP_UNDER_SELF_COST') {
                                            const slot = sourceCardEl?.parentElement;
                                            const cnt = cost.count || 1;
                                            if (!deckArea || !slot || !slot.classList.contains('slot') || deckArea.querySelectorAll('.card').length < cnt) {
                                                showSysMsg(`牌組不足 ${cnt} 張，無法置於下方！`);
                                                next();
                                                return;
                                            }
                                            for (let i = 0; i < cnt; i++) {
                                                const deckCards = Array.from(deckArea.querySelectorAll('.card'));
                                                const topDeck = deckCards[deckCards.length - 1];
                                                topDeck.classList.add('is-flipped');
                                                topDeck.classList.remove('rest', 'in-life');
                                                topDeck.style.position = 'absolute';
                                                slot.insertBefore(topDeck, slot.firstChild);
                                            }
                                            recalcStacking(deckArea);
                                            recalcStacking(slot);
                                            updateSlotCounts();
                                            this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                        } else {
                                            // 通用選發代價執行器：支援「退場（自分／他／フィールド／キャラ）」「レストにする」「手札を〜場外/リムーブ」「ライフ手札」「裏向きカード」
                                            const cDesc = cost.desc || '';

                                            if (cDesc.includes('このカードを退場させる') || cDesc.includes('このキャラを退場させる') || cDesc.includes('このキャラを退場させてもよい') || cDesc.includes('このフィールドを退場させてもよい')) {
                                                const s = sourceCardEl?.parentElement;
                                                if (!s || !s.classList.contains('slot')) { next(); return; }
                                                this.retireCardFromSlot(s);
                                                this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                            } else if (cDesc.includes('他のキャラを1枚退場させてもよい') || cDesc.includes('他のカードを1枚退場させてもよい')) {
                                                const onlyChar = cDesc.includes('他のキャラ');
                                                const cands = this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').filter(c => c !== sourceCardEl && (!onlyChar || this.getCardDef(c)?.type === 'CHARACTER'));
                                                if (!cands.length) { showSysMsg('場上無可退場目標！'); next(); return; }
                                                this.promptModal({
                                                    title: '支付代價：選擇退場目標', desc: '請選擇 1 張退場：', cards: cands, selectCount: 1, upTo: false,
                                                    onConfirm: (sel) => {
                                                        if (!sel.length) { next(); return; }
                                                        this.retireCardFromSlot(sel[0].parentElement);
                                                        this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                    }
                                                });
                                            } else if (cDesc.includes('場のキャラを1枚退場させてもよい') || cDesc.includes('場のフィールドを1枚退場させてもよい')) {
                                                const wantField = cDesc.includes('フィールド');
                                                const cands = this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').filter(c => wantField ? this.getCardDef(c)?.type === 'FIELD' : this.getCardDef(c)?.type === 'CHARACTER');
                                                if (!cands.length) { showSysMsg('場上無可退場目標！'); next(); return; }
                                                this.promptModal({
                                                    title: '支付代價：選擇退場目標', desc: '請選擇 1 張退場：', cards: cands, selectCount: 1, upTo: false,
                                                    onConfirm: (sel) => {
                                                        if (!sel.length) { next(); return; }
                                                        this.retireCardFromSlot(sel[0].parentElement);
                                                        this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                    }
                                                });
                                            } else if (cDesc.includes('レストにしてもよい')) {
                                                if (cDesc.includes('このフィールドをレストにしてもよい') || cDesc.includes('このキャラをレストにしてもよい')) {
                                                    if (!sourceCardEl || sourceCardEl.classList.contains('rest')) { showSysMsg('此卡已處於休息狀態！'); next(); return; }
                                                    sourceCardEl.classList.add('rest');
                                                    this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                } else {
                                                    const zoneSel = cDesc.includes('フロントL') ? '#my-front-line .slot' : (cDesc.includes('エナジーL') ? '#my-energy-line .slot' : '#my-front-line .slot, #my-energy-line .slot');
                                                    const cands = this.getSlotTopCards(zoneSel).filter(c => !c.classList.contains('rest') && this.getCardDef(c)?.type === 'CHARACTER');
                                                    if (!cands.length) { showSysMsg('無可轉為休息的活動角色！'); next(); return; }
                                                    this.promptModal({
                                                        title: '支付代價：選擇休息角色', desc: '請選擇 1 張活動角色轉為休息：', cards: cands, selectCount: 1, upTo: false,
                                                        onConfirm: (sel) => {
                                                            if (!sel.length) { next(); return; }
                                                            sel[0].classList.add('rest');
                                                            this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                        }
                                                    });
                                                }
                                            } else if (cDesc.includes('手札を') && (cDesc.includes('場外に置いてもよい') || cDesc.includes('リムーブエリアに置いてもよい'))) {
                                                const m = cDesc.match(/手札を(\d+)枚/);
                                                const cnt = m ? parseInt(m[1], 10) : 1;
                                                const toRem = cDesc.includes('リムーブエリア');
                                                const hc = Array.from(document.querySelectorAll('#my-hand-area .card'));
                                                if (hc.length < cnt) { showSysMsg(`手牌不足 ${cnt} 張！`); next(); return; }
                                                this.promptModal({
                                                    title: `支付代價：選擇 ${cnt} 張手牌`, desc: `請選擇 ${cnt} 張手牌移至${toRem ? '移除區' : '場外'}：`, cards: hc, selectCount: cnt, upTo: false,
                                                    onConfirm: (sel) => {
                                                        if (sel.length < cnt) { next(); return; }
                                                        sel.forEach(c => this.moveCardToZone(c, toRem ? removeArea : outsideArea));
                                                        this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                    }
                                                });
                                            } else if (cDesc.includes('ライフエリアにあるカードを1枚手札に加えてもよい') || cDesc.includes('ライフを1枚手札に加えてもよい')) {
                                                const lc = Array.from(document.querySelectorAll('#my-life-area .card'));
                                                if (!lc.length) { showSysMsg('生命區已無卡片！'); next(); return; }
                                                this.moveCardToZone(lc[lc.length - 1], handArea);
                                                this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                            } else if ((cDesc.includes('下の裏向きのカードを') || cDesc.includes('下に置かれた裏向きのカードを')) && cDesc.includes('場外に置いてもよい')) {
                                                const slot = sourceCardEl?.parentElement;
                                                const under = slot ? Array.from(slot.querySelectorAll('.card')).filter(c => c !== sourceCardEl && c.classList.contains('is-flipped')) : [];
                                                if (!under.length) { showSysMsg('下方無裏向卡片！'); next(); return; }
                                                this.moveCardToZone(under[0], outsideArea);
                                                this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                            } else {
                                                this.promptModal({
                                                    title: `手動支付代價確認：【${this.getDisplayName(sourceDef) || '卡片效果'}】`,
                                                    desc: `此代價尚未自動化，請手動支付後按確認\n\n代價原文：${cDesc}`,
                                                    cards: sourceCardEl ? [sourceCardEl] : [],
                                                    customButtons: [
                                                        {
                                                            label: '✅ 確認（已手動支付，執行效果）',
                                                            color: '#2ecc71',
                                                            onClick: () => {
                                                                this.executeAbilityActions(sourceCardEl, act.thenActions, 0, taskContext, next);
                                                            }
                                                        },
                                                        {
                                                            label: '❌ 取消（略過效果）',
                                                            color: '#7f8c8d',
                                                            onClick: () => next()
                                                        }
                                                    ]
                                                });
                                            }
                                        }
                                    }
                                },
                                {
                                    label: '❌ 不發動 (略過此效果)',
                                    color: '#7f8c8d',
                                    onClick: () => next()
                                }
                            ]
                        });
                        break;
                    }

                    case 'SELECT_TARGET': {
                        let selector = '#my-front-line .slot, #my-energy-line .slot';
                        if (act.owner === 'OPP') {
                            selector = act.zone === 'FRONT_LINE' ? '#opp-front-line .slot' : (act.zone === 'ENERGY_LINE' ? '#opp-energy-line .slot' : '#opp-front-line .slot, #opp-energy-line .slot');
                        } else {
                            selector = act.zone === 'FRONT_LINE' ? '#my-front-line .slot' : (act.zone === 'ENERGY_LINE' ? '#my-energy-line .slot' : '#my-front-line .slot, #my-energy-line .slot');
                        }

                        let effectiveMaxBp = act.maxBp;
                        if (Array.isArray(act.bpUpgrades)) {
                            act.bpUpgrades.forEach(up => {
                                if (this.checkActionConditions(sourceCardEl, up.conditions, taskContext)) {
                                    effectiveMaxBp = effectiveMaxBp != null ? Math.max(effectiveMaxBp, up.maxBp) : up.maxBp;
                                }
                            });
                        }
                        if (effectiveMaxBp !== null && effectiveMaxBp !== undefined) {
                            effectiveMaxBp += this.consumeBpRangeBonus();
                        }

                        const candidates = this.getSlotTopCards(selector).filter(c => {
                            if (act.excludeSelf && c === sourceCardEl) return false;
                            if (act.owner === 'OPP') {
                                if (this.isOppCardUntargetable(c, sourceCardEl, !!taskContext?.isTrigger)) return false;
                            }
                            const d = this.getCardDef(c);
                            if (d && d.type !== 'CHARACTER') return false;
                            if (effectiveMaxBp !== null && effectiveMaxBp !== undefined) {
                                if (this.getEffectiveCardBp(c) > effectiveMaxBp) return false;
                            }
                            if (act.maxEnergy !== null && act.maxEnergy !== undefined) {
                                if ((d?.requiredEnergy?.count || 0) > act.maxEnergy) return false;
                            }
                            if (!this.matchesTargetFilters(c, act)) return false;
                            return true;
                        });

                        if (candidates.length === 0) {
                            taskContext.selectedTargets = [];
                            showSysMsg(`場上沒有符合條件的目標。`);
                            next();
                            break;
                        }

                        this.promptModal({
                            title: `選擇效果目標：【${sourceDef?.name || '效果'}】`,
                            desc: `請選擇 ${act.owner === 'OPP' ? '對手' : '我方'}${act.zone === 'FRONT_LINE' ? '前線' : '場上'}${effectiveMaxBp ? ` BP ${effectiveMaxBp} 以下的` : ''}角色 ${act.upTo ? `最多 ${act.count}` : act.count} 張：`,
                            cards: candidates,
                            selectCount: act.count,
                            upTo: act.upTo,
                            onConfirm: (selected) => {
                                if (act.owner === 'OPP' && selected.length > 0) {
                                    this.enforceOppTargetTaxes(selected, () => {
                                        taskContext.selectedTargets = selected;
                                        next();
                                    }, () => {
                                        taskContext.selectedTargets = [];
                                        next();
                                    });
                                    return;
                                }
                                taskContext.selectedTargets = selected;
                                next();
                            }
                        });
                        break;
                    }

                    // 看牌頂 N 張，選最多 keepUpTo 張放回牌頂，其餘去場外/牌底/移除區
                    case 'LOOK_AND_ARRANGE_TOP': {
                        const deckArea = document.getElementById('my-deck-area');
                        const outsideArea = document.getElementById('my-outside-area');
                        const removeArea = document.getElementById('my-remove-area');
                        const allDeckCards = Array.from(deckArea.querySelectorAll('.card'));
                        const lookCount = Math.min(act.count, allDeckCards.length);
                        if (lookCount === 0) { next(); break; }

                        const topCards = allDeckCards.slice(allDeckCards.length - lookCount).reverse();
                        const maxKeep = act.keepUpTo !== undefined ? Math.min(act.keepUpTo, lookCount) : lookCount;
                        const isUpTo = act.upTo !== undefined ? act.upTo : true;
                        const destLabel = act.remainderTo === 'OUTSIDE' ? '場外' : (act.remainderTo === 'REMOVE' ? '移除區' : '牌組底部');

                        if (act.remainderTo === 'TOP') {
                            this.promptModal({
                                title: `檢視並排序牌頂 ${lookCount} 張：【${sourceDef?.name || ''}】`,
                                desc: `請依序點選這 ${lookCount} 張卡片（第 1 張將在最頂端，第 ${lookCount} 張在最下面），選滿後按確認：`,
                                cards: topCards,
                                selectCount: lookCount,
                                upTo: false,
                                showOrderNumbers: true,
                                onConfirm: (orderedCards) => {
                                    // orderedCards[0] 放最頂端 -> 最後 appendChild
                                    [...orderedCards].reverse().forEach(c => {
                                        deckArea.appendChild(c);
                                        c.classList.add('is-flipped');
                                    });
                                    recalcStacking(deckArea);
                                    broadcastMyState();
                                    sendSystemChat(`[規則引擎] 對手檢視並重新排列了牌頂 ${lookCount} 張卡片的順序。`);
                                    next();
                                }
                            });
                            break;
                        }

                        this.promptModal({
                            title: `檢視牌頂 ${lookCount} 張：【${sourceDef?.name || ''}】`,
                            desc: `請點選要【放回牌組頂端】的卡片（${isUpTo ? `可選 0 ~ ${maxKeep}` : `請選 ${maxKeep}`} 張），未選取的卡片將置於【${destLabel}】：`,
                            cards: topCards,
                            selectCount: maxKeep,
                            upTo: isUpTo,
                            onConfirm: (keptOnTop) => {
                                const rest = topCards.filter(c => !keptOnTop.includes(c));
                                const finishTop = () => {
                                    this.promptOrderCardsToDeck(keptOnTop, 'TOP', () => {
                                        sendSystemChat(`[規則引擎] 對手檢視牌頂 ${lookCount} 張，將 ${keptOnTop.length} 張置於牌頂、${rest.length} 張置於${destLabel}。`);
                                        next();
                                    });
                                };
                                if (act.remainderTo === 'OUTSIDE') {
                                    rest.forEach(c => this.moveCardToZone(c, outsideArea));
                                    finishTop();
                                } else if (act.remainderTo === 'REMOVE') {
                                    rest.forEach(c => this.moveCardToZone(c, removeArea));
                                    finishTop();
                                } else {
                                    this.promptOrderCardsToDeck(rest, 'BOTTOM', finishTop);
                                }
                            }
                        });
                        break;
                    }

                    case 'DRAW': {
                        this.drawCards(act.amount);
                        showSysMsg(`效果發動：抽取了 ${act.amount} 張卡片！`);
                        next();
                        break;
                    }

                    case 'MILL_DECK': {
                        this.millDeckCards(act.count);
                        next();
                        break;
                    }

                    case 'PUT_DECK_TOP_UNDER_SELF': {
                        const deckArea = document.getElementById('my-deck-area');
                        const slot = sourceCardEl?.parentElement;
                        if (deckArea && slot && slot.classList.contains('slot')) {
                            const cnt = Math.max(1, act.count || 1);
                            let placed = 0;
                            for (let i = 0; i < cnt; i++) {
                                const deckCards = Array.from(deckArea.querySelectorAll('.card'));
                                if (deckCards.length === 0) break;
                                const topDeck = deckCards[deckCards.length - 1];
                                topDeck.classList.add('is-flipped');
                                topDeck.classList.remove('rest', 'in-life');
                                topDeck.style.position = 'absolute';
                                slot.insertBefore(topDeck, slot.firstChild);
                                placed++;
                            }
                            if (placed > 0) {
                                recalcStacking(deckArea);
                                recalcStacking(slot);
                                updateSlotCounts();
                                showSysMsg(`已將牌組頂端 ${placed} 張以裏側置於【${sourceDef?.name || '此角色'}】下方！`);
                                sendSystemChat(`[規則引擎] 對手將牌組頂端 ${placed} 張以裏側置於【${sourceDef?.name || '角色'}】下方。`);
                            }
                        }
                        next();
                        break;
                    }

                    case 'OPP_DISCARD_HAND': {
                        this.requestOpponentDiscard(act.count || 1);
                        next();
                        break;
                    }

                    case 'OPP_DRAW': {
                        this.requestOpponentDraw(act.amount || 1);
                        next();
                        break;
                    }

                    case 'OPP_MILL_DECK': {
                        this.requestOpponentMillDeck(act.count || 1);
                        next();
                        break;
                    }

                    case 'DAMAGE_OPP_LIFE': {
                        this.sendDamageToOpponent(act.count || 1);
                        next();
                        break;
                    }

                    case 'OPP_TRASH_LIFE': {
                        this.requestOpponentTrashLife(act.count || 1);
                        next();
                        break;
                    }

                    case 'OPP_FLIP_LIFE': {
                        this.requestOpponentFlipLife(act.count || 1);
                        next();
                        break;
                    }

                    case 'PUT_HAND_TO_DECK_TOP': {
                        const handCards = Array.from(document.querySelectorAll('#my-hand-area .card'));
                        if (handCards.length === 0) { next(); break; }
                        const cnt = Math.min(act.count || 1, handCards.length);
                        this.promptModal({
                            title: `️ 選擇 ${cnt} 張手牌放回牌組頂端`,
                            desc: `請選擇 ${cnt} 張手牌放回牌組頂端：`,
                            cards: handCards,
                            selectCount: cnt,
                            upTo: false,
                            onConfirm: (selected) => {
                                const deckArea = document.getElementById('my-deck-area');
                                selected.forEach(c => {
                                    deckArea.appendChild(c);
                                    c.classList.add('is-flipped');
                                    c.classList.remove('rest', 'in-life');
                                    c.style.position = 'absolute';
                                });
                                recalcStacking(deckArea);
                                updateSlotCounts();
                                broadcastMyState();
                                sendSystemChat(`️ [規則引擎] 對手將 ${selected.length} 張手牌放回牌組頂端。`);
                                next();
                            }
                        });
                        break;
                    }

                    case 'DISCARD_HAND': {
                        const handCards = Array.from(document.querySelectorAll('#my-hand-area .card'));
                        if (handCards.length === 0) { next(); break; }
                        this.promptModal({
                            title: `️ 捨棄手牌 (${act.count}張)`,
                            desc: `請選擇 ${act.count} 張我方手牌放置於場外：`,
                            cards: handCards,
                            selectCount: act.count,
                            upTo: false,
                            onConfirm: (selected) => {
                                const outside = document.getElementById('my-outside-area');
                                selected.forEach(c => this.moveCardToZone(c, outside));
                                sendSystemChat(`️ [規則引擎] 對手將 ${selected.length} 張手牌放置於場外。`);
                                next();
                            }
                        });
                        break;
                    }

                    case 'SPECIAL_SUMMON': {
                        const zoneEl = document.getElementById(act.from === 'OUTSIDE' ? 'my-outside-area' : 'my-hand-area');
                        const candidates = Array.from(zoneEl.querySelectorAll('.card')).filter(c => {
                            const d = this.getCardDef(c);
                            if (!d || d.type !== 'CHARACTER') return false;
                            if (act.maxEnergy !== null && (d.requiredEnergy?.count || 0) > act.maxEnergy) return false;
                            if (!this.matchesTargetFilters(c, act)) return false;
                            return true;
                        });
                        if (candidates.length === 0) {
                            showSysMsg(`ℹ️ ${act.from === 'OUTSIDE' ? '場外' : '手牌'}沒有符合特召條件的角色。`);
                            next();
                            break;
                        }
                        this.promptModal({
                            title: `特殊登場：從${act.from === 'OUTSIDE' ? '場外' : '手牌'}選擇角色`,
                            desc: `請選擇最多 1 張角色免費登場至場上空位：`,
                            cards: candidates,
                            selectCount: 1,
                            upTo: true,
                            onConfirm: (selected) => {
                                if (selected.length > 0) {
                                    this.chooseEmptyFieldSlotAndPlace(selected[0], { allowFront: true, allowEnergy: true, enterRest: !!act.enterRest }, (placedSlot) => {
                                        if (placedSlot) {
                                            sendSystemChat(`[規則引擎] 對手藉由效果將【${this.getCardDef(selected[0])?.name}】特殊登場！`);
                                            this.triggerCardAbilities(selected[0], 'ON_PLAY', next);
                                        } else {
                                            next();
                                        }
                                    });
                                } else {
                                    next();
                                }
                            }
                        });
                        break;
                    }

                    case 'MOVE_LINE': {
                        const targets = act.target === 'SELECTED' && taskContext.selectedTargets.length > 0 ? taskContext.selectedTargets : [sourceCardEl];
                        const destSelector = act.toZone === 'FRONT_LINE' ? '#my-front-line .slot' : '#my-energy-line .slot';
                        targets.forEach(t => {
                            const emptySlot = Array.from(document.querySelectorAll(destSelector)).find(s => s.querySelectorAll('.card').length === 0);
                            if (emptySlot && t.parentElement) {
                                const prevSlot = t.parentElement;
                                Array.from(prevSlot.querySelectorAll('.card')).forEach(c => emptySlot.appendChild(c));
                                recalcStacking(emptySlot);
                                showSysMsg(`已將【${this.getCardDef(t)?.name}】移動至${act.toZone === 'FRONT_LINE' ? '前線' : '能源線'}！`);
                            }
                        });
                        next();
                        break;
                    }

                    case 'SET_ACTIVE': {
                        const targets = act.target === 'SELECTED' ? taskContext.selectedTargets : [sourceCardEl];
                        targets.forEach(t => { if (t) t.classList.remove('rest'); });
                        next();
                        break;
                    }

                    case 'SET_REST': {
                        const targets = act.target === 'SELECTED' ? taskContext.selectedTargets : [sourceCardEl];
                        const upgradeRetire = Array.isArray(act.upgradeToRetireConditions) && act.upgradeToRetireConditions.length > 0 &&
                            this.checkActionConditions(sourceCardEl, act.upgradeToRetireConditions, taskContext);
                        targets.forEach(t => {
                            if (!t) return;
                            if (upgradeRetire) {
                                if (t.parentElement && t.parentElement.id.startsWith('opp-')) {
                                    this.requestRetireOpponentCard(t);
                                } else if (t.parentElement) {
                                    this.retireCardFromSlot(t.parentElement);
                                }
                                return;
                            }
                            t.classList.add('rest');
                            if (t.parentElement?.id.startsWith('opp-') && conn && isConnected) {
                                conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_REST_SLOT', slotId: t.parentElement.id.replace('opp-', 'my-') });
                            }
                        });
                        next();
                        break;
                    }

                    case 'GRANT_EVENT_AP_DISCOUNT': {
                        const bonusRange = act.perOutsideEvents > 0
                            ? Math.floor(this.countEventsInMyOutside() / act.perOutsideEvents) * (act.energyStep || 1)
                            : 0;
                        const maxEn = (act.baseMaxEnergy || 0) + bonusRange;
                        const amt = act.amount || 1;
                        this.pendingApDiscounts.push({
                            amount: amt,
                            desc: `必要能源 ${maxEn} 以下事件卡 AP-${amt}`,
                            matchFn: (d) => d && d.type === 'EVENT' && ((d.requiredEnergy?.count || 0) <= maxEn)
                        });
                        showSysMsg(`本回合下次使用必要能源 ${maxEn} 以下的事件卡，消費 AP -${amt}！`);
                        next();
                        break;
                    }

                    case 'FREEZE_TARGET': {
                        const targets = act.target === 'SELECTED' ? taskContext.selectedTargets : [sourceCardEl];
                        targets.forEach(t => {
                            if (!t) return;
                            if (t.parentElement?.id.startsWith('opp-') && conn && isConnected) {
                                conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_FREEZE_SLOT', slotId: t.parentElement.id.replace('opp-', 'my-') });
                            } else if (this.getRuntime(t)) {
                                this.getRuntime(t).frozenNextTurn = true;
                            }
                        });
                        showSysMsg('️ 已對目標賦予「下次起始階段無法轉為活動」效果！');
                        next();
                        break;
                    }

                    case 'RETIRE_TARGET': {
                        if (act.target === 'OPP_FRONT_SELECT') {
                            const oppFront = this.getSlotTopCards('#opp-front-line .slot');
                            if (oppFront.length === 0) {
                                showSysMsg('ℹ️ 對手前線沒有可退場的角色。');
                                next();
                                break;
                            }
                            this.promptModal({
                                title: `選擇退場目標：【${sourceDef?.name || '效果'}】`,
                                desc: '請選擇 1 張對手前線角色退場：',
                                cards: oppFront,
                                selectCount: 1,
                                upTo: true,
                                onConfirm: (sel) => {
                                    sel.forEach(t => this.requestRetireOpponentCard(t));
                                    next();
                                }
                            });
                            break;
                        }
                        const targets = act.target === 'SELECTED' ? taskContext.selectedTargets : [];
                        targets.forEach(t => {
                            if (t.parentElement && t.parentElement.id.startsWith('opp-')) {
                                this.requestRetireOpponentCard(t);
                            } else if (t.parentElement) {
                                this.retireCardFromSlot(t.parentElement);
                            }
                        });
                        next();
                        break;
                    }

                    case 'SEND_TARGET_TO_OPP_LIFE_FACEUP': {
                        taskContext.selectedTargets.forEach(t => {
                            if (t.parentElement && t.parentElement.id.startsWith('opp-')) {
                                if (conn && isConnected) {
                                    conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_SEND_TO_LIFE_FACEUP', slotId: t.parentElement.id.replace('opp-', 'my-') });
                                } else if (this.isSoloTestMode) {
                                    const oppLife = document.getElementById('opp-life-area');
                                    if (oppLife) {
                                        updateBpDisplay(t.parentElement, 0);
                                        oppLife.appendChild(t);
                                        t.classList.remove('is-flipped', 'rest');
                                        t.classList.add('in-life');
                                        t.style.position = 'absolute';
                                        recalcStacking(oppLife);
                                        updateSlotCounts();
                                    }
                                }
                            }
                        });
                        next();
                        break;
                    }

                    case 'SEND_TARGET_TO_BOTTOM': {
                        taskContext.selectedTargets.forEach(t => {
                            if (t.parentElement && t.parentElement.id.startsWith('opp-')) {
                                if (conn && isConnected) {
                                    conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_BOTTOM_SLOT', slotId: t.parentElement.id.replace('opp-', 'my-') });
                                } else if (this.isSoloTestMode) {
                                    const oppDeck = document.getElementById('opp-deck-area');
                                    if (oppDeck) {
                                        updateBpDisplay(t.parentElement, 0);
                                        oppDeck.insertBefore(t, oppDeck.firstChild);
                                        t.classList.add('is-flipped'); t.classList.remove('rest');
                                        recalcStacking(oppDeck); updateSlotCounts();
                                    }
                                }
                            }
                        });
                        next();
                        break;
                    }

                    case 'SEND_TARGET_TO_REMOVE': {
                        taskContext.selectedTargets.forEach(t => {
                            if (t.parentElement && t.parentElement.id.startsWith('opp-')) {
                                if (conn && isConnected) {
                                    conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_REMOVE_SLOT', slotId: t.parentElement.id.replace('opp-', 'my-') });
                                } else if (this.isSoloTestMode) {
                                    const oppRem = document.getElementById('opp-remove-area');
                                    if (oppRem) {
                                        updateBpDisplay(t.parentElement, 0);
                                        this.moveCardToZone(t, oppRem);
                                    }
                                }
                            }
                        });
                        next();
                        break;
                    }

                    case 'MODIFY_BP': {
                        if (act.target === 'ALL_MY_TRAIT') {
                            const bpSelector = act.zone === 'FRONT_LINE'
                                ? '#my-front-line .slot'
                                : (act.zone === 'ENERGY_LINE' ? '#my-energy-line .slot' : '#my-front-line .slot, #my-energy-line .slot');
                            document.querySelectorAll(bpSelector).forEach(slot => {
                                const top = this.getTopCardInSlot(slot);
                                const d = this.getCardDef(top);
                                if (d && (!act.filterTrait || d.traits?.includes(act.filterTrait))) {
                                    this.addSlotBp(slot, act.amount);
                                }
                            });
                            showSysMsg(`️ 我方全體 [${act.filterTrait}] 角色本回合 BP ${act.amount > 0 ? '+' : ''}${act.amount}！`);
                        } else {
                            const targets = act.target === 'SELECTED' ? taskContext.selectedTargets : [sourceCardEl];
                            targets.forEach(t => {
                                if (t && t.parentElement) {
                                    if (act.duration === 'NEXT_MY_TURN') {
                                        const trt = this.getRuntime(t);
                                        if (trt) trt.persistentBp = (trt.persistentBp || 0) + act.amount;
                                    }
                                    this.addSlotBp(t.parentElement, act.amount);
                                }
                            });
                        }
                        next();
                        break;
                    }

                    case 'GRANT_KEYWORD': {
                        const targets = act.target === 'SELECTED' && taskContext.selectedTargets.length > 0
                            ? taskContext.selectedTargets
                            : [sourceCardEl];
                        targets.forEach(t => {
                            const trt = this.getRuntime(t);
                            if (trt) {
                                trt.tempKeywords[act.keyword] = (trt.tempKeywords[act.keyword] || 0) + act.value;
                                showSysMsg(`已賦予【${this.getCardDef(t)?.name || '角色'}】[${act.keyword} (${act.value})]！`);
                            }
                        });
                        next();
                        break;
                    }

                    case 'GRANT_UNBLOCKABLE_BY_LOW_BP': {
                        const targets = act.target === 'SELECTED' && taskContext.selectedTargets.length > 0
                            ? taskContext.selectedTargets
                            : [sourceCardEl];
                        targets.forEach(t => {
                            const trt = this.getRuntime(t);
                            if (trt) {
                                trt.tempKeywords.UNBLOCKABLE_MAX_BP = act.maxBp;
                                showSysMsg(`【${this.getCardDef(t)?.name}】本回合不會被 BP ${act.maxBp} 以下的角色防禦！`);
                            }
                        });
                        next();
                        break;
                    }

                    case 'GRANT_UNBLOCKABLE_BY_HIGH_BP': {
                        const targets = act.target === 'SELECTED' && taskContext.selectedTargets.length > 0
                            ? taskContext.selectedTargets
                            : [sourceCardEl];
                        targets.forEach(t => {
                            const trt = this.getRuntime(t);
                            if (trt) {
                                trt.tempKeywords.UNBLOCKABLE_MIN_BP = act.minBp;
                                showSysMsg(`【${this.getCardDef(t)?.name}】本回合不會被 BP ${act.minBp} 以上的角色防禦！`);
                            }
                        });
                        next();
                        break;
                    }

                    case 'RETRIGGER_ON_PLAY': {
                        this.triggerCardAbilities(sourceCardEl, 'ON_PLAY', next);
                        break;
                    }

                    case 'BOOST_GENERATED_ENERGY': {
                        if (act.duration === 'TURN' && rt) {
                            rt.tempEnergyBoost.push({ color: act.color, count: act.count });
                            showSysMsg(`【${sourceDef?.name}】本回合產生能源 +${COLOR_NAMES[act.color]}×${act.count}！`);
                        }
                        next();
                        break;
                    }

                    case 'DELAYED_SELF_RETIRE': {
                        if (rt) rt.retireAtEndOfMain = true;
                        showSysMsg(`已排程：【${sourceDef?.name}】將於主要階段結束時自動退場。`);
                        next();
                        break;
                    }

                    case 'ACTIVATE_AP': {
                        this.activateMyApCards(act.count);
                        next();
                        break;
                    }

                    case 'LOOK_TOP_DECK': {
                        const deckArea = document.getElementById('my-deck-area');
                        const outsideArea = document.getElementById('my-outside-area');
                        const removeArea = document.getElementById('my-remove-area');
                        const allDeckCards = Array.from(deckArea.querySelectorAll('.card'));
                        const lookCount = Math.min(act.count, allDeckCards.length);
                        if (lookCount === 0) { next(); break; }

                        const topCards = allDeckCards.slice(allDeckCards.length - lookCount).reverse();

                        if (act.pickUpTo === 0 && act.remainderTo === 'TOP_OR_BOTTOM') {
                            this.promptModal({
                                title: `檢視牌組頂端 ${lookCount} 張`,
                                desc: `你檢視了【${this.getCardDef(topCards[0])?.name}】，請選擇要放回牌組頂部或底部：`,
                                cards: topCards,
                                customButtons: [
                                    {
                                        label: '⬆️ 放回牌組【頂部】',
                                        color: '#4f739e',
                                        onClick: () => {
                                            sendSystemChat(`[規則引擎] 對手檢視牌頂 ${lookCount} 張後，將其放回牌組【頂部】。`);
                                            next();
                                        }
                                    },
                                    {
                                        label: '⬇️ 放回牌組【底部】',
                                        color: '#8d7cc4',
                                        onClick: () => {
                                            topCards.forEach(c => deckArea.insertBefore(c, deckArea.firstChild));
                                            recalcStacking(deckArea);
                                            sendSystemChat(`[規則引擎] 對手檢視牌頂 ${lookCount} 張後，將其放到牌組【底部】。`);
                                            next();
                                        }
                                    }
                                ]
                            });
                            break;
                        }

                        const isPickOutside = act.pickAction === 'OUTSIDE';
                        const remDestLabel = act.remainderTo === 'OUTSIDE' ? '場外' : (act.remainderTo === 'TOP' ? '牌組頂端' : (act.remainderTo === 'REMOVE' ? '移除區' : '牌組底部'));
                        const traitList = act.filterTraits?.length ? act.filterTraits : (act.filterTrait ? [act.filterTrait] : []);
                        const nameList = act.filterNames?.length ? act.filterNames : (act.filterName ? [act.filterName] : []);

                        this.promptModal({
                            title: `檢索牌組頂端 ${lookCount} 張`,
                            desc: `請點選${act.upTo !== false ? '最多' : ''} ${act.pickUpTo} 張${traitList.length ? `［特徴：${traitList.join('/')}］` : ''}${nameList.length ? `〈${nameList.join('/')}〉` : ''}卡片${isPickOutside ? '放置於【場外】' : '加入【手牌】'}，其餘卡片將自動置於【${remDestLabel}】：`,
                            cards: topCards,
                            cardFilterFn: (c) => {
                                const d = this.getCardDef(c);
                                if (!d) return false;
                                if (traitList.length > 0 || nameList.length > 0) {
                                    const matchTrait = traitList.some(t => d.traits && d.traits.includes(t));
                                    const matchName = nameList.some(n => d.name && d.name.includes(n));
                                    return matchTrait || matchName;
                                }
                                return true;
                            },
                            selectCount: act.pickUpTo,
                            upTo: act.upTo !== false,
                            onConfirm: (picked) => {
                                const handArea = document.getElementById('my-hand-area');
                                picked.forEach(c => {
                                    if (isPickOutside) {
                                        this.moveCardToZone(c, outsideArea);
                                        sendSystemChat(`️ [牌頂堆墓] 對手從牌頂將【${this.getCardDef(c)?.name}】放置於場外！`);
                                    } else {
                                        this.moveCardToZone(c, handArea);
                                        sendSystemChat(`[公開檢索] 對手從牌頂檢索並公開了【${this.getCardDef(c)?.name}】加入手牌！`);
                                    }
                                });
                                const restCards = topCards.filter(c => !picked.includes(c));
                                if (!isPickOutside) taskContext.addedFromLook = picked.length > 0;
                                if (act.remainderTo === 'OUTSIDE') {
                                    restCards.forEach(c => this.moveCardToZone(c, outsideArea));
                                    recalcStacking(deckArea);
                                    next();
                                } else if (act.remainderTo === 'REMOVE') {
                                    restCards.forEach(c => this.moveCardToZone(c, removeArea));
                                    recalcStacking(deckArea);
                                    next();
                                } else if (act.remainderTo === 'TOP') {
                                    this.promptOrderCardsToDeck(restCards, 'TOP', next);
                                } else {
                                    this.promptOrderCardsToDeck(restCards, 'BOTTOM', next);
                                }
                            }
                        });
                        break;
                    }

                    case 'RECOVER_FROM_OUTSIDE': {
                        const outsideCards = Array.from(document.querySelectorAll('#my-outside-area .card')).filter(c => {
                            const d = this.getCardDef(c);
                            if (!d || d.type !== 'CHARACTER') return false;
                            if (!this.matchesTargetFilters(c, act)) return false;
                            return true;
                        });
                        if (outsideCards.length === 0) {
                            showSysMsg('ℹ️ 場外目前沒有可回收的角色卡。');
                            next();
                            break;
                        }
                        this.promptModal({
                            title: `️ 從場外回收角色卡`,
                            desc: `請選擇最多 ${act.count} 張場外的角色卡加入手牌：`,
                            cards: outsideCards,
                            selectCount: act.count,
                            upTo: true,
                            onConfirm: (selected) => {
                                const hand = document.getElementById('my-hand-area');
                                selected.forEach(c => {
                                    this.moveCardToZone(c, hand);
                                    sendSystemChat(`️ [規則引擎] 對手從場外回收了【${this.getCardDef(c)?.name}】至手牌。`);
                                });
                                next();
                            }
                        });
                        break;
                    }

                    case 'BOUNCE_TO_HAND': {
                        if (act.target === 'SELECTED' && taskContext.selectedTargets.length > 0) {
                            taskContext.selectedTargets.forEach(t => {
                                if (t.parentElement && t.parentElement.id.startsWith('opp-')) {
                                    this.requestBounceOpponentCard(t);
                                } else if (t.parentElement) {
                                    this.bounceSlotTopCardToHand(t.parentElement);
                                }
                            });
                            next();
                            break;
                        }

                        const otherCandidates = this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').filter(c => {
                            if (c === sourceCardEl) return false;
                            const d = this.getCardDef(c);
                            return d && d.type === 'CHARACTER' && (!act.maxRequiredEnergy || d.requiredEnergy.count <= act.maxRequiredEnergy);
                        });

                        const hand = document.getElementById('my-hand-area');
                        if (otherCandidates.length === 0) {
                            if (act.selfFallback) {
                                showSysMsg(`️ 場上無其他符合條件的角色，【${sourceDef?.name}】依效果返回手牌！`);
                                this.moveCardToZone(sourceCardEl, hand);
                            }
                            next();
                            break;
                        }

                        this.promptModal({
                            title: `️ 選擇彈回手牌的角色`,
                            desc: `請選擇 1 張我方場上必要能源 ${act.maxRequiredEnergy} 以下的其他角色返回手牌：`,
                            cards: otherCandidates,
                            selectCount: 1,
                            upTo: false,
                            onConfirm: (selected) => {
                                if (selected.length > 0) this.bounceSlotTopCardToHand(selected[0].parentElement);
                                next();
                            }
                        });
                        break;
                    }

                    // 🌟 遇到複雜專屬句型時，改為非阻塞提示並直接交回控制權讓玩家手動操作，不再彈出大視窗打斷對戰
                    case 'INTERACTIVE_FALLBACK': {
                        const cname = sourceDef?.name || '此卡';
                        showSysMsg(`ℹ️ 【${cname}】含進階效果，請直接在牌桌手動處理`);
                        this.recordLog(`MANUAL_SKIP: ${cname} -> ${act.rawSentence}`);
                        next();
                        break;
                    }

                    default:
                        next();
                        break;
                }
            } catch (err) {
                const actionType = act && typeof act.type === 'string' ? act.type : 'UNKNOWN';
                const errMsg = `效果執行異常 (${actionType}): ${err?.message || err}`;
                console.warn('⚠️ [UARuleEngine Caught Error]', errMsg);
                if (typeof this.recordLog === 'function') {
                    this.recordLog(`ERROR: ${errMsg}`);
                }
                if (this.lastExecutedContext) {
                    this.lastExecutedContext.lastError = errMsg;
                }
                showSysMsg(`️ ${errMsg}，已自動切換為手動輔助結算！`);
                this.openInteractiveFallbackModal(
                    sourceCardEl,
                    {
                        type: 'INTERACTIVE_FALLBACK',
                        rawSentence: (act && typeof act.rawSentence === 'string' ? act.rawSentence : `[動作異常: ${actionType}] ${err?.message || ''}`)
                    },
                    taskContext,
                    next
                );
            }
        }
        openInteractiveFallbackModal(sourceCardEl, act, taskContext, onDone) {
            const sourceDef = this.getCardDef(sourceCardEl);
            const cardName = this.getDisplayName(sourceDef) || '卡片';
            const fullEffect = this.getDisplayEffectText(sourceDef) || act.rawSentence || '';

            const reopenSelf = () => this.openInteractiveFallbackModal(sourceCardEl, act, taskContext, onDone);

            this.promptModal({
                title: `️ 手動輔助結算：【${cardName}】 (${sourceDef?.id || ''})`,
                desc: `【當前待結算子句】\n「${act.rawSentence}」\n\n【卡片完整效果原文】\n${fullEffect}`,
                cards: sourceCardEl ? [sourceCardEl] : [],
                customButtons: [
                    {
                        label: '✅ 已手動處理完成',
                        color: '#2ecc71',
                        onClick: () => {
                            showSysMsg(`️ 【${cardName}】此效果為手動處理`);
                            sendSystemChat(`️ [手動處理] 【${cardName}】的效果（「${act.rawSentence}」）此效果為手動處理。`);
                            onDone();
                        }
                    },
                    {
                        label: '⏭️ 略過',
                        color: '#7f8c8d',
                        onClick: () => {
                            showSysMsg(`⏭️ 已略過【${cardName}】的子效果`);
                            onDone();
                        }
                    },
                    {
                        label: '🐞 複製錯誤回報',
                        color: '#d35400',
                        onClick: () => {
                            this.copyBugReportToClipboard(sourceCardEl);
                            reopenSelf();
                        }
                    }
                ]
            });

            const actionsBox = document.getElementById('ua-prompt-actions');
            const modal = document.getElementById('ua-prompt-modal');
            if (!actionsBox || !modal) return;

            const oldToolbox = document.getElementById('ua-fallback-toolbox');
            if (oldToolbox) oldToolbox.remove();

            const toolbox = document.createElement('div');
            toolbox.id = 'ua-fallback-toolbox';
            toolbox.style.cssText = `
                width: 100%; background: rgba(0, 0, 0, 0.45); border: 1px solid rgba(0, 255, 204, 0.35);
                border-radius: 10px; padding: 12px; margin-bottom: 14px; display: flex;
                flex-direction: column; gap: 10px; box-sizing: border-box; text-align: left;
            `;

            const inputStyle = `width: 52px; padding: 4px 6px; border-radius: 4px; border: 1px solid #6c93c7; background: #1c1f36; color: #fff; font-weight: bold; text-align: center;`;
            const selectStyle = `padding: 4px 6px; border-radius: 4px; border: 1px solid #6c93c7; background: #1c1f36; color: #fff; font-weight: bold;`;
            const rowStyle = `display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px;`;

            toolbox.innerHTML = `
                <div style="color:#00ffcc; font-weight:bold; font-size:13px; border-bottom:1px solid rgba(255,255,255,0.15); padding-bottom:4px;">
                    🧰 通用效果調整工具（執行後可繼續操作，完成後請點下方「已手動處理完成」）
                </div>
                <div style="${rowStyle}">
                    <span>🃏 抽牌：</span>
                    <input id="fb-draw-n" type="number" min="1" max="10" value="1" style="${inputStyle}">
                    <span>張</span>
                    <button id="fb-btn-draw" class="ctrl-btn" style="background:#4f9678;">執行抽牌</button>
                    <span style="margin-left:10px;">🔍 看牌頂：</span>
                    <input id="fb-look-n" type="number" min="1" max="10" value="3" style="${inputStyle}">
                    <span>張</span>
                    <button id="fb-btn-look" class="ctrl-btn" style="background:#6c93c7;">檢視/排序牌頂</button>
                </div>
                <div style="${rowStyle}">
                    <span>⚔️ 選目標 BP：</span>
                    <select id="fb-bp-owner" style="${selectStyle}">
                        <option value="MY">我方前線</option>
                        <option value="OPP">對手前線</option>
                    </select>
                    <input id="fb-bp-val" type="number" step="500" value="1000" style="width:76px; padding:4px 6px; border-radius:4px; border:1px solid #e67e22; background:#1c1f36; color:#fff; font-weight:bold; text-align:center;">
                    <button id="fb-btn-bp" class="ctrl-btn" style="background:#e67e22;">選目標改 BP</button>
                    <button id="fb-btn-bp-neg" class="ctrl-btn" style="background:#c1596f;">選目標 -BP</button>
                </div>
                <div style="${rowStyle}">
                    <span>🔄 卡片移動：</span>
                    <select id="fb-move-src" style="${selectStyle}">
                        <option value="OPP_FIELD">對手場上角色</option>
                        <option value="MY_FIELD">我方場上角色</option>
                        <option value="MY_HAND">我方手牌</option>
                        <option value="MY_OUTSIDE">我方場外</option>
                    </select>
                    <span>➔</span>
                    <select id="fb-move-dest" style="${selectStyle}">
                        <option value="RETIRE">退場 (送場外)</option>
                        <option value="HAND">返回/加入手牌</option>
                        <option value="OUTSIDE">放置於場外</option>
                    </select>
                    <button id="fb-btn-move" class="ctrl-btn" style="background:#8d7cc4;">選擇卡片移動</button>
                </div>
            `;

            actionsBox.parentNode.insertBefore(toolbox, actionsBox);

            // 1. 抽牌 N 張
            toolbox.querySelector('#fb-btn-draw').onclick = () => {
                const n = Math.max(1, parseInt(toolbox.querySelector('#fb-draw-n').value, 10) || 1);
                this.drawCards(n);
                showSysMsg(`️ [手動處理] 抽取了 ${n} 張牌`);
                sendSystemChat(`️ [手動處理] 對手因【${cardName}】效果抽取了 ${n} 張牌（此效果為手動處理）。`);
            };

            // 2. 看牌頂 N 張
            toolbox.querySelector('#fb-btn-look').onclick = () => {
                const n = Math.max(1, parseInt(toolbox.querySelector('#fb-look-n').value, 10) || 1);
                modal.style.display = 'none';
                toolbox.remove();
                this.executeAbilityActions(
                    sourceCardEl,
                    [{ type: 'LOOK_AND_ARRANGE_TOP', count: n, keepUpTo: n, remainderTo: 'BOTTOM' }],
                    0,
                    taskContext,
                    reopenSelf
                );
            };

            // 3. 選目標 BP ±N
            const triggerBpSelect = (sign = 1) => {
                const owner = toolbox.querySelector('#fb-bp-owner').value;
                const rawVal = parseInt(toolbox.querySelector('#fb-bp-val').value, 10) || 1000;
                const amount = sign < 0 ? -Math.abs(rawVal) : rawVal;
                modal.style.display = 'none';
                toolbox.remove();
                this.executeAbilityActions(
                    sourceCardEl,
                    [
                        { type: 'SELECT_TARGET', owner, zone: 'FRONT_LINE', count: 1, upTo: true },
                        { type: 'MODIFY_BP', amount, target: 'SELECTED' }
                    ],
                    0,
                    { ...taskContext, selectedTargets: [] },
                    reopenSelf
                );
            };
            toolbox.querySelector('#fb-btn-bp').onclick = () => triggerBpSelect(1);
            toolbox.querySelector('#fb-btn-bp-neg').onclick = () => triggerBpSelect(-1);

            // 4. 退場 / 手牌 / 場外移動
            toolbox.querySelector('#fb-btn-move').onclick = () => {
                const src = toolbox.querySelector('#fb-move-src').value;
                const dest = toolbox.querySelector('#fb-move-dest').value;
                let candidates = [];
                if (src === 'OPP_FIELD') candidates = this.getSlotTopCards('#opp-front-line .slot, #opp-energy-line .slot');
                else if (src === 'MY_FIELD') candidates = this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot');
                else if (src === 'MY_HAND') candidates = Array.from(document.querySelectorAll('#my-hand-area .card'));
                else if (src === 'MY_OUTSIDE') candidates = Array.from(document.querySelectorAll('#my-outside-area .card'));

                if (candidates.length === 0) {
                    showSysMsg('ℹ️ 該來源區域目前沒有可選擇的卡片。');
                    return;
                }

                toolbox.remove();
                this.promptModal({
                    title: `手動選擇卡片移動 (${src} ➔ ${dest})`,
                    desc: `請點選 1 張目標卡片執行【${dest === 'RETIRE' ? '退場' : (dest === 'HAND' ? '移至手牌' : '移至場外')}】：`,
                    cards: candidates,
                    selectCount: 1,
                    upTo: true,
                    onConfirm: (selected) => {
                        if (selected.length > 0) {
                            const target = selected[0];
                            if (src === 'OPP_FIELD') {
                                if (dest === 'HAND') this.requestBounceOpponentCard(target);
                                else this.requestRetireOpponentCard(target);
                            } else if (src === 'MY_FIELD') {
                                if (dest === 'HAND') this.bounceSlotTopCardToHand(target.parentElement);
                                else this.retireCardFromSlot(target.parentElement);
                            } else {
                                const zoneEl = document.getElementById(dest === 'HAND' ? 'my-hand-area' : 'my-outside-area');
                                this.moveCardToZone(target, zoneEl);
                            }
                            showSysMsg(`️ 【${cardName}】此效果為手動處理`);
                            sendSystemChat(`️ [手動處理] 對手透過【${cardName}】移動了卡片（此效果為手動處理）。`);
                        }
                        reopenSelf();
                    }
                });
            };
        }
        // ==================== 戰鬥與生命區 Trigger ====================

        getContinuousBpDelta(cardEl) {
            if (!cardEl) return 0;
            const def = this.getCardDef(cardEl);
            if (!def || def.type !== 'CHARACTER' || typeof def.bp !== 'number') return 0;
            const slot = cardEl.parentElement;
            if (!slot || !slot.id) return 0;
            const isOpp = slot.id.startsWith('opp-');
            if (isOpp) {
                if (this.oppSyncedEffectiveBp && typeof this.oppSyncedEffectiveBp[slot.id] === 'number') {
                    const tracker = slot.querySelector('.bp-tracker');
                    const mod = tracker ? (parseInt(tracker.dataset.bp, 10) || 0) : 0;
                    const baseWithMod = Math.max(0, def.bp + mod);
                    return this.oppSyncedEffectiveBp[slot.id] - baseWithMod;
                }
                return 0;
            }
            if (cardEl.classList.contains('is-flipped')) return 0;
            if (this.isCardSilenced(cardEl)) return 0;
            const script = this.getCardScript(cardEl);
            const rtBp = this.getRuntime(cardEl);
            const hasScriptBpMethod = !!(script && typeof script.getContinuousBpBonus === 'function');
            const raidBpOk = !script?.requireRaided || !!rtBp?.isRaided;
            const scriptBonus = (hasScriptBpMethod && raidBpOk) ? (script.getContinuousBpBonus(this, cardEl) || 0) : 0;
            const v3View = window.UAV3Bridge ? window.UAV3Bridge.evalContinuousView(this, cardEl) : null;
            const v3Bonus = v3View
                ? (hasScriptBpMethod ? (v3View.allyAuraBpDelta || 0) : (v3View.bpDelta || 0))
                : 0;
            let allyAuraBp = 0;
            if (!this._inAllyBpEval) {
                this._inAllyBpEval = true;
                try {
                    this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').forEach(ally => {
                        if (this.isCardSilenced(ally)) return;
                        const aScr = this.getCardScript(ally);
                        const aRaidOk = !aScr?.requireRaided || !!this.getRuntime(ally)?.isRaided;
                        if (aScr && aRaidOk && typeof aScr.getAllyBpBonus === 'function') {
                            allyAuraBp += (aScr.getAllyBpBonus(this, ally, cardEl) || 0);
                        }
                    });
                } finally { this._inAllyBpEval = false; }
            }
            return scriptBonus + v3Bonus + allyAuraBp;
        }

        refreshAllSlotBpDisplays() {
            if (typeof updateBpDisplay !== 'function') return;
            document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot, #opp-front-line .slot, #opp-energy-line .slot').forEach(slot => {
                const tracker = slot.querySelector('.bp-tracker');
                if (!tracker) return;
                const mod = parseInt(tracker.dataset.bp, 10) || 0;
                updateBpDisplay(slot, mod);
            });
        }

        getEffectiveCardBp(cardEl) {
            const def = this.getCardDef(cardEl);
            if (!def || !def.bp) return 0;
            const slot = cardEl.parentElement;
            const isOpp = !!(slot && slot.id && slot.id.startsWith('opp-'));
            if (isOpp && this.oppSyncedEffectiveBp && typeof this.oppSyncedEffectiveBp[slot.id] === 'number') {
                return Math.max(0, this.oppSyncedEffectiveBp[slot.id]);
            }
            const tracker = slot ? slot.querySelector('.bp-tracker') : null;
            const mod = tracker ? (parseInt(tracker.dataset.bp, 10) || 0) : 0;
            if (isOpp) return Math.max(0, def.bp + mod);
            return Math.max(0, def.bp + mod + this.getContinuousBpDelta(cardEl));
        }

        addSlotBp(slot, delta) {
            if (!slot) return;
            const topForImmune = this.getTopCardInSlot(slot);
            if (delta < 0 && topForImmune) {
                const prot = this.getCardProtections(topForImmune);
                const oppProt = (slot.id && slot.id.startsWith('opp-')) ? this.oppSyncedProtections?.[slot.id] : null;
                if (prot.immuneBpMinus || oppProt?.immuneBpMinus) {
                    showSysMsg(`【${this.getCardDef(topForImmune)?.name || '角色'}】不受 BP 減少效果影響！`);
                    return;
                }
            }
            const tracker = slot.querySelector('.bp-tracker');
            if (!tracker) return;
            const newBp = (parseInt(tracker.dataset.bp, 10) || 0) + delta;
            if (slot.id.startsWith('opp-') && this.oppSyncedEffectiveBp && typeof this.oppSyncedEffectiveBp[slot.id] === 'number') {
                this.oppSyncedEffectiveBp[slot.id] = Math.max(0, this.oppSyncedEffectiveBp[slot.id] + delta);
            }
            updateBpDisplay(slot, newBp);
            if (delta !== 0 && typeof window.playBpFloatAnim === 'function') {
                window.playBpFloatAnim(slot, delta);
            }

            const topCard = this.getTopCardInSlot(slot);
            if (delta > 0 && topCard && slot.id && slot.id.startsWith('my-') && !this.isCardSilenced(topCard) && !this._inBpIncreasedHook) {
                const bpSc = this.getCardScript(topCard);
                if (bpSc && typeof bpSc.onBpIncreased === 'function') {
                    this._inBpIncreasedHook = true;
                    try { bpSc.onBpIncreased(this, topCard, delta); } finally { this._inBpIncreasedHook = false; }
                }
            }
            if (topCard && this.getEffectiveCardBp(topCard) <= 0) {
                this.retiredByEffectOrZeroBpThisTurn = true;
                showSysMsg(`【${this.getCardDef(topCard)?.name}】因 BP 降至 0 以下而退場！`);
                if (slot.id.startsWith('my-')) {
                    this.retireCardFromSlot(slot);
                } else if (conn && isConnected) {
                    const localSlotId = slot.id.replace('opp-', 'my-');
                    conn.send({ type: 'UPDATE_OPP_BP', slotId: localSlotId, bp: newBp });
                    conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_RETIRE_SLOT', slotId: localSlotId });
                } else if (this.isSoloTestMode) {
                    this.requestRetireOpponentCard(topCard);
                }
                return;
            }

            if (slot.id.startsWith('opp-') && conn && isConnected) {
                conn.send({ type: 'UPDATE_OPP_BP', slotId: slot.id.replace('opp-', 'my-'), bp: newBp });
            }
            this.renderKeywordBadgesOnBoard();
            broadcastMyState();
        }

        promptSnipeTarget(attackerSlot, attackerCard) {
            const rt = this.getRuntime(attackerCard);
            const sc = this.getCardScript(attackerCard);
            const excludeMinBp = rt?.tempKeywords?.SNIPE_EXCLUDE_MIN_BP
                || (sc && (typeof sc.getSnipeExcludeMinBp === 'function' ? sc.getSnipeExcludeMinBp(this, attackerCard) : sc.snipeExcludeMinBp))
                || 0;
            const oppFrontCards = this.getSlotTopCards('#opp-front-line .slot').filter(c => {
                if (excludeMinBp > 0 && this.getEffectiveCardBp(c) >= excludeMinBp) return false;
                return true;
            });
            if (oppFrontCards.length === 0) {
                showSysMsg(excludeMinBp > 0 ? `對手前線沒有 BP 低於 ${excludeMinBp} 的角色可供狙擊！` : '對手前線沒有角色可供狙擊！');
                return;
            }
            this.promptModal({
                title: `發動 [狙い撃ち (狙擊)]`,
                desc: `請選擇對手前線 1 張${excludeMinBp > 0 ? ` BP 低於 ${excludeMinBp} 的` : ''}角色進行指定攻擊（對手無法使用其他角色防禦，且不觸發防禦時效果）：`,
                cards: oppFrontCards,
                selectCount: 1,
                upTo: false,
                onConfirm: (selected) => {
                    if (selected.length > 0) this.declareAttack(attackerSlot, attackerCard, selected[0].parentElement);
                }
            });
        }

// 嚴格白名單驗證：只允許合法的前線與能源線卡槽 ID
        isValidMySlotId(slotId) {
            return typeof slotId === 'string' && /^my-(fl|en)-[1-4]$/.test(slotId);
        }

        isValidOppSlotId(slotId) {
            return typeof slotId === 'string' && /^opp-(fl|en)-[1-4]$/.test(slotId);
        }

        clearCombatLock() {
            if (this.combatTimeoutId) {
                clearTimeout(this.combatTimeoutId);
                this.combatTimeoutId = null;
            }
            this.combatState = null;
            this.updateEnergyHUD();
        }

        declareAttack(attackerSlot, attackerCard, snipedOppSlot = null) {
            if (this.waitingForOppTrigger) {
                showSysMsg('對手正在處理生命觸發效果，請稍候！');
                return;
            }
            if (this.combatState) {
                showSysMsg('請等待當前攻擊結算完成！');
                return;
            }

            const def = this.getCardDef(attackerCard);
            const rt = this.getRuntime(attackerCard);
            const v3AtkGuard = window.UAV3Bridge ? window.UAV3Bridge.evalContinuousView(this, attackerCard) : null;
            const atkGuardScr = this.isCardSilenced(attackerCard) ? null : this.getCardScript(attackerCard);
            if (v3AtkGuard?.cannotAttack || rt?.tempKeywords?.CANNOT_ATTACK || rt?.persistentKeywords?.CANNOT_ATTACK || (atkGuardScr && typeof atkGuardScr.canAttack === 'function' && !atkGuardScr.canAttack(this, attackerCard))) {
                showSysMsg(`【${def?.name || '角色'}】本回合無法宣告攻擊！`);
                return;
            }

            attackerCard.classList.add('rest');
            rt.attackCountThisTurn++;
            this.myAttackCountThisTurn = (this.myAttackCountThisTurn || 0) + 1;
            if (def?.name) {
                this.attackedCharNamesThisTurn = this.attackedCharNamesThisTurn || new Set();
                this.attackedCharNamesThisTurn.add(def.name);
            }
            const atkSilenced = this.isCardSilenced(attackerCard);
            if (!atkSilenced && rt?.tempKeywords?.ON_ATTACK_DRAW) this.drawCards(1);

            const innateAtkKw = atkSilenced ? {} : this.getInnateStaticKeywords(def);
            const v3AtkView = (!atkSilenced && window.UAV3Bridge) ? window.UAV3Bridge.evalContinuousView(this, attackerCard) : null;
            if (!atkSilenced && (innateAtkKw.doubleAttack || v3AtkView?.doubleAttack || rt.tempKeywords?.DOUBLE_ATTACK) && rt.attackCountThisTurn === 1) {
                attackerCard.classList.remove('rest');
                showSysMsg(`發動 [2回アタック]：【${def.name}】在第一次攻擊時重新轉為活動狀態！`);
            }

            // 等待 [アタック時] 與全場友軍攻擊監聽全部結算完畢後，再計算最終 BP 並送出攻擊宣告
            this.triggerCardAbilities(attackerCard, 'ON_ATTACK', () => {
                this.dispatchFieldTiming('ON_ALLY_ATTACK', 'onAllyAttack', null, { attackerCardEl: attackerCard, attackerDef: def });
                broadcastMyState();

                const atkBp = this.getEffectiveCardBp(attackerCard);

                if (snipedOppSlot) {
                    const targetCard = this.getTopCardInSlot(snipedOppSlot);
                    const targetName = this.getCardDef(targetCard)?.name || '角色';
                    sendSystemChat(`[戰鬥] 對手的【${def.name} (BP ${atkBp})】對你的【${targetName}】發動了狙擊！`);
                    if (conn && isConnected) {
                        conn.send({
                            type: 'ENGINE_EVENT',
                            subType: 'OPP_SNIPE_ATTACK',
                            attackerCardId: def.id || '',
                            attackerName: def.name,
                            attackerBp: atkBp,
                            attackerImageUrl: attackerCard.querySelector('.card-front img')?.src || def.imageUrl || '',
                            targetName,
                            impact: this.getCardImpactValue(attackerCard)
                        });
                    }
                    this.resolveCharacterBattle(attackerSlot, attackerCard, snipedOppSlot, targetCard);
                    return;
                }

                sendSystemChat(`️ [戰鬥] 【${def.name} (BP ${atkBp})】向對手玩家宣告攻擊！`);
                if (conn && isConnected) {
                    const attackId = 'atk_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
                    this.combatState = {
                        attackId,
                        attackerSlotId: attackerSlot.id,
                        attackerNetId: attackerCard.dataset.networkId
                    };
                    this.updateEnergyHUD();

                    // 設定 25 秒防卡死逾時保護：若對手斷線或關閉視窗未回應，自動解除鎖定
                    this.combatTimeoutId = setTimeout(() => {
                        if (this.combatState && this.combatState.attackId === attackId) {
                            showSysMsg('️ 對手逾時未回應防禦，已自動解除戰鬥等待鎖定。');
                            this.clearCombatLock();
                        }
                    }, 25000);

                    const atkNowSilenced = this.isCardSilenced(attackerCard);
                    const atkScript = atkNowSilenced ? null : this.getCardScript(attackerCard);
                    const scriptUnb = (atkScript && typeof atkScript.getUnblockableRules === 'function') ? (atkScript.getUnblockableRules(this, attackerCard) || {}) : {};
                    const v3Unb = (!atkNowSilenced && window.UAV3Bridge) ? window.UAV3Bridge.evalContinuousView(this, attackerCard) : null;
                    const effUnblockMax = atkNowSilenced ? 0 : Math.max(
                        innateAtkKw.unblockableMaxBp || 0,
                        v3Unb?.unblockableMaxBp || 0,
                        rt.tempKeywords?.UNBLOCKABLE_MAX_BP || 0,
                        rt.persistentKeywords?.UNBLOCKABLE_MAX_BP || 0,
                        scriptUnb.maxBp || 0
                    );
                    const minCands = atkNowSilenced ? [] : [
                        innateAtkKw.unblockableMinBp,
                        v3Unb?.unblockableMinBp,
                        rt.tempKeywords?.UNBLOCKABLE_MIN_BP,
                        rt.persistentKeywords?.UNBLOCKABLE_MIN_BP,
                        scriptUnb.minBp
                    ].filter(v => v && v > 0);
                    const effUnblockMin = minCands.length > 0 ? Math.min(...minCands) : 0;
                    const minEnCands = atkNowSilenced ? [] : [rt.tempKeywords?.UNBLOCKABLE_MIN_ENERGY, rt.persistentKeywords?.UNBLOCKABLE_MIN_ENERGY, scriptUnb.minEnergy].filter(v => v && v > 0);
                    const effUnblockMinEn = minEnCands.length > 0 ? Math.min(...minEnCands) : 0;
                    const effUnblockRaided = atkNowSilenced ? false : !!(rt.tempKeywords?.UNBLOCKABLE_BY_RAIDED || rt.persistentKeywords?.UNBLOCKABLE_BY_RAIDED || scriptUnb.byRaided || (def.effectText || '').includes('レイド状態のキャラにブロックされない'));
                    const effImpact = this.getCardImpactValue(attackerCard);
                    const effDamage = this.getCardDamageValue(attackerCard);
                    const effDoubleAtk = atkNowSilenced ? false : !!(innateAtkKw.doubleAttack || v3AtkView?.doubleAttack || rt.tempKeywords?.DOUBLE_ATTACK);
                    const effSnipe = atkNowSilenced ? false : !!(innateAtkKw.snipe || v3AtkView?.snipe || rt.tempKeywords?.SNIPE);
                    const effMustBlock = atkNowSilenced ? false : !!(v3AtkView?.mustBlock || rt.tempKeywords?.MUST_BLOCK || rt.persistentKeywords?.MUST_BLOCK || (atkScript && (atkScript.mustBlock || (typeof atkScript.isMustBlock === 'function' && atkScript.isMustBlock(this, attackerCard)))));
                    const effStripsImpactNullify = atkNowSilenced ? false : !!(v3AtkView?.stripsImpactNullify || rt.tempKeywords?.STRIPS_IMPACT_NULLIFY || rt.persistentKeywords?.STRIPS_IMPACT_NULLIFY || (atkScript && atkScript.stripsImpactNullify));
            const effMustBlockMaxBp = atkNowSilenced ? 0 : (rt.tempKeywords?.MUST_BLOCK_MAX_BP || atkScript?.mustBlockMaxBp || 0);
            const effMustBlockGtAtk = atkNowSilenced ? false : !!(rt.tempKeywords?.MUST_BLOCK_GT_ATK_BP || atkScript?.mustBlockGtAttackerBp);
                    conn.send({
                        type: 'ENGINE_EVENT',
                        subType: 'ATTACK_DECLARED',
                        attackId,
                        attackerCardId: def.id || '',
                        attackerImageUrl: attackerCard.querySelector('.card-front img')?.src || def.imageUrl || '',
                        attackerName: def.name,
                        attackerBp: atkBp,
                        attackerBaseBp: def.bp || 0,
                        attackerIsRaided: !!rt.isRaided,
                        impact: effImpact,
                        damage: effDamage,
                        doubleAttack: effDoubleAtk,
                        snipe: effSnipe,
                        mustBlock: effMustBlock,
                        mustBlockMaxBp: effMustBlockMaxBp,
                        mustBlockGtAttackerBp: effMustBlockGtAtk,
                        stripsImpactNullify: effStripsImpactNullify,
                        unblockableMaxBp: effUnblockMax,
                        unblockableMinBp: effUnblockMin,
                        unblockableMinEnergy: effUnblockMinEn,
                        unblockableByRaided: effUnblockRaided,
                        attackerEffectText: def.effectText || ''
                    });
                    showSysMsg('等待對手選擇是否進行防禦 (Block)...');
                } else if (this.isSoloTestMode) {
                    const atkScript = this.getCardScript(attackerCard);
                    const scriptUnb = (atkScript && typeof atkScript.getUnblockableRules === 'function') ? (atkScript.getUnblockableRules(this, attackerCard) || {}) : {};
                    const v3Unb = window.UAV3Bridge ? window.UAV3Bridge.evalContinuousView(this, attackerCard) : null;
                    const effMustBlockSolo = !!(v3Unb?.mustBlock || rt.tempKeywords?.MUST_BLOCK || rt.persistentKeywords?.MUST_BLOCK || (atkScript && (atkScript.mustBlock || (typeof atkScript.isMustBlock === 'function' && atkScript.isMustBlock(this, attackerCard)))));
                    const unblockMax = Math.max(
                        innateAtkKw.unblockableMaxBp || 0,
                        v3Unb?.unblockableMaxBp || 0,
                        rt.tempKeywords?.UNBLOCKABLE_MAX_BP || 0,
                        rt.persistentKeywords?.UNBLOCKABLE_MAX_BP || 0,
                        scriptUnb.maxBp || 0
                    );
                    const minCands = [
                        innateAtkKw.unblockableMinBp,
                        v3Unb?.unblockableMinBp,
                        rt.tempKeywords?.UNBLOCKABLE_MIN_BP,
                        rt.persistentKeywords?.UNBLOCKABLE_MIN_BP,
                        scriptUnb.minBp
                    ].filter(v => v && v > 0);
                    const unblockMin = minCands.length > 0 ? Math.min(...minCands) : 0;
                    const unblockByRaided = !!(rt.tempKeywords?.UNBLOCKABLE_BY_RAIDED || rt.persistentKeywords?.UNBLOCKABLE_BY_RAIDED || scriptUnb.byRaided || (def.effectText || '').includes('レイド状態のキャラにブロックされない'));
                    const oppBlockers = this.getSlotTopCards('#opp-front-line .slot').filter(c => {
                        if (c.classList.contains('rest')) return false;
                        const bp = this.getEffectiveCardBp(c);
                        if (unblockMax && bp <= unblockMax) return false;
                        if (unblockMin && bp >= unblockMin) return false;
                        if (unblockByRaided && this.getRuntime(c)?.isRaided) return false;
                        return true;
                    });
                    if (oppBlockers.length === 0) {
                        if (unblockMax > 0) showSysMsg(`[測試] 對手沒有 BP 超過 ${unblockMax} 的可防禦角色，直接命中生命！`);
                        else if (unblockMin > 0) showSysMsg(`[測試] 對手沒有 BP 低於 ${unblockMin} 的可防禦角色，直接命中生命！`);
                        this.inflictPlayerDamage(attackerCard);
                    } else {
                        const filterNotes = [];
                        if (unblockMax) filterNotes.push(`BP ${unblockMax} 以下不可防禦`);
                        if (unblockMin) filterNotes.push(`BP ${unblockMin} 以上不可防禦`);
                        if (effMustBlockSolo) filterNotes.push('強制防禦：必須防禦');
                        this.promptModal({
                            title: `【測試】模擬對手防禦：${this.getDisplayName(def)} (BP ${atkBp})`,
                            desc: (effMustBlockSolo
                                ? '此攻擊附帶【強制防禦】，對手有可防禦角色時必須選擇 1 張防禦！'
                                : '請選擇對手前線 1 張角色進行防禦（測試比 BP 與衝擊），或點擊「不防禦（直擊生命）」：') + (filterNotes.length ? `\n（${filterNotes.join('、')}）` : ''),
                            cards: oppBlockers,
                            selectCount: 1,
                            upTo: !effMustBlockSolo,
                            customButtons: effMustBlockSolo ? [] : [{
                                label: '不防禦（直擊生命）',
                                color: '#c1596f',
                                onClick: () => this.inflictPlayerDamage(attackerCard)
                            }],
                            onConfirm: (selected) => {
                                if (selected.length === 0) {
                                    if (effMustBlockSolo) return;
                                    this.inflictPlayerDamage(attackerCard);
                                    return;
                                }
                                const defCard = selected[0];
                                defCard.classList.add('rest');
                                this.resolveCharacterBattle(attackerSlot, attackerCard, defCard.parentElement, defCard);
                            }
                        });
                    }
                } else {
                    this.inflictPlayerDamage(attackerCard);
                }
            });
        }

        onOpponentAttackDeclared(data) {
            if (!this.enabled) return;
            this.currentAttackInfo = data;

            const atkDef = data.attackerCardId ? this.getCardDef({ dataset: { cardId: data.attackerCardId } }) : null;
            const U = window.UAUtils || {};
            const atkDispName = atkDef && U.getDisplayName ? U.getDisplayName(atkDef) : (data.attackerName || '對手角色');
            const atkImg = data.attackerImageUrl || atkDef?.imageUrl || '';

            // 彙整對手攻擊角色所有生效中的戰鬥關鍵字與攻擊時效果，讓防守方清楚判斷是否阻擋
            const atkTags = [];
            if (data.impact > 0) atkTags.push({ text: `衝擊 (${data.impact})`, bg: '#c0392b' });
            if (data.damage > 1) atkTags.push({ text: `傷害 (${data.damage})`, bg: '#e67e22' });
            if (data.doubleAttack) atkTags.push({ text: '2回攻擊', bg: '#d35400' });
            if (data.snipe) atkTags.push({ text: '狙擊', bg: '#8e44ad' });
            if (data.unblockableMinBp > 0) atkTags.push({ text: `BP ${data.unblockableMinBp}+ 不可阻擋`, bg: '#16a085' });
            if (data.unblockableMaxBp > 0) atkTags.push({ text: `BP ${data.unblockableMaxBp} 以下不可阻擋`, bg: '#16a085' });
            if (data.unblockableByRaided) atkTags.push({ text: '突襲角色不可阻擋', bg: '#16a085' });
            if (data.mustBlock) atkTags.push({ text: '強制防禦', bg: '#b91c1c' });
            if (data.stripsImpactNullify) atkTags.push({ text: '貫穿衝擊無效', bg: '#7c3aed' });

            const rawEff = (atkDef && U.getDisplayEffectText ? U.getDisplayEffectText(atkDef) : (data.attackerEffectText || '')) || '';
            const attackEffLines = rawEff
                .split('\n')
                .map(l => l.trim())
                .filter(l => /\[(?:アタック時|攻擊時|ブロックされた時|被阻擋時|バトル勝利|戰鬥獲勝|インパクト|衝擊|ダメージ|傷害|2回アタック|2回攻擊|狙い撃ち|狙擊)\]/.test(l) || /ブロックされない|不可阻擋|不能阻擋|無法防禦/.test(l));
            const triggeredLogs = Array.isArray(data.attackLogs) ? data.attackLogs.filter(Boolean) : [];

            if (typeof window.playCardEffectAnim === 'function') {
                const tagSummary = atkTags.length > 0 ? atkTags.map(t => t.text).join(' · ') : `BP ${data.attackerBp} 宣告攻擊`;
                window.playCardEffectAnim({
                    cardName: `${atkDispName}（BP ${data.attackerBp}）`,
                    imageUrl: atkImg,
                    badgeText: atkTags.length > 0 ? '對手攻擊・附帶效果' : '對手攻擊宣言',
                    subText: tagSummary,
                    accentColor: data.impact > 0 || data.damage > 1 ? '#ff4d6d' : '#ff8c42',
                    isOpponent: true
                });
            }

            const blockers = this.getSlotTopCards('#my-front-line .slot').filter(c => {
                if (c.classList.contains('rest')) return false;
                const cV3 = window.UAV3Bridge ? window.UAV3Bridge.evalContinuousView(this, c) : null;
                const cRt = this.getRuntime(c);
                const cDef = this.getCardDef(c);
                if (cV3?.cannotBlock || cRt?.tempKeywords?.CANNOT_BLOCK || cRt?.persistentKeywords?.CANNOT_BLOCK) return false;
                const bp = this.getEffectiveCardBp(c);
                if (cRt?.tempKeywords?.CANNOT_BLOCK_IF_BP_BELOW_BASE && bp < (cDef?.bp || 0)) return false;
                if (cRt?.tempKeywords?.CANNOT_BLOCK_NAME_INCLUDES && (data.attackerName || '').includes(cRt.tempKeywords.CANNOT_BLOCK_NAME_INCLUDES)) return false;
                if (data.unblockableMaxBp && bp <= data.unblockableMaxBp) return false;
                if (data.unblockableMinBp && bp >= data.unblockableMinBp) return false;
                if (data.unblockableMinEnergy && (cDef?.requiredEnergy?.count || 0) >= data.unblockableMinEnergy) return false;
                if (data.unblockableByRaided && this.getRuntime(c)?.isRaided) return false;
                const cScr = this.isCardSilenced(c) ? null : this.getCardScript(c);
                if (cScr && typeof cScr.canBlockAttacker === 'function' && !cScr.canBlockAttacker(this, c, data)) return false;
                return true;
            });

            const mustMaxBpList = data.mustBlockMaxBp ? blockers.filter(c => this.getEffectiveCardBp(c) <= data.mustBlockMaxBp) : [];
            const mustGtAtkList = data.mustBlockGtAttackerBp ? blockers.filter(c => this.getEffectiveCardBp(c) > (data.attackerBp || 0)) : [];
            const restrictedBlockers = mustMaxBpList.length > 0 ? mustMaxBpList : (mustGtAtkList.length > 0 ? mustGtAtkList : blockers);
            const forceMustBlock = !!((data.mustBlock || mustMaxBpList.length > 0 || mustGtAtkList.length > 0) && restrictedBlockers.length > 0);
            const basePromptText = forceMustBlock
                ? `此攻擊附帶【強制防禦】，我方前線有可防禦角色時必須點選 1 張角色進行【防禦 (Block)】！`
                : (blockers.length > 0
                    ? `請點選 1 張我方前線活動的角色進行【防禦 (Block)】，或點擊下方「不防禦（承受生命傷害）」：`
                    : `我方前線目前沒有可進行防禦的角色，請點擊下方按鈕承受傷害並翻開生命區 Trigger：`);

            this.promptModal({
                title: `防禦確認：${atkDispName} (BP ${data.attackerBp})`,
                desc: basePromptText,
                cards: restrictedBlockers,
                selectCount: 1,
                upTo: !forceMustBlock,
                customButtons: forceMustBlock ? [] : [
                    {
                        label: data.damage > 1 ? `不防禦（承受 ${data.damage} 點傷害）` : '不防禦（承受傷害）',
                        color: '#c1596f',
                        onClick: () => {
                            if (conn && isConnected) {
                                conn.send({ type: 'ENGINE_EVENT', subType: 'BLOCK_RESPONSE', attackId: data.attackId, blocked: false });
                            } else if (this.isSoloTestMode) {
                                this.processMyLifeDamage(data.damage || 1);
                            }
                        }
                    }
                ],
                onConfirm: (selected) => {
                    if (selected.length === 0) {
                        if (forceMustBlock) return;
                        if (conn && isConnected) {
                            conn.send({ type: 'ENGINE_EVENT', subType: 'BLOCK_RESPONSE', attackId: data.attackId, blocked: false });
                        } else if (this.isSoloTestMode) {
                            this.processMyLifeDamage(data.damage || 1);
                        }
                        return;
                    }
                    const blockerCard = selected[0];
                    const blockerSlot = blockerCard.parentElement;
                    const bDef = this.getCardDef(blockerCard);
                    const bRt = this.getRuntime(blockerCard);

                    blockerCard.classList.add('rest');
                    bRt.blockCountThisTurn++;

                    const innateBlkKw = this.isCardSilenced(blockerCard) ? {} : this.getInnateStaticKeywords(bDef);
                    const v3BlkView = window.UAV3Bridge ? window.UAV3Bridge.evalContinuousView(this, blockerCard) : null;
                    const bScr = this.isCardSilenced(blockerCard) ? null : this.getCardScript(blockerCard);
                    const scrDoubleBlk = !!(bScr && typeof bScr.getContinuousDoubleBlock === 'function' && bScr.getContinuousDoubleBlock(this, blockerCard));
                    if ((innateBlkKw.doubleBlock || v3BlkView?.doubleBlock || scrDoubleBlk || bRt.tempKeywords?.DOUBLE_BLOCK || bRt.persistentKeywords?.DOUBLE_BLOCK) && bRt.blockCountThisTurn === 1) {
                        blockerCard.classList.remove('rest');
                        showSysMsg(`發動 [2回ブロック]：【${this.getDisplayName(bDef)}】防禦後重新轉為活動狀態！`);
                    }

                    this.triggerCardAbilities(blockerCard, 'ON_BLOCK', () => {
                        broadcastMyState();
                        const finalBlockerBp = this.getEffectiveCardBp(blockerCard);
                        if (conn && isConnected) {
                            conn.send({
                                type: 'ENGINE_EVENT',
                                subType: 'BLOCK_RESPONSE',
                                attackId: data.attackId,
                                blocked: true,
                                blockerSlotId: blockerSlot.id.replace('my-', 'opp-'),
                                blockerBp: finalBlockerBp
                            });
                        } else if (this.isSoloTestMode) {
                            if (finalBlockerBp > data.attackerBp) {
                                showCenterAlert('🛡️', '防禦成功！', `${finalBlockerBp} vs ${data.attackerBp}`, '#6fb897');
                                showSysMsg(`[測試] 【${this.getDisplayName(bDef)} (BP ${finalBlockerBp})】成功擋下攻擊！`);
                            } else {
                                showCenterAlert('⚔️', '防禦角色退場', `${data.attackerBp} vs ${finalBlockerBp}`, '#c1596f');
                                const blkHasImpactNullify = !data.stripsImpactNullify && !!(innateBlkKw.impactNullify || v3BlkView?.impactNullify || bRt.tempKeywords?.IMPACT_NULLIFY || bRt.persistentKeywords?.IMPACT_NULLIFY);
                                const surviveLoss = !!(bRt.tempKeywords?.SURVIVE_BATTLE_LOSS);
                                if (surviveLoss) {
                                    delete bRt.tempKeywords.SURVIVE_BATTLE_LOSS;
                                    showSysMsg(`【${this.getDisplayName(bDef)}】發動效果：本次戰鬥敗北不退場！`);
                                    if (data.impact > 0 && !blkHasImpactNullify) {
                                        this.processMyLifeDamage(data.impact);
                                    }
                                    this.updateEnergyHUD();
                                    return;
                                }
                                this.retireCardFromSlot(blockerSlot, () => {
                                    if (data.impact > 0 && !blkHasImpactNullify) {
                                        showSysMsg(`[測試] 對手發動衝擊(${data.impact})，承受 ${data.impact} 點生命傷害！`);
                                        this.processMyLifeDamage(data.impact);
                                    }
                                    this.updateEnergyHUD();
                                });
                                return;
                            }
                            this.updateEnergyHUD();
                        }
                    });
                }
            });

            // 在防禦確認視窗上方插入視覺化的「對手攻擊者資訊＋效果標籤＋攻擊時效果」卡片
            const descEl = typeof document !== 'undefined' ? document.getElementById('ua-prompt-desc') : null;
            if (descEl && (atkTags.length > 0 || attackEffLines.length > 0 || triggeredLogs.length > 0 || atkImg)) {
                const esc = U.escapeHtml || (s => String(s || '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])));
                const safeImg = /^(https?:\/\/|data:image\/|\.)/i.test(atkImg) ? atkImg : '';
                const tagsHtml = atkTags.length > 0
                    ? `<div class="ua-atk-tags">${atkTags.map(t => `<span class="ua-atk-tag" style="background:${t.bg};">${esc(t.text)}</span>`).join('')}</div>`
                    : `<div class="ua-atk-tags"><span class="ua-atk-tag" style="background:#475569;">一般攻擊（傷害 1）</span></div>`;
                const notes = [];
                if (triggeredLogs.length > 0) notes.push(`剛發動效果：\n${triggeredLogs.join('\n')}`);
                if (attackEffLines.length > 0) notes.push(attackEffLines.join('\n'));
                const effHtml = notes.length > 0 ? `<div class="ua-atk-eff-lines">${esc(notes.join('\n'))}</div>` : '';
                descEl.innerHTML = `
                    <div class="ua-atk-info-box">
                        ${safeImg ? `<img class="ua-atk-info-art" src="${esc(safeImg)}" alt="">` : ''}
                        <div class="ua-atk-info-meta">
                            ${tagsHtml}
                            ${effHtml}
                        </div>
                    </div>
                    <div>${esc(basePromptText)}</div>
                `;
            }
        }

        resolveCharacterBattle(attackerSlot, attackerCard, defenderOppSlot, defenderCard, reportedDefBp = null) {
            const atkBp = this.getEffectiveCardBp(attackerCard);
            const defBp = (typeof reportedDefBp === 'number' && !isNaN(reportedDefBp)) ? reportedDefBp : this.getEffectiveCardBp(defenderCard);
            const atkDef = this.getCardDef(attackerCard);
            const defDef = this.getCardDef(defenderCard);

            const blkScr = this.getCardScript(attackerCard);
            const blkRaidOk = !blkScr?.requireRaided || !!this.getRuntime(attackerCard)?.isRaided;
            if (blkScr && blkRaidOk && typeof blkScr.onBlocked === 'function') {
                blkScr.onBlocked(this, attackerCard, defenderCard);
            } else if (window.UAV3Bridge) {
                window.UAV3Bridge.tryTriggerV3(this, attackerCard, 'ON_BLOCKED');
            }

            if (atkBp >= defBp) {
                showCenterAlert('⚔️', '對戰獲勝！', `${atkBp} vs ${defBp}`, '#6fb897');
                this.requestRetireOpponentCard(defenderCard);
                const atkScr = this.getCardScript(attackerCard);
                if (!this.isCardSilenced(attackerCard)) {
                    if (atkScr && typeof atkScr.onBattleWin === 'function') {
                        atkScr.onBattleWin(this, attackerCard);
                    } else if (window.UAV3Bridge) {
                        window.UAV3Bridge.tryTriggerV3(this, attackerCard, 'ON_BATTLE_WIN');
                    }
                }
                // B2: 通用全場戰鬥勝利監聽（取代 SMD-1-034 硬編碼）
                this.dispatchFieldTiming('ON_ALLY_BATTLE_WIN', 'onAllyBattleWin', null, { winnerCardEl: attackerCard });

                const atkRt = this.getRuntime(attackerCard);
                const atkV3 = window.UAV3Bridge ? window.UAV3Bridge.evalContinuousView(this, attackerCard) : null;
                const attackerStripsNullify = !this.isCardSilenced(attackerCard) && !!(
                    atkV3?.stripsImpactNullify ||
                    atkRt?.tempKeywords?.STRIPS_IMPACT_NULLIFY ||
                    atkRt?.persistentKeywords?.STRIPS_IMPACT_NULLIFY ||
                    (atkScr && atkScr.stripsImpactNullify)
                );
                const defRt = this.getRuntime(defenderCard);
                const defScr = this.getCardScript(defenderCard);
                const defSilenced = this.isCardSilenced(defenderCard);
                const defenderNullifiesImpact = !attackerStripsNullify && !defSilenced && (
                    this.getInnateStaticKeywords(defDef).impactNullify
                    || !!(defScr && typeof defScr.getContinuousImpactNullify === 'function' && defScr.getContinuousImpactNullify(this, defenderCard))
                    || !!(defRt?.tempKeywords?.IMPACT_NULLIFY || defRt?.persistentKeywords?.IMPACT_NULLIFY)
                    || (window.UAV3Bridge ? window.UAV3Bridge.evalContinuousView(this, defenderCard).impactNullify : false)
                );
                if (!this.isCardSilenced(attackerCard) && atkRt?.tempKeywords?.ON_BATTLE_WIN_DRAW) {
                    this.drawCards(1);
                }
                if (!defenderNullifiesImpact && !(atkRt?.tempKeywords?.NO_DAMAGE_THIS_ATTACK)) {
                    const impactDmg = this.getCardImpactValue(attackerCard);
                    if (impactDmg > 0) {
                        this.dealtPlayerDamageThisTurn = true;
                        const blockedTrigs = this.getAttackerBlockedTriggers(attackerCard);
                        sendSystemChat(`[衝擊發動] 【${atkDef.name}】對戰獲勝，發動 [インパクト (${impactDmg})] 造成對手 ${impactDmg} 點傷害！`);
                        this.sendDamageToOpponent(impactDmg, { blockedTriggers: blockedTrigs });
                    }
                }
                if (atkRt?.tempKeywords?.NO_DAMAGE_THIS_ATTACK) delete atkRt.tempKeywords.NO_DAMAGE_THIS_ATTACK;
            } else {
                showCenterAlert('🛡️', '攻擊被擋下', `${atkBp} vs ${defBp}`, '#c1596f');
                sendSystemChat(`️ [戰鬥結果] 對手的防禦角色（BP ${defBp}）擋下了【${atkDef.name}（BP ${atkBp}）】的攻擊！（依規則攻擊方不退場）`);
                const atkScrLoss = this.getCardScript(attackerCard);
                if (!this.isCardSilenced(attackerCard) && atkScrLoss && typeof atkScrLoss.onAttackBattleLoss === 'function') {
                    atkScrLoss.onAttackBattleLoss(this, attackerCard);
                }
            }
            this.updateEnergyHUD();
            broadcastMyState();
            this.triggerAttackEnd(attackerCard);
        }

        getCardImpactValue(cardEl) {
            if (this.isCardSilenced(cardEl)) return 0;
            const def = this.getCardDef(cardEl);
            const rt = this.getRuntime(cardEl);
            let baseImpact = this.getInnateStaticKeywords(def).impact;

            const script = this.getCardScript(cardEl);
            const raidImpOk = !script?.requireRaided || !!rt?.isRaided;
            if (script && raidImpOk && typeof script.getContinuousImpact === 'function') {
                baseImpact = Math.max(baseImpact, script.getContinuousImpact(this, cardEl) || 0);
            } else if (window.UAV3Bridge) {
                const v3Imp = window.UAV3Bridge.evalContinuousView(this, cardEl).impact || 0;
                baseImpact = Math.max(baseImpact, v3Imp);
            }
            if (rt?.persistentKeywords?.IMPACT) baseImpact = Math.max(baseImpact, rt.persistentKeywords.IMPACT);
            if (rt?.tempKeywords?.IMPACT) baseImpact = Math.max(baseImpact, rt.tempKeywords.IMPACT);
            if (rt?.tempKeywords?.IMPACT_PLUS) baseImpact += rt.tempKeywords.IMPACT_PLUS;
            return baseImpact;
        }

        getCardDamageValue(cardEl) {
            if (this.isCardSilenced(cardEl)) return 1;
            const def = this.getCardDef(cardEl);
            const rt = this.getRuntime(cardEl);
            let dmg = 1;
            if (def?.compiledRules?.staticKeywords?.damage) {
                const v = def.compiledRules.staticKeywords.damage;
                if (!String(v).startsWith('+')) dmg = parseInt(v, 10) || 1;
                else dmg += parseInt(v, 10) || 0;
            }
            if (window.UAV3Bridge) {
                const v3Dmg = window.UAV3Bridge.evalContinuousView(this, cardEl).damage || 0;
                if (v3Dmg > dmg) dmg = v3Dmg;
            }
            const dmgScr = this.getCardScript(cardEl);
            const dmgRaidOk = !dmgScr?.requireRaided || !!rt?.isRaided;
            if (dmgScr && dmgRaidOk && typeof dmgScr.getContinuousDamage === 'function') {
                dmg = Math.max(dmg, dmgScr.getContinuousDamage(this, cardEl) || 0);
            }
            if (rt?.tempKeywords?.DAMAGE) dmg = Math.max(dmg, rt.tempKeywords.DAMAGE);
            if (rt?.tempKeywords?.DAMAGE_PLUS) dmg += rt.tempKeywords.DAMAGE_PLUS;
            return dmg;
        }

        getAttackerBlockedTriggers(attackerCard) {
            if (!attackerCard || this.isCardSilenced(attackerCard)) return [];
            const out = new Set();
            const v3 = window.UAV3Bridge ? window.UAV3Bridge.evalContinuousView(this, attackerCard) : null;
            if (Array.isArray(v3?.blockedTriggers)) v3.blockedTriggers.forEach(t => out.add(t));
            const sc = this.getCardScript(attackerCard);
            if (sc && typeof sc.getBlockedTriggers === 'function') {
                (sc.getBlockedTriggers(this, attackerCard) || []).forEach(t => out.add(t));
            }
            const rt = this.getRuntime(attackerCard);
            if (Array.isArray(rt?.tempKeywords?.BLOCKED_TRIGGERS)) rt.tempKeywords.BLOCKED_TRIGGERS.forEach(t => out.add(t));
            return Array.from(out);
        }

        inflictPlayerDamage(attackerCard) {
            const atkRt = this.getRuntime(attackerCard);
            const noDmg = !!(atkRt?.tempKeywords?.NO_DAMAGE_THIS_ATTACK);
            if (noDmg) delete atkRt.tempKeywords.NO_DAMAGE_THIS_ATTACK;
            const dmg = noDmg ? 0 : this.getCardDamageValue(attackerCard);
            const blockedTrigs = this.getAttackerBlockedTriggers(attackerCard);
            if (dmg > 0) {
                this.dealtPlayerDamageThisTurn = true;
                sendSystemChat(`[直擊傷害] 【${this.getCardDef(attackerCard)?.name}】對玩家造成 ${dmg} 點傷害！`);
                this.sendDamageToOpponent(dmg, { blockedTriggers: blockedTrigs });
            } else {
                sendSystemChat(`[直擊效果] 【${this.getCardDef(attackerCard)?.name}】本次攻擊不造成傷害。`);
            }
            const afterUnblocked = () => {
                if (!this.isCardSilenced(attackerCard) && atkRt?.tempKeywords?.ON_UNBLOCKED_DRAW) {
                    this.drawCards(1);
                }
                this.dispatchFieldTiming('ON_ALLY_UNBLOCKED_ATTACK', 'onAllyUnblockedAttack', () => {
                    this.updateEnergyHUD();
                    broadcastMyState();
                    this.triggerAttackEnd(attackerCard);
                }, { attackerCardEl: attackerCard });
            };
            const script = this.getCardScript(attackerCard);
            if (!this.isCardSilenced(attackerCard) && script && typeof script.onUnblockedAttack === 'function') {
                script.onUnblockedAttack(this, attackerCard, afterUnblocked);
            } else if (!this.isCardSilenced(attackerCard) && window.UAV3Bridge && window.UAV3Bridge.tryTriggerV3(this, attackerCard, 'ON_UNBLOCKED', afterUnblocked)) {
                return;
            } else {
                afterUnblocked();
            }
        }

        sendDamageToOpponent(damageCount, opts = {}) {
            const blockedTriggers = Array.isArray(opts?.blockedTriggers) ? opts.blockedTriggers : [];
            if (conn && isConnected) {
                this.waitingForOppTrigger = true;
                if (this.oppTriggerTimeoutId) clearTimeout(this.oppTriggerTimeoutId);
                this.oppTriggerTimeoutId = setTimeout(() => {
                    this.waitingForOppTrigger = false;
                    this.updateEnergyHUD();
                }, 30000);
                this.updateEnergyHUD();
                showSysMsg('對手正在處理生命觸發效果...');
                conn.send({ type: 'ENGINE_EVENT', subType: 'TAKE_LIFE_DAMAGE', count: damageCount, blockedTriggers });
            } else if (this.isSoloTestMode) {
                const oppLife = document.getElementById('opp-life-area');
                const oppOut = document.getElementById('opp-outside-area');
                if (oppLife && oppOut) {
                    const cards = Array.from(oppLife.querySelectorAll('.card'));
                    const n = Math.min(Math.max(1, parseInt(damageCount, 10) || 1), cards.length);
                    for (let i = 0; i < n; i++) this.moveCardToZone(cards.pop(), oppOut);
                    showSysMsg(`[測試] 對假敵人造成 ${damageCount} 點傷害（剩餘生命 ${oppLife.querySelectorAll('.card').length}）`);
                }
            }
        }

        processMyLifeDamage(damageCount, blockedTriggers = []) {
            this.currentBlockedTriggers = Array.isArray(blockedTriggers) ? blockedTriggers : [];
            const safeCount = Math.max(1, Math.min(7, parseInt(damageCount, 10) || 1));
            const lifeArea = document.getElementById('my-life-area');
            const lifeCards = Array.from(lifeArea.querySelectorAll('.card'));
            if (lifeCards.length === 0) {
                this.currentBlockedTriggers = [];
                if (conn && isConnected) conn.send({ type: 'ENGINE_EVENT', subType: 'TRIGGER_RESOLUTION_DONE' });
                return;
            }

            const flipCount = Math.min(safeCount, lifeCards.length);
            const flippedCards = [];
            for (let i = 0; i < flipCount; i++) {
                const c = lifeCards.pop();
                c.classList.remove('is-flipped', 'in-life');
                flippedCards.push(c);
            }

            this.isResolvingLifeTrigger = true;
            this.resolveTriggerSequence(flippedCards, () => {
                this.isResolvingLifeTrigger = false;
                this.currentBlockedTriggers = [];
                if (conn && isConnected) {
                    conn.send({ type: 'ENGINE_EVENT', subType: 'TRIGGER_RESOLUTION_DONE' });
                }
                if (lifeArea.querySelectorAll('.card').length === 0) {
                    alert('我方生命區已歸零，本局對戰落敗！');
                    sendSystemChat('[規則引擎] 對手生命區歸零，恭喜你獲得對戰勝利！');
                }
                // 若觸發結算期間有提前到達的對手事件（攻擊宣言／後續傷害／回合交替），待觸發完全結束後再依序處理
                if (Array.isArray(this._queuedOpponentAttacks) && this._queuedOpponentAttacks.length > 0) {
                    const nextAtk = this._queuedOpponentAttacks.shift();
                    setTimeout(() => this.onOpponentAttackDeclared(nextAtk), 60);
                    return;
                }
                this.flushQueuedOppEvents();
            });
        }

        resolveTriggerSequence(cards, onComplete) {
            if (cards.length === 0) {
                if (onComplete) onComplete();
                this.updateEnergyHUD();
                broadcastMyState();
                return;
            }

            const cardEl = cards.shift();
            const def = this.getCardDef(cardEl);
            const trig = def?.compiledRules?.trigger;
            const outsideArea = document.getElementById('my-outside-area');

            const cardImgUrl = cardEl.querySelector('.card-front img')?.src || def?.imageUrl || '';
            if (!trig && (!def?.triggerText || def.triggerText === '-')) {
                this.moveCardToZone(cardEl, outsideArea);
                sendSystemChat(`️ [生命觸發確認] 翻開【${def?.name || '卡片'}】（無 Trigger），放置於場外。`);
                if (conn && isConnected) {
                    conn.send({ type: 'ENGINE_EVENT', subType: 'OPP_TRIGGER_REVEAL', cardName: def?.name || '卡片', imageUrl: cardImgUrl, triggerText: '無 Trigger', activated: false });
                }
                // C4: 無 Trigger 生命卡置入場外監聽（如 EVA-1-087 アスカ、EVA-1-092 マリ）
                this.dispatchFieldTiming('ON_NO_TRIGGER_LIFE_TO_OUTSIDE', 'onNoTriggerLifeToOutside', () => {
                    this.resolveTriggerSequence(cards, onComplete);
                }, { lifeCardEl: cardEl, lifeDef: def });
                return;
            }

            const trigType = trig?.type || 'TRIGGER';
            if (Array.isArray(this.currentBlockedTriggers) && this.currentBlockedTriggers.includes(trigType)) {
                this.moveCardToZone(cardEl, outsideArea);
                showSysMsg(`【${def?.name || '卡片'}】的 [${trigType}] 觸發因對手效果被封鎖，無法發動！`);
                sendSystemChat(`[生命觸發封鎖] 翻開【${def?.name || '卡片'}】（[${trigType}] 被封鎖），直接置於場外。`);
                if (conn && isConnected) {
                    conn.send({ type: 'ENGINE_EVENT', subType: 'OPP_TRIGGER_REVEAL', cardName: def.name, imageUrl: cardImgUrl, triggerText: `${trigType}（已封鎖）`, activated: false });
                }
                if (trigType === 'DRAW' || def?.triggerText?.includes('[ドロー]')) {
                    this.dispatchFieldTiming('ON_DRAW_TRIGGER_LIFE_TO_OUTSIDE', 'onDrawTriggerLifeToOutside', () => {
                        this.resolveTriggerSequence(cards, onComplete);
                    }, { lifeCardEl: cardEl, lifeDef: def });
                } else {
                    this.resolveTriggerSequence(cards, onComplete);
                }
                return;
            }
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'OPP_TRIGGER_REVEAL', cardName: def.name, imageUrl: cardImgUrl, triggerText: def.triggerText || trigType, activated: null });
            }
            this.promptModal({
                title: `觸發確認：${this.getDisplayName(def)}`, 
                desc: `翻開了帶有觸發效果的卡片：\n${this.getDisplayTriggerText(def)}\n\n請問是否要發動此 Trigger 效果？`,
                cards: [cardEl],
                customButtons: [
                    {
                        label: `發動 [${trigType}] 觸發`, 
                        color: '#2ecc71',
                        onClick: () => {
                            if (conn && isConnected) {
                                conn.send({ type: 'ENGINE_EVENT', subType: 'OPP_TRIGGER_REVEAL', cardName: def.name, imageUrl: cardImgUrl, triggerText: def.triggerText || trigType, activated: true });
                            }
                            this.executeTriggerEffect(cardEl, def, { type: trigType }, () => {
                                this.resolveTriggerSequence(cards, onComplete);
                            });
                        }
                    },
                    {
                        label: '不發動（置於場外）',
                        color: '#7f8c8d',
                        onClick: () => {
                            if (conn && isConnected) {
                                conn.send({ type: 'ENGINE_EVENT', subType: 'OPP_TRIGGER_REVEAL', cardName: def.name, imageUrl: cardImgUrl, triggerText: def.triggerText || trigType, activated: false });
                            }
                            this.moveCardToZone(cardEl, outsideArea);
                            if (trigType === 'DRAW' || def?.triggerText?.includes('[ドロー]')) {
                                this.dispatchFieldTiming('ON_DRAW_TRIGGER_LIFE_TO_OUTSIDE', 'onDrawTriggerLifeToOutside', () => {
                                    this.resolveTriggerSequence(cards, onComplete);
                                }, { lifeCardEl: cardEl, lifeDef: def });
                            } else {
                                this.resolveTriggerSequence(cards, onComplete);
                            }
                        }
                    }
                ]
            });
        }

        executeTriggerEffect(cardEl, def, trig, callback) {
            const outsideArea = document.getElementById('my-outside-area');
            const handArea = document.getElementById('my-hand-area');
            this.triggerActivatedThisTurn = true;
            this.triggeredThisTurn = true;

            // B1/C4: 通用 Trigger 替換機制（卡片自身 + 場上光環如 EVA-1-018 マリ、EVA-1-008 ミサト）
            const irTrig = window.UAV3Bridge ? window.UAV3Bridge.getV3IR(this, def) : null;
            const scrTrig = this.getCardScript(cardEl);
            const rawOverrides = irTrig?.triggerOverrides || (scrTrig && typeof scrTrig.getTriggerOverrides === 'function' ? scrTrig.getTriggerOverrides(this, cardEl) : null);
            const overrideList = Array.isArray(rawOverrides) ? [...rawOverrides] : (rawOverrides ? [rawOverrides] : []);
            this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').forEach(fc => {
                if (this.isCardSilenced(fc)) return;
                const fSc = this.getCardScript(fc);
                if (fSc && typeof fSc.getFieldTriggerOverrides === 'function') {
                    const fov = fSc.getFieldTriggerOverrides(this, fc, trig.type, cardEl, def);
                    if (Array.isArray(fov)) overrideList.push(...fov);
                    else if (fov) overrideList.push(fov);
                }
            });
            const matchedOv = overrideList.find(ov => ov && ov.from === trig.type && (Array.isArray(ov.toAny) && ov.toAny.length > 0 || typeof ov.customExecute === 'function'));
            if (matchedOv && !trig._overrideResolved) {
                const labelMap = {
                    GET: '改為 [ゲット]（加入手牌）',
                    DRAW: '改為 [ドロー]（抽 1 張）',
                    ACTIVE: '改為 [アクティブ]（活動 1 角色 BP+3000）'
                };
                const btns = [
                    {
                        label: `原本 [${trig.type}]`,
                        color: '#4f9678',
                        onClick: () => this.executeTriggerEffect(cardEl, def, { ...trig, _overrideResolved: true }, callback)
                    }
                ];
                if (Array.isArray(matchedOv.toAny)) {
                    matchedOv.toAny.forEach(toType => {
                        btns.push({
                            label: labelMap[toType] || `改為 [${toType}]`,
                            color: toType === 'DRAW' ? '#6c93c7' : '#e67e22',
                            onClick: () => this.executeTriggerEffect(cardEl, def, { type: toType, _overrideResolved: true }, callback)
                        });
                    });
                }
                if (typeof matchedOv.customExecute === 'function') {
                    btns.push({
                        label: matchedOv.customLabel || '發動替代效果',
                        color: '#e67e22',
                        onClick: () => matchedOv.customExecute(this, cardEl, def, callback)
                    });
                }
                this.promptModal({
                    title: `${def.name} [${trig.type}] 替代觸發`,
                    desc: `可選擇發動原本的 [${trig.type}]，或改為其他替代觸發效果：`,
                    cards: [cardEl],
                    customButtons: btns
                });
                return;
            }

            if (trig.type === 'GET' || (!trig._overrideResolved && def.triggerText?.includes('[ゲット]'))) {
                this.moveCardToZone(cardEl, handArea);
                sendSystemChat(`[Trigger: GET] 對手將生命區的【${def.name}】加入手牌！`);
                callback();
                return;
            }
            if (trig.type === 'DRAW' || (!trig._overrideResolved && def.triggerText?.includes('[ドロー]'))) {
                this.moveCardToZone(cardEl, outsideArea);
                this.drawCards(1);
                sendSystemChat(`[Trigger: DRAW] 對手發動抽牌觸發，抽取了 1 張卡！`);
                this.dispatchFieldTiming('ON_DRAW_TRIGGER_LIFE_TO_OUTSIDE', 'onDrawTriggerLifeToOutside', callback, { lifeCardEl: cardEl, lifeDef: def });
                return;
            }
            if (trig.type === 'ACTIVE' && trig._overrideResolved) {
                this.moveCardToZone(cardEl, outsideArea);
                this.executeAbilityActions(cardEl, [{ type: 'SELECT_TARGET', owner: 'MY', zone: 'FRONT_LINE', count: 1, upTo: true }, { type: 'SET_ACTIVE', target: 'SELECTED' }, { type: 'MODIFY_BP', amount: 3000, target: 'SELECTED' }], 0, { selectedTargets: [], addedFromLook: false }, callback);
                return;
            }
            if (trig.type === 'FINAL' || def.triggerText?.includes('[ファイナル]')) {
                this.moveCardToZone(cardEl, outsideArea);
                const lifeArea = document.getElementById('my-life-area');
                if (lifeArea.querySelectorAll('.card').length === 0) {
                    const deckArea = document.getElementById('my-deck-area');
                    const deckCards = deckArea.querySelectorAll('.card');
                    if (deckCards.length > 0) {
                        const topDeck = deckCards[deckCards.length - 1];
                        lifeArea.appendChild(topDeck);
                        topDeck.classList.add('is-flipped', 'in-life');
                        recalcStacking(lifeArea);
                        sendSystemChat(`[Trigger: FINAL] 對手生命歸零時發動 Final Trigger，從牌頂補充了 1 張生命卡！`);
                    }
                }
                callback();
                return;
            }
            if (trig.type === 'RAID' || def.triggerText?.includes('[レイド]')) {
                const myEn = this.calculateMyEnergy();
                const req = def.requiredEnergy || { color: 'NONE', count: 0 };
                const energyOk = req.count === 0 || (myEn[req.color] >= req.count);
                const raidTargets = [];
                if (energyOk) {
                    document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot').forEach(s => {
                        const top = this.getTopCardInSlot(s);
                        if (!top) return;
                        if (this.canRaidOntoSlot(def, s, { isTrigger: true })) raidTargets.push(top);
                    });
                }

                if (raidTargets.length === 0) {
                    this.moveCardToZone(cardEl, handArea);
                    sendSystemChat(`[Trigger: RAID] 對手將【${def.name}】加入手牌。`);
                    callback();
                    return;
                }

                this.promptModal({
                    title: `[レイド] 觸發：請選擇要突襲的目標或加入手牌`,
                    desc: `能源條件已滿足！點選場上目標即可直接免 AP 突襲登場，或點擊下方按鈕加入手牌：`,
                    cards: raidTargets,
                    selectCount: 1,
                    upTo: true,
                    customButtons: [
                        {
                            label: '✋ 不突襲，直接加入手牌',
                            color: '#4f739e',
                            onClick: () => {
                                this.moveCardToZone(cardEl, handArea);
                                sendSystemChat(`[Trigger: RAID] 對手將【${def.name}】加入手牌。`);
                                callback();
                            }
                        }
                    ],
                    onConfirm: (selected) => {
                        if (selected.length > 0) {
                            const targetSlot = selected[0].parentElement;
                            const isEn = !!targetSlot.closest('#my-energy-line');
                            this.executeRaidSummon(cardEl, def, targetSlot, isEn, cardEl.parentElement, 0, this._rawFinalizeDrop || window.finalizeDrop, true, callback);
                        } else {
                            this.moveCardToZone(cardEl, handArea);
                            callback();
                        }
                    }
                });
                return;
            }

            // 專屬替代型 Color Trigger（如 EX17BT/REZ-2-039 綠色スバル：必要能源2以下可替換為原BP2500）
            if ((trig.type === 'COLOR' || def.triggerText?.includes('[カラー]')) && this.getBaseCardId(def.id) === 'EX17BT/REZ-2-039') {
                this.moveCardToZone(cardEl, outsideArea);
                const cands = Array.from(document.querySelectorAll('#my-hand-area .card')).filter(c => {
                    const d = this.getCardDef(c);
                    return d && d.type === 'CHARACTER' && d.color === 'GREEN' && (d.apCost ?? 1) === 1
                        && ((d.requiredEnergy?.count || 0) <= 2 || d.bp === 2500);
                });
                if (cands.length === 0) {
                    showSysMsg('[Trigger: COLOR] 手牌沒有符合條件（需能2以下或原BP2500、AP1的綠色角色）的卡片。');
                    callback();
                    return;
                }
                this.promptModal({
                    title: '[Trigger: COLOR] ナツキ・スバル 替代效果',
                    desc: '請選擇手牌中 1 張「需能 2 以下」或「原 BP 2500」且 AP 1 的綠色角色，以活動狀態登場於場上：',
                    cards: cands,
                    selectCount: 1,
                    upTo: true,
                    onConfirm: (sel) => {
                        if (sel.length === 0) { callback(); return; }
                        this.chooseEmptyFieldSlotAndPlace(sel[0], { allowFront: true, allowEnergy: true, enterRest: false }, (placed) => {
                            if (placed) this.triggerCardAbilities(sel[0], 'ON_PLAY', callback);
                            else callback();
                        });
                    }
                });
                return;
            }

            // ACTIVE / SPECIAL / COLOR 等直接透過逗號時序解析器執行 triggerText，結算完畢才執行下一張 Trigger
            this.moveCardToZone(cardEl, outsideArea);
            const trigActions = this.compileSequentialClauses(def.triggerText.replace(/\[[^\]]+\]/g, ''));
            this.executeAbilityActions(cardEl, trigActions, 0, { selectedTargets: [], addedFromLook: false }, callback);
        }

        // ==================== 工具方法 ====================

        drawCards(count) {
            const deckArea = document.getElementById('my-deck-area');
            const handArea = document.getElementById('my-hand-area');
            for (let i = 0; i < count; i++) {
                const cards = Array.from(deckArea.querySelectorAll('.card'));
                if (cards.length === 0) return false;
                const c = cards[cards.length - 1];
                this.moveCardToZone(c, handArea);
                this.drawCountThisTurn = (this.drawCountThisTurn || 0) + 1;
            }
            if (typeof playSound === 'function') playSound('draw');
            return true;
        }

        millDeckCards(count) {
            const deckArea = document.getElementById('my-deck-area');
            const outsideArea = document.getElementById('my-outside-area');
            let milled = 0;
            for (let i = 0; i < count; i++) {
                const cards = Array.from(deckArea.querySelectorAll('.card'));
                if (cards.length === 0) break;
                const c = cards[cards.length - 1];
                this.moveCardToZone(c, outsideArea);
                milled++;
            }
            if (milled > 0) {
                sendSystemChat(`️ [規則引擎] 對手從牌組頂端將 ${milled} 張卡片放置於場外。`);
            }
            return milled;
        }

        moveCardToZone(cardEl, destZone) {
            if (!cardEl || !destZone) return;
            const prevParent = cardEl.parentElement;
            const prevFromHand = prevParent && prevParent.id === 'my-hand-area';
            const prevFromDeck = prevParent && prevParent.id === 'my-deck-area';
            const prevFromLife = prevParent && prevParent.id === 'my-life-area';
            const prevFromField = !!(prevParent && prevParent.closest && prevParent.closest('#my-front-line, #my-energy-line'));
            const prevWasFacedownUnder = prevFromField && cardEl.classList.contains('is-flipped');
            const wasSilenced = prevFromField && this.isCardSilenced(cardEl);
            destZone.appendChild(cardEl);
            cardEl.classList.remove('rest', 'in-life', 'is-flipped');
            cardEl.style.setProperty('--tilt', '0deg');
            cardEl.style.transform = '';

            if (destZone.id.includes('hand') || destZone.id.includes('look')) {
                cardEl.style.position = 'relative';
                cardEl.style.left = '0';
                cardEl.style.top = '0';
                recalcStacking(destZone);
            } else {
                cardEl.style.position = 'absolute';
                recalcStacking(destZone);
            }
            if (prevParent && !prevParent.id.includes('modal')) recalcStacking(prevParent);
            updateSlotCounts();
            broadcastMyState();

            // C1/C4/D1: 區域移動狀態追蹤與生命週期鉤子
            const destId = destZone.id || '';
            const sc = this.getCardScript(cardEl);
            if (prevFromDeck && destId === 'my-outside-area') {
                this.milledFromDeckThisTurn = true;
            }
            if (prevWasFacedownUnder && destId === 'my-outside-area' && sc && typeof sc.onPlacedToOutsideFromUnder === 'function') {
                sc.onPlacedToOutsideFromUnder(this, cardEl);
            }
            if (destId === 'my-outside-area' && prevParent?.id !== 'my-outside-area' && sc && typeof sc.onPlacedToOutsideAny === 'function') {
                sc.onPlacedToOutsideAny(this, cardEl);
            }
            if (prevFromHand && destId === 'my-outside-area') {
                this.discardedHandThisTurn = true;
                if (sc && typeof sc.onDiscardedFromHand === 'function') {
                    sc.onDiscardedFromHand(this, cardEl);
                }
                this.dispatchFieldTiming('ON_ALLY_HAND_DISCARDED', 'onAllyHandDiscarded', null, { discardedCardEl: cardEl, discardedDef: this.getCardDef(cardEl) });
            }
            if (prevParent && prevParent.id === 'my-outside-area' && destId === 'my-hand-area') {
                this.recoveredFromOutsideToHandThisTurn = true;
                if (sc && typeof sc.onRecoveredFromOutsideToHand === 'function') {
                    sc.onRecoveredFromOutsideToHand(this, cardEl);
                }
            }
            if (prevFromLife && destId === 'my-hand-area') {
                this.tookLifeToHandThisTurn = true;
            }
            if (prevFromField && !destZone.closest?.('#my-front-line, #my-energy-line') && !wasSilenced) {
                if (destId === 'my-hand-area' && sc && typeof sc.onBouncedToHand === 'function') {
                    sc.onBouncedToHand(this, cardEl);
                }
                if (destId === 'my-hand-area' && this.getCardDef(cardEl)?.type === 'CHARACTER') {
                    this.dispatchFieldTiming('ON_ALLY_BOUNCED_TO_HAND', 'onAllyBouncedToHand', null, { bouncedCardEl: cardEl, bouncedDef: this.getCardDef(cardEl) });
                }
                if (destId === 'my-outside-area' && sc && typeof sc.onPlacedToOutsideFromField === 'function') {
                    sc.onPlacedToOutsideFromField(this, cardEl);
                }
                if (sc && typeof sc.onLeaveField === 'function') {
                    sc.onLeaveField(this, cardEl, destId);
                }
            }
        }

        getSlotTopCards(selector) {
            const list = [];
            document.querySelectorAll(selector).forEach(slot => {
                const top = this.getTopCardInSlot(slot);
                if (top) list.push(top);
            });
            return list;
        }

        isModalCurrentlyOpen() {
            const m = typeof document !== 'undefined' ? document.getElementById('ua-prompt-modal') : null;
            return !!(m && m.style && m.style.display && m.style.display !== 'none');
        }

        flushQueuedOppEvents() {
            if (this.isResolvingLifeTrigger || this.isResolvingRetire || this.isModalCurrentlyOpen()) return;
            if (!Array.isArray(this._queuedOppEvents) || this._queuedOppEvents.length === 0) return;
            const nextEvt = this._queuedOppEvents.shift();
            setTimeout(() => this.handleNetworkEvent(nextEvt), 60);
        }

        retireCardFromSlot(slot, onComplete = null) {
            if (!slot) { if (onComplete) onComplete(); return; }
            const cards = Array.from(slot.querySelectorAll('.card'));
            if (cards.length === 0) { if (onComplete) onComplete(); return; }

            const topCard = this.getTopCardInSlot(slot) || cards[cards.length - 1];
            const underCards = cards.filter(c => c !== topCard);
            const outsideArea = document.getElementById('my-outside-area');
            const removeArea = document.getElementById('my-remove-area');
            const topRt = this.getRuntime(topCard);
            const topDef = this.getCardDef(topCard);
            const topScr = this.getCardScript(topCard);

            const doRetire = () => {
                if (topRt) {
                    topRt.lastRaidBases = underCards.filter(uc => !uc.classList.contains('is-flipped'));
                    topRt.hadFacedownUnder = underCards.some(uc => uc.classList.contains('is-flipped'));
                }
                // B2/D1: 追蹤本回合我方退場角色名稱與場域卡退場
                if (topDef && topDef.type === 'FIELD') {
                    this.retiredFieldThisTurn = true;
                }
                if (topDef && topDef.type === 'CHARACTER') {
                    this.retiredCharNamesThisTurn = this.retiredCharNamesThisTurn || [];
                    if (topDef.name) this.retiredCharNamesThisTurn.push(topDef.name);
                    const irTop = window.UAV3Bridge ? window.UAV3Bridge.getV3IR(this, topDef) : null;
                    if (Array.isArray(irTop?.aliases)) irTop.aliases.forEach(a => this.retiredCharNamesThisTurn.push(a));
                    if (Array.isArray(topDef.aliases)) topDef.aliases.forEach(a => this.retiredCharNamesThisTurn.push(a));
                    if (!this.combatState) this.retiredByEffectOrZeroBpThisTurn = true;
                }
                // B4: 檢查離場目的區替換（如 STG-1-011 離場時改置於移除區）
                let destArea = outsideArea;
                if (!this.isCardSilenced(topCard)) {
                    const irTop = window.UAV3Bridge ? window.UAV3Bridge.getV3IR(this, topDef) : null;
                    if (topScr && typeof topScr.onBeforeLeaveField === 'function') {
                        const overrideDest = topScr.onBeforeLeaveField(this, topCard, 'OUTSIDE');
                        if (overrideDest === 'REMOVE' && removeArea) destArea = removeArea;
                    } else if (irTop?.replaceLeaveDest && window.UAV3Bridge) {
                        const rld = irTop.replaceLeaveDest;
                        const condOk = !rld.when || window.UAV3Bridge.evalCondition(this, rld.when, topCard, {});
                        if (condOk && rld.dest === 'REMOVE' && removeArea) destArea = removeArea;
                    }
                }

                updateBpDisplay(slot, 0);
                underCards.forEach(uc => this.moveCardToZone(uc, outsideArea));
                this.moveCardToZone(topCard, destArea);

                const finishRetire = () => {
                    if (topRt) topRt.isRaided = false;
                    // C4: 通知場上友軍退場監聽（如 GMR-1-032 バイラスの死骸）
                    this.dispatchFieldTiming('ON_ALLY_RETIRED', 'onAllyRetired', () => {
                        this.updateEnergyHUD();
                        broadcastMyState();
                        if (onComplete) onComplete();
                    }, { retiredCardEl: topCard, retiredDef: topDef });
                };
                const runRetireTrigger = () => this.triggerCardAbilities(topCard, 'ON_RETIRE', finishRetire);
                // E2: 我方場上 [退場時] 免發動／取消覆寫（如 GNT-1-057 白夜叉、GNT-1-036 坂本 辰馬）
                const hasOwnRetire = !!(topDef && ((topScr && typeof topScr.onRetire === 'function') || (topDef.effectText && topDef.effectText.includes('[退場時]'))));
                const retireSuppressors = hasOwnRetire ? this.getSlotTopCards('#my-front-line .slot, #my-energy-line .slot').filter(fc => {
                    if (this.isCardSilenced(fc)) return false;
                    const fsc = this.getCardScript(fc);
                    return !!(fsc && typeof fsc.onBeforeOwnRetireTrigger === 'function');
                }) : [];
                if (retireSuppressors.length > 0) {
                    const supCard = retireSuppressors[0];
                    const supScr = this.getCardScript(supCard);
                    supScr.onBeforeOwnRetireTrigger(this, supCard, topCard, finishRetire, runRetireTrigger);
                } else {
                    runRetireTrigger();
                }
                this.updateEnergyHUD();
                broadcastMyState();
            };

            if (!this.isCardSilenced(topCard) && topScr && typeof topScr.onBeforeRetire === 'function') {
                if (topScr.onBeforeRetire(this, topCard, slot, doRetire) === true) {
                    if (onComplete) onComplete();
                    return;
                }
            }
            doRetire();
        }

        triggerAttackEnd(attackerCard) {
            const finish = () => {
                // B2: 派發全場友軍攻擊結束監聽（如 STG-1-046、GMR-1-048）
                this.dispatchFieldTiming('ON_ALLY_ATTACK_END', 'onAllyAttackEnd', () => {
                    this.updateEnergyHUD();
                    broadcastMyState();
                }, { attackerCardEl: attackerCard });
            };
            if (!attackerCard || !attackerCard.parentElement || !attackerCard.closest('#my-front-line, #my-energy-line') || this.isCardSilenced(attackerCard)) {
                finish();
                return;
            }
            const rt = this.getRuntime(attackerCard);
            const sc = this.getCardScript(attackerCard);
            const raidOk = !sc?.requireRaided || !!rt?.isRaided;
            if (sc && raidOk && typeof sc.onAttackEnd === 'function') {
                sc.onAttackEnd(this, attackerCard, finish);
            } else if (window.UAV3Bridge && window.UAV3Bridge.tryTriggerV3(this, attackerCard, 'ON_ATTACK_END', finish)) {
                return;
            } else {
                finish();
            }
        }

        playCardFreeFromDeck(cardEl, onComplete = null) {
            const def = this.getCardDef(cardEl);
            const rt = this.getRuntime(cardEl);
            this.playedFromDeckThisTurn = true;
            if (rt) {
                rt.enteredFromDeck = true;
                rt.enteredThisTurn = true;
            }

            if (def?.type === 'EVENT') {
                this.usedEventThisTurn = true;
                    this.usedEventCountThisTurn = (this.usedEventCountThisTurn || 0) + 1;
                this.moveCardToZone(cardEl, document.getElementById('my-outside-area'));
                sendSystemChat(`[效果] 對手不支付 AP 使用了事件卡〈${def.name}〉。`);
                this.triggerCardAbilities(cardEl, 'CONTINUOUS', onComplete);
                return;
            }

            const isField = def?.type === 'FIELD';
            const enterRest = !(def?.compiledRules?.entersActive);

            const doNormalFreeSummon = () => {
                this.chooseEmptyFieldSlotAndPlace(cardEl, { allowFront: !isField, allowEnergy: true, enterRest }, (placedSlot) => {
                    if (!placedSlot) {
                        showSysMsg('場上沒有空位，改將卡片加入手牌！');
                        this.moveCardToZone(cardEl, document.getElementById('my-hand-area'));
                        if (onComplete) onComplete();
                        return;
                    }
                    sendSystemChat(`[效果] 對手不支付 AP 登場了〈${def?.name}〉。`);
                    this.triggerCardAbilities(cardEl, 'ON_PLAY', onComplete);
                });
            };

            // Fix #7: 若從牌頂免費使用的卡片是突襲角色且場上有合法突襲目標，提供免費突襲選項！
            if (def?.compiledRules?.raidCondition) {
                const raidTargets = [];
                document.querySelectorAll('#my-front-line .slot, #my-energy-line .slot').forEach(s => {
                    if (this.canRaidOntoSlot(def, s)) {
                        const top = this.getTopCardInSlot(s);
                        if (top) raidTargets.push(top);
                    }
                });
                if (raidTargets.length > 0) {
                    this.promptModal({
                        title: `突襲確認：${def.name}`, 
                        desc: `可不支付 AP 進行突襲（レイド）。請選擇場上的突襲對象，或改為一般登場：`, 
                        cards: raidTargets,
                        selectCount: 1,
                        upTo: true,
                        customButtons: [{
                            label: '不突襲，一般登場',
                            color: '#6c93c7',
                            onClick: () => doNormalFreeSummon()
                        }],
                        onConfirm: (selected) => {
                            if (selected.length > 0) {
                                const targetSlot = selected[0].parentElement;
                                const isEn = !!targetSlot.closest('#my-energy-line');
                                const hasEmptyFront = Array.from(document.querySelectorAll('#my-front-line .slot')).some(s => s.querySelectorAll('.card').length === 0);
                                this.executeRaidSummon(cardEl, def, targetSlot, isEn && hasEmptyFront, cardEl.parentElement, 0, this._rawFinalizeDrop || window.finalizeDrop, true, onComplete);
                            } else {
                                doNormalFreeSummon();
                            }
                        }
                    });
                    return;
                }
            }

            doNormalFreeSummon();
        }

        bounceSlotTopCardToHand(slot) {
            if (!slot) return;
            const cards = Array.from(slot.querySelectorAll('.card'));
            if (cards.length === 0) return;
            const topCard = cards[cards.length - 1];
            const underCards = cards.slice(0, cards.length - 1);
            const outsideArea = document.getElementById('my-outside-area');
            const handArea = document.getElementById('my-hand-area');

            if (this.getCardDef(topCard)?.type === 'CHARACTER') {
                this.bouncedCharThisTurn = true;
            }

            updateBpDisplay(slot, 0);
            underCards.forEach(uc => this.moveCardToZone(uc, outsideArea));
            this.moveCardToZone(topCard, handArea);
            this.updateEnergyHUD();
            broadcastMyState();
        }

        requestRetireOpponentCard(oppCardEl) {
            const oppSlot = oppCardEl.parentElement;
            if (!oppSlot) return;
            if (oppSlot.id.startsWith('opp-fl-')) this.oppFrontRetiredThisTurn = true;
            if ((this.getCardDef(oppCardEl)?.bp || 0) >= 4000) this.oppRetiredBaseBp4000ThisTurn = true;
            const def = this.getCardDef(oppCardEl);
            sendSystemChat(`[規則引擎] 對手的【${def?.name || '角色'}】退場！`);
            if (conn && isConnected) {
                conn.send({
                    type: 'ENGINE_EVENT',
                    subType: 'FORCE_RETIRE_SLOT',
                    slotId: oppSlot.id.replace('opp-', 'my-')
                });
            } else if (this.isSoloTestMode) {
                const oppOut = document.getElementById('opp-outside-area');
                if (oppOut) {
                    updateBpDisplay(oppSlot, 0);
                    Array.from(oppSlot.querySelectorAll('.card')).forEach(c => this.moveCardToZone(c, oppOut));
                }
            }
        }

        requestBounceOpponentCard(oppCardEl) {
            const oppSlot = oppCardEl.parentElement;
            if (!oppSlot) return;
            const def = this.getCardDef(oppCardEl);
            sendSystemChat(`️ [規則引擎] 對手的【${def?.name || '角色'}】被退回手牌！`);
            if (conn && isConnected) {
                conn.send({
                    type: 'ENGINE_EVENT',
                    subType: 'FORCE_BOUNCE_SLOT',
                    slotId: oppSlot.id.replace('opp-', 'my-')
                });
            } else if (this.isSoloTestMode) {
                const oppHand = document.getElementById('opp-hand-area');
                const oppOut = document.getElementById('opp-outside-area');
                if (oppHand) {
                    const cards = Array.from(oppSlot.querySelectorAll('.card'));
                    const top = cards[cards.length - 1];
                    const under = cards.slice(0, cards.length - 1);
                    updateBpDisplay(oppSlot, 0);
                    if (oppOut) under.forEach(uc => this.moveCardToZone(uc, oppOut));
                    if (top) this.moveCardToZone(top, oppHand);
                }
            }
        }


        requestRestOpponentCard(oppCardEl) {
            if (!oppCardEl) return;
            const oppSlot = oppCardEl.parentElement;
            if (!oppSlot || !oppSlot.id.startsWith('opp-')) return;
            oppCardEl.classList.add('rest');
            const def = this.getCardDef(oppCardEl);
            sendSystemChat(`[規則引擎] 對手的【${def?.name || '角色'}】轉為休息狀態！`);
            if (conn && isConnected) {
                conn.send({
                    type: 'ENGINE_EVENT',
                    subType: 'FORCE_REST_SLOT',
                    slotId: oppSlot.id.replace('opp-', 'my-')
                });
            } else if (this.isSoloTestMode) {
                showSysMsg(`[測試] 假敵人【${this.getDisplayName(def)}】已轉為休息狀態`);
            }
        }

        requestFreezeOpponentCard(oppCardEl) {
            if (!oppCardEl) return;
            const oppSlot = oppCardEl.parentElement;
            if (!oppSlot || !oppSlot.id.startsWith('opp-')) return;
            const def = this.getCardDef(oppCardEl);
            sendSystemChat(`[規則引擎] 對手的【${def?.name || '角色'}】下次起始階段無法轉為活動！`);
            if (conn && isConnected) {
                conn.send({
                    type: 'ENGINE_EVENT',
                    subType: 'FORCE_FREEZE_SLOT',
                    slotId: oppSlot.id.replace('opp-', 'my-')
                });
            } else if (this.isSoloTestMode) {
                const rt = this.getRuntime(oppCardEl);
                if (rt) rt.frozenNextTurn = true;
                showSysMsg(`[測試] 假敵人【${this.getDisplayName(def)}】已被凍結（下次不活動）`);
            }
        }

        requestRemoveOpponentCard(oppCardEl) {
            if (!oppCardEl) return;
            const oppSlot = oppCardEl.parentElement;
            if (!oppSlot || !oppSlot.id.startsWith('opp-')) return;
            const def = this.getCardDef(oppCardEl);
            sendSystemChat(`[規則引擎] 對手的【${def?.name || '角色'}】被放置於移除區！`);
            if (conn && isConnected) {
                conn.send({
                    type: 'ENGINE_EVENT',
                    subType: 'FORCE_REMOVE_SLOT',
                    slotId: oppSlot.id.replace('opp-', 'my-')
                });
            } else if (this.isSoloTestMode) {
                const oppRem = document.getElementById('opp-remove-area');
                const oppOut = document.getElementById('opp-outside-area');
                if (oppRem) {
                    const cards = Array.from(oppSlot.querySelectorAll('.card'));
                    const top = cards[cards.length - 1];
                    const under = cards.slice(0, cards.length - 1);
                    updateBpDisplay(oppSlot, 0);
                    if (oppOut) under.forEach(uc => this.moveCardToZone(uc, oppOut));
                    if (top) this.moveCardToZone(top, oppRem);
                }
            }
        }

        requestBottomOpponentCard(oppCardEl) {
            if (!oppCardEl) return;
            const oppSlot = oppCardEl.parentElement;
            if (!oppSlot || !oppSlot.id.startsWith('opp-')) return;
            const def = this.getCardDef(oppCardEl);
            sendSystemChat(`[規則引擎] 對手的【${def?.name || '角色'}】被放置於牌組底部！`);
            if (conn && isConnected) {
                conn.send({
                    type: 'ENGINE_EVENT',
                    subType: 'FORCE_BOTTOM_SLOT',
                    slotId: oppSlot.id.replace('opp-', 'my-')
                });
            } else if (this.isSoloTestMode) {
                const oppDeck = document.getElementById('opp-deck-area');
                const oppOut = document.getElementById('opp-outside-area');
                if (oppDeck) {
                    const cards = Array.from(oppSlot.querySelectorAll('.card'));
                    const top = cards[cards.length - 1];
                    const under = cards.slice(0, cards.length - 1);
                    updateBpDisplay(oppSlot, 0);
                    if (oppOut) under.forEach(uc => this.moveCardToZone(uc, oppOut));
                    if (top) {
                        oppDeck.insertBefore(top, oppDeck.firstChild);
                        top.classList.add('is-flipped');
                        top.classList.remove('rest', 'in-life');
                        top.style.position = 'absolute';
                        recalcStacking(oppDeck);
                        updateSlotCounts();
                    }
                }
            }
        }

        requestOpponentDiscard(count = 1) {
            const n = Math.max(1, parseInt(count, 10) || 1);
            sendSystemChat(`[規則引擎] 要求對手捨棄 ${n} 張手牌！`);
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_DISCARD_HAND', count: n });
            } else if (this.isSoloTestMode) {
                const oppHand = document.getElementById('opp-hand-area');
                const oppOut = document.getElementById('opp-outside-area');
                if (oppHand && oppOut) {
                    const cards = Array.from(oppHand.querySelectorAll('.card'));
                    const drop = Math.min(n, cards.length);
                    for (let i = 0; i < drop; i++) this.moveCardToZone(cards.pop(), oppOut);
                    showSysMsg(`[測試] 假敵人已棄置 ${drop} 張手牌（剩餘 ${oppHand.querySelectorAll('.card').length} 張）`);
                }
            }
        }

        requestOpponentDraw(count = 1) {
            const n = Math.max(1, parseInt(count, 10) || 1);
            sendSystemChat(`[規則引擎] 效果讓對手抽取 ${n} 張卡片！`);
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_DRAW', count: n });
            } else if (this.isSoloTestMode) {
                const oppDeck = document.getElementById('opp-deck-area');
                const oppHand = document.getElementById('opp-hand-area');
                if (oppDeck && oppHand) {
                    const cards = Array.from(oppDeck.querySelectorAll('.card'));
                    const take = Math.min(n, cards.length);
                    for (let i = 0; i < take; i++) this.moveCardToZone(cards.pop(), oppHand);
                    showSysMsg(`[測試] 假敵人已抽 ${take} 張牌`);
                }
            }
        }

        requestOpponentMillDeck(count = 1) {
            const n = Math.max(1, parseInt(count, 10) || 1);
            sendSystemChat(`[規則引擎] 要求對手將牌組頂端 ${n} 張放置於場外！`);
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_MILL_DECK', count: n });
            } else if (this.isSoloTestMode) {
                const oppDeck = document.getElementById('opp-deck-area');
                const oppOut = document.getElementById('opp-outside-area');
                if (oppDeck && oppOut) {
                    const cards = Array.from(oppDeck.querySelectorAll('.card'));
                    const drop = Math.min(n, cards.length);
                    for (let i = 0; i < drop; i++) this.moveCardToZone(cards.pop(), oppOut);
                    showSysMsg(`[測試] 假敵人已將牌頂 ${drop} 張置於場外`);
                }
            }
        }

        requestOpponentTrashLife(count = 1) {
            const n = Math.max(1, parseInt(count, 10) || 1);
            sendSystemChat(`[規則引擎] 要求對手將 ${n} 張生命卡直接放置於場外（不觸發 Trigger）！`);
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_TRASH_LIFE', count: n });
            } else if (this.isSoloTestMode) {
                const oppLife = document.getElementById('opp-life-area');
                const oppOut = document.getElementById('opp-outside-area');
                if (oppLife && oppOut) {
                    const cards = Array.from(oppLife.querySelectorAll('.card'));
                    const drop = Math.min(n, cards.length);
                    for (let i = 0; i < drop; i++) this.moveCardToZone(cards.pop(), oppOut);
                    showSysMsg(`[測試] 假敵人已將 ${drop} 張生命卡直接置於場外`);
                }
            }
        }

        requestOpponentFlipLife(count = 1) {
            const n = Math.max(1, parseInt(count, 10) || 1);
            sendSystemChat(`[規則引擎] 要求對手將 ${n} 張生命卡翻為表側！`);
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_FLIP_LIFE', count: n });
            } else if (this.isSoloTestMode) {
                const facedown = Array.from(document.querySelectorAll('#opp-life-area .card')).filter(c => c.classList.contains('is-flipped'));
                const flipN = Math.min(n, facedown.length);
                for (let i = 0; i < flipN; i++) facedown[facedown.length - 1 - i].classList.remove('is-flipped');
                showSysMsg(`[測試] 假敵人已將 ${flipN} 張生命卡翻為表側`);
            }
        }

        // B7: 發動 [起動メイン] 時通知對手（觸發對手前線監聽卡如 BCV-1-008）
        notifyActivatedMain() {
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'OPP_ACTIVATED_MAIN' });
            }
        }

        // B7: 特殊勝利結算（如 BCV-1-028 クリフォトの樹）
        declareSpecialWin(reason = '卡片特殊勝利效果') {
            this.specialWinner = 'MY';
            this.winReason = reason;
            showCenterAlert('', '特殊勝利！', reason, '#f1c40f');
            sendSystemChat(`[特殊勝利] 達成特殊勝利條件（${reason}），獲得對戰勝利！`);
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'DECLARE_SPECIAL_WIN', reason });
            }
        }

        // B8/B6: 施加對手下回合移動限制規則（如 SMD-1-080）
        grantOppMoveRule(rule) {
            this.oppNextTurnMoveRule = rule || null;
            sendSystemChat('[規則引擎] 對手下一個回合的移動階段規則已受卡片效果限制！');
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'GRANT_OPP_MOVE_RULE', rule });
            }
        }

        // B6: 要求對手將前線角色移動至能源線（支援滿格移至移除區與 CANNOT_MOVE 鎖定，如 BCV-1-108、STG-1-056）
        requestMoveOpponentFrontToEnergy(oppCardEl, opts = {}, onDone = null) {
            const oppSlot = oppCardEl?.parentElement;
            if (!oppSlot) { if (onDone) onDone(); return; }
            const def = this.getCardDef(oppCardEl);
            const lockCannotMove = !!opts.lockCannotMove;
            const removeOnFullEnergy = !!opts.removeOnFullEnergy;
            sendSystemChat(`[規則引擎] 要求對手將前線的【${def?.name || '角色'}】移動至能源線${lockCannotMove ? '（並鎖定移動）' : ''}！`);
            if (conn && isConnected) {
                conn.send({
                    type: 'ENGINE_EVENT',
                    subType: 'FORCE_MOVE_TO_ENERGY_SLOT',
                    slotId: oppSlot.id.replace('opp-', 'my-'),
                    lockCannotMove,
                    removeOnFullEnergy
                });
                if (onDone) onDone();
            } else if (this.isSoloTestMode) {
                const oppEnSlots = Array.from(document.querySelectorAll('#opp-energy-line .slot'));
                let emptyEn = oppEnSlots.find(s => s.querySelectorAll('.card').length === 0);
                const doMove = (targetEn) => {
                    if (!targetEn) { if (onDone) onDone(); return; }
                    const stack = Array.from(oppSlot.querySelectorAll('.card'));
                    updateBpDisplay(oppSlot, 0);
                    stack.forEach(c => { targetEn.appendChild(c); c.style.position = 'absolute'; c.style.left = '0px'; c.style.top = '0px'; });
                    if (typeof recalcStacking === 'function') { recalcStacking(oppSlot); recalcStacking(targetEn); }
                    if (lockCannotMove) {
                        const r = this.getRuntime(oppCardEl);
                        if (r) { r.persistentKeywords = r.persistentKeywords || {}; r.persistentKeywords.CANNOT_MOVE = true; }
                    }
                    this.updateEnergyHUD();
                    if (onDone) onDone();
                };
                if (emptyEn) {
                    doMove(emptyEn);
                } else if (removeOnFullEnergy) {
                    const enTops = this.getSlotTopCards('#opp-energy-line .slot');
                    const oppRem = document.getElementById('opp-remove-area');
                    if (enTops.length > 0 && oppRem) {
                        const victim = enTops[0];
                        const vSlot = victim.parentElement;
                        Array.from(vSlot.querySelectorAll('.card')).forEach(c => this.moveCardToZone(c, c === victim ? oppRem : document.getElementById('opp-outside-area')));
                        doMove(vSlot);
                    } else { if (onDone) onDone(); }
                } else {
                    if (onDone) onDone();
                }
            } else {
                if (onDone) onDone();
            }
        }

        // B6/B8: 對對手場上角色施加效果修飾器（如 SILENCE、CANNOT_MOVE、CANNOT_ATTACK、CANNOT_BLOCK）
        requestApplyOpponentModifier(oppCardEl, kind, value = 1, expiresAt = 'END_OF_TURN') {
            const oppSlot = oppCardEl?.parentElement;
            if (!oppSlot) return;
            const applyLocal = (targetEl) => {
                const rt = this.getRuntime(targetEl);
                if (!rt) return;
                const bag = expiresAt === 'NEXT_OWNER_TURN_START' ? (rt.persistentKeywords = rt.persistentKeywords || {}) : (rt.tempKeywords = rt.tempKeywords || {});
                bag[kind] = value ?? true;
                if (kind === 'SILENCE') rt.silenced = true;
            };
            applyLocal(oppCardEl);
            if (conn && isConnected) {
                conn.send({
                    type: 'ENGINE_EVENT',
                    subType: 'FORCE_APPLY_MODIFIER',
                    slotId: oppSlot.id.replace('opp-', 'my-'),
                    kind,
                    value: value ?? 1,
                    expiresAt
                });
            }
            this.renderKeywordBadgesOnBoard();
        }

        // B8: 將對手突襲角色最上層送至場外（留下基底，如 BCV-1-053）
        requestDeraidOpponentCard(oppCardEl) {
            const oppSlot = oppCardEl?.parentElement;
            if (!oppSlot) return;
            const def = this.getCardDef(oppCardEl);
            sendSystemChat(`[規則引擎] 將對手突襲狀態【${def?.name || '角色'}】的最上層卡片置於場外！`);
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_DERAID_SLOT', slotId: oppSlot.id.replace('opp-', 'my-') });
            } else if (this.isSoloTestMode) {
                const oppOut = document.getElementById('opp-outside-area');
                if (oppOut) {
                    const cards = Array.from(oppSlot.querySelectorAll('.card'));
                    if (cards.length > 1) {
                        const top = this.getTopCardInSlot(oppSlot) || cards[cards.length - 1];
                        const wasRest = top.classList.contains('rest');
                        this.moveCardToZone(top, oppOut);
                        const newTop = this.getTopCardInSlot(oppSlot);
                        if (newTop) {
                            const nRt = this.getRuntime(newTop);
                            if (nRt) nRt.isRaided = false;
                            if (wasRest) newTop.classList.add('rest');
                        }
                        if (typeof recalcStacking === 'function') recalcStacking(oppSlot);
                    }
                }
            }
        }

        // B8: 要求對手公開全部手牌供我方檢視（如 SMD-1-037）
        requestOppHandReveal(onDone = null) {
            if (conn && isConnected) {
                this._pendingOppHandRevealCb = onDone;
                conn.send({ type: 'ENGINE_EVENT', subType: 'REQUEST_OPP_HAND_REVEAL' });
                showSysMsg('已要求對手公開手牌...');
            } else if (this.isSoloTestMode) {
                const oppHand = Array.from(document.querySelectorAll('#opp-hand-area .card'));
                if (oppHand.length === 0) {
                    showSysMsg('[測試] 對手手牌為 0 張。');
                    if (onDone) onDone();
                    return;
                }
                this.promptModal({
                    title: '檢視對手公開手牌',
                    desc: `對手目前手牌共 ${oppHand.length} 張：`,
                    cards: oppHand,
                    customButtons: [{ label: '確認完畢', color: '#4f739e', onClick: () => { if (onDone) onDone(); } }]
                });
            } else {
                if (onDone) onDone();
            }
        }

        // B8: 將對手場上角色置於對手牌組頂端（如 SMD-1-079 我方選擇頂端）
        requestTopOpponentCard(oppCardEl) {
            const oppSlot = oppCardEl?.parentElement;
            if (!oppSlot) return;
            const def = this.getCardDef(oppCardEl);
            sendSystemChat(`[規則引擎] 對手的【${def?.name || '角色'}】被置於對手牌組頂端！`);
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_TOP_SLOT', slotId: oppSlot.id.replace('opp-', 'my-') });
            } else if (this.isSoloTestMode) {
                const oppDeck = document.getElementById('opp-deck-area');
                const oppOut = document.getElementById('opp-outside-area');
                if (oppDeck) {
                    const cards = Array.from(oppSlot.querySelectorAll('.card'));
                    const top = this.getTopCardInSlot(oppSlot) || cards[cards.length - 1];
                    const under = cards.filter(c => c !== top);
                    updateBpDisplay(oppSlot, 0);
                    under.forEach(uc => this.moveCardToZone(uc, oppOut));
                    oppDeck.appendChild(top);
                    top.classList.add('is-flipped');
                    top.classList.remove('rest', 'in-life');
                    if (typeof recalcStacking === 'function') { recalcStacking(oppDeck); recalcStacking(oppSlot); }
                }
            }
        }

        // B8: 讓對手自行選擇將指定場上角色置於其牌組頂端或底端（如 SMD-1-079 無南雲時）
        requestOpponentChooseTopOrBottom(oppCardEl, onDone = null) {
            const oppSlot = oppCardEl?.parentElement;
            if (!oppSlot) { if (onDone) onDone(); return; }
            const def = this.getCardDef(oppCardEl);
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'REQUEST_CHOOSE_TOP_OR_BOTTOM', slotId: oppSlot.id.replace('opp-', 'my-') });
                sendSystemChat(`[規則引擎] 請對手選擇將【${def?.name || '角色'}】置於牌組頂端或底端！`);
                if (onDone) onDone();
            } else if (this.isSoloTestMode) {
                this.promptModal({
                    title: `【測試】模擬對手選擇：${def?.name || '角色'}`,
                    desc: '對手選擇將此角色置於其牌組頂端或底端：',
                    cards: [oppCardEl],
                    customButtons: [
                        { label: '置於牌組頂端', color: '#4f739e', onClick: () => { this.requestTopOpponentCard(oppCardEl); if (onDone) onDone(); } },
                        { label: '置於牌組底端', color: '#8d7cc4', onClick: () => { this.requestBottomOpponentCard(oppCardEl); if (onDone) onDone(); } }
                    ]
                });
            } else {
                this.requestBottomOpponentCard(oppCardEl);
                if (onDone) onDone();
            }
        }

        promptModal({ title, desc, cards = [], cardFilterFn = null, selectCount = 1, upTo = false, showOrderNumbers = false, customButtons = [], onConfirm = null }) {
            if (typeof this._pendingDropCancel === 'function') {
                const pendingCancel = this._pendingDropCancel;
                this._pendingDropCancel = null;
                try { pendingCancel(); } catch (_) {}
            }
            const modal = document.getElementById('ua-prompt-modal');
            const titleEl = document.getElementById('ua-prompt-title');
            const descEl = document.getElementById('ua-prompt-desc');
            const cardsBox = document.getElementById('ua-prompt-cards');
            const actionsBox = document.getElementById('ua-prompt-actions');

            const oldToolbox = document.getElementById('ua-fallback-toolbox');
            if (oldToolbox) oldToolbox.remove();

            titleEl.innerText = title;
            descEl.innerText = desc;
            cardsBox.innerHTML = '';
            actionsBox.innerHTML = '';

            const selectedList = [];
            const wrapperMap = new Map();

            const refreshOrderBadges = () => {
                if (!showOrderNumbers) return;
                wrapperMap.forEach((wrap, cEl) => {
                    let b = wrap.querySelector('.order-num-badge');
                    const idx = selectedList.indexOf(cEl);
                    if (idx !== -1) {
                        if (!b) {
                            b = document.createElement('div');
                            b.className = 'order-num-badge';
                            b.style.cssText = 'position:absolute; top:4px; left:4px; background:#00ffcc; color:#000; width:26px; height:26px; border-radius:50%; display:flex; align-items:center; justify-content:center; font-weight:900; font-size:15px; box-shadow:0 2px 6px rgba(0,0,0,0.9);';
                            wrap.appendChild(b);
                        }
                        b.innerText = String(idx + 1);
                    } else if (b) {
                        b.remove();
                    }
                });
            };

            const createCardWrapper = (cardEl, sizeW = 110, sizeH = 154) => {
                const def = this.getCardDef(cardEl);
                const imgUrl = cardEl.querySelector('.card-front img')?.src || def?.imageUrl || '';
                const selectable = cardFilterFn ? cardFilterFn(cardEl) : true;

                const wrapper = document.createElement('div');
                wrapper.style.cssText = `
                    width: ${sizeW}px; height: ${sizeH}px; border-radius: 8px; overflow: hidden;
                    border: 3px solid ${selectable ? 'rgba(255,255,255,0.25)' : 'rgba(255,0,0,0.2)'};
                    opacity: ${selectable ? '1' : '0.4'}; cursor: ${selectable ? 'pointer' : 'not-allowed'};
                    transition: 0.2s; position: relative; flex-shrink: 0;
                `;
                wrapper.innerHTML = `<img src="${imgUrl}" style="width:100%; height:100%; object-fit:cover;">`;
                wrapperMap.set(cardEl, wrapper);

                if (selectable && onConfirm) {
                    wrapper.onclick = () => {
                        const existingIdx = selectedList.indexOf(cardEl);
                        if (existingIdx !== -1) {
                            selectedList.splice(existingIdx, 1);
                            wrapper.style.borderColor = 'rgba(255,255,255,0.25)';
                            wrapper.style.transform = 'scale(1)';
                        } else {
                            if (selectedList.length >= selectCount) {
                                if (selectCount === 1) {
                                    selectedList.length = 0;
                                    wrapperMap.forEach(w => {
                                        w.style.borderColor = 'rgba(255,255,255,0.25)';
                                        w.style.transform = 'scale(1)';
                                    });
                                } else {
                                    return;
                                }
                            }
                            selectedList.push(cardEl);
                            wrapper.style.borderColor = '#00ffcc';
                            wrapper.style.transform = 'scale(1.06)';
                        }
                        refreshOrderBadges();
                        if (confirmBtn && upTo) {
                            confirmBtn.innerText = `確認選擇 (已選 ${selectedList.length} / 最多 ${selectCount} 張)`;
                        }
                    };
                }
                return wrapper;
            };

            // 若所有候選卡皆位於場上卡槽（前線／能源線），自動依實際盤面位置（前線 4 格／能源線 4 格）排版
            const fieldSlotPat = /^(my|opp)-(fl|en)-([1-4])$/;
            const isFieldSelection = cards.length > 0 && cards.every(c => c && c.parentElement && fieldSlotPat.test(c.parentElement.id || ''));

            if (isFieldSelection) {
                const slotToCard = new Map();
                let hasMy = false, hasOpp = false;
                cards.forEach(c => {
                    const sid = c.parentElement.id;
                    slotToCard.set(sid, c);
                    if (sid.startsWith('my-')) hasMy = true;
                    if (sid.startsWith('opp-')) hasOpp = true;
                });

                const buildFieldRow = (label, slotIds, accentColor) => {
                    const hasAnyInRow = slotIds.some(sid => slotToCard.has(sid));
                    if (!hasAnyInRow) return null;
                    const rowWrap = document.createElement('div');
                    rowWrap.style.cssText = 'width:100%; display:flex; flex-direction:column; align-items:center; gap:6px; margin-bottom:6px;';
                    const lbl = document.createElement('div');
                    lbl.textContent = label;
                    lbl.style.cssText = `font-size:12px; font-weight:900; color:${accentColor}; letter-spacing:1px;`;
                    rowWrap.appendChild(lbl);

                    const grid = document.createElement('div');
                    grid.style.cssText = 'display:grid; grid-template-columns:repeat(4, 96px); gap:10px; justify-content:center;';
                    slotIds.forEach(sid => {
                        const c = slotToCard.get(sid);
                        if (c) {
                            grid.appendChild(createCardWrapper(c, 96, 134));
                        } else {
                            const empty = document.createElement('div');
                            empty.style.cssText = 'width:96px; height:134px; border-radius:8px; border:2px dashed rgba(255,255,255,0.14); background:rgba(255,255,255,0.03); display:flex; align-items:center; justify-content:center; font-size:11px; color:#555;';
                            empty.textContent = '空';
                            grid.appendChild(empty);
                        }
                    });
                    rowWrap.appendChild(grid);
                    return rowWrap;
                };

                const boardWrap = document.createElement('div');
                boardWrap.style.cssText = 'width:100%; display:flex; flex-direction:column; gap:6px; align-items:center;';
                if (hasOpp) {
                    const oppEn = buildFieldRow('對手 能源線 (ENERGY LINE)', ['opp-en-4', 'opp-en-3', 'opp-en-2', 'opp-en-1'], '#f39c12');
                    const oppFl = buildFieldRow('對手 前線 (FRONT LINE)', ['opp-fl-4', 'opp-fl-3', 'opp-fl-2', 'opp-fl-1'], '#e74c3c');
                    if (oppEn) boardWrap.appendChild(oppEn);
                    if (oppFl) boardWrap.appendChild(oppFl);
                }
                if (hasMy) {
                    const myFl = buildFieldRow('我方 前線 (FRONT LINE)', ['my-fl-1', 'my-fl-2', 'my-fl-3', 'my-fl-4'], '#6fb897');
                    const myEn = buildFieldRow('我方 能源線 (ENERGY LINE)', ['my-en-1', 'my-en-2', 'my-en-3', 'my-en-4'], '#6c93c7');
                    if (myFl) boardWrap.appendChild(myFl);
                    if (myEn) boardWrap.appendChild(myEn);
                }
                cardsBox.appendChild(boardWrap);
            } else {
                cards.forEach(cardEl => {
                    cardsBox.appendChild(createCardWrapper(cardEl, 110, 154));
                });
            }

            let confirmBtn = null;
            if (onConfirm) {
                confirmBtn = document.createElement('button');
                confirmBtn.className = 'start-btn';
                confirmBtn.innerText = upTo ? `確認選擇 (已選 0 / 最多 ${selectCount} 張)` : `確認選擇 (${selectCount} 張)`;
                confirmBtn.onclick = () => {
                    if (!upTo && selectedList.length !== selectCount && cards.length >= selectCount) {
                        alert(`請選擇剛好 ${selectCount} 張卡片！`);
                        return;
                    }
                    modal.style.display = 'none';
                    onConfirm([...selectedList]);
                };
                actionsBox.appendChild(confirmBtn);
            }

            customButtons.forEach(b => {
                const btn = document.createElement('button');
                btn.className = b.className || 'ctrl-btn';
                if (!b.className && b.color) btn.style.background = b.color;
                if (b.textColor) btn.style.color = b.textColor;
                btn.style.padding = '10px 18px';
                btn.style.fontSize = '14px';
                btn.innerText = b.label;
                btn.onclick = () => {
                    if (!b.keepOpen) modal.style.display = 'none';
                    b.onClick();
                };
                actionsBox.appendChild(btn);
            });

            modal.style.display = 'block';
        }

handleNetworkEvent(data) {
            if (!data || typeof data !== 'object') return;
            switch (data.subType) {
                case 'SET_SECOND_PLAYER':
                    this.setAsSecondPlayer();
                    showSysMsg('對手已設為先攻，你為【後攻玩家】！');
                    break;
                case 'YOUR_TURN_START':
                    if (this.isResolvingLifeTrigger || this.isResolvingRetire || this.isModalCurrentlyOpen()) {
                        this._queuedOppEvents = this._queuedOppEvents || [];
                        this._queuedOppEvents.push(data);
                        break;
                    }
                    if (!this.hasTakenFirstTurn) {
                        this.turnNumber = 1;
                        this.hasTakenFirstTurn = true;
                    } else {
                        this.turnNumber++;
                    }
                    showCenterAlert('⚡', '輪到你的回合', `Turn ${this.turnNumber}`, '#00ffcc');
                    this.beginMyTurn();
                    break;
                case 'FORCE_RETIRE_SLOT': {
                    if (!this.isValidMySlotId(data.slotId)) return;
                    const slot = document.getElementById(data.slotId);
                    const top = this.getTopCardInSlot(slot);
                    const rt = top ? this.getRuntime(top) : null;
                    if (top && rt?.tempKeywords?.SURVIVE_BATTLE_LOSS) {
                        delete rt.tempKeywords.SURVIVE_BATTLE_LOSS;
                        showSysMsg(`【${this.getCardDef(top)?.name || '角色'}】發動效果：本次戰鬥敗北不退場！`);
                        break;
                    }
                    const protRet = top ? this.getCardProtections(top) : null;
                    if (top && (protRet?.immuneRetire || protRet?.immuneLeave)) {
                        showSysMsg(`【${this.getCardDef(top)?.name || '角色'}】不受對手退場／離場效果影響！`);
                        break;
                    }
                    if (top && (rt?.persistentKeywords?.REPLACE_LEAVE_WITH_BOUNCE || rt?.tempKeywords?.REPLACE_LEAVE_WITH_BOUNCE)) {
                        showSysMsg(`【${this.getCardDef(top)?.name || '角色'}】發動離場替代效果：改為返回手牌！`);
                        this.bounceSlotTopCardToHand(slot);
                        break;
                    }
                    if (slot) {
                        this.isResolvingRetire = true;
                        this.retireCardFromSlot(slot, () => {
                            this.isResolvingRetire = false;
                            this.flushQueuedOppEvents();
                        });
                    }
                    break;
                }
                case 'FORCE_BOUNCE_SLOT': {
                    if (!this.isValidMySlotId(data.slotId)) return;
                    const slot = document.getElementById(data.slotId);
                    const topB = this.getTopCardInSlot(slot);
                    const protB = topB ? this.getCardProtections(topB) : null;
                    if (topB && (protB?.immuneBounce || protB?.immuneLeave)) {
                        showSysMsg(`【${this.getCardDef(topB)?.name || '角色'}】不受彈回手牌效果影響！`);
                        break;
                    }
                    if (slot) this.bounceSlotTopCardToHand(slot);
                    break;
                }
                case 'FORCE_BOTTOM_SLOT': {
                    if (!this.isValidMySlotId(data.slotId)) return;
                    const slot = document.getElementById(data.slotId);
                    const topCheck = this.getTopCardInSlot(slot);
                    const rtCheck = topCheck ? this.getRuntime(topCheck) : null;
                    if (topCheck && (rtCheck?.persistentKeywords?.REPLACE_LEAVE_WITH_BOUNCE || rtCheck?.tempKeywords?.REPLACE_LEAVE_WITH_BOUNCE)) {
                        showSysMsg(`【${this.getCardDef(topCheck)?.name || '角色'}】發動離場替代效果：改為返回手牌！`);
                        this.bounceSlotTopCardToHand(slot);
                        break;
                    }
                    const cards = slot ? Array.from(slot.querySelectorAll('.card')) : [];
                    const deck = document.getElementById('my-deck-area');
                    const outside = document.getElementById('my-outside-area');
                    if (cards.length > 0 && deck) {
                        const top = cards[cards.length - 1];
                        const under = cards.slice(0, cards.length - 1);
                        updateBpDisplay(slot, 0);
                        under.forEach(uc => this.moveCardToZone(uc, outside));
                        deck.insertBefore(top, deck.firstChild);
                        top.classList.add('is-flipped');
                        top.classList.remove('rest', 'in-life');
                        top.style.position = 'absolute';
                        recalcStacking(deck);
                        recalcStacking(slot);
                        updateSlotCounts();
                        this.updateEnergyHUD();
                        broadcastMyState();
                    }
                    break;
                }
                case 'FORCE_REMOVE_SLOT': {
                    if (!this.isValidMySlotId(data.slotId)) return;
                    const slot = document.getElementById(data.slotId);
                    const topCheck = this.getTopCardInSlot(slot);
                    const rtCheck = topCheck ? this.getRuntime(topCheck) : null;
                    const protRem = topCheck ? this.getCardProtections(topCheck) : null;
                    if (topCheck && (protRem?.immuneRemove || protRem?.immuneLeave)) {
                        showSysMsg(`【${this.getCardDef(topCheck)?.name || '角色'}】不受置入移除區效果影響！`);
                        break;
                    }
                    if (topCheck && (rtCheck?.persistentKeywords?.REPLACE_LEAVE_WITH_BOUNCE || rtCheck?.tempKeywords?.REPLACE_LEAVE_WITH_BOUNCE)) {
                        showSysMsg(`【${this.getCardDef(topCheck)?.name || '角色'}】發動離場替代效果：改為返回手牌！`);
                        this.bounceSlotTopCardToHand(slot);
                        break;
                    }
                    const cards = slot ? Array.from(slot.querySelectorAll('.card')) : [];
                    const rem = document.getElementById('my-remove-area');
                    const outside = document.getElementById('my-outside-area');
                    if (cards.length > 0 && rem) {
                        const top = cards[cards.length - 1];
                        const under = cards.slice(0, cards.length - 1);
                        updateBpDisplay(slot, 0);
                        under.forEach(uc => this.moveCardToZone(uc, outside));
                        this.moveCardToZone(top, rem);
                        this.updateEnergyHUD();
                        broadcastMyState();
                    }
                    break;
                }
                case 'FORCE_REST_SLOT': {
                    if (!this.isValidMySlotId(data.slotId)) return;
                    const slot = document.getElementById(data.slotId);
                    const top = this.getTopCardInSlot(slot);
                    if (top) {
                        if (this.getCardProtections(top).immuneOppRest) {
                            showSysMsg(`【${this.getCardDef(top)?.name || '角色'}】不受對手效果轉為休息狀態！`);
                            break;
                        }
                        top.classList.add('rest');
                        broadcastMyState();
                    }
                    break;
                }
                case 'FORCE_FREEZE_SLOT': {
                    if (!this.isValidMySlotId(data.slotId)) return;
                    const slot = document.getElementById(data.slotId);
                    const top = this.getTopCardInSlot(slot);
                    if (top) { this.getRuntime(top).frozenNextTurn = true; }
                    break;
                }
                case 'ATTACK_DECLARED':
                    if (this.isResolvingLifeTrigger || this.isResolvingRetire || this.isModalCurrentlyOpen()) {
                        this._queuedOppEvents = this._queuedOppEvents || [];
                        this._queuedOppEvents.push(data);
                        showSysMsg('對手已宣言下一波攻擊，將於目前效果結算完畢後處理');
                        break;
                    }
                    this.onOpponentAttackDeclared(data);
                    break;
                case 'BLOCK_RESPONSE': {
                    if (!this.combatState) break;
                    if (data.attackId && this.combatState.attackId && data.attackId !== this.combatState.attackId) break;
                    const atkSlot = document.getElementById(this.combatState.attackerSlotId);
                    const atkCard = this.getTopCardInSlot(atkSlot);
                    this.clearCombatLock();
                    if (!atkCard) break;

                    if (data.blocked && this.isValidOppSlotId(data.blockerSlotId)) {
                        const defOppSlot = document.getElementById(data.blockerSlotId);
                        const defCard = this.getTopCardInSlot(defOppSlot);
                        if (defCard) this.resolveCharacterBattle(atkSlot, atkCard, defOppSlot, defCard, data.blockerBp);
                    } else {
                        this.inflictPlayerDamage(atkCard);
                    }
                    break;
                }
                case 'FORCE_DISCARD_HAND': {
                    const cnt = Math.max(1, parseInt(data.count, 10) || 1);
                    this.executeAbilityActions(null, [{ type: 'DISCARD_HAND', count: cnt }], 0, { selectedTargets: [], addedFromLook: false });
                    break;
                }
                case 'FORCE_DRAW': {
                    const cnt = Math.max(1, parseInt(data.count, 10) || 1);
                    this.drawCards(cnt);
                    showSysMsg(`對手效果：我方抽取了 ${cnt} 張卡片！`);
                    break;
                }
                case 'FORCE_MILL_DECK': {
                    const cnt = Math.max(1, parseInt(data.count, 10) || 1);
                    this.millDeckCards(cnt);
                    showSysMsg(`對手效果：我方牌組頂端 ${cnt} 張已置於場外！`);
                    break;
                }
                case 'FORCE_TRASH_LIFE': {
                    const cnt = Math.max(1, parseInt(data.count, 10) || 1);
                    const lifeArea = document.getElementById('my-life-area');
                    const outsideArea = document.getElementById('my-outside-area');
                    if (lifeArea && outsideArea) {
                        const cards = Array.from(lifeArea.querySelectorAll('.card'));
                        const drop = Math.min(cnt, cards.length);
                        for (let i = 0; i < drop; i++) this.moveCardToZone(cards.pop(), outsideArea);
                        showSysMsg(`對手效果：我方 ${drop} 張生命卡已直接置於場外！`);
                        if (lifeArea.querySelectorAll('.card').length === 0) {
                            alert('💀 我方生命區已歸零，本局對戰落敗！');
                            sendSystemChat('[規則引擎] 對手生命區歸零，恭喜你獲得對戰勝利！');
                        }
                    }
                    break;
                }
                case 'FORCE_FLIP_LIFE': {
                    const cnt = Math.max(1, parseInt(data.count, 10) || 1);
                    const facedown = Array.from(document.querySelectorAll('#my-life-area .card')).filter(c => c.classList.contains('is-flipped'));
                    const flipN = Math.min(cnt, facedown.length);
                    if (flipN > 0) {
                        const flipped = [];
                        for (let i = 0; i < flipN; i++) {
                            const lc = facedown[facedown.length - 1 - i];
                            lc.classList.remove('is-flipped');
                            flipped.push(lc);
                        }
                        broadcastMyState();
                        this.updatePublicInfoHUD();
                        const last = flipped[flipped.length - 1];
                        const lastDef = this.getCardDef(last);
                        const names = flipped.map(c => this.getCardDef(c)?.name || c.dataset.cardId).join('、');
                        showSysMsg(`對手效果：我方 ${flipN} 張生命卡已翻為表側（${names}）！`);
                        if (conn && isConnected) {
                            conn.send({
                                type: 'ENGINE_EVENT',
                                subType: 'OPP_FACEUP_REVEAL',
                                zoneLabel: '對手生命翻為表側',
                                cardId: last?.dataset?.cardId || '',
                                cardName: names,
                                imageUrl: last?.querySelector('.card-front img')?.src || lastDef?.imageUrl || ''
                            });
                        }
                    }
                    break;
                }
                case 'FORCE_SEND_TO_LIFE_FACEUP': {
                    if (!this.isValidMySlotId(data.slotId)) return;
                    const slot = document.getElementById(data.slotId);
                    const lifeArea = document.getElementById('my-life-area');
                    const cards = slot ? Array.from(slot.querySelectorAll('.card')) : [];
                    if (cards.length > 0 && lifeArea) {
                        const top = this.getTopCardInSlot(slot) || cards[cards.length - 1];
                        const under = cards.filter(c => c !== top);
                        const topDef = this.getCardDef(top);
                        updateBpDisplay(slot, 0);
                        under.forEach(uc => this.moveCardToZone(uc, document.getElementById('my-outside-area')));
                        lifeArea.appendChild(top);
                        top.classList.remove('is-flipped', 'rest');
                        top.classList.add('in-life');
                        top.style.position = 'absolute';
                        recalcStacking(lifeArea);
                        recalcStacking(slot);
                        updateSlotCounts();
                        this.updateEnergyHUD();
                        broadcastMyState();
                        if (conn && isConnected) {
                            conn.send({
                                type: 'ENGINE_EVENT',
                                subType: 'OPP_FACEUP_REVEAL',
                                zoneLabel: '對手生命區（表側置入）',
                                cardId: top.dataset?.cardId || '',
                                cardName: topDef?.name || top.dataset?.cardId || '',
                                imageUrl: top.querySelector('.card-front img')?.src || topDef?.imageUrl || ''
                            });
                        }
                    }
                    break;
                }
                case 'REVEAL_HAND_FOR_TOP_DECK': {
                    const handCards = Array.from(document.querySelectorAll('#my-hand-area .card')).map(c => ({
                        networkId: c.dataset.networkId,
                        cardId: c.dataset.cardId,
                        name: this.getCardDef(c)?.name || c.dataset.cardId,
                        bp: this.getCardDef(c)?.bp || 0,
                        imageUrl: c.querySelector('.card-front img')?.src || this.getCardDef(c)?.imageUrl || ''
                    }));
                    if (conn && isConnected) {
                        conn.send({ type: 'ENGINE_EVENT', subType: 'OPP_HAND_REVEAL_RESPONSE', cards: handCards });
                    }
                    break;
                }
                case 'OPP_HAND_REVEAL_RESPONSE': {
                    const list = data.cards || [];
                    if (list.length === 0) { showSysMsg('對手手牌為 0 張。'); break; }
                    const modal = document.getElementById('ua-prompt-modal');
                    const titleEl = document.getElementById('ua-prompt-title');
                    const descEl = document.getElementById('ua-prompt-desc');
                    const cardsBox = document.getElementById('ua-prompt-cards');
                    const actionsBox = document.getElementById('ua-prompt-actions');
                    if (!modal || !cardsBox || !actionsBox) break;
                    titleEl.innerText = '朝倉 シン：檢視對手手牌';
                    descEl.innerText = '請點選最多 1 張對手手牌，以表側置於對手牌組頂端：';
                    cardsBox.innerHTML = '';
                    actionsBox.innerHTML = '';
                    let pickedId = null;
                    list.forEach(item => {
                        const w = document.createElement('div');
                        w.style.cssText = 'width:110px; border-radius:8px; overflow:hidden; border:3px solid rgba(255,255,255,0.25); cursor:pointer; background:#14162a; display:flex; flex-direction:column;';
                        const img = document.createElement('img');
                        img.src = item.imageUrl || '';
                        img.style.cssText = 'width:110px; height:154px; object-fit:cover; display:block;';
                        img.onerror = function () { if (typeof window.handleImgError === 'function') window.handleImgError(this, item.cardId || ''); };
                        const lbl = document.createElement('div');
                        lbl.style.cssText = 'font-size:11px; color:#eee; padding:3px 4px; text-align:center; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;';
                        lbl.textContent = item.name || item.cardId || '';
                        w.appendChild(img);
                        w.appendChild(lbl);
                        w.onclick = () => {
                            pickedId = item.networkId;
                            Array.from(cardsBox.children).forEach(ch => ch.style.borderColor = 'rgba(255,255,255,0.25)');
                            w.style.borderColor = '#00ffcc';
                        };
                        cardsBox.appendChild(w);
                    });
                    const okBtn = document.createElement('button');
                    okBtn.className = 'start-btn';
                    okBtn.innerText = '確認置於對手牌頂（表側）';
                    okBtn.onclick = () => {
                        modal.style.display = 'none';
                        if (pickedId && conn && isConnected) {
                            conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_HAND_CARD_TO_DECK_TOP', networkId: pickedId });
                        }
                    };
                    const skipBtn = document.createElement('button');
                    skipBtn.className = 'ctrl-btn';
                    skipBtn.innerText = '不選擇';
                    skipBtn.onclick = () => { modal.style.display = 'none'; };
                    actionsBox.appendChild(okBtn);
                    actionsBox.appendChild(skipBtn);
                    modal.style.display = 'block';
                    break;
                }
                case 'FORCE_HAND_CARD_TO_DECK_TOP': {
                    const target = Array.from(document.querySelectorAll('#my-hand-area .card')).find(c => c.dataset.networkId === data.networkId);
                    const deckArea = document.getElementById('my-deck-area');
                    if (target && deckArea) {
                        const tDef = this.getCardDef(target);
                        deckArea.appendChild(target);
                        target.classList.remove('is-flipped', 'rest', 'in-life');
                        target.style.position = 'absolute';
                        recalcStacking(deckArea);
                        recalcStacking(document.getElementById('my-hand-area'));
                        updateSlotCounts();
                        this.updatePublicInfoHUD();
                        broadcastMyState();
                        showSysMsg(`對手效果：我方【${tDef?.name || '卡片'}】已以表側置於牌組頂端！`);
                        if (conn && isConnected) {
                            conn.send({
                                type: 'ENGINE_EVENT',
                                subType: 'OPP_FACEUP_REVEAL',
                                zoneLabel: '對手牌組頂端（表側）',
                                cardId: target.dataset?.cardId || '',
                                cardName: tDef?.name || target.dataset?.cardId || '',
                                imageUrl: target.querySelector('.card-front img')?.src || tDef?.imageUrl || ''
                            });
                        }
                    }
                    break;
                }
                case 'OPP_SNIPE_ATTACK': {
                    const def = data.attackerCardId ? this.getCardDef({ dataset: { cardId: data.attackerCardId } }) : null;
                    const dispName = def && window.UAUtils ? window.UAUtils.getDisplayName(def) : (data.attackerName || '對手角色');
                    const sub = `狙擊目標：${data.targetName || '前線角色'}${data.impact > 0 ? ` · 衝擊(${data.impact})` : ''}`;
                    if (typeof window.playCardEffectAnim === 'function') {
                        window.playCardEffectAnim({
                            cardName: `${dispName}（BP ${data.attackerBp || 0}）`,
                            imageUrl: data.attackerImageUrl || def?.imageUrl || '',
                            badgeText: '對手發動狙擊',
                            subText: sub,
                            accentColor: '#9b59b6',
                            isOpponent: true
                        });
                    }
                    showSysMsg(`[狙擊] 對手【${dispName}】狙擊了你的【${data.targetName || '角色'}】！`);
                    break;
                }
                case 'OPP_FACEUP_REVEAL': {
                    const def = data.cardId ? this.getCardDef({ dataset: { cardId: data.cardId } }) : null;
                    const dispName = def && window.UAUtils ? window.UAUtils.getDisplayName(def) : (data.cardName || data.cardId || '卡片');
                    const imgUrl = data.imageUrl || def?.imageUrl || '';
                    if (typeof window.playCardEffectAnim === 'function') {
                        window.playCardEffectAnim({
                            cardName: dispName,
                            imageUrl: imgUrl,
                            badgeText: data.zoneLabel || '對手表側公開',
                            subText: '滑鼠移至對手牌頂或生命區可隨時放大檢視',
                            accentColor: '#f1c40f',
                            isOpponent: true
                        });
                    }
                    this.updatePublicInfoHUD();
                    showSysMsg(`[${data.zoneLabel || '表側公開'}] ${dispName}`);
                    break;
                }
                case 'OPP_TRIGGER_REVEAL': {
                    if (data.activated === true) {
                        this.triggerActivatedThisTurn = true;
                        this.oppTriggeredThisTurn = true;
                    }
                    const trigStr = String(data.triggerText || '');
                    if (data.activated === true && typeof window.playCardEffectAnim === 'function') {
                        const isSp = trigStr.includes('[スペシャル]');
                        const isCol = trigStr.includes('[カラー]');
                        const isRaid = trigStr.includes('[レイド]');
                        const isFin = trigStr.includes('[ファイナル]');
                        const badge = isSp ? 'SPECIAL 觸發' : (isCol ? 'COLOR 觸發' : (isRaid ? 'RAID 觸發' : (isFin ? 'FINAL 觸發' : '生命觸發')));
                        const accent = isSp ? '#ff4d6d' : (isCol ? '#b388ff' : (isRaid ? '#ffd166' : '#ff8c42'));
                        window.playCardEffectAnim({
                            cardName: data.cardName || '對手觸發',
                            imageUrl: data.imageUrl || '',
                            badgeText: badge,
                            subText: '對手發動生命觸發',
                            accentColor: accent,
                            isOpponent: true
                        });
                    }
                    const statusTxt = data.activated === true ? '對手已發動觸發效果' : (data.activated === false ? '未發動 / 無觸發' : '對手正在處理觸發效果中...');
                    let overlay = document.getElementById('opp-trigger-img-overlay');
                    if (!overlay) {
                        overlay = document.createElement('div');
                        overlay.id = 'opp-trigger-img-overlay';
                        overlay.style.cssText = 'position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); background:rgba(15,18,32,0.96); border:3px solid #f1c40f; border-radius:16px; padding:18px 24px; z-index:100550; text-align:center; box-shadow:0 0 40px rgba(241,196,15,0.6); color:#fff; min-width:260px;';
                        document.getElementById('app-canvas').appendChild(overlay);
                    }
                    const safeUrl = (typeof data.imageUrl === 'string' && /^(https:\/\/|data:image\/)/i.test(data.imageUrl.trim())) ? data.imageUrl.trim() : '';
                    overlay.innerHTML = `
                        <div style="font-size:16px; font-weight:900; color:#f1c40f; margin-bottom:10px;">對手生命觸發確認</div>
                        ${safeUrl ? `<img src="${safeUrl}" style="width:170px; height:238px; object-fit:cover; border-radius:8px; border:2px solid #fff; margin-bottom:10px;">` : ''}
                        <div style="font-size:15px; font-weight:bold; margin-bottom:6px;">${data.cardName || ''}</div>
                        <div style="font-size:14px; color:#00ffcc; font-weight:bold;">${statusTxt}</div>
                    `;
                    overlay.style.display = 'block';
                    clearTimeout(window._oppTrigOverlayTimer);
                    if (data.activated !== null) {
                        window._oppTrigOverlayTimer = setTimeout(() => { overlay.style.display = 'none'; }, 1800);
                    }
                    break;
                }
                case 'TRIGGER_RESOLUTION_DONE': {
                    this.waitingForOppTrigger = false;
                    if (this.oppTriggerTimeoutId) { clearTimeout(this.oppTriggerTimeoutId); this.oppTriggerTimeoutId = null; }
                    const overlay = document.getElementById('opp-trigger-img-overlay');
                    if (overlay) setTimeout(() => { overlay.style.display = 'none'; }, 900);
                    this.updateEnergyHUD();
                    showSysMsg('對手生命觸發已處理完畢，可繼續操作！');
                    break;
                }
                case 'TAKE_LIFE_DAMAGE':
                    if (this.isResolvingRetire || this.isModalCurrentlyOpen()) {
                        this._queuedOppEvents = this._queuedOppEvents || [];
                        this._queuedOppEvents.push(data);
                        break;
                    }
                    this.processMyLifeDamage(data.count, data.blockedTriggers || []);
                    break;
                case 'OPP_ATTACK_PHASE_END': {
                    this.handleOppAttackPhaseEnd();
                    break;
                }
                case 'OPP_ACTIVATED_MAIN': {
                    // B7: 對手發動 [起動メイン] 時，觸發我方場上監聽卡（如 BCV-1-008）
                    this.dispatchFieldTiming('ON_OPP_ACTIVATED_MAIN', 'onOppActivatedMain', () => {
                        this.updateEnergyHUD();
                        broadcastMyState();
                    });
                    break;
                }
                case 'FORCE_MOVE_TO_ENERGY_SLOT': {
                    if (!this.isValidMySlotId(data.slotId)) return;
                    const srcSlot = document.getElementById(data.slotId);
                    const topCard = this.getTopCardInSlot(srcSlot);
                    if (!topCard) break;
                    const prot = this.getCardProtections(topCard);
                    if (prot.immuneLeave || prot.immuneOppMove) {
                        showSysMsg(`【${this.getCardDef(topCard)?.name || '角色'}】不受對手離場／移動效果影響！`);
                        break;
                    }
                    const enSlots = Array.from(document.querySelectorAll('#my-energy-line .slot'));
                    const emptyEn = enSlots.find(s => s.querySelectorAll('.card').length === 0);
                    const finishMove = (dstSlot) => {
                        if (!dstSlot) return;
                        this.moveSlotCard(srcSlot, dstSlot, { isMovePhase: false });
                        if (data.lockCannotMove) {
                            const rt = this.getRuntime(topCard);
                            if (rt) {
                                rt.persistentKeywords = rt.persistentKeywords || {};
                                rt.persistentKeywords.CANNOT_MOVE = true;
                            }
                        }
                        this.updateEnergyHUD();
                        broadcastMyState();
                    };
                    if (emptyEn) {
                        finishMove(emptyEn);
                    } else if (data.removeOnFullEnergy) {
                        const enTops = this.getSlotTopCards('#my-energy-line .slot');
                        const remArea = document.getElementById('my-remove-area');
                        const outArea = document.getElementById('my-outside-area');
                        if (enTops.length > 0 && remArea) {
                            this.promptModal({
                                title: '能源線已滿：移至移除區',
                                desc: '能源線沒有空位，請選擇 1 張我方能源線的卡片置於【移除區】，再將前線角色移入：',
                                cards: enTops,
                                selectCount: 1,
                                upTo: false,
                                onConfirm: (sel) => {
                                    const picked = sel[0] || enTops[0];
                                    const freeSlot = picked.parentElement;
                                    Array.from(freeSlot.querySelectorAll('.card')).forEach(c => {
                                        this.moveCardToZone(c, c === picked ? remArea : outArea);
                                    });
                                    finishMove(freeSlot);
                                }
                            });
                        }
                    }
                    break;
                }
                case 'FORCE_APPLY_MODIFIER': {
                    if (!this.isValidMySlotId(data.slotId)) return;
                    const slot = document.getElementById(data.slotId);
                    const top = this.getTopCardInSlot(slot);
                    if (top && data.kind) {
                        if ((data.kind === 'CANNOT_ATTACK' || data.kind === 'CANNOT_BLOCK') && this.getCardProtections(top).immuneCannotAttackBlock) {
                            showSysMsg(`【${this.getCardDef(top)?.name || '角色'}】免疫無法攻擊／防禦限制！`);
                            break;
                        }
                        const rt = this.getRuntime(top);
                        const bag = data.expiresAt === 'NEXT_OWNER_TURN_START' ? (rt.persistentKeywords = rt.persistentKeywords || {}) : (rt.tempKeywords = rt.tempKeywords || {});
                        bag[data.kind] = data.value ?? true;
                        if (data.kind === 'SILENCE') rt.silenced = true;
                        if (data.kind === 'RETIRE_AT_END') rt.retireAtEndOfMain = true;
                        showSysMsg(`對手效果：【${this.getCardDef(top)?.name || '角色'}】受到 ${data.kind} 效果影響！`);
                        this.updateEnergyHUD();
                        broadcastMyState();
                    }
                    break;
                }
                case 'FORCE_DERAID_SLOT': {
                    if (!this.isValidMySlotId(data.slotId)) return;
                    const slot = document.getElementById(data.slotId);
                    const cards = slot ? Array.from(slot.querySelectorAll('.card')) : [];
                    const outside = document.getElementById('my-outside-area');
                    if (cards.length > 1 && outside) {
                        const top = this.getTopCardInSlot(slot) || cards[cards.length - 1];
                        const wasRest = top.classList.contains('rest');
                        this.moveCardToZone(top, outside);
                        const newTop = this.getTopCardInSlot(slot);
                        if (newTop) {
                            const nRt = this.getRuntime(newTop);
                            if (nRt) nRt.isRaided = false;
                            if (wasRest) newTop.classList.add('rest');
                        }
                        if (typeof recalcStacking === 'function') recalcStacking(slot);
                        this.updateEnergyHUD();
                        broadcastMyState();
                    }
                    break;
                }
                case 'FORCE_TOP_SLOT': {
                    if (!this.isValidMySlotId(data.slotId)) return;
                    const slot = document.getElementById(data.slotId);
                    const topCheck = this.getTopCardInSlot(slot);
                    const rtCheck = topCheck ? this.getRuntime(topCheck) : null;
                    if (topCheck && (rtCheck?.persistentKeywords?.REPLACE_LEAVE_WITH_BOUNCE || rtCheck?.tempKeywords?.REPLACE_LEAVE_WITH_BOUNCE)) {
                        showSysMsg(`【${this.getCardDef(topCheck)?.name || '角色'}】發動離場替代效果：改為返回手牌！`);
                        this.bounceSlotTopCardToHand(slot);
                        break;
                    }
                    const cards = slot ? Array.from(slot.querySelectorAll('.card')) : [];
                    const deck = document.getElementById('my-deck-area');
                    const outside = document.getElementById('my-outside-area');
                    if (cards.length > 0 && deck) {
                        const top = this.getTopCardInSlot(slot) || cards[cards.length - 1];
                        const under = cards.filter(c => c !== top);
                        updateBpDisplay(slot, 0);
                        under.forEach(uc => this.moveCardToZone(uc, outside));
                        deck.appendChild(top);
                        top.classList.add('is-flipped');
                        top.classList.remove('rest', 'in-life');
                        top.style.position = 'absolute';
                        recalcStacking(deck);
                        recalcStacking(slot);
                        updateSlotCounts();
                        this.updateEnergyHUD();
                        broadcastMyState();
                    }
                    break;
                }
                case 'REQUEST_CHOOSE_TOP_OR_BOTTOM': {
                    if (!this.isValidMySlotId(data.slotId)) return;
                    const slot = document.getElementById(data.slotId);
                    const topCard = this.getTopCardInSlot(slot);
                    if (!topCard) break;
                    const cDef = this.getCardDef(topCard);
                    this.promptModal({
                        title: `選擇放回牌組位置：${cDef?.name || '角色'}`,
                        desc: '對手效果要求你選擇將此角色置於自己牌組頂端或牌組底端：',
                        cards: [topCard],
                        customButtons: [
                            { label: '置於自己牌組頂端', color: '#4f739e', onClick: () => this.handleNetworkEvent({ subType: 'FORCE_TOP_SLOT', slotId: data.slotId }) },
                            { label: '置於自己牌組底端', color: '#8d7cc4', onClick: () => this.handleNetworkEvent({ subType: 'FORCE_BOTTOM_SLOT', slotId: data.slotId }) }
                        ]
                    });
                    break;
                }
                case 'REQUEST_OPP_HAND_REVEAL': {
                    const handCards = Array.from(document.querySelectorAll('#my-hand-area .card')).map(c => ({
                        networkId: c.dataset.networkId,
                        cardId: c.dataset.cardId,
                        name: this.getCardDef(c)?.name || c.dataset.cardId,
                        imageUrl: c.querySelector('.card-front img')?.src || this.getCardDef(c)?.imageUrl || ''
                    }));
                    if (conn && isConnected) {
                        conn.send({ type: 'ENGINE_EVENT', subType: 'OPP_HAND_VIEW_ONLY_RESPONSE', cards: handCards });
                    }
                    break;
                }
                case 'OPP_HAND_VIEW_ONLY_RESPONSE': {
                    const list = data.cards || [];
                    const doneCb = this._pendingOppHandRevealCb;
                    this._pendingOppHandRevealCb = null;
                    if (list.length === 0) {
                        showSysMsg('對手手牌為 0 張。');
                        if (doneCb) doneCb();
                        break;
                    }
                    const modal = document.getElementById('ua-prompt-modal');
                    const titleEl = document.getElementById('ua-prompt-title');
                    const descEl = document.getElementById('ua-prompt-desc');
                    const cardsBox = document.getElementById('ua-prompt-cards');
                    const actionsBox = document.getElementById('ua-prompt-actions');
                    if (!modal || !cardsBox || !actionsBox) { if (doneCb) doneCb(); break; }
                    titleEl.innerText = '對手公開手牌';
                    descEl.innerText = `對手目前手牌共 ${list.length} 張：`;
                    cardsBox.innerHTML = '';
                    actionsBox.innerHTML = '';
                    list.forEach(item => {
                        const w = document.createElement('div');
                        w.style.cssText = 'width:110px; border-radius:8px; overflow:hidden; border:2px solid rgba(255,255,255,0.3); background:#14162a; display:flex; flex-direction:column;';
                        const img = document.createElement('img');
                        img.src = item.imageUrl || '';
                        img.style.cssText = 'width:110px; height:154px; object-fit:cover; display:block;';
                        img.onerror = function () { if (typeof window.handleImgError === 'function') window.handleImgError(this, item.cardId || ''); };
                        const lbl = document.createElement('div');
                        lbl.style.cssText = 'font-size:11px; color:#eee; padding:3px 4px; text-align:center; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;';
                        lbl.textContent = item.name || item.cardId || '';
                        w.appendChild(img);
                        w.appendChild(lbl);
                        cardsBox.appendChild(w);
                    });
                    const okBtn = document.createElement('button');
                    okBtn.className = 'start-btn';
                    okBtn.innerText = '確認完畢';
                    okBtn.onclick = () => { modal.style.display = 'none'; if (doneCb) doneCb(); };
                    actionsBox.appendChild(okBtn);
                    modal.style.display = 'block';
                    break;
                }
                case 'GRANT_OPP_MOVE_RULE': {
                    this.myPendingMoveRule = data.rule || null;
                    showSysMsg('對手效果：我方下一個回合的移動階段規則已受限制！');
                    break;
                }
                case 'DECLARE_SPECIAL_WIN': {
                    this.specialWinner = 'OPP';
                    this.winReason = data.reason || '對手達成特殊勝利條件';
                    showCenterAlert('', '對手特殊勝利', this.winReason, '#c1596f');
                    sendSystemChat(`[特殊勝利] 對手達成特殊勝利條件（${this.winReason}）！`);
                    break;
                }
                // C5: 對手效果要求我方抽牌（SYN-1-087/088/045）
                case 'FORCE_OPP_DRAW': {
                    const cnt = Math.max(1, parseInt(data.count, 10) || 1);
                    this.drawCards(cnt);
                    showSysMsg(`對手效果：我方抽 ${cnt} 張牌！`);
                    this.updateEnergyHUD();
                    broadcastMyState();
                    break;
                }
                // C5: 對手要求我方選留 1 張手牌並公開其餘（SYN-1-045 ボーンドウル）
                case 'REQUEST_OPP_HAND_REVEAL_EXCEPT_ONE': {
                    const handCards = Array.from(document.querySelectorAll('#my-hand-area .card'));
                    const sendRevealed = (keepCard) => {
                        const revealed = handCards.filter(c => c !== keepCard).map(c => ({
                            networkId: c.dataset.networkId,
                            cardId: c.dataset.cardId,
                            name: this.getCardDef(c)?.name || c.dataset.cardId,
                            imageUrl: c.querySelector('.card-front img')?.src || this.getCardDef(c)?.imageUrl || ''
                        }));
                        if (conn && isConnected) {
                            conn.send({ type: 'ENGINE_EVENT', subType: 'OPP_HAND_EXCEPT_ONE_RESPONSE', cards: revealed });
                        }
                    };
                    if (handCards.length <= 1) { sendRevealed(handCards[0] || null); break; }
                    this.promptModal({
                        title: 'ボーンドウル：保留 1 張手牌',
                        desc: '請選擇 1 張要保留不公開的手牌，其餘手牌將公開給對手：',
                        cards: handCards, selectCount: 1, upTo: false,
                        onConfirm: (sel) => sendRevealed(sel[0] || handCards[0])
                    });
                    break;
                }
                case 'OPP_HAND_EXCEPT_ONE_RESPONSE': {
                    const list = data.cards || [];
                    if (list.length === 0) { showSysMsg('對手沒有可公開的手牌。'); break; }
                    const modal = document.getElementById('ua-prompt-modal');
                    const titleEl = document.getElementById('ua-prompt-title');
                    const descEl = document.getElementById('ua-prompt-desc');
                    const cardsBox = document.getElementById('ua-prompt-cards');
                    const actionsBox = document.getElementById('ua-prompt-actions');
                    if (!modal || !cardsBox || !actionsBox) break;
                    titleEl.innerText = 'ボーンドウル：指定對手公開手牌棄置';
                    descEl.innerText = '可指定 1 張對手公開的手牌置於場外（若棄置則對手抽 1 張）：';
                    cardsBox.innerHTML = ''; actionsBox.innerHTML = '';
                    let pickedId = null;
                    list.forEach(item => {
                        const w = document.createElement('div');
                        w.style.cssText = 'width:110px; border-radius:8px; overflow:hidden; border:3px solid rgba(255,255,255,0.25); cursor:pointer; background:#14162a;';
                        w.innerHTML = `<img src="${item.imageUrl || ''}" style="width:110px;height:154px;object-fit:cover;display:block;"><div style="font-size:11px;color:#eee;padding:3px 4px;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${item.name || ''}</div>`;
                        w.onclick = () => { pickedId = item.networkId; Array.from(cardsBox.children).forEach(ch => ch.style.borderColor = 'rgba(255,255,255,0.25)'); w.style.borderColor = '#00ffcc'; };
                        cardsBox.appendChild(w);
                    });
                    const okBtn = document.createElement('button');
                    okBtn.className = 'start-btn'; okBtn.innerText = '棄置選定手牌（對手抽 1）';
                    okBtn.onclick = () => {
                        modal.style.display = 'none';
                        if (pickedId) {
                            this.oppDiscardedHandThisTurn = true;
                            if (conn && isConnected) conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_DISCARD_HAND_BY_NETID', networkId: pickedId, drawAfter: 1 });
                        }
                    };
                    const skipBtn = document.createElement('button');
                    skipBtn.className = 'ctrl-btn'; skipBtn.innerText = '不棄置';
                    skipBtn.onclick = () => { modal.style.display = 'none'; };
                    actionsBox.appendChild(okBtn); actionsBox.appendChild(skipBtn);
                    modal.style.display = 'block';
                    break;
                }
                case 'FORCE_DISCARD_HAND_BY_NETID': {
                    const target = Array.from(document.querySelectorAll('#my-hand-area .card')).find(c => c.dataset.networkId === data.networkId);
                    const out = document.getElementById('my-outside-area');
                    if (target && out) {
                        this.moveCardToZone(target, out);
                        if (data.drawAfter > 0) this.drawCards(data.drawAfter);
                        this.updateEnergyHUD(); broadcastMyState();
                    }
                    break;
                }
                // C5: 清除對手指定卡槽下所有墊底卡（EVA-1-035 Mark.06）
                case 'FORCE_DISCARD_UNDER_CARDS': {
                    if (!this.isValidMySlotId(data.slotId)) return;
                    const slot = document.getElementById(data.slotId);
                    const out = document.getElementById('my-outside-area');
                    if (!slot || !out) break;
                    const cards = Array.from(slot.querySelectorAll('.card'));
                    const top = this.getTopCardInSlot(slot) || cards[cards.length - 1];
                    cards.filter(c => c !== top).forEach(uc => this.moveCardToZone(uc, out));
                    if (top && this.getRuntime(top)) this.getRuntime(top).isRaided = false;
                    if (typeof recalcStacking === 'function') recalcStacking(slot);
                    this.updateEnergyHUD(); broadcastMyState();
                    break;
                }
                // C5: 對手二選一退場 BP>=minBp 否則我方抽 N（AND-1-062 ジュイス）
                case 'REQUEST_OPP_RETIRE_OR_DRAW': {
                    const minBp = data.minBp || 3000;
                    const drawCnt = data.drawCount || 2;
                    const cands = this.getSlotTopCards('#my-front-line .slot').filter(c => this.getEffectiveCardBp(c) >= minBp);
                    const decline = () => {
                        if (conn && isConnected) conn.send({ type: 'ENGINE_EVENT', subType: 'OPP_DECLINED_RETIRE_DRAW', drawCount: drawCnt });
                    };
                    if (cands.length === 0) { decline(); break; }
                    this.promptModal({
                        title: `ジュイス：選擇退場 BP${minBp}+ 角色或讓對手抽 ${drawCnt} 張`,
                        desc: `你可以選擇 1 張我方前線 BP ${minBp} 以上的角色退場；若不退場，對手將抽最多 ${drawCnt} 張牌：`,
                        cards: cands, selectCount: 1, upTo: true,
                        customButtons: [{ label: `不退場（讓對手抽 ${drawCnt} 張）`, color: '#7f8c8d', onClick: decline }],
                        onConfirm: (sel) => {
                            if (sel.length > 0) this.retireCardFromSlot(sel[0].parentElement);
                            else decline();
                        }
                    });
                    break;
                }
                case 'OPP_DECLINED_RETIRE_DRAW': {
                    const maxD = data.drawCount || 2;
                    this.promptModal({
                        title: 'ジュイス：對手未退場角色',
                        desc: `請選擇要抽取的張數（最多 ${maxD} 張）：`,
                        cards: [],
                        customButtons: [maxD, 1, 0].filter((v, i, a) => a.indexOf(v) === i && v <= maxD).map(n => ({
                            label: n === 0 ? '不抽牌' : `抽 ${n} 張`,
                            color: n === 0 ? '#7f8c8d' : '#4f9678',
                            onClick: () => { if (n > 0) this.drawCards(n); }
                        }))
                    });
                    break;
                }
                // C5: 對手兩卡槽互換位置（SAO-1-033 無制限地形操作）
                case 'FORCE_SWAP_SLOTS': {
                    if (!this.isValidMySlotId(data.slotA) || !this.isValidMySlotId(data.slotB)) return;
                    const sA = document.getElementById(data.slotA);
                    const sB = document.getElementById(data.slotB);
                    if (sA && sB) this.swapSlotCards(sA, sB, { isMovePhase: false });
                    break;
                }
                // D4: 對手場外 N 張置於牌底（IYS-1-033 最猛勝、SHY-1-058）
                case 'FORCE_OPP_OUTSIDE_TO_DECK_BOTTOM': {
                    const cnt = Math.max(1, parseInt(data.count, 10) || 1);
                    const outPool = Array.from(document.querySelectorAll('#my-outside-area .card')).filter(c => {
                        if (!data.typeFilter) return true;
                        const d = this.getCardDef(c);
                        if (data.typeFilter === 'EVENT') return this.isCardTreatedAsEvent(d);
                        return d?.type === data.typeFilter;
                    });
                    if (outPool.length === 0) break;
                    const pickN = Math.min(cnt, outPool.length);
                    this.promptModal({
                        title: `對手效果：場外 ${pickN} 張置於牌底`,
                        desc: `請選擇 ${pickN} 張我方場外${data.typeFilter === 'EVENT' ? '事件卡' : '卡片'}置於牌組底端：`,
                        cards: outPool, selectCount: pickN, upTo: false,
                        onConfirm: (sel) => { this.promptOrderCardsToDeck(sel, 'BOTTOM'); }
                    });
                    break;
                }
                // D4: 對手看牌頂 1 張，若無 Trigger 可公開加手牌（SHY-1-029 ペペシャ）
                case 'REQUEST_OPP_REVEAL_TOP_NO_TRIG_TO_HAND': {
                    const deck = Array.from(document.querySelectorAll('#my-deck-area .card'));
                    if (deck.length === 0) break;
                    const top = deck[deck.length - 1];
                    const tDef = this.getCardDef(top);
                    const hasTrig = !!(tDef?.compiledRules?.trigger || (tDef?.triggerText && tDef.triggerText !== '-'));
                    if (hasTrig) {
                        showSysMsg(`對手效果：檢視牌頂【${tDef?.name || ''}】（具 Trigger，放回牌頂）。`);
                        break;
                    }
                    this.promptModal({
                        title: `ペペシャ：牌頂無 Trigger 卡【${tDef?.name || ''}】`,
                        desc: '此卡不具 Trigger，是否公開並加入手牌？',
                        cards: [top],
                        customButtons: [
                            { label: '公開並加入手牌', color: '#4f9678', onClick: () => { this.recordDeckReveal(top); this.moveCardToZone(top, document.getElementById('my-hand-area')); } },
                            { label: '放回牌頂', color: '#7f8c8d', onClick: () => {} }
                        ]
                    });
                    break;
                }
            }
        }

        // D4: 對手場外放牌底與牌頂公開輔助方法
        requestOppOutsideToDeckBottom({ count = 1, typeFilter = null } = {}) {
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_OPP_OUTSIDE_TO_DECK_BOTTOM', count, typeFilter });
                showSysMsg(`已通知對手將場外 ${count} 張${typeFilter === 'EVENT' ? '事件卡' : '卡片'}置於牌底。`);
            } else {
                showSysMsg(`[測試] 對手場外 ${count} 張置於牌底`);
            }
        }

        requestOppRevealTopNoTrigToHand() {
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'REQUEST_OPP_REVEAL_TOP_NO_TRIG_TO_HAND' });
            } else {
                showSysMsg('[測試] 已通知對手檢視牌頂 1 張（無 Trigger 可加入手牌）');
            }
        }

        // C5: 對手互動請求輔助方法（SYN / EVA / SAO / AND）
        requestOppDraw(count = 1) {
            const cnt = Math.max(1, parseInt(count, 10) || 1);
            if (this.replaceOppDrawWithSelf) {
                this.drawCards(cnt);
                showSysMsg(`クラウディア替代效果：改由我方抽 ${cnt} 張牌！`);
                return;
            }
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_OPP_DRAW', count: cnt });
                showSysMsg(`已通知對手抽 ${cnt} 張牌。`);
            } else {
                showSysMsg(`[測試] 對手抽 ${cnt} 張牌`);
            }
        }

        requestOppRevealHandExceptOne() {
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'REQUEST_OPP_HAND_REVEAL_EXCEPT_ONE' });
                showSysMsg('已請求對手保留 1 張手牌並公開其餘手牌...');
            } else {
                showSysMsg('[測試] 已發送ボーンドウル公開對手手牌請求');
            }
        }

        requestOppDiscardUnderCards(oppCardEl) {
            const slot = oppCardEl?.parentElement;
            if (!slot || !slot.id.startsWith('opp-')) return;
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'FORCE_DISCARD_UNDER_CARDS', slotId: slot.id.replace('opp-', 'my-') });
            } else if (this.isSoloTestMode) {
                const out = document.getElementById('opp-outside-area');
                const cards = Array.from(slot.querySelectorAll('.card'));
                const top = this.getTopCardInSlot(slot) || cards[cards.length - 1];
                if (out) cards.filter(c => c !== top).forEach(uc => this.moveCardToZone(uc, out));
            }
        }

        requestOppChoiceRetireOrDraw(opts = {}) {
            const minBp = opts.minBp || 3000;
            const drawCount = opts.drawCount || 2;
            if (conn && isConnected) {
                conn.send({ type: 'ENGINE_EVENT', subType: 'REQUEST_OPP_RETIRE_OR_DRAW', minBp, drawCount });
                showSysMsg(`已通知對手決定是否退場 BP ${minBp}+ 角色（否則我方抽 ${drawCount} 張）...`);
            } else if (this.isSoloTestMode) {
                this.drawCards(drawCount);
                showSysMsg(`[測試] 假敵人未退場，我方抽 ${drawCount} 張牌！`);
            }
        }

        requestSwapOppSlots(oppSlotA, oppSlotB) {
            if (!oppSlotA || !oppSlotB) return;
            if (conn && isConnected) {
                conn.send({
                    type: 'ENGINE_EVENT',
                    subType: 'FORCE_SWAP_SLOTS',
                    slotA: oppSlotA.id.replace('opp-', 'my-'),
                    slotB: oppSlotB.id.replace('opp-', 'my-')
                });
            } else if (this.isSoloTestMode) {
                this.swapSlotCards(oppSlotA, oppSlotB, { isMovePhase: false });
            }
        }

        // C1: 觸發場外卡片之 [起動メイン][場外にある場合]（如 EVA-1-075 碇シンジ）
        activateOutsideMain(cardEl) {
            if (!cardEl || cardEl.parentElement?.id !== 'my-outside-area') return false;
            const sc = this.getCardScript(cardEl);
            if (!sc || typeof sc.activateMainFromOutside !== 'function') return false;
            return sc.activateMainFromOutside(this, cardEl) !== false;
        }
    }

    window.uaEngine = new UARuleEngine();

    window.addEventListener('load', () => {
        window.uaEngine.initCatalog();
        window.uaEngine.injectEngineUI();

        const origFinalizeDrop = window.finalizeDrop;
        window.uaEngine._rawFinalizeDrop = origFinalizeDrop;
        window.finalizeDrop = function (cards, dropZone, action, originalParent, endX) {
            window.uaEngine.interceptCardDrop(cards, dropZone, action, originalParent, endX, origFinalizeDrop);
        };

        const origSetPhase = window.setPhase;
        window.setPhase = function (el, phaseName) {
            const eng = window.uaEngine;
            if (eng && eng.strictMode) {
                if (eng.isFirstPlayer !== null && !eng.isMyTurn) {
                    showSysMsg('嚴格競技模式：目前是對手回合，無法切換階段');
                    return;
                }
                const order = ['起始', '移動', '主要', '戰鬥'];
                const curIdx = order.indexOf(eng.currentPhase);
                const nextIdx = order.indexOf(phaseName);
                // 允許「結束回合後回到起始」以外的單向推進，禁止從後階段退回前階段反悔
                if (curIdx > 0 && nextIdx >= 0 && nextIdx < curIdx && !(curIdx === 3 && nextIdx === 0 && !eng.isMyTurn)) {
                    showSysMsg('嚴格競技模式：階段不可逆轉（禁止退回上一階段反悔）');
                    return;
                }
            }
            origSetPhase(el, phaseName);
            window.uaEngine.onPhaseChanged(phaseName);
        };

        const origEndTurn = window.endTurn;
        window.endTurn = function () {
            window.uaEngine.handleEndTurnIntercept(origEndTurn);
        };

        const origSetupLifeArea = window.setupLifeArea;
        if (typeof origSetupLifeArea === 'function') {
            window.setupLifeArea = function () {
                origSetupLifeArea();
                setTimeout(() => {
                    const btnFirst = document.getElementById('btn-claim-first');
                    if (btnFirst && window.uaEngine.isFirstPlayer === null) {
                        btnFirst.style.display = 'block';
                    }
                    window.uaEngine.updateEnergyHUD();
                }, 300);
            };
        }

        const origSetupConnection = window.setupConnection;
        window.setupConnection = function (timeoutId) {
            origSetupConnection(timeoutId);
            if (conn) {
                conn.on('data', (data) => {
                    if (data && data.type === 'ENGINE_EVENT') {
                        window.uaEngine.handleNetworkEvent(data);
                    }
                });
            }
        };
    });
})();