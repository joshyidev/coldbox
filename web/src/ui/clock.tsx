import { useEffect, useState } from "react";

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
