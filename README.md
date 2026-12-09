<p align="center">
  <img src="docs/icon.png" alt="Coldbox icon" width="128" height="128">
</p>

<h1 align="center">Coldbox</h1>

Coldbox is a web app inspired by [Pluckeye Lockbox](https://lockbox.pluckeye.net/help) that stores text entries, such as passwords or notes, and holds them back from you on terms you set in advance. It runs in a single Docker container on your own computer and never touches the network.

## Setup

Requires Docker with Compose.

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

A backup is one file that holds every entry and the encryption key. [docs/backups.md](docs/backups.md) says how to make one, how to restore one and when you need one.

## Development

Outside of Docker, Coldbox needs Node.js 24 or later.

```sh
npm ci
npm test
npm run build
DATA_DIR="$HOME/coldbox-data" HOST=127.0.0.1 npm start
```

Run this way, Coldbox has no firewall around it. It uses the system's time zone unless `TZ` is set, and port 8443 unless `PORT` is set. `npm run dev -w web` serves the frontend with hot reload and forwards API calls to a server on port 8443.

## License

MIT. See [LICENSE](LICENSE).
