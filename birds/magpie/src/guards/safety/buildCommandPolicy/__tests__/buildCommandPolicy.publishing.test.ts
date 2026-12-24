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
    "uv --no-build-package a publish",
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
    "docker-compose publish a/b",
    "docker-compose build --push",
    "docker plugin push a/b",
    "docker model push a/b",
    "docker scout push a/b",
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
    "docker buildx build --output name=x,type=registry .",
    "docker buildx build --output=push=true,type=image .",
    "docker buildx build -o push=1,type=image,name=x .",
    "docker buildx build -oname=x,type=registry .",
    "docker buildx build --output '\"name=a,b\",type=registry' .",
    "docker buildx build --output type=registry,push=false,push=true .",
    "docker buildx bake --set '*.output=name=x,type=registry'",
    "docker buildx bake --set=app.output+=type=registry",
    "docker buildx bake --set '*.push=true'",
    "docker buildx bake --set '*.platform=x' --set=app.push=1",
    "docker build -qo type=registry,name=x .",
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
    "bunx --bun npm publish",
    "bun x npm publish",
    "pnpx npm publish",
    "uv run --isolated twine upload x",
    "uv run --all-extras twine upload x",
    "uv run --all-extras --python 3.12 twine upload x",
    "uv run --isolated --module twine upload x",
    "uv run --no-group dev twine upload x",
    "uv run --no-extra dev twine upload x",
    "uv run --no-binary-package a --no-sync twine upload x",
    "yarn workspace a exec npm publish",
    "yarn workspaces foreach -A exec git push",
    "pnpm recursive exec npm publish",
    "npx --weird env A=1 npm publish",
    "npx --weird pnpm --weird exec git push",
    "npx npm@latest publish",
    "corepack npm@10 publish",
    "pnpm dlx pnpm@^9.1.0 -r publish",
    "uvx twine@6.0.1 upload dist/*",
    "uvx 'twine[keyring]>=6' upload dist/*",
    "pipx run twine==6.0.1 upload dist/*",
    "sudo --weird npx npm@10 publish",
    "python -mtwine upload dist/*",
    "python -Im twine upload dist/*",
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
    "docker buildx build --output name=x,type=docker .",
    "docker buildx build --output type=registry,push=false .",
    "docker buildx build --label push=true --tag type=registry .",
    "docker buildx bake --set '*.output=type=docker'",
    "docker buildx bake --set '*.push=false'",
    "docker build -f push=true/Dockerfile .",
    "docker build -f Dockerfile.push .",
    "docker build --label com.x.push=true --label x.output=type=registry .",
    "bunx --bun vitest run publish",
    "npx vitest@latest run publish",
    "npx npm@latest view publish",
    "uv run --with git pytest",
    "uv run --group gh --extra hub pytest",
    "uv run --no-sync pytest tests/git",
    "uv run --no-group dev pytest tests",
    "npm --no-audit run publish",
    "docker-compose build",
    "docker-compose up publish",
    "yarn workspace a exec vitest publish",
    "uvx --from git twine check dist/*",
    "npx --package gh tool",
    "python -mpytest tests/git",
    "python -c 'import x' -m twine upload",
  ])("allows %s", (command) => {
    expect(findBuildRefusal(command)).toBeUndefined();
  });
});
