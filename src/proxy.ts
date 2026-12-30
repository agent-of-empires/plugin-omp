// omp-proxy: `omp-proxy <agent command> [agent args...]`, with no `--` separator.
// It relays the agent's ACP stream byte for byte and adds the proxy hello to the
// initialize result. In a sandbox the agent command is `docker exec`.

import { sandboxFds } from "./proxy-fds.ts";
import { createProxy } from "./proxy-sdk/index.ts";

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("usage: omp-proxy <agent command> [agent args...]");
  process.exitCode = 2;
} else {
  const env = { ...process.env };
  // The launch config is for the proxy, not the agent.
  delete env.AOE_PROXY_LAUNCH_CONFIG;
  try {
    const proxy = createProxy({ pluginId: "agent-of-empires.omp", command, args, env, passFds: sandboxFds(args) });
    process.exitCode = await proxy.run();
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  }
  // A write the worker never reads stays pending after run() settles, and would
  // keep the process alive.
  process.exit();
}
