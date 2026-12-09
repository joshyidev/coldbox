import type {
  ActivityResponse,
  ChallengeResponse,
  CreateEntryRequest,
  EntrySummary,
  ErrorResponse,
  ListEntriesResponse,
  Lock,
  RestoreCheckResponse,
  RestoreResponse,
  RevealedEntry,
  Schedule,
  SetLockRequest,
  SetScheduleRequest,
  TurnOffRequest,
  UpdateEntryRequest,
} from "@coldbox/shared";
import { BACKUP_FILE_EXTENSION, CLOCK_HEADER } from "@coldbox/shared";
import { hour24 } from "./settings/hour24";

/** What a request carries: a value to send as JSON, or a file's text to send as it is. */
type Payload = { json: unknown } | { file: string };

/** Sends a request and gives back the response, or throws what the server said was wrong. */
async function send(method: string, url: string, payload?: Payload): Promise<Response> {
  // A refusal's times come on the clock the page writes its own on.
  const headers: Record<string, string> = { [CLOCK_HEADER]: hour24() ? "24" : "12" };
  const init: RequestInit = { method, headers };
  // The server rejects an empty body sent as JSON, so the header goes only
  // with a body.
  if (payload !== undefined) {
    const json = "json" in payload;
    headers["content-type"] = json ? "application/json" : "text/plain";
    init.body = json ? JSON.stringify(payload.json) : payload.file;
  }
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new Error("Could not reach the Coldbox server.");
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as Partial<ErrorResponse> | null;
    throw new Error(data?.error ?? `Request failed (${res.status})`);
  }
  return res;
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await send(method, url, body === undefined ? undefined : { json: body });
  return (res.status === 204 ? undefined : await res.json()) as T;
}

/** Sends a backup file's text, which the server alone reads. */
async function callWithFile<T>(url: string, file: string): Promise<T> {
  return (await (await send("POST", url, { file })).json()) as T;
}

const entryUrl = (id: string) => `/api/entries/${encodeURIComponent(id)}`;

export const api = {
  listEntries: () => call<ListEntriesResponse>("GET", "/api/entries"),
  createEntry: (body: CreateEntryRequest) => call<EntrySummary>("POST", "/api/entries", body),
  revealEntry: (id: string) => call<RevealedEntry>("POST", `${entryUrl(id)}/reveal`),
  updateEntry: (id: string, body: UpdateEntryRequest) =>
    call<EntrySummary>("PATCH", entryUrl(id), body),
  deleteEntry: (id: string) => call<void>("DELETE", entryUrl(id)),
  setLock: (id: string, lock: Lock) =>
    call<EntrySummary>("PUT", `${entryUrl(id)}/lock`, { lock } satisfies SetLockRequest),
  setSchedule: (id: string, schedule: Schedule) =>
    call<EntrySummary>(
      "PUT",
      `${entryUrl(id)}/schedule`,
      { schedule } satisfies SetScheduleRequest,
    ),
  /** `answer` is for a random text lock: the current challenge's words, as typed. */
  turnOff: (id: string, answer?: string) =>
    call<EntrySummary>(
      "POST",
      `${entryUrl(id)}/off`,
      answer === undefined ? undefined : ({ answer } satisfies TurnOffRequest),
    ),
  turnOn: (id: string) => call<EntrySummary>("POST", `${entryUrl(id)}/on`),
  /** New words to type for a random text lock; any shown before stop working. */
  startChallenge: (id: string) => call<ChallengeResponse>("POST", `${entryUrl(id)}/lock/challenge`),
  /**
   * The activity log's newest lines, or the ones older than the line with id
   * `before`. `limit` asks for up to that many in place of the server's usual
   * number.
   */
  listActivity: ({ before, limit }: { before?: number; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (before !== undefined) query.set("before", String(before));
    if (limit !== undefined) query.set("limit", String(limit));
    const asked = query.toString();
    return call<ActivityResponse>("GET", `/api/activity${asked && `?${asked}`}`);
  },
  /** Removes every line of the activity log. */
  clearActivity: () => call<void>("DELETE", "/api/activity"),
  /** A new backup file of every entry and the key, with the name the server gives it. */
  makeBackup: async (): Promise<{ name: string; contents: Blob }> => {
    const res = await send("POST", "/api/backup");
    const named = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "");
    return {
      name: named?.[1] ?? `coldbox-backup${BACKUP_FILE_EXTENSION}`,
      contents: await res.blob(),
    };
  },
  /** What restoring `file`, a backup file's text, would do. Asking changes nothing. */
  checkRestore: (file: string) => callWithFile<RestoreCheckResponse>("/api/restore/check", file),
  /**
   * Adds the entries of `file`, a backup file's text, as new entries, each on
   * or off as it was when the backup was made.
   */
  restore: (file: string) => callWithFile<RestoreResponse>("/api/restore", file),
};

/** Hands the browser a file to save under `name`, as a click on a download link does. */
export function saveFile(name: string, contents: Blob): void {
  const url = URL.createObjectURL(contents);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  // The browser reads the file after the click, so it is let go a while later.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** A number of entries in words: "no entries", "1 entry", "5 entries". */
export function entryCount(n: number): string {
  return n === 0 ? "no entries" : `${n} ${n === 1 ? "entry" : "entries"}`;
}

/**
 * For example "Tue, Dec 1, 10:00 PM EST", in the server's time zone, or
 * "Tue, Dec 1, 22:00 EST" on the 24-hour clock. The short form leaves off the
 * day of the week and the zone's name: "Dec 1, 10:00 PM".
 */
export function formatTime(
  iso: string,
  timeZone: string,
  { short = false, hour24 }: { short?: boolean; hour24: boolean },
): string {
  return new Date(iso).toLocaleString(undefined, {
    timeZone,
    month: "short",
    day: "numeric",
    hour: hour24 ? "2-digit" : "numeric",
    minute: "2-digit",
    hourCycle: hour24 ? "h23" : "h12",
    ...(!short && { weekday: "short" as const, timeZoneName: "short" as const }),
  });
}

export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
