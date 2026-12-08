# Technical notes

## Image and Compose setup

`Dockerfile` uses Node 22 Bookworm slim, sets `/app` as the working directory, installs `uprock@latest` as the non-root `node` user under `/opt/uprock-cli/base`, and adds Chromium’s headless shell. `docker-compose.yml` builds the image as `local/uprock:latest`.

`docker-compose.yml` binds host port `9876` to `127.0.0.1` by default, with `HEALTH_HOST_BIND_ADDRESS` available for an explicit override. The health server listens on `0.0.0.0` inside the container so Docker can forward requests. The Compose file leaves the Docker memory limit unset, sets `/dev/shm` to 1 GB, and mounts the named `uprock-data` volume at `/data`. Runtime-installed CLI versions live under `/opt/uprock-cli`, outside that volume. Recreating the container removes those versions; the startup check fetches the current npm version again.

## Entry point and login

`app/app.sh` is copied to `/app/app.sh`, which is the container entry point and supervisor. The Dockerfile also links it to `/usr/local/bin/app.sh`, keeping `docker compose exec uprock app.sh ...` usable. It provides these commands:

- `get-code EMAIL` requests an email code and saves the returned session ID in `/data/.uprock-login-session`.
- `post-code CODE` confirms the code, enables daemon supervision with `/data/.uprock-daemon-enabled`, checks for updates, and starts the daemon.
- `supervisor` runs the startup check, health server, log forwarder, daemon monitor, and UTC update schedule.

The login wrapper hides the CLI’s conflicting success instructions and prints the Compose command for the next step. It also reports its own daemon-start result instead of suggesting `uprock daemon install`, which is not needed inside this container.

The daemon log is `/data/.local/share/UpRock/logs/daemon.log`. The forwarder waits for this file, writes its last ten lines, then follows new lines to Docker stdout. It does not redact or filter them.

## Update flow

`app/version-check.js` reads the package version from the active prefix, asks npm for the `uprock` package’s `latest` version, compares the two with SemVer, and prints a structured result. It never installs packages itself.

`app/app.sh` performs updates as follows:

1. Check npm before the daemon starts and again at 00:00 UTC each day. The scheduler wakes at least every 30 seconds.
2. Install the exact version returned by the check into `/opt/uprock-cli/versions/<version>`. The image-baked package under `/opt/uprock-cli/base` remains available as a fallback.
3. Run npm’s install hook with a temporary `HOME` and `UPROCK_HOME`. This keeps the hook from finding or controlling the live daemon. Remove that temporary home after installation.
4. Verify the package manifest, npm wrapper, and downloaded native binary. Serialize update attempts with `flock`, then switch `/opt/uprock-cli/current` atomically.
5. Stop the old daemon, start the new one, and wait up to 30 seconds for `uprock daemon status` to succeed. If it does not, restore the previous prefix and try the previous CLI.

A registry or install failure leaves the active CLI alone. The check fails open, so the daemon can continue with its current version. A failed daily attempt is retried at the next UTC midnight unless the container restarts first. Runtime update directories are not pruned while the container runs, so they can accumulate; container recreation clears them.

The image build and runtime updater both use npm’s moving `latest` tag. Builds may therefore resolve to different versions. The updater accepts any valid SemVer version newer than the installed one, including a prerelease if npm’s `latest` tag points to one.

## Health and privacy

`app/health-server.js` serves `GET /health` on `0.0.0.0:9876` inside the container. It reports daemon, authentication, earning, browser, work, speed-test, WebSocket, event, and cgroup resource status. Event and severity counts cover the last four hours, with a 2 MiB log-read cap. The endpoint keeps up to 20 recent sanitized issue summaries and does not return raw log lines or structured payloads. Browser checks older than 90 minutes are stale.

The endpoint has no authentication. Compose publishes container port `9876` on host `127.0.0.1` by default. Set `HEALTH_HOST_BIND_ADDRESS` to another host IP to override this; remote exposure should be deliberate. The daemon logs are different: Docker receives the complete, unfiltered output as requested.

The daemon-status probe used during update rollback checks process status, not every health field. A daemon may pass that probe and later show degraded authentication, earning, browser, or network health.

## Useful commands

Run these from the repository root:

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
docker compose exec uprock app.sh help
docker compose exec uprock /opt/uprock-cli/current/bin/uprock daemon status
curl http://127.0.0.1:9876/health
docker compose logs -f uprock
sh -n app/app.sh
```

`docker compose down` removes the container but keeps `uprock-data`. `docker compose down -v` also deletes the volume and saved CLI state.

## Verification notes

The latest-tag image built and ran the CLI as UID 1000 (`node`). At verification, the image and npm’s `latest` tag both resolved to UpRock CLI `0.0.41`, so the live startup check made no update. The newer-version flow was tested with a simulated `0.0.42`: startup updated before daemon launch, the daily path performed one stop/start, and both startup and daily failures rolled back to the previous CLI. Registry failure, npm install failure, and a missing native binary also kept the fallback active.

The deployed health endpoint returned `ok` for daemon, authentication, earning, and browser checks after container recreation. The `uprock-data` volume remained mounted and the container had no restarts.

A separate four-hour observation recorded 236 successful health samples and no container restarts. Average CPU was about 0.44%, with a 22.65% peak. Average memory was about 32.10 MiB, with a 79.70 MiB peak. One WebSocket read warning recovered after six seconds; another warning just after the observation did the same. The sanitized checkpoint file is kept locally and is not included in this repository.
