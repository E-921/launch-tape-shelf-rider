// Paper bot for a pump.fun bonding-curve replay, built around two books.
//
// Launch book: read the opening tape in a coin's first slots. How much did
// the creator buy in the create slot, how many other wallets showed up, has
// the creator already sold? Coins that pass get a small buy, a fast take
// profit, a tight stop, and an immediate exit if the creator sells. Most
// launches die within minutes, so this book is about losing small and
// recycling the five position slots, not about picking winners.
//
// Shelf book: a coin whose real SOL reserve crosses roughly 50 has real
// money behind it and graduation buying ahead of it. Those get a full-size
// buy (the harness caps one reply at 1% of the reserve), part banked at a
// good multiple, and the rest left to run behind a trailing stop. This is
// where the money is made or lost; the launch book mostly keeps the fill
// and coin counts healthy while waiting for shelf coins to appear.
//
// Buys carry a tight slippage limit. A buy that would fill after the price
// has already jumped in the two-slot latency is refused at no cost, which
// beats chasing a print that is gone. Equity gets marked every batch, and
// if it falls about a third from its peak the bot flattens, waits, and
// comes back smaller. That brake exists for the fresh final window: a bot
// tuned only on the dev window can give the whole run back in one bad
// hour, and finishing past the drawdown guardrail pays nothing.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Round numbers on purpose. The scored window has not happened yet when
// entries close, so fitting these digit by digit to the dev window would
// mostly fit noise. The bands below are plateaus, not spikes: neighbouring
// values grade about the same locally.
const P = {
  // launch book
  launchMaxAgeSlots: 3,
  launchMinRealSol: 0.3,
  launchMaxRealSol: 6,
  launchMinDevBuySol: 0.35,
  launchMaxDevBuySol: 2.2,
  launchMaxBuyers: 4,
  launchMaxTrades: 8,
  launchMaxRunup: 1.6,
  launchStakeSol: 0.08,
  launchTakeProfit: 1.18,
  launchStop: 0.84,
  launchMaxHoldSlots: 25,
  launchHoldMaxGain: 1.1,
  launchBankGain: 1.8,
  launchBankShare: 0.4,
  launchTrailArm: 1.7,
  launchTrailGiveBack: 0.65,
  launchAddMinRealSol: 12,
  launchAddMinGain: 1.15,
  launchAddSol: 0.35,
  launchMaxAdds: 10,
  launchAddDelaySlots: 3,
  // shelf book
  shelfMinRealSol: 53,
  shelfMaxRealSol: 83,
  // Want more than the 1%-of-reserve cap allows, so the cap is the stake:
  // at 53 SOL of reserve that is about 0.53 SOL, scaling with equity after.
  shelfStakeEquityShare: 0.12,
  shelfTakeProfit: 1.45,
  shelfStop: 0.82,
  shelfBankShare: 0.4,
  shelfTrailArm: 1.6,
  shelfTrailGiveBack: 0.62,
  shelfMaxHoldSec: 3_600,
  shelfWeakSec: 2_400,
  shelfWeakGain: 0.9,
  // account level
  brakeDrawdown: 0.32,
  brakeMinPeakSol: 10.5,
  brakeHaltSec: 1_800,
  buySlippageBps: 150,
  sellSlippageBps: 3_000,
  cashFloorShare: 0.04,
  fillerAfterSec: 12_600,
  fillerGoalCoins: 27,
  fillerStakeSol: 0.04,
  maxEntriesPerCoin: 2,
  reenterPriceMultiple: 1.3,
};

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  createdSec: number;
  devBuyFirstSlotSol: number;
  creatorSoldSol: number;
  buyers: Set<string>;
  trades: number;
  firstPrice: number;
  price: number;
  realSol: number;
  buyFlowSol: number;
  sellFlowSol: number;
  flowSec: number;
  entries: number;
  lastExitPrice: number;
}

