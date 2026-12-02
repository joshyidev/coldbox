import type {
  CreateEntryRequest,
  EntrySummary,
  ErrorResponse,
  ListEntriesResponse,
  RevealedEntry,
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
  listEntries: async () => (await call<ListEntriesResponse>("GET", "/api/entries")).entries,
  createEntry: (body: CreateEntryRequest) => call<EntrySummary>("POST", "/api/entries", body),
  revealEntry: (id: string) => call<RevealedEntry>("POST", `${entryUrl(id)}/reveal`),
  updateEntry: (id: string, body: UpdateEntryRequest) =>
    call<EntrySummary>("PATCH", entryUrl(id), body),
  deleteEntry: (id: string) => call<void>("DELETE", entryUrl(id)),
};

export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
