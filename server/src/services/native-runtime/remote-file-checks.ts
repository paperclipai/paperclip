/**
 * Shell checks for files and folders on a remote target. In a group of checks
 * joined by `&&`, `set -e` acts only on the last one. Every group here ends
 * with its own `|| exit`, so the script stops on the first failed check.
 */

/** Arguments: file. Exit 3 means that there is no file. */
export const READ_PROVIDER_CHECKPOINT_SCRIPT =
  'set -eu; if test ! -e "$1" && test ! -L "$1"; then exit 3; fi; test -f "$1" && test ! -L "$1" || exit 1; '
  + 'test "$(wc -c < "$1")" -le 33554432 || exit 1; base64 < "$1"';

/** Arguments: parent folder, new folder, and three folders inside it. */
export const CREATE_SETUP_DIRECTORY_SCRIPT =
  'set -eu; umask 077; mkdir -p -- "$1"; test -d "$1" && test ! -L "$1" || exit 1; mkdir -- "$2"; install -d -m 0700 "$3" "$4" "$5"';

/** Arguments: file. Exit 66 means that there is no file. */
export const READ_REFRESHED_FILE_SCRIPT =
  'set -eu; file=$1; test -f "$file" || exit 66; test ! -L "$file" || exit 1; parent=$(dirname -- "$file"); '
  + 'while test "$parent" != /; do test -d "$parent" && test ! -L "$parent" || exit 1; parent=$(dirname -- "$parent"); done; '
  + 'metadata=$(stat -c "%u %a %s" "$file" 2>/dev/null || stat -f "%u %Lp %z" "$file"); set -- $metadata; '
  + 'test "$1" = "$(id -u)" && test "$2" = 600 && test "$3" -le 65536 || exit 1; head -c 65537 -- "$file" | base64';
