#!/usr/bin/env bash
# Запускает PROF MEETING AI с ключом RouterAI из macOS Keychain (схема prof/*).
# Значение ключа не выводится, не пишется на диск и не попадает в Git.
#
# Использование:
#   bash scripts/dev.sh            # npm run dev с ключом из Keychain
#   bash scripts/dev.sh npm run start
# Если переменная ROUTERAI_API_KEY уже задана в окружении — используется она.
set -euo pipefail

if [ -z "${ROUTERAI_API_KEY:-}" ]; then
  key="$(security find-generic-password -s prof/routerai -w 2>/dev/null || true)"
  if [ -z "$key" ]; then
    echo "Нет ключа RouterAI. Выполните в терминале: prof-key set routerai" >&2
    exit 1
  fi
  export ROUTERAI_API_KEY="$key"
fi

if [ "$#" -gt 0 ]; then
  exec "$@"
fi
exec npm run dev
