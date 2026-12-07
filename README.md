# UpRock in Docker

Run the UpRock CLI and earning daemon in a Docker container. Docker keeps the CLI’s saved state in a named volume, so rebuilding the image does not erase your login.

## Requirements

- Docker with the Compose plugin, running on your machine.
- An UpRock account and access to its email address.

## Start the container

From the project folder:

```sh
cd /root/uprock
docker compose up -d --build
docker compose ps
```

## Log in

Request a code at the email address on your UpRock account:

```sh
docker compose exec uprock app.sh get-code you@example.com
```

When the email arrives, submit its code:

```sh
docker compose exec uprock app.sh post-code 1234567
```

Replace the examples with your email address and code. The code is passed as a process argument, so do not run the command in a shared environment where other users can inspect process arguments.

## Check the daemon

```sh
docker compose exec uprock /opt/uprock-cli/current/bin/uprock daemon status
curl http://127.0.0.1:9876/health
docker compose logs -f uprock
```

The health endpoint reports daemon, login, earning, browser, and resource status. It has no authentication and listens on all network interfaces at port 9876. Keep that port away from untrusted networks.

Docker logs contain the daemon’s unfiltered output. They may include IP addresses, location details, or ticket data. Review logs before sharing them.

## Updates

The image installs `uprock@latest` at build time. The supervisor also checks for a newer version before starting the daemon and every day at 00:00 UTC. It installs updates into a separate directory and rolls back if the updated daemon fails to start.

The npm `latest` tag can move, so two image builds may contain different CLI versions. Runtime-installed versions are stored outside `/data`; recreating the container downloads the latest version again. The named data volume keeps the saved login state.

## Stop or remove the container

Stop the container and keep its data:

```sh
docker compose down
```

Start it again with `docker compose up -d`. To delete the saved state too, run:

```sh
docker compose down -v
```

The `-v` option deletes the named volume. You will need to log in again.

## Troubleshooting

- If Docker cannot connect, start Docker Desktop or the Docker service.
- If the container stops, check `docker compose ps` and `docker compose logs --tail=50 uprock`.
- If no email arrives, check your spam folder and confirm the address. You can request another code with `get-code`.
- If the code is rejected, request a fresh one and retry.

For project behavior and known limits, see [project.md](project.md). For implementation details, see [technical.md](technical.md).
