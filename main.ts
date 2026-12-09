// Snapback: a dip-recovery breakout bot for the Pump.fun 6H Paper Sprint.
//
// The grader runs `node /bot/main.ts`: hello opens the run, then one batch
// per slot carries the slot's events and the orders decided on it. The
// strategy in strategy.ts reads each batch, keeps a short tape per curve and
// returns the orders for that slot; the vendor shim owns the wire.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
