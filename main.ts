// Entrypoint for the Pump.fun 6H Paper Bot Sprint entry.
//
// The harness speaks agent-fun/replay/v2 on stdin/stdout; the SDK shim in
// vendor/ turns that into per-batch callbacks. All trading logic lives in
// strategy.ts; this file only wires the strategy to the line loop so the
// grader can run `node main.ts` with nothing to install.

import { runBot } from "./vendor/makefun-bot.ts";
import { createStrategy, DEFAULT_PARAMS } from "./strategy.ts";

await runBot(createStrategy(DEFAULT_PARAMS));
