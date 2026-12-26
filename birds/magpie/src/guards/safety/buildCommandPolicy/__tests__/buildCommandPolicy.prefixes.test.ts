import { describe, expect, it } from "vitest";
import { parseShellActions } from "../../parseShellActions/parseShellActions.ts";
import { findBuildRefusal } from "../buildCommandPolicy.ts";

const REFUSAL_PATTERN = /Magpie handles Git and publishing/;

/** Checks whether an ordinary launch reports a build refusal. */
function _hasOrdinaryBuildRefusal(command: string): boolean {
  return parseShellActions({ command }).some((action) => {
    return action.kind === "build-refused";
  });
}

describe("build command policy behind words in front of a command", () => {
  it.each([
    "PATH+=:/opt git push",
    'NODE_OPTIONS+=" --x" npm publish',
    "a[0]=1 git push",
    "a[0]+=1 git push",
    "a['x y']=1 git push",
    "a[b c]=1 git push",
    "A=1 b[1]=2 C+=3 git push",
    "GIT_DIR+=x git commit",
    "npm test && A+=1 gh pr create",
    "time -p A+=1 git push",
    "function f { A+=1 git push; }; f",
    "sh -c 'A+=1 git push'",
  ])("refuses the command after the assignment in %s", (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
    expect(_hasOrdinaryBuildRefusal(command)).toBe(false);
  });

  it.each([
    "env a.b=1 git push",
    "env 1=2 git push",
    "env a+=1 git push",
    "env /a=1 git push",
    "env -- -a=1 git push",
    "env -i A=1 a.b=1 nice git push",
    "env npm_config_@x:registry=y npm publish",
    "env -S 'a.b=1 git push'",
    "sudo a.b=1 git push",
    "sudo a.b=1 -u me c.d=2 git push",
    "npx env a.b=1 git push",
  ])("refuses the command after the variable in %s", (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
    expect(_hasOrdinaryBuildRefusal(command)).toBe(false);
  });

  it.each([
    "eval -- git push",
    "eval -- 'npm publish'",
    "builtin eval -- git push",
    "npx sh -c 'eval -- git push'",
    "git -P push",
    "for file do git add $file; done",
    "select file do git push; done",
    "bash -c 'for file do git add \"$file\"; done' _ a b",
  ])("refuses the command in %s", (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
    expect(_hasOrdinaryBuildRefusal(command)).toBe(false);
  });

  it.each([
    "$SUDO git push",
    "${SUDO:-} git push",
    '"$SUDO" -u me git push',
    "$(true) git push",
    "`true` npm publish",
    "$A $B A=1 git push",
    '"$@" git push',
    "nice $RUN git push",
    "pnpm exec $RUN git push",
    "$PYTHON -m twine upload dist/*",
    "> out time -l git push",
    "> out time -o log git push",
  ])("refuses the command that the first word may start in %s", (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
    expect(_hasOrdinaryBuildRefusal(command)).toBe(false);
  });

  it.each([
    "PATH+=:/opt npm test",
    "a[0]=1 git status",
    "a[b c]=1 git log",
    "env a.b=1 git diff",
    "sudo a.b=1 -u me npm test",
    "sudo /opt/a=b/tool git push",
    "eval -- git status",
    "git -P log -1",
    "git -C a -P diff",
    "for file do git log $file; done",
    "echo for file do git push",
    "$SUDO git status",
    "$SUDO npm test",
    "$HOME/bin/grep gh notes.txt",
    '"$ROOT/scripts/check" git commit',
    "'$SUDO' git push",
    "> out time -l npm test",
    "[ -d a ] && npm test",
    "uvx 'ruff[x]==1' check",
  ])("allows %s", (command) => {
    expect(findBuildRefusal(command)).toBeUndefined();
  });

  it("still reads a pinned package with extras as the tool", () => {
    expect(findBuildRefusal("uvx 'twine[x]==6' upload dist/*")).toMatch(
      REFUSAL_PATTERN,
    );
  });
});
