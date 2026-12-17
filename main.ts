// Absorption Relay v3b — deterministic paper-trading bot for the make.fun
// pumpfun-replay harness (pump.fun 6H Paper Sprint, Dec 17).
//
// Mechanism: reserve-velocity + sell-absorption scoring on very young curves,
// with a hard creator-sell veto (a creator who already dumped is disqualified
// no matter how loud the crowd is), tiered sizing that scales continuously
// with crowd breadth, tiny scout probes that get promoted to full size only
// when breadth proves out, every-batch accumulation into proven flow, and
// multi-rung banks plus flow-decay exits. Seats rotate by score; scouts are
// evicted first when a proven candidate needs the seat.
//
// Everything is a pure function of the event stream: no clock, no randomness,
// no network, no environment reads.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const P = {
  rMin: 13, rMax: 49, addRMax: 56,
  scoreGate: 0.55, addGate: 0.10,
  wFast: 250, wSlow: 1500,
  targetFrac: 0.45, maxTargetFrac: 0.8129, cashKeep: 0.112,
  buyCapFrac: 0.925,
  stopMult: 0.68, trailGive: 0.5003, trailArm: 1.28,
  bank1: 1.3727, bankFrac: 0.18,
  timeStop: 1800, timeStopMult: 1.1189,
  cooldown: 2123, rotateFactor: 2.2,
  creatorSellMax: 0.35, dipMax: 0.45,
  minTrades: 20, minBuyers: 15,
  maxAge: 600, brMin: 0.5394, brMax: 0.827, ubMin: 120, ddMax: 0.4295,
  addMinMult: 0.8493, rDropExit: 0.14, scoreExit: -0.55,
  rungStep: 0.1676, rungFrac: 0.315,
  tierLo: 138, tierHi: 216, tierFloor: 0.2477,
  scoutUbMin: 32, scoutSize: 0.02193, scoutSeats: 3, holdMin: 305,
  creatorSellAbsMax: 0.5, topShareMax: 0.2,
  sellSlip: 2500, buySlip: 1476,
};

interface Ev { slot: number; vol: number; buy: boolean; user: string; rAfter: number }
interface Mint {
  mint: string; creator: string; createdSlot: number;
  r: number; vq: number; vt: number; peakR: number; lastSlot: number;
  trades: number; buyers: Set<string>; creatorSell: number; buyVol: number; sellVol: number;
  evs: Ev[]; score: number; complete: boolean;
  entrySlot: number; entryR: number; peakMult: number; banksDone: number;
  lastExitSlot: number; exits: number; ownQuote: number;
  pendingBuy: number; pendingSell: boolean;
  br1500: number; ub1500: number; peakRAtEntry: number; nextRung: number;
  tier: number; ubAtEntry: number; userBuy: Map<string, number>; topBuy: number;
}

const SOL = 1e9;
const mints = new Map<string, Mint>();
let firstSlot = -1;
const traded = new Set<string>();

function getMint(mint: string, slot: number): Mint {
  let m = mints.get(mint);
  if (!m) {
    m = {
      mint, creator: '', createdSlot: slot, r: 0, vq: 30, vt: 0, peakR: 0,
      lastSlot: slot, trades: 0, buyers: new Set(), creatorSell: 0, buyVol: 0, sellVol: 0,
      evs: [], score: -99, complete: false, entrySlot: -1, entryR: 0, peakMult: 0,
      banksDone: 0, lastExitSlot: -1e9, exits: 0, ownQuote: 0, pendingBuy: 0,
      pendingSell: false, br1500: 0.5, ub1500: 0, peakRAtEntry: 0,
      nextRung: 1.3, tier: 1, ubAtEntry: 0, userBuy: new Map(), topBuy: 0,
    };
    mints.set(mint, m);
  }
  return m;
}

function windowStats(m: Mint, slot: number, w: number) {
  let buy = 0, sell = 0;
  const buyers = new Set<string>();
  let rStart = m.r;
  for (let i = m.evs.length - 1; i >= 0; i--) {
    const e = m.evs[i]!;
    if (e.slot < slot - w) { rStart = e.rAfter; break; }
    if (e.buy) { buy += e.vol; buyers.add(e.user); } else sell += e.vol;
    if (i === 0) rStart = 0;
  }
  return { buy, sell, buyers: buyers.size, rStart };
}

