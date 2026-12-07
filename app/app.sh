#!/bin/sh
set -eu

SESSION_FILE="${HOME}/.uprock-login-session"
DAEMON_ENABLED_FILE="${HOME}/.uprock-daemon-enabled"
DAEMON_LOG_FILE="${HOME}/.local/share/UpRock/logs/daemon.log"
UPROCK_UPDATE_ROOT="${UPROCK_UPDATE_ROOT:-/opt/uprock-cli}"
UPROCK_BASE_PREFIX="${UPROCK_BASE_PREFIX:-/usr/local}"
UPROCK_ACTIVE_PREFIX_LINK="${UPROCK_UPDATE_ROOT}/current"
UPROCK_UPDATE_LOCK_FILE="${UPROCK_UPDATE_ROOT}/update.lock"
HEALTH_SERVER_PID=""
LOG_FORWARDER_PID=""
SCHEDULER_SLEEP_PID=""
UPROCK_STARTUP_UPDATE_APPLIED=false
UPROCK_STARTUP_PREVIOUS_PREFIX=""
UPROCK_STARTUP_PREVIOUS_VERSION=""
UPROCK_STARTUP_TARGET_VERSION=""

show_usage() {
  printf 'Usage: %s get-code EMAIL | post-code CODE | supervisor | health-server | help\n' "$0" >&2
}

initialize_uprock_path() {
  mkdir -p "${UPROCK_UPDATE_ROOT}/versions"
  if [ ! -x "${UPROCK_ACTIVE_PREFIX_LINK}/bin/uprock" ]; then
    temporary_prefix_link="${UPROCK_UPDATE_ROOT}/current.new.$$"
    rm -f "$temporary_prefix_link"
    ln -s "$UPROCK_BASE_PREFIX" "$temporary_prefix_link"
    mv -Tf "$temporary_prefix_link" "$UPROCK_ACTIVE_PREFIX_LINK"
  fi

  PATH="${UPROCK_ACTIVE_PREFIX_LINK}/bin:${PATH}"
  UPROCK_ACTIVE_PREFIX_LINK="$UPROCK_ACTIVE_PREFIX_LINK"
  export PATH UPROCK_ACTIVE_PREFIX_LINK
}

read_json_field() {
  json_record="$1"
  field_name="$2"
  printf '%s' "$json_record" | node -e '
    let inputText = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { inputText += chunk; });
    process.stdin.on("end", () => {
      const parsedRecord = JSON.parse(inputText);
      const fieldValue = parsedRecord[process.argv[1]];
      if (fieldValue !== null && fieldValue !== undefined) {
        process.stdout.write(String(fieldValue));
      }
    });
  ' "$field_name"
}

acquire_uprock_update_lock() {
  if ! command -v flock >/dev/null 2>&1; then
    printf 'UpRock update skipped: flock is unavailable.\n' >&2
    return 1
  fi

  exec 9>"$UPROCK_UPDATE_LOCK_FILE"
  if ! flock -w 180 9; then
    exec 9>&-
    printf 'UpRock update skipped: another update did not finish within 180 seconds.\n' >&2
    return 1
  fi
}

release_uprock_update_lock() {
  flock -u 9 2>/dev/null || true
  exec 9>&-
}

run_uprock_version_check() {
  if ! UPROCK_VERSION_CHECK_RESULT="$(node /app/version-check.js 2>/dev/null)"; then
    UPROCK_VERSION_CHECK_RESULT='{"event":"UPROCK_VERSION_CHECK","status":"unavailable","currentVersion":null,"latestVersion":null,"updateAvailable":null,"mode":"check_only","reason":"checker_failed"}'
  fi

  printf '%s\n' "$UPROCK_VERSION_CHECK_RESULT"
  UPROCK_UPDATE_CHECK_STATUS="$(read_json_field "$UPROCK_VERSION_CHECK_RESULT" status)"
  UPROCK_UPDATE_CHECK_CURRENT_VERSION="$(read_json_field "$UPROCK_VERSION_CHECK_RESULT" currentVersion)"
  UPROCK_UPDATE_CHECK_LATEST_VERSION="$(read_json_field "$UPROCK_VERSION_CHECK_RESULT" latestVersion)"
  UPROCK_UPDATE_CHECK_AVAILABLE="$(read_json_field "$UPROCK_VERSION_CHECK_RESULT" updateAvailable)"
}

