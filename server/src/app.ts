import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import fastifyStatic from "@fastify/static";
import {
  ENTRY_NAME_MAX_LENGTH,
  ENTRY_TEXT_MAX_LENGTH,
  type CreateEntryRequest,
  type EntrySummary,
  type ErrorResponse,
  type HealthResponse,
  type ListEntriesResponse,
  type RevealedEntry,
  type UpdateEntryRequest,
} from "@coldbox/shared";
import { DecryptionError } from "./crypto.ts";
import type { EntryStore } from "./entries.ts";

export interface AppOptions {
  entries: EntryStore;
  /** Directory of the built frontend. Left out, only the API is served. */
  webRoot?: string;
  logger?: FastifyServerOptions["logger"];
}

/**
 * Hostnames the app answers to. The port is published on 127.0.0.1 only, but
 * a web page can still point its own hostname at 127.0.0.1 (DNS rebinding)
 * and then read responses as if it were same-origin. Refusing any other Host
 * header closes that route to the entries.
 */
const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

// A name must contain something other than whitespace; it is trimmed when
// stored. Text is kept exactly as typed, including surrounding whitespace.
const nameSchema = {
  type: "string",
  minLength: 1,
  maxLength: ENTRY_NAME_MAX_LENGTH,
  pattern: "\\S",
} as const;
const textSchema = { type: "string", minLength: 1, maxLength: ENTRY_TEXT_MAX_LENGTH } as const;
const idParamsSchema = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string" } },
} as const;

export async function buildApp({ entries, webRoot, logger = false }: AppOptions) {
  const app: FastifyInstance = Fastify({ logger });

  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    if (!isLocalHostname(request.hostname) || (origin !== undefined && !isLocalOrigin(origin))) {
      return reply.code(403).send({ error: "Coldbox only answers requests from this computer." });
    }
    if (request.url.startsWith("/api/")) reply.header("cache-control", "no-store");
  });

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof DecryptionError) {
      request.log.error({ err }, "decryption failed");
      return reply.code(500).send({ error: err.message } satisfies ErrorResponse);
    }
    const status = statusCodeOf(err);
    if (status >= 500) {
      request.log.error({ err }, "request failed");
      return reply.code(status).send({ error: "Internal server error" } satisfies ErrorResponse);
    }
    const message = err instanceof Error ? err.message : "Bad request";
    return reply.code(status).send({ error: message } satisfies ErrorResponse);
  });

  app.get("/api/health", async (): Promise<HealthResponse> => ({ status: "ok" }));

  app.get("/api/entries", async (): Promise<ListEntriesResponse> => ({
    entries: entries.list(),
  }));

  app.post<{ Body: CreateEntryRequest }>(
    "/api/entries",
    {
      schema: {
        body: {
          type: "object",
          required: ["name", "text"],
          additionalProperties: false,
          properties: { name: nameSchema, text: textSchema },
        },
      },
    },
    async (request, reply): Promise<EntrySummary> => {
      reply.code(201);
      return entries.create(request.body.name, request.body.text);
    },
  );

  // A POST rather than a GET: revealing text is an action (step 7 logs it),
  // and a GET could be prefetched or cached.
  app.post<{ Params: { id: string } }>(
    "/api/entries/:id/reveal",
    { schema: { params: idParamsSchema } },
    async (request, reply): Promise<RevealedEntry | ErrorResponse> => {
      const entry = entries.reveal(request.params.id);
      if (!entry) return reply.code(404).send(noSuchEntry);
      return entry;
    },
  );

  app.patch<{ Params: { id: string }; Body: UpdateEntryRequest }>(
    "/api/entries/:id",
    {
      schema: {
        params: idParamsSchema,
        body: {
          type: "object",
          additionalProperties: false,
          properties: { name: nameSchema, text: textSchema },
          anyOf: [{ required: ["name"] }, { required: ["text"] }],
        },
      },
    },
    async (request, reply): Promise<EntrySummary | ErrorResponse> => {
      const entry = entries.update(request.params.id, request.body);
      if (!entry) return reply.code(404).send(noSuchEntry);
      return entry;
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/entries/:id",
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      if (!entries.delete(request.params.id)) return reply.code(404).send(noSuchEntry);
      return reply.code(204).send();
    },
  );

  if (webRoot !== undefined) {
    await app.register(fastifyStatic, { root: webRoot });
  }

  // Unknown API routes get a JSON 404; every other path gets the React app,
  // so client-side routes survive a page reload.
  app.setNotFoundHandler((request, reply) => {
    if (webRoot === undefined || request.url.startsWith("/api/") || request.method !== "GET") {
      return reply.code(404).send({ error: "Not found" } satisfies ErrorResponse);
    }
    return reply.sendFile("index.html");
  });

  return app;
}

const noSuchEntry: ErrorResponse = { error: "No such entry" };

function isLocalHostname(hostname: string): boolean {
  return LOCAL_HOSTNAMES.has(hostname.toLowerCase());
}

/** Browsers send Origin on cross-site requests; it must name this computer too. */
function isLocalOrigin(origin: string): boolean {
  try {
    return isLocalHostname(new URL(origin).hostname);
  } catch {
    // "null" (sandboxed frames, file: pages) and anything unparsable.
    return false;
  }
}

function statusCodeOf(err: unknown): number {
  if (typeof err === "object" && err !== null && "statusCode" in err) {
    const code = Number(err.statusCode);
    if (Number.isInteger(code) && code >= 400 && code <= 599) return code;
  }
  return 500;
}
