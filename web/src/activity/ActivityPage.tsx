import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ActivityEvent,
  ActivityLine,
  ActivityResponse,
  ScheduleSummary,
} from "@coldbox/shared";
import { ACTIVITY_PAGE_MAX, formatMinutes } from "@coldbox/shared";
import { api, entryCount, messageOf, saveFile } from "../api";
import { describeLock } from "../boxes/SettingButtons";
import { useHour24 } from "../settings/hour24";
import { useNow } from "../ui/clock";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { unavailableWhen } from "../ui/unavailable";
import { logFile } from "./logFile";

/**
 * The activity log: what happened to each entry and when, newest first under
 * its day, a button that downloads it as a file and a button that clears it.
 */
export function ActivityPage() {
  const [log, setLog] = useState<ActivityResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Whether older lines are being fetched. */
  const [fetching, setFetching] = useState(false);
  /** Whether the log is being fetched for its file. */
  const [downloading, setDownloading] = useState(false);
  /** Why the last download failed. It shows under the buttons, above the lines. */
  const [downloadError, setDownloadError] = useState<string | null>(null);
  /** Whether the dialog that asks before clearing the log is open. */
  const [clearing, setClearing] = useState(false);
  const running = useRef(false);
  const saving = useRef(false);
  const hour24 = useHour24();
  // Often enough for "Today" to move on at midnight.
  const now = useNow(60_000);

  const refresh = useCallback(async () => {
    try {
      const newest = await api.listActivity();
      setLog((shown) => withNewest(shown, newest));
      setError(null);
    } catch (err) {
      setError(messageOf(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Lines written while the tab was in the background show on coming back.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refresh]);

  const showOlder = async () => {
    const oldest = log?.lines.at(-1);
    if (!oldest || running.current) return;
    running.current = true;
    setFetching(true);
    try {
      const older = await api.listActivity({ before: oldest.id });
      setLog((shown) =>
        shown && { ...older, lines: [...shown.lines, ...linesBefore(older.lines, shown.lines)] },
      );
      setError(null);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      running.current = false;
      setFetching(false);
    }
  };

  const clear = async () => {
    await api.clearActivity();
    setLog((shown) => shown && { ...shown, lines: [], more: false });
    setError(null);
  };

  /** Saves the whole log as a file: every line, and not only the ones on the page. */
  const download = async () => {
    if (saving.current) return;
    saving.current = true;
    setDownloading(true);
    setDownloadError(null);
    try {
      const whole = await wholeLog();
      if (whole.lines.length === 0) {
        // The log was cleared since the page listed it, in another tab, so
        // there is no file to save and the page empties too.
        setLog(whole);
        return;
      }
      const lines = whole.lines.map((line) => {
        const { what, detail = "" } = inWords(line.event, whole.timeZone, hour24);
        return {
          at: line.at,
          entry: line.entry?.name ?? "",
          event: what,
          detail: typeof detail === "string" ? detail : `${detail.from} → ${detail.to}`,
        };
      });
      const { name, contents } = logFile(lines, whole.timeZone, Date.now());
      saveFile(name, contents);
    } catch (err) {
      setDownloadError(messageOf(err));
    } finally {
      saving.current = false;
      setDownloading(false);
    }
  };

  const timeZone = log?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const days = daysOf(log?.lines ?? [], timeZone);
  const today = dayOf(now, timeZone);
  // With no line on the page there is nothing to download or to clear.
  const empty = days.length === 0;

  return (
    <>
      <div className="page-bar log-bar">
        <button
          type="button"
          className="btn"
          onClick={() => void download()}
          {...unavailableWhen(empty || downloading)}
        >
          Download log
        </button>
        <button
          type="button"
          className="btn"
          aria-haspopup="dialog"
          onClick={() => setClearing(true)}
          {...unavailableWhen(empty)}
        >
          Clear log
        </button>
      </div>
      <div className="log">
        <h2 className="sr-only">Activity</h2>
        {downloadError && (
          <p role="alert" className="error">
            {downloadError}
          </p>
        )}
        {log === null ? (
          !error && <p className="muted">Loading…</p>
        ) : days.length === 0 ? (
          <p className="muted">Nothing yet. What happens to your entries is listed here.</p>
        ) : (
          days.map(({ day, lines }) => (
            <section key={day} className="card log-day" aria-labelledby={`log-${day}`}>
              <h3 id={`log-${day}`} className="tag">
                {dayInWords(day, today)}
              </h3>
              <ul className="log-lines">
                {lines.map((line) => (
                  <Line key={line.id} line={line} timeZone={timeZone} hour24={hour24} />
                ))}
              </ul>
            </section>
          ))
        )}
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {log?.more && (
          <button
            type="button"
            className="btn log-older"
            onClick={() => void showOlder()}
            {...unavailableWhen(fetching)}
          >
            Show older
          </button>
        )}
      </div>
      {clearing && (
        <ConfirmDialog
          title="Clear the activity log?"
          confirmLabel="Clear log"
          danger
          onConfirm={clear}
          onClose={() => setClearing(false)}
        >
          <p>Every line will be removed and cannot be recovered.</p>
        </ConfirmDialog>
      )}
    </>
  );
}

function Line({
  line,
  timeZone,
  hour24,
}: {
  line: ActivityLine;
  timeZone: string;
  hour24: boolean;
}) {
  const { what, detail, refused = false } = inWords(line.event, timeZone, hour24);
  const at = new Date(line.at);
  return (
    <li className={refused ? "log-line is-refused" : "log-line"}>
      <time
        className="log-time"
        dateTime={line.at}
        title={at.toLocaleString(undefined, {
          timeZone,
          dateStyle: "medium",
          timeStyle: "long",
          hourCycle: hour24 ? "h23" : "h12",
        })}
      >
        {at.toLocaleTimeString(undefined, {
          timeZone,
          hour: hour24 ? "2-digit" : "numeric",
          minute: "2-digit",
          hourCycle: hour24 ? "h23" : "h12",
        })}
      </time>
      <span className="log-name">{line.entry?.name}</span>
      <span className="log-event">
        <span className="log-what">{what}</span>
        {detail && (
          <span className="log-detail">
            {typeof detail === "string" ? detail : <Change {...detail} />}
          </span>
        )}
      </span>
    </li>
  );
}

/** A setting before and after a change, each in words. */
interface Changed {
  from: string;
  to: string;
}

function Change({ from, to }: Changed) {
  return (
    <>
      {from} <span aria-hidden="true">→</span>
      <span className="sr-only">changed to</span> {to}
    </>
  );
}

/**
 * An event in a few words, with a line of detail under them for some: a
 * sentence, or a setting before and after a change. A refusal is marked, so
 * that the page can set it apart.
 */
function inWords(
  event: ActivityEvent,
  timeZone: string,
  hour24: boolean,
): { what: string; detail?: string | Changed; refused?: boolean } {
  switch (event.type) {
    case "added":
      return event.restored ? { what: "Added", detail: "Restored from a backup" } : { what: "Added" };
    case "revealed":
      return { what: "Text revealed" };
    case "textEdited":
      return { what: "Text edited" };
    case "renamed":
      return { what: "Renamed", detail: `Was “${event.from}”` };
    case "deleted":
      return { what: "Deleted" };
    case "turnedOn":
      return { what: "Turned on" };
    case "turnedOff":
      switch (event.by) {
        case "owner":
          return { what: "Turned off" };
        case "words":
          return { what: "Turned off", detail: "The random words were typed" };
        case "wait":
          return { what: "Turned off by itself", detail: "Its wait ended" };
        case "date":
          return { what: "Turned off by itself", detail: "Its date passed, which ended its lock" };
      }
    case "waitStarted":
      return { what: "Wait started", detail: `Turns off after ${formatMinutes(event.minutes)}` };
    case "waitCancelled":
      return { what: "Wait cancelled" };
    case "lockChanged":
      return {
        what: "Lock changed",
        detail: {
          from: describeLock(event.from, timeZone, hour24),
          to: describeLock(event.to, timeZone, hour24),
        },
      };
    case "lockEnded":
      return { what: "Lock ended", detail: "Its date passed" };
    case "scheduleChanged":
      return {
        what: "Schedule changed",
        detail: { from: blockedInWords(event.from), to: blockedInWords(event.to) },
      };
    case "refused": {
      const blocked = "The entry was blocked";
      const locked = "The entry was locked";
      switch (event.action) {
        case "reveal":
          return { what: "Reveal refused", detail: blocked, refused: true };
        case "editText":
          return { what: "Text edit refused", detail: blocked, refused: true };
        case "turnOff":
          return { what: "Turn-off refused", detail: locked, refused: true };
        case "setLock":
          return { what: "Lock change refused", detail: locked, refused: true };
        case "setSchedule":
          return { what: "Schedule change refused", detail: locked, refused: true };
      }
    }
    case "challengeFailed":
      return { what: "Typing challenge failed", detail: "The words did not match", refused: true };
    case "backedUp":
      return { what: "Backup made", detail: `Of ${entryCount(event.entries)}` };
    case "restored": {
      const leftOut =
        event.unreadable > 0 ? `, and left out ${event.unreadable} that could not be read` : "";
      return { what: "Backup restored", detail: `Added ${entryCount(event.added)}${leftOut}` };
    }
  }
}

/** How much of the week a schedule blocks: "Blocked 8 hours a week". */
function blockedInWords(schedule: ScheduleSummary): string {
  if (schedule.type === "always") return "Blocked at all times";
  if (schedule.minutes === 0) return "Never blocked";
  const hours = Math.floor(schedule.minutes / 60);
  const minutes = schedule.minutes % 60;
  const parts = [
    ...(hours > 0 ? [`${hours} ${hours === 1 ? "hour" : "hours"}`] : []),
    ...(minutes > 0 ? [`${minutes} ${minutes === 1 ? "minute" : "minutes"}`] : []),
  ];
  return `Blocked ${parts.join(" ")} a week`;
}

/**
 * The lines on the page with the newest from the server ahead of them. When
 * so many are new that some may be missing in between, the newest stand
 * alone. They do too when they are the whole log: lines the page still shows
 * from before the log was cleared, in another tab, then go.
 */
function withNewest(shown: ActivityResponse | null, newest: ActivityResponse): ActivityResponse {
  const first = shown?.lines[0];
  if (!shown || !first || !newest.more) return newest;
  const added = newest.lines.filter((line) => line.id > first.id);
  if (added.length === newest.lines.length && newest.more) return newest;
  return { ...shown, timeZone: newest.timeZone, lines: [...added, ...shown.lines] };
}

/**
 * Every line of the log, newest first. One request brings at most
 * ACTIVITY_PAGE_MAX lines, so older ones are asked for until none remain.
 */
async function wholeLog(): Promise<ActivityResponse> {
  let page = await api.listActivity({ limit: ACTIVITY_PAGE_MAX });
  const lines = [...page.lines];
  for (let oldest = page.lines.at(-1); page.more && oldest; oldest = page.lines.at(-1)) {
    page = await api.listActivity({ before: oldest.id, limit: ACTIVITY_PAGE_MAX });
    lines.push(...page.lines);
  }
  return { ...page, lines, more: false };
}

/** Those of `older` that come before every line in `shown`. */
function linesBefore(older: ActivityLine[], shown: ActivityLine[]): ActivityLine[] {
  const oldest = shown.at(-1);
  return oldest ? older.filter((line) => line.id < oldest.id) : older;
}

const dayFormats = new Map<string, Intl.DateTimeFormat>();

/** The calendar day of an instant in `timeZone`, as "YYYY-MM-DD". */
function dayOf(t: number, timeZone: string): string {
  let format = dayFormats.get(timeZone);
  if (!format) {
    // The Canadian form of a date is year, month, day.
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dayFormats.set(timeZone, format);
  }
  return format.format(t);
}

/** The lines under the day each was written on, keeping their order. */
function daysOf(lines: ActivityLine[], timeZone: string): { day: string; lines: ActivityLine[] }[] {
  const days: { day: string; lines: ActivityLine[] }[] = [];
  for (const line of lines) {
    const day = dayOf(Date.parse(line.at), timeZone);
    const last = days.at(-1);
    if (last?.day === day) last.lines.push(line);
    else days.push({ day, lines: [line] });
  }
  return days;
}

/**
 * A "YYYY-MM-DD" day as a heading: "Today", "Yesterday", or "Mon, Dec 7",
 * with its year if that is not this one.
 */
function dayInWords(day: string, today: string): string {
  if (day === today) return "Today";
  // Days as UTC dates: only the calendar matters here, not the time zone.
  const date = new Date(`${day}T00:00:00Z`);
  const yesterday = new Date(`${today}T00:00:00Z`);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  if (date.getTime() === yesterday.getTime()) return "Yesterday";
  return date.toLocaleDateString(undefined, {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(day.slice(0, 4) !== today.slice(0, 4) && { year: "numeric" as const }),
  });
}
