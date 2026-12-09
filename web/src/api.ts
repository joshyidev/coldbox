import type {
  ActivityResponse,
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
import { CLOCK_HEADER } from "@coldbox/shared";
import { hour24 } from "./hour24";

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  // A refusal's times come on the clock the page writes its own on.
  const headers: Record<string, string> = { [CLOCK_HEADER]: hour24() ? "24" : "12" };
  const init: RequestInit = { method, headers };
  // The server rejects an empty body sent as JSON, so the header goes only
  // with a body.
  if (body !== undefined) {
    headers["content-type"] = "application/json";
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
  /** The activity log's newest lines, or the ones older than the line with id `before`. */
  listActivity: (before?: number) =>
    call<ActivityResponse>("GET", `/api/activity${before === undefined ? "" : `?before=${before}`}`),
};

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
