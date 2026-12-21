#!/bin/bash

# Pulls vendor/tronbyt to the latest upstream commit (or to the commit given
# with --sha), pins that commit in .github/workflows/deploy.yml
# (TRONBYT_APPS_SHA), and writes a fresh controller migration that brings the
# applets table in line with the manifests. Does NOT run db:migrate.
#
# The current table is rebuilt from the controller migrations, not taken from a
# git diff, so changes missed by an earlier run are still picked up. Applets are
# matched on packageName:
#   deleted  = in the table, no manifest; also removed from playlists
#   updated  = name, summary, desc, author or fileName differs
#   disabled = manifest says `broken: true`, table says enabled
#   enabled  = table says disabled, manifest no longer says broken
#   added    = has a manifest, not in the table (disabled when broken)
#
# Output (only when something changed):
#   controller/src/lib/db/migrations/<seq>_<YYYY-MM-DD>_applets_update.sql
#
# Usage:
#   npm run update                   # latest upstream commit
#   npm run update -- --sha <sha>    # specific commit (7-40 hex chars)
#
# Stage and commit vendor/tronbyt and .github/workflows/deploy.yml together.

set -eu

TARGET_SHA=""

usage() {
  echo "Usage: $0 [--sha <commit-sha>]" >&2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --sha)
      if [ "$#" -lt 2 ]; then
        echo "ERROR: --sha requires a value" >&2
        usage
        exit 1
      fi
      TARGET_SHA="$2"
      shift 2
      ;;
    --sha=*)
      TARGET_SHA="${1#--sha=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage
      exit 1
      ;;
  esac
done

if [ -n "$TARGET_SHA" ] && ! printf '%s' "$TARGET_SHA" | grep -qE '^[0-9a-fA-F]{7,40}$'; then
  echo "ERROR: --sha must be a 7-40 character hex commit SHA: $TARGET_SHA" >&2
  exit 1
fi

VENDOR_RELATIVE_PATH="vendor/tronbyt"
VENDOR_APPS_PATH="$VENDOR_RELATIVE_PATH/apps"
CONTRIB_APPS_PATH="src/contrib"
DEPLOY_WORKFLOW_RELATIVE_PATH=".github/workflows/deploy.yml"
TEMP_DIR=""

cleanupTemp() {
  if [ -n "$TEMP_DIR" ] && [ -d "$TEMP_DIR" ]; then
    rm -rf "$TEMP_DIR"
  fi
}

findInApplets() {
  local root
  for root in "$VENDOR_APPS_PATH" "$CONTRIB_APPS_PATH"; do
    [ -d "$root" ] || continue
    find "$root" -mindepth 2 -maxdepth 2 -type f "$@"
  done
}

# One JSON line per manifest, all in a single yq process.
exportManifests() {
  : > "$TEMP_DIR/manifests.jsonl"
  findInApplets -name manifest.yaml > "$TEMP_DIR/manifests.txt"
  [ -s "$TEMP_DIR/manifests.txt" ] || return 0
  tr '\n' '\0' < "$TEMP_DIR/manifests.txt" | xargs -0 yq -o=json -I=0 '{
      "dir": (filename | split("/") | .[-2]),
      "name": .name, "summary": .summary, "desc": .desc, "author": .author,
      "file": .fileName, "package": .packageName, "broken": (.broken == true)
    }' > "$TEMP_DIR/manifests.jsonl"
}

# "<applet dir>/<file>.star" per line.
exportStarFiles() {
  findInApplets -name '*.star' | sed 's#.*/\([^/]*/[^/]*\)$#\1#' > "$TEMP_DIR/stars.txt"
}