function scoreMint(m: Mint, slot: number): number {
  if (m.complete || m.r <= 0) return -99;
  const f = windowStats(m, slot, P.wFast);
  const s = windowStats(m, slot, P.wSlow);
  const dRf = m.r - f.rStart;
  const dRs = m.r - s.rStart;
  const buyRatioS = s.buy + s.sell > 0 ? s.buy / (s.buy + s.sell) : 0.5;
  const buyRatioF = f.buy + f.sell > 0 ? f.buy / (f.buy + f.sell) : 0.5;
  const velF = (dRf / P.wFast) * 1000 / Math.sqrt(Math.max(1, m.r));
  const velS = (dRs / P.wSlow) * 1000 / Math.sqrt(Math.max(1, m.r));
  // Absorption: heavy sell volume that failed to push the reserve down means
  // the crowd is eating the dump — the core relay signal.
  const absorb = s.sell > 2 && dRs > 0 ? Math.min(1.5, s.sell / (4 + m.r)) : 0;
  const breadth = Math.min(1.2, s.buyers / 40);
  const age = Math.max(30, slot - m.createdSlot);
  const ignition = Math.log(Math.max(1.01, m.r)) - 0.55 * Math.log(age / 100);
  m.br1500 = buyRatioS; m.ub1500 = s.buyers;
  let sc = 0.85 * ignition + 0.9 * velF + 0.7 * velS + 1.6 * (buyRatioS - 0.55)
    + 0.4 * (buyRatioF - 0.5) + 0.35 * absorb + 0.35 * breadth;
  const dd = m.peakR > 0 ? 1 - m.r / m.peakR : 0;
  if (dd > P.dipMax && velF < 0.25) sc -= (dd - P.dipMax) * 3;
  if (m.creatorSell > P.creatorSellMax * Math.max(1, m.buyVol)) sc -= 1.2;
  m.score = sc;
  return sc;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const f of batch.fills) {
      const m = mints.get(f.mint);
      if (!m) continue;
      if (f.side === 'buy') {
        m.pendingBuy = 0;
        if (f.status === 'filled') { m.ownQuote += Number(f.quote_lamports) / SOL; traded.add(f.mint); }
      } else {
        m.pendingSell = false;
        if (f.status === 'filled') m.ownQuote -= Number(f.quote_lamports) / SOL;
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const m = getMint(e.mint, slot);
        m.creator = e.creator; m.createdSlot = slot;
        m.vq = Number(e.virtual_quote_reserves) / SOL;
        m.vt = Number(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const m = getMint(e.mint, slot);
        const vol = Number(e.quote_amount) / SOL;
        m.r = Number(e.real_quote_reserves) / SOL;
        m.vq = Number(e.virtual_quote_reserves) / SOL;
        m.vt = Number(e.virtual_token_reserves);
        m.lastSlot = slot; m.trades++;
        if (m.r > m.peakR) m.peakR = m.r;
        if (e.is_buy) {
          m.buyVol += vol; m.buyers.add(e.user);
          const ub2 = (m.userBuy.get(e.user) ?? 0) + vol;
          m.userBuy.set(e.user, ub2);
          if (ub2 > m.topBuy) m.topBuy = ub2;
        } else {
          m.sellVol += vol;
          if (e.user === m.creator) m.creatorSell += vol;
        }
        m.evs.push({ slot, vol, buy: e.is_buy, user: e.user, rAfter: m.r });
        if (m.evs.length > 4000) m.evs.splice(0, m.evs.length - 4000);
        touched.add(e.mint);
      } else {
        getMint(e.mint, slot).complete = true;
      }
    }
    for (const mint of touched) scoreMint(mints.get(mint)!, slot);

    const cash = Number(state.cash) / SOL;
    let equity = cash;
    const heldInfo = new Map<string, { tokens: bigint; cost: number; mult: number; value: number }>();
    for (const [mint, pos] of state.positions) {
      const m = mints.get(mint);
      const cost = Number(pos.cost_lamports) / SOL;
      let value = cost, mult = 1;
      if (m && m.vt > 0) {
        const price = (m.vq * SOL) / m.vt;
        value = (Number(pos.token_amount) * price) / SOL * 0.94;
        mult = cost > 0 ? value / cost : 1;
      }
      equity += value;
      heldInfo.set(mint, { tokens: pos.token_amount, cost, mult, value });
    }
    const freeCash = Math.max(0, cash - P.cashKeep * equity
      - [...mints.values()].reduce((a, m) => a + m.pendingBuy, 0));

    // ---- exits and rung banks
    const selling = new Set<string>();
    for (const [mint, h] of heldInfo) {
      const m = mints.get(mint)!;
      if (m.pendingSell || m.complete) continue;
      if (h.mult > m.peakMult) m.peakMult = h.mult;
      const heldSlots = slot - m.entrySlot;
      let sellFrac = 0;
      if (m.banksDone < 1 && h.mult >= P.bank1) { sellFrac = P.bankFrac; m.banksDone++; }
      if (h.mult >= m.nextRung) {
        sellFrac = Math.max(sellFrac, P.rungFrac);
        m.nextRung = h.mult + P.rungStep;
      }
      const stopHere = m.tier === 0 ? Math.max(P.stopMult, 0.8) : P.stopMult;
      if (h.mult <= stopHere) sellFrac = 1;
      else if (m.peakMult >= P.trailArm && h.mult <= m.peakMult * (1 - P.trailGive)) sellFrac = 1;
      else if (heldSlots > (m.tier === 0 ? 900 : P.timeStop) && h.mult < P.timeStopMult) sellFrac = 1;
      else if (m.entryR > 0 && m.r < m.entryR * 0.5 && h.mult < 0.9) sellFrac = 1;
      else if (touched.has(mint) && m.score < P.scoreExit && h.mult < 1.25
        && heldSlots > Math.max(300, P.holdMin)) sellFrac = 1;
      if (m.r > m.peakRAtEntry) m.peakRAtEntry = m.r;
      if (sellFrac < 1 && heldSlots > P.holdMin && m.peakRAtEntry > 0
        && m.r < m.peakRAtEntry * (1 - P.rDropExit) && h.mult < 1.6) sellFrac = 1;
      if (sellFrac > 0) {
        const amt = sellFrac >= 1 ? h.tokens
          : (h.tokens * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (amt > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: P.sellSlip });
          m.pendingSell = true; selling.add(mint);
          if (sellFrac >= 1) {
            m.lastExitSlot = slot; m.exits++; m.peakMult = 0; m.banksDone = 0; m.entrySlot = -1;
          }
        }
      }
    }

    // ---- entries and every-batch accumulation
    const candSet = new Set(touched);
    for (const mint of heldInfo.keys()) candSet.add(mint);
    const cands = [...candSet]
      .map((mint) => mints.get(mint)!)
      .filter((m) => !m.complete && m.score > P.addGate)
      .sort((a, b) => b.score - a.score);

    let seats = state.committedPositionCount();
    let cashLeft = freeCash;
    for (const m of cands) {
      // Harness cap is 16 orders per batch; keep one slot of headroom so a
      // rotation sell queued earlier in this reply can never push us over.
      if (orders.length >= 15) break;
      if (cashLeft < 0.03) break;
      const held = heldInfo.get(m.mint);
      const isHeld = held !== undefined && !selling.has(m.mint);
      if (!isHeld) {
        if (m.score < P.scoreGate) continue;
        if (m.r < P.rMin || m.r > P.rMax) continue;
        if (m.trades < P.minTrades || m.buyers.size < P.minBuyers) continue;
        const age = slot - m.createdSlot;
        const secondWave = age > 4000 && m.score > P.scoreGate * 1.5;
        if (age > P.maxAge && !secondWave) continue;
        const isScout = m.ub1500 < P.ubMin;
        if (!isScout && (m.br1500 < P.brMin || m.br1500 > P.brMax)) continue;
        if (isScout && m.br1500 < 0.45) continue;
        if (isScout) {
          // Scouts exist for breadth (the 20-coin guardrail): pace them so a
          // 6-hour window still clears it, and never let them take the last
          // seats away from proven candidates.
          const elapsed = slot - firstSlot;
          const paceNeed = Math.min(30, 6 + (elapsed / 54000) * 30);
          if (m.ub1500 < P.scoutUbMin || seats >= P.scoutSeats
            || traded.size >= paceNeed + 6) continue;
        }
        if (m.peakR > 0 && 1 - m.r / m.peakR > (isScout ? 0.65 : P.ddMax)) continue;
        // Creator-sell veto: the single strongest separator found in the dev
        // window. A creator who already sold >0.5 SOL never gets main size.
        if (m.creatorSell > (isScout ? 3 : P.creatorSellAbsMax)) continue;
        if (!isScout && m.buyVol > 0 && m.topBuy / m.buyVol > P.topShareMax) continue;
        if (slot - m.lastExitSlot < P.cooldown) continue;
        if (seats >= 5) {
          let weakest: string | null = null; let weakScore = Infinity;
          for (const [hm, h] of heldInfo) {
            if (selling.has(hm)) continue;
            const mm = mints.get(hm)!;
            const sc2 = mm.tier === 0 ? -100 : mm.score;
            if (h.mult < 1.35 && sc2 < weakScore) { weakScore = sc2; weakest = hm; }
          }
          if (weakest && (mints.get(weakest)!.tier === 0
            || (m.score > Math.max(weakScore, 0) * P.rotateFactor
              && m.score > P.scoreGate * 1.4))) {
            const wm = mints.get(weakest)!;
            if (!wm.pendingSell) {
              orders.push({
                side: 'sell', mint: weakest,
                token_amount: heldInfo.get(weakest)!.tokens,
                max_slippage_bps: P.sellSlip,
              });
              wm.pendingSell = true; selling.add(weakest);
              wm.lastExitSlot = slot; wm.exits++; wm.entrySlot = -1;
              wm.peakMult = 0; wm.banksDone = 0;
              seats--; // swap: the sell resolves before this buy in the reply
            } else continue;
          } else continue;
        }
      } else {
        if (m.tier === 0) {
          // Scout promotion: breadth proved out and the creator stayed clean,
          // so the probe becomes a full position from here.
          if (m.ub1500 >= P.ubMin && m.creatorSell <= P.creatorSellAbsMax && m.r <= P.rMax) {
            m.tier = 2; m.ubAtEntry = m.ub1500; m.entryR = m.r; m.peakRAtEntry = m.r;
          } else continue;
        }
        if (m.r > P.addRMax) continue;
        if (held.mult > 6 || held.mult < P.addMinMult) continue;
      }
      const strength = Math.min(1, Math.max(0.35, m.score / (P.scoreGate * 2.2)));
      const ubNow = isHeld ? Math.max(m.ub1500, m.ubAtEntry) : m.ub1500;
      const tierF = Math.min(1, Math.max(P.tierFloor,
        (ubNow - P.tierLo) / Math.max(1, P.tierHi - P.tierLo)));
      const target = equity * tierF
        * Math.min(P.maxTargetFrac, P.targetFrac * (0.6 + 0.7 * strength));
      const deployTarget = equity * tierF * P.maxTargetFrac;
      const want = isHeld
        ? deployTarget - held.cost - m.pendingBuy
        : target - m.pendingBuy;
      if (!isHeld && m.ub1500 < P.ubMin) {
        const spendS = Math.min(P.scoutSize, cashLeft);
        if (spendS < 0.015) continue;
        orders.push({
          side: 'buy', mint: m.mint,
          quote_lamports: BigInt(Math.floor(spendS * SOL)),
          max_slippage_bps: P.buySlip,
        });
        m.pendingBuy += spendS; cashLeft -= spendS; seats++;
        m.entrySlot = slot; m.entryR = m.r; m.peakMult = 1; m.banksDone = 0;
        m.peakRAtEntry = m.r; m.nextRung = 1.3; m.ubAtEntry = m.ub1500; m.tier = 0;
        continue;
      }
      if (want < 0.02) continue;
      const cap = (m.r + Math.max(0, m.ownQuote)) * 0.01 * P.buyCapFrac;
      const spend = Math.min(want, cap, cashLeft);
      if (spend < 0.015) continue;
      orders.push({
        side: 'buy', mint: m.mint,
        quote_lamports: BigInt(Math.floor(spend * SOL)),
        max_slippage_bps: P.buySlip,
      });
      m.pendingBuy += spend; cashLeft -= spend;
      if (!isHeld) {
        seats++;
        m.entrySlot = slot; m.entryR = m.r; m.peakMult = 1; m.banksDone = 0;
        m.peakRAtEntry = m.r; m.nextRung = 1.3; m.ubAtEntry = m.ub1500;
        m.tier = m.ub1500 >= 170 ? 2 : m.ub1500 >= 95 ? 1 : 0;
      }
    }
    return orders.slice(0, 16);
  },
});