interface Held {
  book: 'launch' | 'shelf' | 'filler';
  openedSlot: number;
  openedSec: number;
  peakGain: number;
  banked: boolean;
  adds: number;
  lastAddSlot: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const soldCoins = new Set<string>();
let startSec = 0;
let nowSec = 0;
let peakEquitySol = 10;
let haltUntilSec = 0;
let sizeScale = 1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

function coinFor(mint: string, sec: number, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: '',
      createdSlot: slot,
      createdSec: sec,
      devBuyFirstSlotSol: 0,
      creatorSoldSol: 0,
      buyers: new Set(),
      trades: 0,
      firstPrice: 0,
      price: 0,
      realSol: 0,
      buyFlowSol: 0,
      sellFlowSol: 0,
      flowSec: sec,
      entries: 0,
      lastExitPrice: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function decayFlow(c: Coin, sec: number): void {
  const dt = Math.max(0, sec - c.flowSec);
  if (dt > 0) {
    const keep = Math.exp(-dt / 360);
    c.buyFlowSol *= keep;
    c.sellFlowSol *= keep;
    c.flowSec = sec;
  }
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    const touched = new Set<string>();

    for (const e of batch.events) {
      const sec = Number(e.timestamp);
      if (sec > 0) {
        if (startSec === 0) startSec = sec;
        nowSec = Math.max(nowSec, sec);
      }
      const c = coinFor(e.mint, sec || nowSec, batch.slot);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.createdSlot = batch.slot;
        c.createdSec = sec || nowSec;
        c.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.price = c.firstPrice;
      } else if (e.event === 'TradeEvent') {
        decayFlow(c, sec || nowSec);
        const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        if (e.is_buy) {
          c.buyFlowSol += sol;
          if (e.user === c.creator) {
            if (batch.slot === c.createdSlot) c.devBuyFirstSlotSol += sol;
          } else if (c.buyers.size < 96) {
            c.buyers.add(e.user);
          }
        } else {
          c.sellFlowSol += sol;
          if (e.user === c.creator) c.creatorSoldSol += sol;
        }
        c.trades += 1;
        c.realSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
        c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (c.firstPrice === 0) c.firstPrice = c.price;
      }
    }
    if (nowSec === 0) return orders;
    const elapsed = nowSec - startSec;

    for (const f of batch.fills) {
      if (f.side === 'sell' && f.status === 'filled' && !f.client_id.startsWith('_')) {
        soldCoins.add(f.mint);
      }
    }

    let equitySol = Number(state.cash) / LAMPORTS;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      equitySol += (Number(pos.token_amount) * px * 0.985) / LAMPORTS;
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;

    const sellTokens = (mint: string, tokens: bigint): boolean => {
      if (tokens === 0n || orders.length >= state.hello.caps.max_orders_per_batch) return false;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: P.sellSlippageBps });
      return true;
    };
    const sellAll = (mint: string): boolean => {
      const pos = state.positions.get(mint);
      if (!pos || !sellTokens(mint, pos.token_amount)) return false;
      const c = coins.get(mint);
      if (c) c.lastExitPrice = c.price;
      held.delete(mint);
      return true;
    };

    // Drawdown brake: flatten, sit out, come back smaller.
    const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;
    if (
      drawdown >= P.brakeDrawdown &&
      peakEquitySol >= P.brakeMinPeakSol &&
      state.positions.size > 0 &&
      nowSec >= haltUntilSec
    ) {
      for (const mint of [...state.positions.keys()]) sellAll(mint);
      haltUntilSec = nowSec + P.brakeHaltSec;
      sizeScale = Math.max(0.35, sizeScale * 0.55);
      peakEquitySol = Number(state.cash) / LAMPORTS;
      return orders;
    }

    const tryBuy = (c: Coin, wantSol: number): boolean => {
      if (orders.length >= state.hello.caps.max_orders_per_batch) return false;
      const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
      const cashFloor = Math.max(0.4, equitySol * P.cashFloorShare);
      const amount = Math.min(wantSol, capSol, freeSol - cashFloor - txSol);
      if (amount < 0.011) return false;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: P.buySlippageBps,
      });
      freeSol -= amount + txSol;
      return true;
    };

    // Exits and runner adds on held coins.
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete) continue;
      c.price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      c.realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let h = held.get(mint);
      if (!h) {
        h = { book: 'launch', openedSlot: batch.slot, openedSec: nowSec, peakGain: 1, banked: false, adds: 0, lastAddSlot: batch.slot };
        held.set(mint, h);
      }
      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      const valueSol = (Number(pos.token_amount) * c.price) / LAMPORTS;
      const gain = costSol > 0 ? valueSol / costSol : 1;
      if (gain > h.peakGain) h.peakGain = gain;

      if (c.realSol >= 84) {
        sellAll(mint);
        continue;
      }

      if (h.book === 'launch') {
        if (c.creatorSoldSol > 0) {
          sellAll(mint);
          continue;
        }
        if (!h.banked && gain >= P.launchBankGain) {
          if (sellTokens(mint, (pos.token_amount * 40n) / 100n)) h.banked = true;
          continue;
        }
        if (
          gain >= P.launchTakeProfit ||
          gain <= P.launchStop ||
          (batch.slot - h.openedSlot >= P.launchMaxHoldSlots && gain < P.launchHoldMaxGain) ||
          (h.peakGain >= P.launchTrailArm && gain <= h.peakGain * P.launchTrailGiveBack)
        ) {
          sellAll(mint);
          continue;
        }
        // Runner adds: only once the reserve proves real money followed.
        if (
          h.adds < P.launchMaxAdds &&
          c.realSol >= P.launchAddMinRealSol &&
          gain >= P.launchAddMinGain &&
          batch.slot - h.lastAddSlot >= P.launchAddDelaySlots &&
          nowSec >= haltUntilSec
        ) {
          if (tryBuy(c, P.launchAddSol * sizeScale * Math.max(1, equitySol / 10))) {
            h.adds += 1;
            h.lastAddSlot = batch.slot;
          }
        }
      } else if (h.book === 'shelf') {
        if (!h.banked && gain >= P.shelfTakeProfit) {
          if (sellTokens(mint, (pos.token_amount * 40n) / 100n)) {
            h.banked = true;
            h.openedSec = nowSec;
          }
          continue;
        }
        if (
          gain >= P.shelfTakeProfit ||
          gain <= P.shelfStop ||
          nowSec - h.openedSec >= P.shelfMaxHoldSec ||
          (nowSec - h.openedSec >= P.shelfWeakSec && gain <= P.shelfWeakGain) ||
          (h.peakGain >= P.shelfTrailArm && gain <= h.peakGain * P.shelfTrailGiveBack)
        ) {
          sellAll(mint);
          continue;
        }
      } else {
        // Filler positions exist for the coin-count guardrail; exit plainly.
        if (gain >= 1.25 || gain <= 0.85 || nowSec - h.openedSec >= 1_800) sellAll(mint);
      }
    }

    if (nowSec < haltUntilSec) return orders;

    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slots <= 0) return orders;

    const needFiller =
      elapsed >= P.fillerAfterSec && soldCoins.size + state.positions.size < P.fillerGoalCoins;
    const candidates: { c: Coin; book: Held['book']; score: number }[] = [];
    for (const mint of touched) {
      const c = coins.get(mint);
      if (!c || state.positions.has(mint) || held.has(mint)) continue;
      if (c.entries >= P.maxEntriesPerCoin) continue;
      if (c.lastExitPrice > 0 && c.price < c.lastExitPrice * P.reenterPriceMultiple) continue;
      decayFlow(c, nowSec);
      const flow = c.buyFlowSol / (c.buyFlowSol + c.sellFlowSol + 1e-9);
      const ageSlots = batch.slot - c.createdSlot;
      const runup = c.firstPrice > 0 ? c.price / c.firstPrice : 0;

      if (c.realSol >= P.shelfMinRealSol && c.realSol <= P.shelfMaxRealSol) {
        candidates.push({ c, book: 'shelf', score: 10 + Math.min(2, c.realSol / 40) });
      } else if (
        ageSlots <= P.launchMaxAgeSlots &&
        c.realSol >= P.launchMinRealSol &&
        c.realSol <= P.launchMaxRealSol &&
        c.devBuyFirstSlotSol >= P.launchMinDevBuySol &&
        c.devBuyFirstSlotSol <= P.launchMaxDevBuySol &&
        c.buyers.size <= P.launchMaxBuyers &&
        c.trades <= P.launchMaxTrades &&
        runup <= P.launchMaxRunup &&
        c.creatorSoldSol === 0
      ) {
        candidates.push({ c, book: 'launch', score: 5 + flow });
      } else if (
        needFiller &&
        c.realSol >= 2 &&
        c.realSol <= 60 &&
        c.trades >= 6 &&
        flow >= 0.55 &&
        c.buyFlowSol >= 0.4
      ) {
        candidates.push({ c, book: 'filler', score: flow * 0.5 });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const { c, book } of candidates) {
      if (slots <= 0) break;
      const want =
        book === 'shelf'
          ? Math.max(0.35, equitySol * P.shelfStakeEquityShare) * sizeScale
          : book === 'filler'
            ? P.fillerStakeSol
            : P.launchStakeSol * sizeScale;
      if (tryBuy(c, want)) {
        c.entries += 1;
        held.set(c.mint, {
          book,
          openedSlot: batch.slot,
          openedSec: nowSec,
          peakGain: 1,
          banked: false,
          adds: 0,
          lastAddSlot: batch.slot,
        });
        slots -= 1;
      }
    }
    return orders;
  },
});