# Replay every controller migration: this is the table each device ends up with.
buildCurrentDatabase() {
  local migration
  for migration in "$MIGRATIONS_DIR"/*.sql; do
    sqlite3 -bail "$TEMP_DIR/current.sqlite" < "$migration"
  done
}

# packageName falls back to the directory name. fileName falls back to
# <dir>.star or the only .star file when it is missing or names no real file.
loadManifests() {
  sqlite3 -bail "$TEMP_DIR/current.sqlite" <<SQL
CREATE TABLE manifest_json (line TEXT);
CREATE TABLE stars (dir TEXT, file TEXT);
.mode ascii
.separator "\\037" "\\n"
.import '$TEMP_DIR/manifests.jsonl' manifest_json
.separator "/" "\\n"
.import '$TEMP_DIR/stars.txt' stars
SQL
  sqlite3 -bail "$TEMP_DIR/current.sqlite" <<'SQL'
CREATE TABLE manifest AS
SELECT dir,
       line ->> 'name' AS name,
       line ->> 'summary' AS summary,
       line ->> 'desc' AS description,
       line ->> 'author' AS author,
       line ->> 'broken' AS broken,
       coalesce(line ->> 'package', dir) AS package_name,
       coalesce(
         (SELECT file FROM stars s WHERE s.dir = m.dir AND s.file = line ->> 'file'),
         (SELECT file FROM stars s WHERE s.dir = m.dir AND s.file = m.dir || '.star'),
         (SELECT CASE WHEN count(*) = 1 THEN min(file) END FROM stars s WHERE s.dir = m.dir)
       ) AS file_name
FROM (SELECT line, line ->> 'dir' AS dir FROM manifest_json) m;

CREATE VIEW deleted AS
  SELECT package_name FROM applets WHERE package_name NOT IN (SELECT package_name FROM manifest);
CREATE VIEW updated AS
  SELECT m.* FROM manifest m JOIN applets a USING (package_name)
  WHERE m.name IS NOT a.name OR m.summary IS NOT a.summary OR m.description IS NOT a."desc"
     OR m.author IS NOT a.author OR m.file_name IS NOT a.file_name;
CREATE VIEW disabled AS
  SELECT package_name FROM manifest m JOIN applets a USING (package_name) WHERE m.broken AND NOT a.is_disabled;
CREATE VIEW enabled AS
  SELECT package_name FROM manifest m JOIN applets a USING (package_name) WHERE a.is_disabled AND NOT m.broken;
CREATE VIEW added AS
  SELECT * FROM manifest WHERE package_name NOT IN (SELECT package_name FROM applets);
SQL
}

# Stop on a manifest the applets table cannot hold; an empty tree would delete the whole library.
checkManifests() {
  local problems
  problems=$(sqlite3 "$TEMP_DIR/current.sqlite" "
    SELECT 'no applet manifests found' WHERE NOT EXISTS (SELECT 1 FROM manifest)
    UNION ALL
    SELECT dir || ': manifest.yaml needs name, summary, desc and author, and one .star file must match' FROM manifest
      WHERE name IS NULL OR summary IS NULL OR description IS NULL OR author IS NULL OR file_name IS NULL
    UNION ALL
    SELECT 'duplicate packageName: ' || package_name FROM manifest GROUP BY package_name HAVING count(*) > 1;")
  if [ -n "$problems" ]; then
    printf 'ERROR: %s\n' "$problems" >&2
    exit 1
  fi
}

# One statement per line. Values are hex-cast, so no text can break the SQL.
writeStatements() {
  sqlite3 -bail "$TEMP_DIR/current.sqlite" > "$TEMP_DIR/statements.sql" <<'SQL'
CREATE TEMP VIEW lists AS
  SELECT 'deleted' AS kind, group_concat(printf('CAST(X''%s'' AS TEXT)', hex(package_name)), ', ') AS list FROM deleted
  UNION ALL SELECT 'disabled', group_concat(printf('CAST(X''%s'' AS TEXT)', hex(package_name)), ', ') FROM disabled
  UNION ALL SELECT 'enabled', group_concat(printf('CAST(X''%s'' AS TEXT)', hex(package_name)), ', ') FROM enabled;

-- Rows that reference the applet go first: foreign keys are enforced on the device.
SELECT printf('DELETE FROM installed_applets WHERE `applet_id` IN (SELECT `id` FROM applets WHERE `package_name` IN (%s));', list)
  FROM lists WHERE kind = 'deleted' AND list IS NOT NULL;
SELECT printf('DELETE FROM applet_categories WHERE `applet` IN (%s);', list)
  FROM lists WHERE kind = 'deleted' AND list IS NOT NULL;
SELECT printf('DELETE FROM applets WHERE `package_name` IN (%s);', list)
  FROM lists WHERE kind = 'deleted' AND list IS NOT NULL;
SELECT printf('UPDATE applets SET `name` = CAST(X''%s'' AS TEXT), `summary` = CAST(X''%s'' AS TEXT), `desc` = CAST(X''%s'' AS TEXT), `author` = CAST(X''%s'' AS TEXT), `file_name` = CAST(X''%s'' AS TEXT) WHERE `package_name` = CAST(X''%s'' AS TEXT);',
    hex(name), hex(summary), hex(description), hex(author), hex(file_name), hex(package_name))
  FROM updated ORDER BY package_name;
SELECT printf('UPDATE applets SET `is_disabled` = 1 WHERE `package_name` IN (%s);', list)
  FROM lists WHERE kind = 'disabled' AND list IS NOT NULL;
SELECT printf('UPDATE applets SET `is_disabled` = 0 WHERE `package_name` IN (%s);', list)
  FROM lists WHERE kind = 'enabled' AND list IS NOT NULL;
SELECT printf('INSERT INTO applets (`name`, `summary`, `desc`, `author`, `is_official_applet`, `is_disabled`, `file_name`, `package_name`) VALUES (CAST(X''%s'' AS TEXT), CAST(X''%s'' AS TEXT), CAST(X''%s'' AS TEXT), CAST(X''%s'' AS TEXT), 0, %d, CAST(X''%s'' AS TEXT), CAST(X''%s'' AS TEXT));',
    hex(name), hex(summary), hex(description), hex(author), broken, hex(file_name), hex(package_name))
  FROM added ORDER BY package_name;
SQL
}

printChanges() {
  local kind
  echo "Detected:"
  for kind in deleted updated disabled enabled added; do
    sqlite3 "$TEMP_DIR/current.sqlite" "SELECT '  $kind: ' || count(*) FROM $kind;"
  done
  # Named in full: these change what a user can see or has installed.
  for kind in deleted disabled enabled; do
    sqlite3 "$TEMP_DIR/current.sqlite" "SELECT '$kind: ' || group_concat(package_name, ', ') FROM $kind HAVING count(*) > 0;"
  done
}

writeMigration() {
  local migration_name migration_file
  migration_name="$(date +%F)_applets_update"

  echo "Generate migration $migration_name"
  (cd "$CONTROLLER_DIR" && npm run db:generate -- --custom --name="$migration_name")

  migration_file=$(find "$MIGRATIONS_DIR" -maxdepth 1 -type f -name "*_${migration_name}.sql" | sort | tail -n 1)
  if [ -z "$migration_file" ]; then
    echo "ERROR: Generated migration file not found for $migration_name" >&2
    exit 1
  fi

  # Drizzle runs one statement per chunk, and ends its header comment without a newline.
  awk 'NR == 1 { print "" } NR > 1 { print "--> statement-breakpoint" } { print }' "$TEMP_DIR/statements.sql" >> "$migration_file"
  echo "Migration written: $migration_file"
  echo "Run \`npm run db:migrate\` from controller/ when ready."
}

pinDeployWorkflowSha() {
  local sha="$1"
  local workflow="$SCRIPT_DIR/$DEPLOY_WORKFLOW_RELATIVE_PATH"

  if ! grep -qE '^[[:space:]]*TRONBYT_APPS_SHA:[[:space:]]*[0-9a-f]{40}[[:space:]]*$' "$workflow"; then
    echo "ERROR: no 'TRONBYT_APPS_SHA: <40-hex sha>' line in $workflow" >&2
    exit 1
  fi
  # Portable in-place edit (BSD and GNU sed differ on -i).
  sed -E "s/^([[:space:]]*TRONBYT_APPS_SHA:[[:space:]]*)[0-9a-f]{40}/\\1${sha}/" "$workflow" > "$workflow.tmp"
  mv "$workflow.tmp" "$workflow"
  echo "Pinned TRONBYT_APPS_SHA=$sha in $DEPLOY_WORKFLOW_RELATIVE_PATH"
}

################################################################################

if ! command -v git &> /dev/null; then
  echo "Error: install 'git' as this is a required dependency."
  exit 1
fi
if ! command -v yq &> /dev/null; then
  echo "Error: install 'yq' as this is a required dependency."
  exit 1
fi
if ! command -v sqlite3 &> /dev/null; then
  echo "Error: install 'sqlite3' as this is a required dependency."
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENDOR_DIR="$SCRIPT_DIR/$VENDOR_RELATIVE_PATH"
CONTROLLER_DIR="$SCRIPT_DIR/../controller"
MIGRATIONS_DIR="$CONTROLLER_DIR/src/lib/db/migrations"

trap cleanupTemp EXIT

# vendor/tronbyt is a git submodule, so .git is a file (gitlink) pointing
# to the parent repo's modules directory rather than a real .git/ folder.
if [ ! -e "$VENDOR_DIR/.git" ]; then
  echo "ERROR: Vendor directory is not a git checkout: $VENDOR_DIR" >&2
  exit 1
fi

if [ ! -d "$MIGRATIONS_DIR" ]; then
  echo "ERROR: Migrations directory not found: $MIGRATIONS_DIR" >&2
  exit 1
fi

if [ -n "$TARGET_SHA" ]; then
  echo "git -C $VENDOR_RELATIVE_PATH checkout $TARGET_SHA"
  # Fetch only when the commit is not already local (fetch by SHA needs a full one).
  if ! git -C "$VENDOR_DIR" rev-parse --quiet --verify "${TARGET_SHA}^{commit}" > /dev/null; then
    git -C "$VENDOR_DIR" fetch origin
  fi
  if ! git -C "$VENDOR_DIR" rev-parse --quiet --verify "${TARGET_SHA}^{commit}" > /dev/null; then
    echo "ERROR: commit $TARGET_SHA not found in $VENDOR_RELATIVE_PATH remote" >&2
    exit 1
  fi
  git -C "$VENDOR_DIR" checkout --quiet --detach "$TARGET_SHA"
else
  echo "git submodule update --remote $VENDOR_RELATIVE_PATH"
  # Use the parent repo's submodule machinery: it fetches origin and
  # checks out the configured remote tip, which works regardless of the
  # submodule's detached-HEAD state.
  PULL_OUTPUT=$(git -C "$SCRIPT_DIR" submodule update --remote -- "$VENDOR_RELATIVE_PATH" 2>&1)
  printf '%s\n' "$PULL_OUTPUT"
fi

AFTER_COMMIT=$(git -C "$VENDOR_DIR" rev-parse HEAD)

# Keep CI on the same commit as the submodule gitlink.
pinDeployWorkflowSha "$AFTER_COMMIT"

TEMP_DIR=$(mktemp -d)
cd "$SCRIPT_DIR"
exportManifests
exportStarFiles
buildCurrentDatabase
loadManifests
checkManifests
writeStatements
printChanges

if [ ! -s "$TEMP_DIR/statements.sql" ]; then
  echo "Applets table is already up to date. Nothing to do."
  exit 0
fi

writeMigration

echo "Done."