install_uprock_version() {
  requested_uprock_version="$1"
  requested_version_prefix="${UPROCK_UPDATE_ROOT}/versions/${requested_uprock_version}"
  requested_package_manifest="${requested_version_prefix}/lib/node_modules/uprock/package.json"
  requested_native_binary="${requested_version_prefix}/lib/node_modules/uprock/bin/uprock"

  if [ -x "${requested_version_prefix}/bin/uprock" ] \
    && [ -x "$requested_native_binary" ] \
    && [ -s "$requested_package_manifest" ]; then
    existing_uprock_version="$(node -e 'process.stdout.write(require(process.argv[1]).version)' "$requested_package_manifest" 2>/dev/null || true)"
    if [ "$existing_uprock_version" = "$requested_uprock_version" ]; then
      return 0
    fi
  fi

  active_uprock_prefix="$(readlink -f "$UPROCK_ACTIVE_PREFIX_LINK" 2>/dev/null || true)"
  if [ -e "$requested_version_prefix" ]; then
    if [ "$active_uprock_prefix" = "$requested_version_prefix" ]; then
      printf 'Active UpRock prefix is incomplete; refusing to replace it in place.\n' >&2
      return 1
    fi
    rm -rf "$requested_version_prefix"
  fi

  postinstall_isolation_home="${requested_version_prefix}/.postinstall-home"
  mkdir -p "${requested_version_prefix}/lib" "$postinstall_isolation_home"
  printf 'Installing UpRock CLI %s into its isolated version directory.\n' "$requested_uprock_version"
  if ! HOME="$postinstall_isolation_home" UPROCK_HOME="$postinstall_isolation_home" \
    timeout 180s npm install --global --prefix "$requested_version_prefix" --omit=dev --no-audit --no-fund "uprock@${requested_uprock_version}"; then
    rm -rf "$postinstall_isolation_home"
    printf 'UpRock CLI installation failed for version %s; keeping the active version.\n' "$requested_uprock_version" >&2
    return 1
  fi
  rm -rf "$postinstall_isolation_home"

  installed_uprock_version="$(node -e 'process.stdout.write(require(process.argv[1]).version)' "$requested_package_manifest" 2>/dev/null || true)"
  if [ "$installed_uprock_version" != "$requested_uprock_version" ] \
    || [ ! -x "${requested_version_prefix}/bin/uprock" ] \
    || [ ! -x "$requested_native_binary" ]; then
    printf 'UpRock CLI installation verification failed for version %s; keeping the active version.\n' "$requested_uprock_version" >&2
    return 1
  fi
}

activate_uprock_prefix() {
  prefix_to_activate="$1"
  if [ ! -x "${prefix_to_activate}/bin/uprock" ]; then
    printf 'Cannot activate UpRock prefix; executable is missing.\n' >&2
    return 1
  fi

  temporary_prefix_link="${UPROCK_UPDATE_ROOT}/current.new.$$"
  rm -f "$temporary_prefix_link"
  ln -s "$prefix_to_activate" "$temporary_prefix_link"
  if ! mv -Tf "$temporary_prefix_link" "$UPROCK_ACTIVE_PREFIX_LINK"; then
    rm -f "$temporary_prefix_link"
    printf 'Could not switch the active UpRock version link.\n' >&2
    return 1
  fi
}

apply_startup_uprock_update() {
  if ! acquire_uprock_update_lock; then
    return 0
  fi

  run_uprock_version_check
  if [ "$UPROCK_UPDATE_CHECK_AVAILABLE" = 'true' ]; then
    previous_uprock_prefix="$(readlink -f "$UPROCK_ACTIVE_PREFIX_LINK")"
    new_version_prefix="${UPROCK_UPDATE_ROOT}/versions/${UPROCK_UPDATE_CHECK_LATEST_VERSION}"
    if install_uprock_version "$UPROCK_UPDATE_CHECK_LATEST_VERSION" \
      && activate_uprock_prefix "$new_version_prefix"; then
      UPROCK_STARTUP_UPDATE_APPLIED=true
      UPROCK_STARTUP_PREVIOUS_PREFIX="$previous_uprock_prefix"
      UPROCK_STARTUP_PREVIOUS_VERSION="$UPROCK_UPDATE_CHECK_CURRENT_VERSION"
      UPROCK_STARTUP_TARGET_VERSION="$UPROCK_UPDATE_CHECK_LATEST_VERSION"
      printf '{"event":"UPROCK_AUTO_UPDATE","status":"updated","trigger":"startup","previousVersion":"%s","currentVersion":"%s","daemonRestarted":false}\n' \
        "$UPROCK_UPDATE_CHECK_CURRENT_VERSION" "$UPROCK_UPDATE_CHECK_LATEST_VERSION"
    else
      printf '{"event":"UPROCK_AUTO_UPDATE","status":"failed","trigger":"startup","previousVersion":"%s","targetVersion":"%s","daemonRestarted":false}\n' \
        "$UPROCK_UPDATE_CHECK_CURRENT_VERSION" "$UPROCK_UPDATE_CHECK_LATEST_VERSION"
    fi
  fi

  release_uprock_update_lock
}

