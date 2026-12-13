#!/bin/sh
# Migrates the database, creates the demo's admin users (throwaway passwords from docker-compose.yml), and starts Medusa.
set -e
npx medusa db:migrate
for user in "$DEMO_ALICE_EMAIL:$DEMO_ALICE_PASSWORD" "$DEMO_CAROL_EMAIL:$DEMO_CAROL_PASSWORD" "$DEMO_BOB_EMAIL:$DEMO_BOB_PASSWORD"; do
  npx medusa user -e "${user%%:*}" -p "${user#*:}" || echo "User ${user%%:*} already exists."
done
exec npx medusa develop
