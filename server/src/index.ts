import { fileURLToPath } from "node:url";
import { canonicalTimeZone } from "@coldbox/shared";
import { buildApp } from "./app.ts";
import { openStorage } from "./storage.ts";

// Inside the container the server listens on every interface so Docker can
// forward the port; compose.yaml publishes it on 127.0.0.1 only.
const host = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? 8443);
const webRoot =
  process.env.WEB_ROOT ??
  fileURLToPath(new URL("../../web/dist/", import.meta.url));
// The named Docker volume is mounted here (compose.yaml).
const dataDir = process.env.DATA_DIR ?? "/data";
const timeZone = resolveTimeZone(process.env.TZ);

// Open the database and the key before listening, so a missing volume, a
// damaged key file, or entries without their key stop startup instead of
// failing on the first request.
const storage = await openStorage(dataDir, { timeZone });

const app = await buildApp({
  entries: storage.entries,
  activity: storage.activity,
  webRoot,
  logger: true,
});

// An entry turns off by itself when its delay lock's wait ends or its
// until-date lock's date passes. Saving that soon after puts it in the
// activity log when it happens, and means a restart once a wait is over does
// not undo it.
const settling = setInterval(() => {
  try {
    storage.entries.settle();
  } catch (err) {
    app.log.error({ err }, "could not save an entry that turned off by itself");
  }
}, 1000);
settling.unref();
app.addHook("onClose", async () => {
  clearInterval(settling);
  storage.db.close();
});

app.log.info(
  { keyFile: storage.key.path, entries: storage.entries.count(), timeZone },
  storage.key.created
    ? "first run: generated a new encryption key"
    : "loaded the existing encryption key",
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.log.info({ signal }, "shutting down");
    void app.close().then(() => process.exit(0));
  });
}

await app.listen({ host, port });

/**
 * The time zone schedules and time ranges follow, from `TZ` (compose.yaml).
 * Node quietly falls back to UTC for a name it does not know, which would
 * shift every one of them, so an unknown name stops startup instead. Unset,
 * it is the system's zone, which is UTC in the container.
 */
function resolveTimeZone(tz: string | undefined): string {
  if (tz === undefined || tz === "") {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  }
  const name = canonicalTimeZone(tz);
  if (name === undefined) {
    throw new Error(
      `TZ is set to "${tz}", which is not a time zone name this server knows. ` +
        "Use an IANA name such as America/New_York.",
    );
  }
  return name;
}
