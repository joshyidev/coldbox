import { useId, useState, type KeyboardEvent } from "react";
import { WEEKDAY_NAMES, type Schedule, type Weekday } from "@coldbox/shared";
import { messageOf } from "../api";
import { useHour24 } from "../settings/hour24";
import { useNow } from "../ui/clock";
import { PlusIcon } from "../ui/icons";
import { Modal } from "../ui/Modal";
import {
  joinSegments,
  rangesOf,
  sameSegment,
  segmentsOf,
  timeOf,
  timeSpan,
  WEEK_ORDER,
  type Segment,
} from "./week";
import { WeekGrid } from "./WeekGrid";

/** The days a block can be added to in one go. */
const DAY_CHOICES: [label: string, days: Weekday[]][] = [
  ...WEEK_ORDER.map((day): [string, Weekday[]] => [WEEKDAY_NAMES[day], [day]]),
  ["Weekdays", [1, 2, 3, 4, 5]],
  ["Weekend", [6, 0]],
  ["Every day", [...WEEK_ORDER]],
];

interface Props {
  title: string;
  /** The schedule as it is now. */
  schedule: Schedule;
  /** Whether the entry is locked, when blocked time can only be added. */
  locked: boolean;
  /** The server's time zone, which the blocks are read in. */
  timeZone: string;
  /** Saves the schedule. What it throws is shown, and the dialog stays open. */
  onSave: (schedule: Schedule) => Promise<void> | void;
  onClose: () => void;
}

/**
 * The dialog to set when an entry is blocked: at all times, or in blocks
 * drawn on a week. The server decides whether a locked entry can take the
 * change; this only draws.
 */
export function ScheduleDialog({ title, schedule, locked, timeZone, onSave, onClose }: Props) {
  const [type, setType] = useState(schedule.type);
  // Kept while "at all times" is chosen, so changing back loses nothing.
  const [segments, setSegments] = useState(() =>
    schedule.type === "weekly" ? segmentsOf(schedule.blocks) : [],
  );
  const [selected, setSelected] = useState<Segment | null>(null);
  /** The block to add by its times: an index into DAY_CHOICES, and two "HH:MM" times. */
  const [adding, setAdding] = useState({ days: 0, start: "09:00", end: "17:00" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const typeName = useId();
  // Often enough for the mark for now.
  const now = useNow(30_000);
  const hour24 = useHour24();

  const chooseType = (next: Schedule["type"]) => {
    setType(next);
    setError(null);
  };

  const change = (next: Segment[], select: Segment | null) => {
    setSegments(next);
    setSelected(select);
    setError(null);
  };

  const add = () => {
    const days = DAY_CHOICES[adding.days]?.[1] ?? [];
    // One that ends at or before its start runs past midnight, as a time range does.
    change(joinSegments([...segments, ...segmentsOf([{ ...adding, days }])]), null);
  };

  const addOnEnter = (event: KeyboardEvent) => {
    // Enter in a field would otherwise save the whole schedule.
    if (event.key !== "Enter" || !(event.target instanceof HTMLInputElement)) return;
    event.preventDefault();
    add();
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave(
        type === "always" ? { type: "always" } : { type: "weekly", blocks: rangesOf(segments) },
      );
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
      return;
    }
    onClose();
  };

  return (
    <Modal
      title={title}
      wide
      busy={busy}
      error={error}
      onSave={() => void save()}
      onClose={onClose}
    >
      <fieldset>
        <legend className="sr-only">When the entry is blocked</legend>
        <div className="choices">
          <label className="choice">
            <input
              type="radio"
              name={typeName}
              checked={type === "always"}
              onChange={() => chooseType("always")}
            />
            <b>At all times</b>
            <small>Blocked whenever the entry is on.</small>
          </label>
          <label className="choice">
            <input
              type="radio"
              name={typeName}
              checked={type === "weekly"}
              onChange={() => chooseType("weekly")}
            />
            <b>On a weekly schedule</b>
            <small>Blocked only inside the blocks drawn below, while the entry is on.</small>
          </label>
        </div>
      </fieldset>

      {type === "weekly" && (
        <>
          <p className="hint">
            Drag on a day to draw a block, and drag a block's top or bottom edge to resize it.
            Times are in {timeZone}.
          </p>
          <WeekGrid
            segments={segments}
            selected={selected}
            onSelect={setSelected}
            onChange={change}
            timeZone={timeZone}
            now={now}
          />
          <div className="actions">
            {selected ? (
              <span className="statement">
                {WEEKDAY_NAMES[selected.day]}{" "}
                {timeSpan(timeOf(selected.start), timeOf(selected.end), hour24)}
              </span>
            ) : (
              <span className="hint">
                {segments.length === 0 ? "No blocks yet." : "Select a block to delete it."}
              </span>
            )}
            <span className="spacer" />
            <button
              type="button"
              className="btn"
              disabled={selected === null}
              onClick={() =>
                selected &&
                change(
                  segments.filter((s) => !sameSegment(s, selected)),
                  null,
                )
              }
            >
              Delete block
            </button>
            <button
              type="button"
              className="btn ghost"
              disabled={segments.length === 0}
              onClick={() => change([], null)}
            >
              Remove all
            </button>
          </div>
          <div className="times" onKeyDown={addOnEnter}>
            <label className="field">
              <span>Add a block on</span>
              <select
                value={adding.days}
                onChange={(e) => setAdding({ ...adding, days: Number(e.target.value) })}
              >
                {DAY_CHOICES.map(([label], index) => (
                  <option key={label} value={index}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>From</span>
              <input
                type="time"
                value={adding.start}
                onChange={(e) => setAdding({ ...adding, start: e.target.value })}
              />
            </label>
            <label className="field">
              <span>To</span>
              <input
                type="time"
                value={adding.end}
                onChange={(e) => setAdding({ ...adding, end: e.target.value })}
              />
            </label>
            <button
              type="button"
              className="btn"
              disabled={adding.start === "" || adding.end === ""}
              onClick={add}
            >
              <PlusIcon />
              Add block
            </button>
          </div>
        </>
      )}

      {locked && (
        <p className="hint">
          The entry is locked, so blocked time can only be added, not removed.
        </p>
      )}
    </Modal>
  );
}
