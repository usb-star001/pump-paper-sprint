// Pump.fun Paper Sprint v2 entry: a completion-ride bot with anticipatory exits (see strategy.ts).
// Runs on the house replay protocol agent-fun/replay/v2 via the vendored shim.

import { runBot } from './vendor/makefun-bot.ts';
import { Strategy } from './strategy.ts';

const strategy = new Strategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
