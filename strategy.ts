// Patient Second Look: a selective pump.fun replay strategy.
//
// The bot answers every batch from the hello/batch/orders/slot protocol with
// at most a handful of trades. It never chases a launch: a coin must already
// have survived, be trading well above its launch price without a blow-off
// multiple, sit near its own peak, and show one-sided recent buy flow from
// several distinct buyers while its creator has not sold. Entries carry a
// bounded max_slippage_bps so a price that runs away during the order
// latency rejects instead of filling at the top, and a coin that was tried
// once is never tried again.
//
// Exits are checked on every batch (slot by slot): take-profit, stop-loss,
// an armed trailing stop, a flow-reversal exit and a time stop. Late in the
// window, if too few coins have round-tripped for the competition guardrail
// (at least 0.01 SOL on at least 20 coins), small probe trades on liquid
// coins top the count up; probes never displace a real signal.
//
// Everything is a pure function of the batch stream: no clock, no random
// source, no network, no environment. The same replay therefore produces
// the same orders byte for byte on every execution.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- entry filter -------------------------------------------------------
const AGE_MIN_SLOTS = 50; // let the launch chaos settle first
const AGE_MAX_SLOTS = 20_000; // stale coins are someone else's exit liquidity
const MULT_MIN = 1.6; // price vs launch: proven demand, not a dead curve
const MULT_MAX = 4.0; // beyond this the move is usually already over
const PEAK_DRAWDOWN_MAX = 0.18; // stay near the peak; no falling knives
const REAL_RESERVE_MIN = 4_000_000_000n; // 4 SOL of real reserve
const FLOW_WINDOW_SLOTS = 60; // very recent order flow
const BUY_SHARE_MIN = 0.82; // share of recent volume that is buys
const NET_FLOW_MIN = 350_000_000n; // 0.35 SOL net buy flow in the window
const DISTINCT_BUYERS_MIN = 7;
const MOMENTUM_WINDOW_SLOTS = 40;
const MOMENTUM_MIN = 0.03;
const STAKE_LAMPORTS = 350_000_000n; // 0.35 SOL, further capped by the harness
const MIN_BUY_LAMPORTS = 12_000_000n;
const ENTRY_SLIPPAGE_BPS = 600;

// ---- exits --------------------------------------------------------------
const TAKE_PROFIT = 0.1;
const STOP_LOSS = -0.07;
const TRAIL_ARM = 0.08; // trailing stop arms after this gain over entry
const TRAIL_GIVEBACK = 0.15; // ...and exits this far below the peak mark
const TIME_STOP_SLOTS = 3_500;
const FLOW_EXIT_SELL_SHARE = 0.65;
const FLOW_EXIT_MIN_VOLUME = 500_000_000n;
const EXIT_SLIPPAGE_BPS = 400; // wider than entries: exits must fill

// ---- guardrail probe ------------------------------------------------------
const PROBE_AFTER_SLOTS = 55_000; // elapsed slots since the first batch
const PROBE_TARGET_TRIPS = 25; // guardrail is 20; keep a safety margin
const PROBE_LAMPORTS = 14_000_000n; // just above the 0.01 SOL round-trip bar
const PROBE_MIN_LAMPORTS = 11_000_000n;
const PROBE_RESERVE_MIN = 2_500_000_000n;
const PROBE_TIME_STOP_SLOTS = 900;

interface FlowTrade {
  slot: number;
  isBuy: boolean;
  quote: bigint;
  user: string;
}

interface CoinWatch {
  createdSlot: number;
  creator: string;
  creatorSold: boolean;
  launchPrice: number;
  peakPrice: number;
  price: number;
  complete: boolean;
  flow: FlowTrade[];
  flowHead: number;
  history: { slot: number; price: number }[];
  historyHead: number;
}

interface OpenTrade {
  tokens: bigint;
  spent: bigint; // buy fills (paid + tx fees)
  proceeds: bigint; // sell fills (proceeds - tx fees)
  bought: bigint; // paid on buys, for the round-trip guardrail
  entryPrice: number;
  peakPrice: number;
  openedSlot: number;
  probe: boolean;
  pendingBuy: boolean;
}

