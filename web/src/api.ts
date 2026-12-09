import type {
  ChallengeResponse,
  CreateEntryRequest,
  EntrySummary,
  ErrorResponse,
  ListEntriesResponse,
  Lock,
  RevealedEntry,
  Schedule,
  SetLockRequest,
  SetScheduleRequest,
  TurnOffRequest,
  UpdateEntryRequest,
} from "@coldbox/shared";

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method };
  // The server rejects an empty body sent as JSON, so the header goes only
  // with a body.
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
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
  return (res.status === 204 ? undefined : await res.json()) as T;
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
};

/**
 * For example "Tue, Dec 1, 10:00 PM EST", in the server's time zone. The
 * short form leaves off the day of the week and the zone's name:
 * "Dec 1, 10:00 PM".
 */
export function formatTime(iso: string, timeZone: string, { short = false } = {}): string {
  return new Date(iso).toLocaleString(undefined, {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...(!short && { weekday: "short" as const, timeZoneName: "short" as const }),
  });
}

export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
