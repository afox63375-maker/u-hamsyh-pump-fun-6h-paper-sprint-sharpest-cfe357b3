// Entrypoint for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// The harness sends a hello message, then one batch per slot carrying that
// slot's events, marks, fills and the account; this bot replies to each
// batch with its orders. All trading logic lives in strategy.ts; the
// vendored SDK shim (vendor/makefun-bot.ts, byte-identical to the kit's
// sdk/ts/makefun-bot.ts) owns the stdio JSON-lines protocol and validates
// every order before it is sent.

import { runBot } from './vendor/makefun-bot.ts';
import { SecondLook } from './strategy.ts';

const bot = new SecondLook();

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
