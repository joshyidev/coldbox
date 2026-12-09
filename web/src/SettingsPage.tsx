import { setTheme, useTheme, type Theme } from "./theme";

const THEMES: readonly [Theme, string][] = [
  ["system", "System"],
  ["light", "Light"],
  ["dark", "Dark"],
];

/** The Settings page. It holds the theme. */
export function SettingsPage() {
  const theme = useTheme();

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
      </div>
    </div>
  );
}