rollback_startup_uprock_update() {
  update_trigger="$1"
  if [ "$UPROCK_STARTUP_UPDATE_APPLIED" != true ]; then
    return 0
  fi

  if ! activate_uprock_prefix "$UPROCK_STARTUP_PREVIOUS_PREFIX"; then
    printf '{"event":"UPROCK_AUTO_UPDATE","status":"rollback_failed","trigger":"%s","previousVersion":"%s","targetVersion":"%s"}\n' \
      "$update_trigger" "$UPROCK_STARTUP_PREVIOUS_VERSION" "$UPROCK_STARTUP_TARGET_VERSION"
    return 1
  fi

  UPROCK_STARTUP_UPDATE_APPLIED=false
  printf '{"event":"UPROCK_AUTO_UPDATE","status":"rolled_back","trigger":"%s","previousVersion":"%s","targetVersion":"%s"}\n' \
    "$update_trigger" "$UPROCK_STARTUP_PREVIOUS_VERSION" "$UPROCK_STARTUP_TARGET_VERSION"
}

stop_uprock_daemon_and_wait() {
  previous_uprock_executable="$1"
  "$previous_uprock_executable" daemon stop >/dev/null 2>&1 || true

  stop_attempt=0
  while [ "$stop_attempt" -lt 30 ]; do
    if ! "$previous_uprock_executable" daemon status >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
    stop_attempt=$((stop_attempt + 1))
  done

  return 1
}

start_uprock_daemon_and_wait() {
  daemon_executable="$1"
  if ! "$daemon_executable" daemon start; then
    return 1
  fi

  start_attempt=0
  while [ "$start_attempt" -lt 30 ]; do
    if "$daemon_executable" daemon status >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
    start_attempt=$((start_attempt + 1))
  done

  return 1
}

apply_daily_uprock_update() {
  if ! acquire_uprock_update_lock; then
    return 0
  fi

  run_uprock_version_check
  if [ "$UPROCK_UPDATE_CHECK_AVAILABLE" != 'true' ]; then
    release_uprock_update_lock
    return 0
  fi

  latest_uprock_version="$UPROCK_UPDATE_CHECK_LATEST_VERSION"
  previous_uprock_prefix="$(readlink -f "$UPROCK_ACTIVE_PREFIX_LINK")"
  previous_uprock_executable="$(readlink -f "$(command -v uprock)")"
  daemon_was_running=false
  if uprock daemon status >/dev/null 2>&1; then
    daemon_was_running=true
  fi

  new_uprock_prefix="${UPROCK_UPDATE_ROOT}/versions/${latest_uprock_version}"
  if ! install_uprock_version "$latest_uprock_version"; then
    printf '{"event":"UPROCK_AUTO_UPDATE","status":"install_failed","trigger":"daily_utc","previousVersion":"%s","targetVersion":"%s","daemonRestarted":false}\n' \
      "$UPROCK_UPDATE_CHECK_CURRENT_VERSION" "$latest_uprock_version"
    release_uprock_update_lock
    return 0
  fi

  if [ "$daemon_was_running" = true ] && ! stop_uprock_daemon_and_wait "$previous_uprock_executable"; then
    printf 'Daily UpRock update deferred: daemon did not stop cleanly; the active CLI was not switched.\n' >&2
    release_uprock_update_lock
    return 0
  fi

  if ! activate_uprock_prefix "$new_uprock_prefix"; then
    if [ "$daemon_was_running" = true ]; then
      "$previous_uprock_executable" daemon start >/dev/null 2>&1 || true
    fi
    release_uprock_update_lock
    return 0
  fi

  daemon_should_run=false
  if [ "$daemon_was_running" = true ] || [ -f "$DAEMON_ENABLED_FILE" ]; then
    daemon_should_run=true
  fi

  if [ "$daemon_should_run" = true ] && ! start_uprock_daemon_and_wait uprock; then
    activate_uprock_prefix "$previous_uprock_prefix" || true
    if ! start_uprock_daemon_and_wait "$previous_uprock_executable"; then
      printf 'UpRock CLI update rollback completed, but the previous daemon could not be restarted.\n' >&2
    fi
    printf '{"event":"UPROCK_AUTO_UPDATE","status":"restart_failed_rolled_back","trigger":"daily_utc","previousVersion":"%s","targetVersion":"%s","daemonRestarted":false}\n' \
      "$UPROCK_UPDATE_CHECK_CURRENT_VERSION" "$latest_uprock_version"
    release_uprock_update_lock
    return 0
  fi

  printf '{"event":"UPROCK_AUTO_UPDATE","status":"updated","trigger":"daily_utc","previousVersion":"%s","currentVersion":"%s","daemonRestarted":%s}\n' \
    "$UPROCK_UPDATE_CHECK_CURRENT_VERSION" "$latest_uprock_version" "$daemon_should_run"
  release_uprock_update_lock
}

