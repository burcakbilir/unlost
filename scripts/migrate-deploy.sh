#!/bin/sh
# Runs pending Prisma migrations during a Vercel build, but only where it's safe.
#
# - Production (VERCEL_ENV=production): always.
# - Preview: only when ALLOW_PREVIEW_MIGRATIONS=true is set in Vercel's Preview
#   environment. Set it once previews have their own database (a Neon branch).
#   Without it, a pull request's migration could reach the production database
#   before the PR is merged.
# - Anything else (local builds, CI): skipped. Locally use `prisma migrate dev`.
set -e

# Neon scales an idle database to zero, and the first connection while it wakes
# up can fail with P1001 ("can't reach database server"). Retry only that error:
# any other failure (a broken migration, a held lock) must stop the build at once.
migrate_deploy() {
  attempt=1
  while :; do
    log=$(mktemp)
    # Output goes to a file, not through a pipe, so the exit code is Prisma's.
    if npx prisma migrate deploy >"$log" 2>&1; then
      cat "$log"; rm -f "$log"
      return 0
    fi
    cat "$log"
    if grep -q "P1001" "$log" && [ "$attempt" -lt 3 ]; then
      rm -f "$log"
      echo "Database not reachable yet (P1001), retrying in 5 s (attempt $attempt of 3)."
      attempt=$((attempt + 1))
      sleep 5
      continue
    fi
    rm -f "$log"
    return 1
  done
}

case "$VERCEL_ENV" in
  production)
    echo "Production build: applying migrations."
    migrate_deploy
    ;;
  preview)
    if [ "$ALLOW_PREVIEW_MIGRATIONS" = "true" ]; then
      echo "Preview build with its own database: applying migrations."
      migrate_deploy
    else
      echo "Preview build: skipping migrations (ALLOW_PREVIEW_MIGRATIONS is not true)."
    fi
    ;;
  *)
    echo "Not a Vercel production or preview build: skipping migrations."
    ;;
esac
