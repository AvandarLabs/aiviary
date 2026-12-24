import { describe, expect, it } from "vitest";
import { findBuildRefusal } from "../buildCommandPolicy.ts";

const REFUSAL_PATTERN = /Magpie handles Git and publishing/;

describe("build command policy for publishing", () => {
  it.each([
    "npm publish --dry-run",
    "npm pub",
    "npm --registry http://x --tag next publish",
    "npm --workspace=a publish",
    "npm -w a publish",
    "npm stage publish",
    "npm stage approve 1",
    'pnpm --filter "$PACKAGE" publish',
    "pnpm --dir x -r publish",
    "pnpm recursive publish",
    "yarn publish",
    "yarn --cwd x publish",
    "yarn workspace a npm publish",
    "yarn workspace a publish",
    "yarn workspaces foreach -A --include x npm publish",
    "cargo +nightly publish",
    "cargo --config x publish",
    "uv --directory x publish",
    "poetry -C x publish --build",
  ])("refuses the package command %s", (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
  });

  it.each([
    "docker --context c push a/b",
    "docker image push a/b",
    "docker manifest push a/b",
    "docker compose -f x.yml push web",
    "docker compose publish a/b",
    "docker-compose push",
    "podman manifest push a",
    "docker build --push -t a .",
    "docker image build --push .",
    "docker builder build --push .",
    "docker compose build --push",
    "docker buildx --builder b build --push=true .",
    "docker buildx bake --push",
    "docker bake --push",
    "docker buildx imagetools create -t a b",
    "docker buildx build -o type=registry .",
    "docker buildx build --output=type=registry,name=x .",
    "docker buildx build --output type=image,name=x,push=true .",
  ])("refuses the image command %s", (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
  });

  it.each([
    "npx -y npm publish",
    "npm exec -- npm publish",
    "pnpm exec npm publish",
    "pnpm dlx npm publish",
    "yarn exec npm publish",
    "bunx npm publish",
    "corepack pnpm publish",
    "uv run twine upload dist/*",
    "uv run --no-sync twine upload dist/*",
    "uv run --with twine twine upload dist/*",
    "uv run -m twine upload dist/*",
    "uv tool run twine upload dist/*",
    "uvx twine upload dist/*",
    "poetry run twine upload dist/*",
    "poetry run git push",
    "pipx run twine upload dist/*",
    "python -m twine upload dist/*",
    "python3.12 -W ignore -m twine upload dist/*",
    "uv run python -m twine upload dist/*",
  ])("refuses the command that a package runner starts in %s", (command) => {
    expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
  });

  it.each(["npm $COMMAND", "docker image $COMMAND", "yarn workspace a $X"])(
    "refuses the unknown subcommand in %s",
    (command) => {
      expect(findBuildRefusal(command)).toMatch(REFUSAL_PATTERN);
    },
  );

  it("asks for a literal subcommand when it cannot know it", () => {
    expect(findBuildRefusal("cargo $STEP")).toBe(
      "Blocked publishing with cargo: Magpie handles Git and publishing " +
        "during a build. If this does not publish, write the subcommand " +
        "literally instead of using an expansion.",
    );
    expect(findBuildRefusal("cargo publish")).toBe(
      "Blocked publishing with cargo: Magpie handles Git and publishing " +
        "during a build.",
    );
  });

  it.each([
    "npm",
    "npm test publish",
    "npm test -- publish",
    "npm run publish",
    "npm run $SCRIPT",
    "npm install publish",
    "npm pack --dry-run",
    'pnpm --filter "$PACKAGE" test publish',
    "pnpm -r test publish",
    "pnpm --filter publish test",
    "npm --prefix publish test",
    "uv --project publish sync",
    "docker --context push ps",
    "pnpm exec vitest run publish",
    "yarn workspace a test",
    "yarn npm audit",
    "bun run publish",
    "cargo test publish",
    "cargo -q test publish",
    "twine check dist/*",
    "gem install push",
    "uv run pytest -k publish",
    "uv run --directory services/git pytest",
    "poetry run pytest tests/git",
    "python tool.py -m git push",
    "python -m pytest tests/git",
    "docker build -t a/push .",
    "docker build --build-arg X=--push .",
    "docker run --rm image push",
    "docker run image git push",
    "docker compose up -d",
    "docker buildx build --push=false .",
    "docker buildx build -o type=local,dest=out .",
    "docker buildx build --output type=image,name=x,push=false .",
    "docker buildx build --cache-from type=registry,ref=x .",
  ])("allows %s", (command) => {
    expect(findBuildRefusal(command)).toBeUndefined();
  });
});
