# UpRock in Docker

Run the public, prebuilt image from GHCR. You do not need to clone this repository or build the image. The image supports `linux/amd64` and `linux/arm64`.

## Requirements

- Docker Engine or Docker Desktop.
- An UpRock account and access to its email address.

## Start the prebuilt image

```sh
docker pull ghcr.io/techroy23/docker-uprock:latest
docker volume create uprock-data
docker run -d \
  --name uprock \
  --restart unless-stopped \
  --init \
  --shm-size=1gb \
  --publish 127.0.0.1:9876:9876 \
  --env HOME=/data \
  --env UPROCK_HOME=/data \
  --env HEALTH_BIND_ADDRESS=0.0.0.0 \
  --env HEALTH_PORT=9876 \
  --volume uprock-data:/data \
  ghcr.io/techroy23/docker-uprock:latest
docker ps --filter name=uprock
```

Docker stores the UpRock login and settings in the `uprock-data` volume. The `--shm-size` option gives Chromium 1 GiB of shared memory; it does not set a container memory limit.

The host-side binding is loopback-only. Inside the container, the health server listens on its container interfaces so Docker can forward the port. To allow access from other machines, change the host IP in the `--publish` option to `0.0.0.0`; the endpoint has no authentication, so expose it only on a trusted network. Docker documents a same-local-network caveat for localhost-published ports on Engine versions older than 28.0.0.

## Log in

Request a code at the email address on your UpRock account:

```sh
docker exec uprock app.sh get-code you@example.com
```

When the email arrives, submit the code:

```sh
docker exec uprock app.sh post-code 1234567
```

Replace the examples with your account email and one-time code. After requesting a code, the wrapper prints a `docker compose exec` suggestion. Since this quick start uses `docker run`, submit the code with the `docker exec` command above instead. The code is passed as a process argument, so do not submit it on a shared machine where other users can inspect process arguments.

After a successful confirmation, expect:

```text
Login confirmed.
Checking for UpRock CLI updates...
Starting the UpRock daemon...
UpRock daemon is running.
```

## Check the daemon

```sh
docker exec uprock /opt/uprock-cli/current/bin/uprock daemon status
curl http://127.0.0.1:9876/health
docker logs -f uprock
```

The health endpoint reports daemon, login, earning, browser, and resource status. Docker logs contain unfiltered daemon output and may include IP addresses, location details, or ticket data. Review logs before sharing them.

## Updates

The supervisor checks for UpRock CLI updates when the container starts and every day at 00:00 UTC. When a new version is available, it installs it separately, switches to it, and restarts the daemon if it was running. If the new CLI cannot start the daemon, the supervisor rolls back to the previous version. You do not need to pull or redeploy the container just to update the UpRock CLI.

The GitHub Actions workflow also publishes a new `latest` image to GHCR every Sunday at 00:00 UTC. A running container does not pull that image automatically. Recreating the container is optional and only needed when you want to use a newer image build.

To refresh the image manually:

```sh
docker pull ghcr.io/techroy23/docker-uprock:latest
docker rm -f uprock
```

Then run the `docker run` command from [Start the prebuilt image](#start-the-prebuilt-image) again. The `uprock-data` volume keeps your login and settings.

## Stop or remove the container

Stop it and keep the container and data:

```sh
docker stop uprock
```

Start it again with `docker start uprock`. To remove the container but keep the saved data, run `docker rm -f uprock`.

To delete the saved login and settings too, remove the volume:

```sh
docker volume rm uprock-data
```

## Build from source

The repository's `docker-compose.yml` builds the image locally and binds the health port to `127.0.0.1` by default. Set `HEALTH_HOST_BIND_ADDRESS` in your shell or Compose `.env` file to change the host binding. Use `0.0.0.0` only when remote access is intentional; the endpoint has no authentication. The container-internal `HEALTH_BIND_ADDRESS=0.0.0.0` is separate and lets Docker forward requests. Use this path only if you want to build from source:

```sh
docker compose up -d --build
docker compose ps
```

For project behavior and known limits, see [project.md](docs/project.md). For implementation details, see [technical.md](docs/technical.md).

## Troubleshooting

- If Docker cannot connect, start Docker Desktop or the Docker service.
- If the container stops, check `docker ps -a --filter name=uprock` and `docker logs --tail=50 uprock`.
- If no email arrives, check your spam folder and confirm the address. You can request another code with `get-code`.
- If the code is rejected, request a fresh one and retry.
