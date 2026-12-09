# Coldbox

Coldbox is a web app that stores text entries, such as passwords or notes, and holds them back from you on terms you set in advance. Each entry has a schedule, which says when its text is blocked, and one lock, which says when the entry can be turned off or loosened: a time range, a date, a typing challenge or a delay. It runs in a single Docker container on your own computer and never touches the network.

Coldbox is a commitment device, not a vault. You control the machine, so it cannot make an entry impossible to reach. Its job is to make getting past a lock slower and more deliberate than an impulse lasts. There is no sign-in, so anyone who can use the computer can open the app.

## Setup

You need Docker with Compose.

1. Clone this repository and open its folder.
2. In `compose.yaml`, set `TZ` to your time zone as an IANA name, such as `America/New_York`. Schedules and time range locks follow the wall clock in that zone.
3. Build and start the container:

   ```sh
   docker compose up -d --build
   ```

4. Open <http://127.0.0.1:8443>.

Coldbox starts again whenever Docker does. `docker compose down` stops it and keeps the entries. After pulling a new version, run the command in step 3 again.

- **Reach.** The port is published on `127.0.0.1` only, so no other computer can open the app.
- **Network.** The container blocks all of its own outbound traffic as it starts. That needs the `NET_ADMIN` capability, which `compose.yaml` grants; without it the container refuses to start.
- **Data.** The entries live in the Docker volume `coldbox-data`, as the database `coldbox.db` and the encryption key `coldbox.key`. The volume survives rebuilds and `docker compose down`. `docker compose down -v` deletes it, and every entry with it.
- **Restarts.** Restarting the container cancels a delay lock's running wait.
- **Trouble.** If the page does not load, `docker compose logs` says why. A `TZ` name that Coldbox does not know stops it from starting.

## Backups

A backup is one file that holds every entry, still encrypted, with its schedule and lock, and the encryption key. The activity log is not part of it.

**The file has no passphrase.** Because it carries the key, anyone who has the file can decrypt the entries in it. Keep it somewhere safe.

### Make a backup

On the Settings page, click **Download backup**. The browser saves a file named like `coldbox-backup-2026-12-09-1243.coldbox`. A backup can be made at any time, whatever is blocked or locked, and the activity log records each one.

### Restore a backup

On the Settings page, click **Choose backup file…** and pick a `.coldbox` file. Coldbox says how many entries will come in. Click **Restore** to go ahead.

- A restore adds the backup's entries as new entries. The entries already in Coldbox stay as they are, and an entry with the same name as one of them is added beside it.
- Each restored entry keeps its schedule and lock but arrives off, and stays off until you turn it on. A Timer lock whose date has already passed arrives as no lock.
- An entry that cannot be read is left out, and Coldbox says how many were. That happens when the file was changed by hand.
- Restoring is a way past any schedule or lock: a backup that holds a blocked entry brings in a readable copy of it. The activity log records each restore.

### When you need one

The key exists only in the volume. If `coldbox.key` is lost, every entry is unreadable, and a backup file is the only way to get them back. If the key file is missing while the database still holds entries, Coldbox refuses to start rather than generate a new key.

To move Coldbox to another computer, or to start again on a new volume, set it up there and restore a backup.

## Development

Outside Docker, Coldbox needs Node.js 24 or later.

```sh
npm ci
npm test
npm run build
DATA_DIR="$HOME/coldbox-data" HOST=127.0.0.1 npm start
```

Run this way, Coldbox has no firewall around it. It uses the system's time zone unless `TZ` is set, and port 8443 unless `PORT` is set. `npm run dev -w web` serves the frontend with hot reload and forwards API calls to a server on port 8443.

## License

MIT. See [LICENSE](LICENSE).
