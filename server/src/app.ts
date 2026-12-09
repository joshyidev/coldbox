import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyServerOptions,
} from "fastify";
import fastifyStatic from "@fastify/static";
import {
  ACTIVITY_PAGE_MAX,
  BACKUP_MAX_BYTES,
  CHALLENGE_ANSWER_MAX_LENGTH,
  CLOCK_HEADER,
  ENTRY_NAME_MAX_LENGTH,
  ENTRY_TEXT_MAX_LENGTH,
  type ActivityResponse,
  type ChallengeResponse,
  type CreateEntryRequest,
  type EntrySummary,
  type ErrorResponse,
  type HealthResponse,
  type ListEntriesResponse,
  type RestoreCheckResponse,
  type RestoreResponse,
  type RevealedEntry,
  type SetLockRequest,
  type SetScheduleRequest,
  type TurnOffRequest,
  type UpdateEntryRequest,
} from "@coldbox/shared";
import type { ActivityLog } from "./activity.ts";
import { InvalidBackupError } from "./backup.ts";
import { DecryptionError } from "./crypto.ts";
import { DamagedEntryError, LockRefusalError, type EntryStore } from "./entries.ts";
import { parseLock, parseSchedule } from "./locks.ts";

export interface AppOptions {
  entries: EntryStore;
  /** The log the entries write to, which the Activity page reads. */
  activity: ActivityLog;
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
// Only the outline is checked here; parseLock and parseSchedule check the
// rest and say what is wrong in plain words.
const lockSchema = { type: "object" } as const;
const scheduleSchema = { type: "object" } as const;

export async function buildApp({ entries, activity, webRoot, logger = false }: AppOptions) {
  const app: FastifyInstance = Fastify({ logger });

  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    if (!isLocalHostname(request.hostname) || (origin !== undefined && !isLocalOrigin(origin))) {
      return reply.code(403).send({ error: "Coldbox only answers requests from this computer." });
    }
    if (request.url.startsWith("/api/")) reply.header("cache-control", "no-store");
  });

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof LockRefusalError) {
      return reply.code(err.statusCode).send({
        error: request.headers[CLOCK_HEADER] === "12" ? err.message12 : err.message,
        ...(err.changesAt !== undefined && { changesAt: new Date(err.changesAt).toISOString() }),
      } satisfies ErrorResponse);
    }
    if (err instanceof DecryptionError || err instanceof DamagedEntryError) {
      request.log.error({ err }, "stored entry could not be read");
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
    timeZone: entries.timeZone,
  }));

  app.post<{ Body: CreateEntryRequest }>(
    "/api/entries",
    {
      schema: {
        body: {
          type: "object",
          required: ["name", "text"],
          additionalProperties: false,
          properties: {
            name: nameSchema,
            text: textSchema,
            lock: lockSchema,
            schedule: scheduleSchema,
          },
        },
      },
    },
    async (request, reply): Promise<EntrySummary> => {
      const { name, text, lock, schedule } = request.body;
      const entry = entries.create(
        name,
        text,
        lock === undefined ? undefined : parseLock(lock),
        schedule === undefined ? undefined : parseSchedule(schedule),
      );
      reply.code(201);
      return entry;
    },
  );

  // A POST rather than a GET: revealing text is an action, which the activity
  // log records, and a GET could be prefetched or cached. A blocked entry gets
  // a 423 that says what the text is waiting for.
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

  app.put<{ Params: { id: string }; Body: SetLockRequest }>(
    "/api/entries/:id/lock",
    {
      schema: {
        params: idParamsSchema,
        body: {
          type: "object",
          required: ["lock"],
          additionalProperties: false,
          properties: { lock: lockSchema },
        },
      },
    },
    async (request, reply): Promise<EntrySummary | ErrorResponse> => {
      const entry = entries.setLock(request.params.id, parseLock(request.body.lock));
      if (!entry) return reply.code(404).send(noSuchEntry);
      return entry;
    },
  );

  app.put<{ Params: { id: string }; Body: SetScheduleRequest }>(
    "/api/entries/:id/schedule",
    {
      schema: {
        params: idParamsSchema,
        body: {
          type: "object",
          required: ["schedule"],
          additionalProperties: false,
          properties: { schedule: scheduleSchema },
        },
      },
    },
    async (request, reply): Promise<EntrySummary | ErrorResponse> => {
      const entry = entries.setSchedule(request.params.id, parseSchedule(request.body.schedule));
      if (!entry) return reply.code(404).send(noSuchEntry);
      return entry;
    },
  );

  // The body may be left out; only a random text lock needs the answer.
  app.post<{ Params: { id: string }; Body: TurnOffRequest | undefined }>(
    "/api/entries/:id/off",
    {
      schema: {
        params: idParamsSchema,
        body: {
          type: ["object", "null"],
          additionalProperties: false,
          properties: { answer: { type: "string", maxLength: CHALLENGE_ANSWER_MAX_LENGTH } },
        },
      },
    },
    async (request, reply): Promise<EntrySummary | ErrorResponse> => {
      const entry = entries.turnOff(request.params.id, request.body?.answer);
      if (!entry) return reply.code(404).send(noSuchEntry);
      return entry;
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/entries/:id/on",
    { schema: { params: idParamsSchema } },
    async (request, reply): Promise<EntrySummary | ErrorResponse> => {
      const entry = entries.turnOn(request.params.id);
      if (!entry) return reply.code(404).send(noSuchEntry);
      return entry;
    },
  );

  // New words for a random text lock, replacing any shown before. A POST,
  // because each request changes which words are accepted.
  app.post<{ Params: { id: string } }>(
    "/api/entries/:id/lock/challenge",
    { schema: { params: idParamsSchema } },
    async (request, reply): Promise<ChallengeResponse | ErrorResponse> => {
      const words = entries.startChallenge(request.params.id);
      if (!words) return reply.code(404).send(noSuchEntry);
      return { words };
    },
  );

  // The activity log, newest lines first. `before` asks for the lines older
  // than the one with that id, which is how the page asks for more.
  app.get<{ Querystring: { before?: number; limit?: number } }>(
    "/api/activity",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            before: { type: "integer", minimum: 1 },
            limit: { type: "integer", minimum: 1, maximum: ACTIVITY_PAGE_MAX },
          },
        },
      },
    },
    async (request): Promise<ActivityResponse> => ({
      ...activity.list(request.query),
      timeZone: entries.timeZone,
    }),
  );

  // Clears the log: every line is removed, at any time, whatever is blocked
  // or locked.
  app.delete("/api/activity", async (_request, reply) => {
    activity.clear();
    return reply.code(204).send();
  });

  // A backup file of every entry and the key, sent as a download. A POST,
  // because each backup made is logged.
  app.post("/api/backup", async (_request, reply) => {
    const { name, contents } = entries.backup();
    return sendBackupFile(reply, name, contents);
  });

  // A backup file arrives as the request's body, in plain text: the file as
  // it is, so that the server alone decides whether it is a backup. Checking
  // one changes nothing; it says what restoring the file would do.
  const takesBackupFile = { bodyLimit: BACKUP_MAX_BYTES };
  app.post(
    "/api/restore/check",
    takesBackupFile,
    async (request): Promise<RestoreCheckResponse> =>
      entries.checkRestore(backupFileOf(request.body)),
  );

  // Adds the file's entries as new entries, at any time, each on or off as it
  // was when the backup was made. The entries already here stay as they are.
  app.post(
    "/api/restore",
    takesBackupFile,
    async (request): Promise<RestoreResponse> => entries.restore(backupFileOf(request.body)),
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

/** The text of the backup file a request carries. */
function backupFileOf(body: unknown): string {
  if (typeof body !== "string") throw new InvalidBackupError("This file is not a Coldbox backup.");
  return body;
}

/** Sends a backup file for the browser to save under `name`. */
function sendBackupFile(reply: FastifyReply, name: string, contents: string) {
  return reply
    .header("content-disposition", `attachment; filename="${name}"`)
    .type("application/json; charset=utf-8")
    .send(contents);
}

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
