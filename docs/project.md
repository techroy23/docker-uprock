# Project notes

## Purpose

This project runs the UpRock CLI and earning daemon in Docker. It handles the container setup and daemon supervision; it does not create an UpRock account or bypass email verification.

The named `uprock-data` volume stores the CLI’s login and local state under `/data`. Rebuilding or recreating the container keeps that volume unless you remove it with `docker compose down -v`.

## Login and daemon supervision

The source script, `app/app.sh`, handles login and daemon supervision. In the image, it lives at `/app/app.sh` and is linked as `app.sh` on `PATH`. Use `docker compose exec uprock app.sh get-code EMAIL` to request a login code; the wrapper prints the matching `post-code` command to run after the email arrives. It confirms the code and starts the daemon, then reports when the daemon is running. The supervisor checks the daemon every 30 seconds and tries to start it again if it stops.

The login code is passed as a process argument. Avoid submitting it on a shared machine where other users can inspect running processes.

## Automatic updates

The Docker image installs `uprock@latest` during the build. At container startup, the supervisor checks npm before launching the daemon. It checks again at 00:00 UTC each day. A newer version is installed into its own directory, then the daemon is restarted. If the new daemon does not start, the supervisor switches back to the previous CLI. Registry or install failures leave the current version in place.

The `latest` tag can change between builds, so builds are not version-reproducible. Runtime update directories are outside `/data`; container recreation removes them and the startup check downloads the latest version again. Old update directories are not pruned while a container keeps running.

## Logs and health

`docker compose logs -f uprock` shows the complete daemon log. The output is not redacted and may contain IP addresses, location details, or ticket values. Review it before sharing.

`GET /health` reports daemon, authentication, earning, browser, work, speed-test, WebSocket, and resource status. Browser results older than 90 minutes count as stale, based on the four-hour observation. The response omits raw log messages and sensitive log fields.

Inside the container, the health server listens on `0.0.0.0:9876` so Docker can forward requests. Compose binds host port `9876` to `127.0.0.1` by default. Set `HEALTH_HOST_BIND_ADDRESS` to override the host binding. The endpoint has no authentication, so expose it beyond localhost only when needed and on a trusted network.

## Current setup and limits

- The image is based on Node 22 Bookworm slim and includes Chromium’s headless shell. Alpine did not run the native daemon successfully.
- The CLI package installs as the non-root `node` user. The container has no RAM limit; `/dev/shm` has a 1 GB capacity for Chromium.
- An enabled daemon does not guarantee a specific amount of earnings. The CLI’s optional AI API key is separate from daemon login and is not needed for earning.
- Update rollback checks whether `uprock daemon status` succeeds. It does not require the full `/health` response to be healthy, so a running but degraded daemon may not trigger rollback.
- If the daily registry check fails, the next scheduled attempt is the following UTC midnight. Restarting the container triggers another startup check.

A four-hour observation was recorded during verification. Its sanitized checkpoint file is kept locally and is not included in this repository. See [technical.md](technical.md) for implementation notes and test results. Use [README.md](../README.md) to start and operate the container.
