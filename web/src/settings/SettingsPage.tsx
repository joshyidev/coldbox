import { clockTime } from "../boxes/week";
import { BackupSettings } from "./BackupSettings";
import { setHour24, useHour24 } from "./hour24";
import { setTheme, useTheme, type Theme } from "./theme";

const THEMES: readonly [Theme, string][] = [
  ["system", "System"],
  ["light", "Light"],
  ["dark", "Dark"],
];

/**
 * The Settings page: the theme, the clock that times are written on, and
 * backups. Under them, the app's version.
 */
export function SettingsPage() {
  const theme = useTheme();
  const hour24 = useHour24();

  return (
    <div className="prefs">
      <h2 className="sr-only">Settings</h2>
      <div className="card pref">
        <label className="field">
          <span>App theme</span>
          <select value={theme} onChange={(e) => setTheme(e.target.value as Theme)}>
            {THEMES.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <div className="field">
          <span id="hour24-name">Use 24-hour time</span>
          <div className="pref-switch">
            <button
              type="button"
              role="switch"
              className="switch"
              aria-checked={hour24}
              aria-labelledby="hour24-name"
              onClick={() => setHour24(!hour24)}
            />
            {/* One in the afternoon, as the page now writes it. */}
            <span>{clockTime("13:00", hour24)}</span>
          </div>
        </div>
      </div>
      <BackupSettings />
      <p className="version">Version {__APP_VERSION__}</p>
    </div>
  );
}
