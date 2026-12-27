import path from "node:path";
import { loadConfig } from "./config.ts";
import { createRelayServer } from "./server.ts";

async function main(): Promise<void> {
  const configPath = process.env.RELAY_CONFIG || process.argv[2] || path.resolve(process.cwd(), "config.json");
  const config = loadConfig(configPath);
  const app = createRelayServer({ config });
  const { host, port } = config.server;
  app.server.listen(port, host, () => {
    // eslint-disable-next-line no-console
    console.log(`[aict-relay] listening on http://${host}:${port}  (baseUrl 请填 http://host:${port}/v1)`);
    console.log(`[aict-relay] models: ${Object.keys(config.models).join(", ")}`);
  });
  const shutdown = () => {
    console.log("[aict-relay] shutting down...");
    void app.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error("[aict-relay] startup failed:", e);
  process.exit(1);
});
