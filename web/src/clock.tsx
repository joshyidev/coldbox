import { useEffect, useState } from "react";
import { instantToZonedDateTime } from "@coldbox/shared";
import { formatTime } from "./api";

/** The current time, read again every `intervalMs`. */
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** A length of time for a countdown, such as "2h 14m 09s" or "29d 8h 14m". */
export function formatCountdown(seconds: number): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (days > 0) return `${days}d ${hours}h ${pad(minutes)}m`;
  if (hours > 0) return `${hours}h ${pad(minutes)}m ${pad(rest)}s`;
  if (minutes > 0) return `${minutes}m ${pad(rest)}s`;
  return `${rest}s`;
}

/** The time left until `to` (ms since the epoch), counting down by itself. */
export function Countdown({ to }: { to: number }) {
  const [left, setLeft] = useState(() => secondsUntil(to));
  // Checked more often than once a second, so that no second is skipped; a
  // check that finds the same second changes nothing.
  useEffect(() => {
    setLeft(secondsUntil(to));
    const timer = setInterval(() => setLeft(secondsUntil(to)), 250);
    return () => clearInterval(timer);
  }, [to]);
  return (
    <span className="count" role="timer">
      {formatCountdown(left)}
    </span>
  );
}

function secondsUntil(to: number): number {
  return Math.max(0, Math.ceil((to - Date.now()) / 1000));
}

/** How far a delay lock's wait has got, as a bar that fills up. */
export function WaitBar({ endsAt, minutes }: { endsAt: number; minutes: number }) {
  const now = useNow(1000);
  const done = 1 - (endsAt - now) / (minutes * 60_000);
  return (
    <div className="bar" aria-hidden="true">
      <i style={{ width: `${Math.min(1, Math.max(0, done)) * 100}%` }} />
    </div>
  );
}

/**
 * A coming time in the server's time zone, with today and tomorrow named:
 * "Today, 6:00 PM EST", or else as `formatTime` gives it.
 */
export function formatWhen(iso: string, timeZone: string, now: number): string {
  const t = Date.parse(iso);
  const dateOf = (instant: number) => instantToZonedDateTime(instant, timeZone).slice(0, 10);
  const day =
    dateOf(t) === dateOf(now)
      ? "Today"
      : dateOf(t) === dateOf(now + 24 * 60 * 60_000)
        ? "Tomorrow"
        : null;
  if (day === null) return formatTime(iso, timeZone);
  const time = new Date(t).toLocaleTimeString(undefined, {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  return `${day}, ${time}`;
}

const AGO_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 24 * 60 * 60_000],
  ["hour", 60 * 60_000],
  ["minute", 60_000],
];

/** A past time against now: "3 days ago", "yesterday", or a date once it is weeks old. */
export function formatAgo(iso: string, now: number): string {
  const t = Date.parse(iso);
  const age = now - t;
  if (age < 60_000) return "just now";
  if (age >= 28 * 24 * 60 * 60_000) {
    const sameYear = new Date(t).getFullYear() === new Date(now).getFullYear();
    return new Date(t).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      ...(!sameYear && { year: "numeric" }),
    });
  }
  const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  for (const [unit, size] of AGO_UNITS) {
    if (age >= size) return relative.format(-Math.floor(age / size), unit);
  }
  return "just now";
}