request_login_code() {
  if [ "$#" -ne 1 ] || [ -z "$1" ]; then
    show_usage
    return 2
  fi

  email_address="$1"
  printf 'Requesting a login code...\n'
  request_diagnostic_file="$(mktemp)"
  if ! session_identifier="$(uprock auth request --email "$email_address" 2>"$request_diagnostic_file")"; then
    cat "$request_diagnostic_file" >&2
    rm -f "$request_diagnostic_file"
    unset email_address session_identifier
    return 1
  fi
  if [ -z "$session_identifier" ]; then
    cat "$request_diagnostic_file" >&2
    rm -f "$request_diagnostic_file"
    printf 'Error: UpRock returned an empty session ID.\n' >&2
    unset email_address session_identifier
    return 1
  fi
  rm -f "$request_diagnostic_file"

  umask 077
  temporary_session_file="${SESSION_FILE}.tmp"
  printf '%s\n' "$session_identifier" > "$temporary_session_file"
  mv "$temporary_session_file" "$SESSION_FILE"
  unset email_address session_identifier
  printf 'Login code requested. Check your email, then run:\n'
  printf '  docker compose exec uprock app.sh post-code CODE\n'
}

submit_login_code() {
  if [ "$#" -ne 1 ] || [ -z "$1" ]; then
    show_usage
    return 2
  fi
  if [ ! -s "$SESSION_FILE" ]; then
    printf 'Error: No saved login session. Run docker compose exec uprock app.sh get-code EMAIL first.\n' >&2
    return 1
  fi

  IFS= read -r session_identifier < "$SESSION_FILE"
  verification_code="$1"
  if ! uprock auth confirm --session "$session_identifier" --code "$verification_code" >/dev/null 2>&1; then
    unset verification_code session_identifier
    printf 'Login confirmation failed. Check the code or request a fresh one with get-code.\n' >&2
    return 1
  fi

  unset verification_code session_identifier
  rm -f "$SESSION_FILE"
  : > "$DAEMON_ENABLED_FILE"
  printf 'Login confirmed.\n'
  printf 'Checking for UpRock CLI updates...\n'
  apply_startup_uprock_update >/dev/null
  printf 'Starting the UpRock daemon...\n'
  if ! start_uprock_daemon_and_wait uprock >/dev/null 2>&1; then
    if [ "$UPROCK_STARTUP_UPDATE_APPLIED" = true ]; then
      rollback_startup_uprock_update 'post_code' >/dev/null || true
      if start_uprock_daemon_and_wait uprock >/dev/null 2>&1; then
        printf 'UpRock daemon is running with the previous CLI version.\n'
        return 0
      fi
    fi
    printf 'Error: UpRock daemon did not start. Check docker compose logs --tail=50 uprock.\n' >&2
    return 1
  fi
  UPROCK_STARTUP_UPDATE_APPLIED=false
  printf 'UpRock daemon is running.\n'
}

start_log_forwarder() {
  (
    while [ ! -f "$DAEMON_LOG_FILE" ]; do
      sleep 2
    done
    printf 'Forwarding complete UpRock daemon logs to container output.\n'
    exec tail -n 10 -F "$DAEMON_LOG_FILE"
  ) &
  LOG_FORWARDER_PID=$!
}

