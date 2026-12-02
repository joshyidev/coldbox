import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import type { HealthResponse } from "@coldbox/shared";
import { loadOrCreateKey } from "./key.ts";

// Inside the container the server listens on every interface so Docker can
// forward the port; compose.yaml publishes it on 127.0.0.1 only.
const host = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? 8443);
const webRoot =
  process.env.WEB_ROOT ??
  fileURLToPath(new URL("../../web/dist/", import.meta.url));
// The named Docker volume is mounted here (compose.yaml).
const dataDir = process.env.DATA_DIR ?? "/data";

const app = Fastify({ logger: true });

// Load the key before listening, so a missing volume or a damaged key file
// stops startup instead of failing on the first request.
const encryptionKey = await loadOrCreateKey(dataDir);
app.log.info(
  { keyFile: encryptionKey.path },
  encryptionKey.created
    ? "first run: generated a new encryption key"
    : "loaded the existing encryption key",
);

app.get("/api/health", async (): Promise<HealthResponse> => ({ status: "ok" }));

await app.register(fastifyStatic, { root: webRoot });

// Unknown API routes get a JSON 404; every other path gets the React app,
// so client-side routes survive a page reload.
app.setNotFoundHandler((request, reply) => {
  if (request.url.startsWith("/api/") || request.method !== "GET") {
    return reply.code(404).send({ error: "Not found" });
  }
  return reply.sendFile("index.html");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.log.info({ signal }, "shutting down");
    void app.close().then(() => process.exit(0));
  });
}

await app.listen({ host, port });
