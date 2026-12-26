const _REPOSITORY = String.raw`(?<owner>[a-z0-9][\w-]*)\/(?<name>[\w.-]+?)(?:\.git)?\/?$`;

/** The forms in which Git writes an address on github.com. */
const _GITHUB_PATTERNS = [
  String.raw`^https:\/\/(?:[^/]*@)?github\.com\/`,
  String.raw`^ssh:\/\/(?:[^/]*@)?github\.com(?::\d+)?\/`,
  String.raw`^(?:[^/:@]+@)?github\.com:\/?`,
].map((start) => {
  return new RegExp(`${start}${_REPOSITORY}`, "i");
});

/** Names that are folders, not repositories. */
const _RESERVED_NAMES: ReadonlySet<string> = new Set([".", ".."]);

/** Reads `owner/name` from the address of a repository on github.com. */
export function parseGitHubRepository(address: string): string | undefined {
  const groups = _GITHUB_PATTERNS
    .map((pattern) => {
      return pattern.exec(address)?.groups;
    })
    .find((candidate) => {
      return candidate !== undefined;
    });
  const { owner, name } = groups ?? {};
  return owner === undefined || name === undefined || _RESERVED_NAMES.has(name)
    ? undefined
    : `${owner}/${name}`;
}

/** Removes the user name and password from an address with a scheme. */
export function removeCredentials(address: string): string {
  return address.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1");
}