start_health_server() {
  node /app/health-server.js &
  HEALTH_SERVER_PID=$!
}

stop_background_processes() {
  printf 'Shutdown requested; stopping background services...\n'
  if [ -n "$SCHEDULER_SLEEP_PID" ]; then
    kill "$SCHEDULER_SLEEP_PID" 2>/dev/null || true
  fi
  if [ -n "$HEALTH_SERVER_PID" ]; then
    kill "$HEALTH_SERVER_PID" 2>/dev/null || true
  fi
  if [ -n "$LOG_FORWARDER_PID" ]; then
    kill "$LOG_FORWARDER_PID" 2>/dev/null || true
  fi
  uprock daemon stop >/dev/null 2>&1 || true
  exit 0
}

restart_failed_background_processes() {
  if [ -n "$HEALTH_SERVER_PID" ] && ! kill -0 "$HEALTH_SERVER_PID" 2>/dev/null; then
    printf 'Health server stopped; restarting it.\n' >&2
    start_health_server
  fi
  if [ -n "$LOG_FORWARDER_PID" ] && ! kill -0 "$LOG_FORWARDER_PID" 2>/dev/null; then
    printf 'Log forwarder stopped; restarting it.\n' >&2
    start_log_forwarder
  fi
}

run_supervisor() {
  if [ "$#" -ne 0 ]; then
    show_usage
    return 2
  fi

  trap stop_background_processes TERM INT
  printf 'Checking npm for UpRock CLI updates before daemon startup.\n'
  apply_startup_uprock_update
  printf 'UpRock container ready. Use app.sh get-code EMAIL to authenticate.\n'
  start_log_forwarder
  start_health_server

  current_epoch="$(date -u +%s)"
  next_daily_update_epoch="$(( (current_epoch / 86400 + 1) * 86400 ))"

  while true; do
    restart_failed_background_processes

    current_epoch="$(date -u +%s)"
    if [ "$current_epoch" -ge "$next_daily_update_epoch" ]; then
      next_daily_update_epoch="$(( (current_epoch / 86400 + 1) * 86400 ))"
      apply_daily_uprock_update || true
    fi

    if [ -f "$DAEMON_ENABLED_FILE" ]; then
      if uprock daemon status >/dev/null 2>&1; then
        UPROCK_STARTUP_UPDATE_APPLIED=false
      else
        printf 'UpRock daemon is not running; attempting to start it.\n'
        if start_uprock_daemon_and_wait uprock; then
          UPROCK_STARTUP_UPDATE_APPLIED=false
        elif uprock daemon status >/dev/null 2>&1; then
          UPROCK_STARTUP_UPDATE_APPLIED=false
        elif [ "$UPROCK_STARTUP_UPDATE_APPLIED" = true ]; then
          rollback_startup_uprock_update 'startup_daemon_start' || true
          if ! start_uprock_daemon_and_wait uprock; then
            printf 'Daemon start failed with both the new and previous CLI versions; will retry in 30 seconds.\n' >&2
          else
            printf 'Previous CLI version started after startup update rollback.\n'
          fi
        else
          printf 'Daemon start failed; will retry in 30 seconds.\n' >&2
        fi
      fi
    fi

    current_epoch="$(date -u +%s)"
    seconds_until_daily_update="$((next_daily_update_epoch - current_epoch))"
    sleep_seconds=30
    if [ "$seconds_until_daily_update" -lt "$sleep_seconds" ]; then
      sleep_seconds="$seconds_until_daily_update"
    fi
    if [ "$sleep_seconds" -lt 1 ]; then
      sleep_seconds=1
    fi

    sleep "$sleep_seconds" &
    SCHEDULER_SLEEP_PID=$!
    wait "$SCHEDULER_SLEEP_PID" || true
    SCHEDULER_SLEEP_PID=""
  done
}

initialize_uprock_path

command_name="${1:-supervisor}"
if [ "$#" -gt 0 ]; then
  shift
fi

case "$command_name" in
  get-code)
    request_login_code "$@"
    ;;
  post-code)
    submit_login_code "$@"
    ;;
  supervisor)
    run_supervisor "$@"
    ;;
  health-server)
    if [ "$#" -ne 0 ]; then
      show_usage
      exit 2
    fi
    exec node /app/health-server.js
    ;;
  help|-h|--help)
    show_usage
    ;;
  *)
    show_usage
    exit 2
    ;;
esac
