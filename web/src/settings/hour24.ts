import { useSyncExternalStore } from "react";
import { browserSetting } from "./stored";

/** Whether the browser's language writes times on the 24-hour clock. */
function languageUses24Hours(): boolean {
  const { hourCycle } = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions();
  return hourCycle === "h23" || hourCycle === "h24";
}

// The "Use 24-hour time" setting: times as "13:00", or as "1 PM" without it.
// Until it is chosen, it is what the browser's language uses.
const setting = browserSetting<boolean>(
  "coldbox.hour24",
  (item) => (item === null ? languageUses24Hours() : item === "true"),
  (on) => String(on),
);

/** Whether times are written on the 24-hour clock, for code outside a component. */
export const hour24 = setting.get;

export const setHour24 = setting.set;

/** Whether times are written on the 24-hour clock, kept current when the setting changes. */
export function useHour24(): boolean {
  return useSyncExternalStore(setting.subscribe, setting.get);
}
