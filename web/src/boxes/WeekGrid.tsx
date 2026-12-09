import { useState, type PointerEvent } from "react";
import { timeZoneOffset, WEEKDAY_NAMES, type Weekday } from "@coldbox/shared";
import { useHour24 } from "../settings/hour24";
import { CloseIcon } from "../ui/icons";
import {
  clockTime,
  DAY,
  joinSegments,
  sameSegment,
  timeOf,
  timeSpan,
  WEEK_ORDER,
  type Segment,
} from "./week";

/** A dragged edge lands on a multiple of this many minutes. */
const SNAP = 15;
/** The shortest block, in minutes, with room for its times and its delete button. */
const ROOMY = 60;
/** The hours named beside the grid. */
const HOUR_MARKS = [3, 6, 9, 12, 15, 18, 21];

/**
 * A drag under way: a new block being drawn from `anchor`, or one edge of a
 * block being moved. `at` is where the dragged edge is now, and `grab` how
 * far from that edge the pointer took hold, both in minutes.
 */
type Drag = { grab: number; at: number } & (
  | { kind: "draw"; day: Weekday; anchor: number }
  | { kind: "resize"; segment: Segment; edge: "start" | "end" }
);

interface Props {
  /** The blocks, joined (`joinSegments`). */
  segments: readonly Segment[];
  selected: Segment | null;
  onSelect: (segment: Segment | null) => void;
  /** Called with the blocks after a change, and the one among them to select. */
  onChange: (segments: Segment[], selected: Segment | null) => void;
  /** The server's time zone, which the mark for now is read in. */
  timeZone: string;
  now: number;
}

/**
 * A week to draw blocks on: a column for each day, midnight at the top.
 * Dragging on a day draws a block, dragging a block's top or bottom edge
 * resizes it, and a selected block is deleted with its button or the Delete
 * key. Blocks that come to touch or overlap become one.
 */
/**
 * A block's times, written on it. On the 12-hour clock they can be too long
 * for one line of a day's column, so the end may drop to a second line.
 */
function BlockLabel({ start, end, hour24 }: { start: number; end: number; hour24: boolean }) {
  return (
    <span className="grid-block-label">
      <span>
        {clockTime(timeOf(start), hour24)}
        {hour24 ? "–" : " –"}
      </span>
      {!hour24 && " "}
      <span>{clockTime(timeOf(end), hour24)}</span>
    </span>
  );
}

