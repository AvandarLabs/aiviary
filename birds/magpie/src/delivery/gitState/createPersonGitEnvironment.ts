/**
 * Variables that point Git at another repository or change what it prints.
 *
 * A hook or alias that started Magpie can have set them for its own work.
 */
const _DROPPED_VARIABLES: ReadonlySet<string> = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_DIR",
  "GIT_EXTERNAL_DIFF",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
]);

const _TRACE_PREFIX = "GIT_TRACE";

/**
 * Drops what points Git at another repository, and every missing value.
 */
export function dropGitOverrides(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) => {
      return value === undefined || _DROPPED_VARIABLES.has(name)
        ? []
        : [[name, value] as const];
    }),
  );
}

/**
 * Creates the environment of a read that must see Git as the person does.
 *
 * Their settings decide which files are ignored, how line endings and filters
 * turn a file into what is committed, and where a push goes. Git still takes no
 * lock, asks nothing, fetches nothing, and prints untranslated messages.
 */
export function createPersonGitEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const inheritedEntries = Object.entries(dropGitOverrides(env)).filter(
    ([name]) => {
      return !name.startsWith(_TRACE_PREFIX);
    },
  );
  return {
    ...Object.fromEntries(inheritedEntries),
    LC_ALL: "C",
    LANG: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
}
