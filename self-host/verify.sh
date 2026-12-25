#!/usr/bin/env bash
set -euo pipefail

# SilentSuite Self-Hosted Health Checker
# ----------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [ -f .env ]; then
  set -a; source .env; set +a
fi

echo "SilentSuite Health Check"
echo "========================"
echo ""

EXIT_CODE=0

# ── Check container states ─────────────────────────────────────────────

check_container() {
  local name="$1"
  local status
  local health

  status=$(docker inspect --format='{{.State.Status}}' "$name" 2>/dev/null || echo "not found")
  health=$(docker inspect --format='{{.State.Health.Status}}' "$name" 2>/dev/null || echo "unknown")

  if [ "$status" = "running" ] && [ "$health" = "healthy" ]; then
    echo "  [OK]    $name (running, healthy)"
  elif [ "$status" = "running" ]; then
    echo "  [WARN]  $name (running, health: $health)"
    EXIT_CODE=1
  else
    echo "  [FAIL]  $name ($status)"
    EXIT_CODE=1
  fi
}

echo "Container Status:"
check_container "silentsuite-postgres"
check_container "silentsuite-server"
if grep -qs '^  web:$' docker-compose.override.yml; then WEB_APP=yes; else WEB_APP=no; fi
if [ "$WEB_APP" = yes ]; then check_container "silentsuite-web"; fi
echo ""

# ── Check sync server endpoint ─────────────────────────────────────────

SERVER_PORT="${SERVER_PORT:-3735}"

echo "Server Endpoint:"
if curl -sf --max-time 10 "http://localhost:${SERVER_PORT}/" >/dev/null 2>&1; then
  echo "  [OK]    SilentSuite server (http://localhost:${SERVER_PORT}/)"
else
  echo "  [FAIL]  SilentSuite server (http://localhost:${SERVER_PORT}/)"
  EXIT_CODE=1
fi
if [ "$WEB_APP" = yes ]; then
  WEB_PORT="${WEB_PORT:-3736}"
  if curl -sf --max-time 10 "http://localhost:${WEB_PORT}/login" >/dev/null 2>&1; then
    echo "  [OK]    SilentSuite web app (http://localhost:${WEB_PORT}/)"
  else
    echo "  [FAIL]  SilentSuite web app (http://localhost:${WEB_PORT}/)"
    EXIT_CODE=1
  fi
fi
echo ""

if [ $EXIT_CODE -eq 0 ]; then
  echo "All checks passed!"
else
  echo "Some checks failed. Review the output above."
fi

exit $EXIT_CODE