export function WeekGrid({ segments, selected, onSelect, onChange, timeZone, now }: Props) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const hour24 = useHour24();
  const dragged = drag && draggedSegment(drag);

  const wall = new Date(now + timeZoneOffset(now, timeZone));
  const today = wall.getUTCDay();
  const minuteNow = wall.getUTCHours() * 60 + wall.getUTCMinutes();

  const begin = (day: Weekday) => (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    // A block's delete button takes its own clicks.
    if (target.closest("button")) return;
    const column = event.currentTarget;
    const minute = minuteAt(column, event.clientY);
    const block = target.closest<HTMLElement>("[data-start]");
    if (block) {
      const segment = { day, start: Number(block.dataset.start), end: Number(block.dataset.end) };
      onSelect(segment);
      const { edge } = target.dataset;
      if (edge !== "start" && edge !== "end") return;
      setDrag({ kind: "resize", segment, edge, grab: segment[edge] - minute, at: segment[edge] });
    } else {
      onSelect(null);
      const at = snap(minute);
      setDrag({ kind: "draw", day, anchor: at, grab: 0, at });
    }
    // The column keeps the pointer, so the drag goes on outside it.
    column.setPointerCapture(event.pointerId);
  };

  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const at = snap(minuteAt(event.currentTarget, event.clientY) + drag.grab);
    if (at !== drag.at) setDrag({ ...drag, at });
  };

  const end = () => {
    if (!drag) return;
    setDrag(null);
    // A click that drew nothing, or an edge put back where it was.
    if (!dragged || (drag.kind === "resize" && sameSegment(dragged, drag.segment))) return;
    const rest =
      drag.kind === "resize" ? segments.filter((s) => !sameSegment(s, drag.segment)) : segments;
    const next = joinSegments([...rest, dragged]);
    const holder = next.find(
      (s) => s.day === dragged.day && s.start <= dragged.start && dragged.end <= s.end,
    );
    onChange(next, holder ?? null);
  };

  const remove = (segment: Segment) =>
    onChange(
      segments.filter((s) => !sameSegment(s, segment)),
      null,
    );

  return (
    <div
      className={drag ? "week-grid is-dragging" : "week-grid"}
      role="group"
      aria-label="Blocked hours of the week"
    >
      <div />
      {WEEK_ORDER.map((day) => (
        <div key={day} className={day === today ? "grid-head is-today" : "grid-head"}>
          {WEEKDAY_NAMES[day].slice(0, 3)}
        </div>
      ))}
      <div className="grid-hours" aria-hidden="true">
        {HOUR_MARKS.map((hour) => (
          <span key={hour} style={{ top: percent(hour * 60) }}>
            {clockTime(timeOf(hour * 60), hour24)}
          </span>
        ))}
      </div>
      {WEEK_ORDER.map((day) => (
        <div
          key={day}
          className="grid-day"
          onPointerDown={begin(day)}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={() => setDrag(null)}
        >
          {segments
            .filter((segment) => segment.day === day)
            .map((segment) => {
              const resizing = drag?.kind === "resize" && sameSegment(segment, drag.segment);
              // While an edge is dragged, the block is drawn where the drag has it.
              const { start, end } = resizing && dragged ? dragged : segment;
              const isSelected = selected !== null && sameSegment(segment, selected);
              const times = timeSpan(timeOf(start), timeOf(end), hour24);
              return (
                <div
                  key={segment.start}
                  className={isSelected ? "grid-block is-selected" : "grid-block"}
                  data-start={segment.start}
                  data-end={segment.end}
                  tabIndex={0}
                  role="group"
                  aria-label={`Blocked ${WEEKDAY_NAMES[day]} ${clockTime(timeOf(start), hour24)} to ${clockTime(timeOf(end), hour24)}`}
                  title={times}
                  style={{ top: percent(start), height: percent(end - start) }}
                  onFocus={() => onSelect(segment)}
                  onKeyDown={(event) => {
                    if (event.key !== "Delete" && event.key !== "Backspace") return;
                    event.preventDefault();
                    remove(segment);
                  }}
                >
                  <span className="grid-edge" data-edge="start" />
                  {end - start >= ROOMY && <BlockLabel start={start} end={end} hour24={hour24} />}
                  {isSelected && !drag && end - start >= ROOMY && (
                    <button
                      type="button"
                      className="grid-remove"
                      aria-label="Delete this block"
                      title="Delete this block"
                      onClick={() => remove(segment)}
                    >
                      <CloseIcon />
                    </button>
                  )}
                  <span className="grid-edge" data-edge="end" />
                </div>
              );
            })}
          {drag?.kind === "draw" && drag.day === day && dragged && (
            <div
              className="grid-block is-drawing"
              style={{ top: percent(dragged.start), height: percent(dragged.end - dragged.start) }}
            >
              <BlockLabel start={dragged.start} end={dragged.end} hour24={hour24} />
            </div>
          )}
          {day === today && <i className="grid-now" style={{ top: percent(minuteNow) }} />}
        </div>
      ))}
    </div>
  );
}

/** The block a drag has made so far, or null for a new block with no length yet. */
function draggedSegment(drag: Drag): Segment | null {
  if (drag.kind === "draw") {
    const start = Math.min(drag.anchor, drag.at);
    const end = Math.max(drag.anchor, drag.at);
    return end > start ? { day: drag.day, start, end } : null;
  }
  const { segment, edge, at } = drag;
  if (at === segment[edge]) return segment;
  // An edge stops short of the other one, so the block never turns inside out.
  return edge === "start"
    ? { ...segment, start: Math.min(at, segment.end - SNAP) }
    : { ...segment, end: Math.max(at, segment.start + SNAP) };
}

/** The minutes after midnight at height `clientY` of a day's column, not yet snapped. */
function minuteAt(column: HTMLElement, clientY: number): number {
  const box = column.getBoundingClientRect();
  return ((clientY - box.top) / box.height) * DAY;
}

function snap(minute: number): number {
  return Math.min(DAY, Math.max(0, Math.round(minute / SNAP) * SNAP));
}

function percent(minutes: number): string {
  return `${(minutes / DAY) * 100}%`;
}