export class SecondLook {
  private coins = new Map<string, CoinWatch>();
  private trades = new Map<string, OpenTrade>();
  private tried = new Set<string>();
  private firstSlot: number | null = null;
  private roundTrips = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.firstSlot === null) this.firstSlot = batch.slot;
    const touched = this.absorb(state, batch);
    const orders: OrderInput[] = [];
    this.planExits(state, batch, orders);
    this.planEntries(state, batch, touched, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  /** Fold this batch's fills and events into the watch/trade bookkeeping. */
  private absorb(state: BotState, batch: Batch): Set<string> {
    for (const fill of batch.fills) {
      const trade = this.trades.get(fill.mint);
      if (fill.side === 'buy') {
        if (fill.status === 'filled' && trade) {
          trade.tokens += BigInt(fill.token_amount);
          trade.spent += BigInt(fill.quote_lamports) + BigInt(fill.tx_fee_lamports);
          trade.bought += BigInt(fill.quote_lamports);
          trade.pendingBuy = false;
          const coin = this.coins.get(fill.mint);
          if (coin) {
            trade.entryPrice = coin.price;
            trade.peakPrice = coin.price;
          }
          trade.openedSlot = fill.slot;
        } else if (trade?.pendingBuy) {
          this.trades.delete(fill.mint); // rejected/failed: never retried
        }
      } else if (fill.status === 'filled' && trade) {
        trade.tokens -= BigInt(fill.token_amount);
        trade.proceeds += BigInt(fill.quote_lamports) - BigInt(fill.tx_fee_lamports);
        if (trade.tokens <= 0n) {
          if (trade.bought >= 10_000_000n) this.roundTrips += 1;
          this.trades.delete(fill.mint);
        }
      }
    }

    const touched = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!this.coins.has(event.mint)) {
          const price =
            Number(BigInt(event.virtual_quote_reserves)) /
            Number(BigInt(event.virtual_token_reserves));
          this.coins.set(event.mint, {
            createdSlot: event.slot,
            creator: event.creator,
            creatorSold: false,
            launchPrice: price,
            peakPrice: price,
            price,
            complete: false,
            flow: [],
            flowHead: 0,
            history: [],
            historyHead: 0,
          });
        }
      } else if (event.event === 'TradeEvent') {
        const coin = this.coins.get(event.mint);
        if (!coin) continue;
        coin.price =
          Number(BigInt(event.virtual_quote_reserves)) /
          Number(BigInt(event.virtual_token_reserves));
        if (coin.price > coin.peakPrice) coin.peakPrice = coin.price;
        if (!event.is_buy && event.user === coin.creator) coin.creatorSold = true;
        coin.flow.push({
          slot: event.slot,
          isBuy: event.is_buy,
          quote: BigInt(event.quote_amount),
          user: event.user,
        });
        coin.history.push({ slot: event.slot, price: coin.price });
        touched.add(event.mint);
      } else {
        const coin = this.coins.get(event.mint);
        if (coin) coin.complete = true;
      }
    }
    void state;
    return touched;
  }

  private prune(coin: CoinWatch, slot: number): void {
    while (
      coin.flowHead < coin.flow.length &&
      coin.flow[coin.flowHead]!.slot < slot - FLOW_WINDOW_SLOTS
    ) {
      coin.flowHead += 1;
    }
    if (coin.flowHead > 512) {
      coin.flow = coin.flow.slice(coin.flowHead);
      coin.flowHead = 0;
    }
    while (
      coin.historyHead < coin.history.length &&
      coin.history[coin.historyHead]!.slot < slot - MOMENTUM_WINDOW_SLOTS - 400
    ) {
      coin.historyHead += 1;
    }
    if (coin.historyHead > 512) {
      coin.history = coin.history.slice(coin.historyHead);
      coin.historyHead = 0;
    }
  }

  private flowStats(coin: CoinWatch): {
    buyVolume: bigint;
    sellVolume: bigint;
    buyers: number;
  } {
    let buyVolume = 0n;
    let sellVolume = 0n;
    const buyers = new Set<string>();
    for (let i = coin.flowHead; i < coin.flow.length; i += 1) {
      const trade = coin.flow[i]!;
      if (trade.isBuy) {
        buyVolume += trade.quote;
        buyers.add(trade.user);
      } else {
        sellVolume += trade.quote;
      }
    }
    return { buyVolume, sellVolume, buyers: buyers.size };
  }

  /** What selling `tokens` now would pay, curve fees deducted (95+30 bps). */
  private sellProceeds(state: BotState, mint: string, tokens: bigint): bigint {
    const curve = state.curves.get(mint);
    if (!curve || tokens <= 0n) return 0n;
    const quote =
      (tokens * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + tokens);
    const fee = (quote * 95n + 9_999n) / 10_000n;
    const creatorFee = (quote * 30n + 9_999n) / 10_000n;
    return quote - fee - creatorFee;
  }

  private planExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const pendingMints = new Set<string>();
    for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);
    const txFee = state.txFeeLamports();

    for (const [mint, trade] of this.trades) {
      if (trade.pendingBuy || trade.tokens <= 0n || pendingMints.has(mint)) continue;
      const coin = this.coins.get(mint);
      if (!coin || coin.complete) continue;
      if (coin.price > trade.peakPrice) trade.peakPrice = coin.price;

      const remainingCost = trade.spent - trade.proceeds;
      const mark = this.sellProceeds(state, mint, trade.tokens) - txFee;
      const ret = remainingCost > 0n ? Number(mark) / Number(remainingCost) - 1 : 0;
      const age = batch.slot - trade.openedSlot;

      this.prune(coin, batch.slot);
      const { buyVolume, sellVolume } = this.flowStats(coin);
      const volume = buyVolume + sellVolume;
      const sellShare = volume > 0n ? Number(sellVolume) / Number(volume) : 0;

      const timeStop = trade.probe ? PROBE_TIME_STOP_SLOTS : TIME_STOP_SLOTS;
      const exit =
        ret <= STOP_LOSS ||
        ret >= TAKE_PROFIT ||
        (trade.peakPrice / trade.entryPrice - 1 >= TRAIL_ARM &&
          coin.price <= trade.peakPrice * (1 - TRAIL_GIVEBACK)) ||
        age >= timeStop ||
        (age > 300 && sellShare >= FLOW_EXIT_SELL_SHARE && volume > FLOW_EXIT_MIN_VOLUME);
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: trade.tokens,
          max_slippage_bps: EXIT_SLIPPAGE_BPS,
        });
      }
    }
  }

  private planEntries(
    state: BotState,
    batch: Batch,
    touched: Set<string>,
    orders: OrderInput[],
  ): void {
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();
    const pendingMints = new Set<string>();
    for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

    const elapsed = batch.slot - (this.firstSlot ?? batch.slot);
    const heldCount = [...this.trades.values()].filter((t) => t.tokens > 0n).length;
    const needProbe =
      elapsed >= PROBE_AFTER_SLOTS && this.roundTrips + heldCount < PROBE_TARGET_TRIPS;

    interface Candidate {
      score: number;
      mint: string;
      probe: boolean;
    }
    const candidates: Candidate[] = [];

    for (const mint of touched) {
      if (this.trades.has(mint) || pendingMints.has(mint) || this.tried.has(mint)) continue;
      const coin = this.coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || coin.complete) continue;
      const age = batch.slot - coin.createdSlot;

      if (
        needProbe &&
        curve.real_quote_reserves >= PROBE_RESERVE_MIN &&
        age >= 200 &&
        coin.price >= coin.peakPrice * 0.55
      ) {
        candidates.push({
          score: -1_000_000 + Number(curve.real_quote_reserves) / 1e9,
          mint,
          probe: true,
        });
      }

      if (age < AGE_MIN_SLOTS || age > AGE_MAX_SLOTS) continue;
      if (curve.real_quote_reserves < REAL_RESERVE_MIN) continue;
      const multiple = coin.price / coin.launchPrice;
      if (multiple < MULT_MIN || multiple > MULT_MAX) continue;
      if (coin.price < coin.peakPrice * (1 - PEAK_DRAWDOWN_MAX)) continue;
      if (coin.creatorSold) continue;

      this.prune(coin, batch.slot);
      const { buyVolume, sellVolume, buyers } = this.flowStats(coin);
      const volume = buyVolume + sellVolume;
      if (volume <= 0n) continue;
      if (Number(buyVolume) / Number(volume) < BUY_SHARE_MIN) continue;
      if (buyVolume - sellVolume < NET_FLOW_MIN) continue;
      if (buyers < DISTINCT_BUYERS_MIN) continue;

      let past: number | null = null;
      for (let i = coin.historyHead; i < coin.history.length; i += 1) {
        const point = coin.history[i]!;
        if (point.slot <= batch.slot - MOMENTUM_WINDOW_SLOTS) past = point.price;
        else break;
      }
      if (past === null || coin.price / past - 1 < MOMENTUM_MIN) continue;

      const score = Number(buyVolume - sellVolume) / 1e9 + buyers * 0.05 + multiple * 0.1;
      candidates.push({ score, mint, probe: false });
    }

    candidates.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : a.mint < b.mint ? 1 : -1,
    );

    let committed = state.committedPositionCount();
    let free = state.freeCashLamports();
    for (const order of orders) {
      if (order.side === 'buy') free -= BigInt(order.quote_lamports as bigint) + txFee;
    }

    for (const candidate of candidates) {
      if (committed >= caps.max_open_positions) break;
      if (orders.length >= caps.max_orders_per_batch) break;
      if (this.tried.has(candidate.mint)) continue;
      const cap = state.maxBuyLamports(candidate.mint);
      const amount = candidate.probe
        ? cap < PROBE_LAMPORTS
          ? cap
          : PROBE_LAMPORTS
        : cap < STAKE_LAMPORTS
          ? cap
          : STAKE_LAMPORTS;
      const minimum = candidate.probe ? PROBE_MIN_LAMPORTS : MIN_BUY_LAMPORTS;
      if (amount < minimum) continue;
      if (free < amount + txFee) continue;

      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: amount,
        max_slippage_bps: ENTRY_SLIPPAGE_BPS,
      });
      this.tried.add(candidate.mint);
      this.trades.set(candidate.mint, {
        tokens: 0n,
        spent: 0n,
        proceeds: 0n,
        bought: 0n,
        entryPrice: this.coins.get(candidate.mint)?.price ?? 0,
        peakPrice: this.coins.get(candidate.mint)?.price ?? 0,
        openedSlot: batch.slot,
        probe: candidate.probe,
        pendingBuy: true,
      });
      free -= amount + txFee;
      committed += 1;
    }
  }
}
