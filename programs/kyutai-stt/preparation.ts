import { name, revision, prepareCommand } from "./model";

export function preparationScript(artifactSet: string): string {
  return `set -eu
umask 022
base=/export/${name}/${revision}
final="$base/${artifactSet}"
stage="$base/${artifactSet}.stage"
lock="$base/${artifactSet}.lock"
identity='${name}/${revision}/${artifactSet}'
test ! -L /export/${name}
test ! -L "$base"
mkdir -p "$base"
mkdir "$lock" || { echo 'preparation locked; inspect prior run, do not remove an active lock' >&2; exit 1; }
verify() {
  /bin/sh -eu /prep/verify.sh "$1"
}
if test -e "$final" || test -L "$final"; then
  test ! -L "$final"
  test "$(cat "$final/.complete")" = "$identity"
  verify "$final"
  rmdir "$lock"
  exit 0
fi
mkdir "$stage"
mkdir "$stage/models"
${prepareCommand}
verify "$stage/models"
printf '%s\\n' "$identity" > "$stage/models/.complete"
mv -T -n "$stage/models" "$final"
test ! -e "$stage/models"
rmdir "$lock"
`;
}
