// Run-up sniper for the $2 Solana memecoin paper-trading sprint (agent-fun/replay/v2).
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the SDK
// shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
//
// The hello message opens the run with 10 SOL of paper money; every batch after it
// carries that slot's events, marks and fills, and this bot answers with its orders
// for the slot. Nothing is traded for real: the replay scores the bot on net PnL in
// SOL after every fee, and only a net PnL above holding cash can take the $2 prize.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
