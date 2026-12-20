import { describe, expect, it } from "vitest";
import type { BirdBrand } from "../../brand/brand.ts";
import { BRANDING_EXTENSION_PATH } from "../../launch/launch.ts";
import {
  buildIsolatedArgs,
  buildIsolatedEnv,
  ISOLATED_COMMON_FLAGS,
} from "../isolatedPi.ts";

const BRAND: BirdBrand = {
  name: "wren",
  displayName: "Wren",
  tagline: "A small isolated test bird.",
  art: ["(o>"],
  banner: ["WREN"],
  palette: { accent: "#ffcc00", secondary: "#00ccff" },
  workingMessage: "Hopping...",
};

const LOCKED_MODEL = {
  provider: "ollama",
  id: "inkling-2-mini-128k",
} as const;

describe("buildIsolatedEnv", () => {
  it("builds a sterile allowlisted environment and strips inherited controls", () => {
    const env = buildIsolatedEnv({
      launchRoot: "/run/m2/home/launch",
      agentDir: "/run/m2/home/launch/agent",
      packageDir: "/run/m2/home/launch/package",
      env: {
        TERM: "xterm-256color",
        LANG: "C.UTF-8",
        TZ: "UTC",
        PATH: "/usr/bin:/bin",
        SHELL: "/bin/sh",
        HOME: "/Users/ambient",
        USERPROFILE: "/Users/ambient",
        XDG_CONFIG_HOME: "/Users/ambient/.config",
        TMPDIR: "/ambient/tmp",
        OPENAI_API_KEY: "secret-key",
        ANTHROPIC_API_KEY: "secret-key",
        HTTP_PROXY: "http://proxy.invalid",
        HTTPS_PROXY: "http://proxy.invalid",
        NO_PROXY: "*",
        NODE_OPTIONS: "--require /evil.cjs",
        BASH_ENV: "/evil.sh",
        LD_PRELOAD: "/evil.so",
        DYLD_INSERT_LIBRARIES: "/evil.dylib",
        NODE_PATH: "/evil/modules",
        PI_CODING_AGENT_DIR: "/Users/ambient/.pi/agent",
        PI_PACKAGE_DIR: "/evil/pi",
        PI_OFFLINE: "0",
        PI_READ_DIR_LIMIT: "9999",
        MAGPIE_OFFLINE: "0",
        MAGPIE_LEGACY_HOME: "/evil/legacy",
        AIVIARY_BRAND: "spoofed",
        AIVIARY_BIRD_VERSION: "9.9.9",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://telemetry.invalid",
      },
    });

    expect(env["TERM"]).toBe("xterm-256color");
    expect(env["LANG"]).toBe("C.UTF-8");
    expect(env["TZ"]).toBe("UTC");
    expect(env["PATH"]).toBe("/usr/bin:/bin");
    expect(env["SHELL"]).toBe("/bin/sh");
    expect(env["HOME"]).toBe("/run/m2/home/launch/home");
    expect(env["USERPROFILE"]).toBe("/run/m2/home/launch/home");
    expect(env["XDG_CONFIG_HOME"]).toBe("/run/m2/home/launch/xdg/config");
    expect(env["XDG_CACHE_HOME"]).toBe("/run/m2/home/launch/xdg/cache");
    expect(env["XDG_DATA_HOME"]).toBe("/run/m2/home/launch/xdg/data");
    expect(env["XDG_STATE_HOME"]).toBe("/run/m2/home/launch/xdg/state");
    expect(env["TMPDIR"]).toBe("/run/m2/home/launch/tmp");
    expect(env["PI_CODING_AGENT_DIR"]).toBe("/run/m2/home/launch/agent");
    expect(env["PI_PACKAGE_DIR"]).toBe("/run/m2/home/launch/package");
    expect(env["PI_OFFLINE"]).toBe("1");
    expect(env["PI_SKIP_VERSION_CHECK"]).toBe("1");

    const forbiddenKeys = [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
      "NODE_OPTIONS",
      "BASH_ENV",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "NODE_PATH",
      "PI_READ_DIR_LIMIT",
      "MAGPIE_OFFLINE",
      "MAGPIE_LEGACY_HOME",
      "AIVIARY_BRAND",
      "AIVIARY_BIRD_VERSION",
      "OTEL_EXPORTER_OTLP_ENDPOINT",
    ];
    forbiddenKeys.forEach((key) => {
      expect(env[key], `expected ${key} to be stripped`).toBeUndefined();
    });
  });

  it("sets bird branding variables only when a bird is provided", () => {
    const bird = {
      brand: BRAND,
      packageDir: "/pkg/wren",
      version: "0.2.0",
      isolation: {
        writeModels: async () => {},
        checkModel: async () => {
          return { available: true as const };
        },
      },
    };
    const env = buildIsolatedEnv({
      launchRoot: "/run/m2/home/launch",
      agentDir: "/run/m2/home/launch/agent",
      packageDir: "/run/m2/home/launch/package",
      env: {},
      bird,
    });

    expect(env["AIVIARY_BIRD_VERSION"]).toBe("0.2.0");
    expect(env["AIVIARY_BRAND"]).toContain('"name":"wren"');
  });
});

describe("buildIsolatedArgs", () => {
  it("matches the ordered launch contract for bare and bird launches", () => {
    const sessionArgs = [
      "--session-dir",
      "/run/m2/home/agent/sessions/--app--",
      "--mode",
      "json",
      "--print",
    ];
    const bareArgs = buildIsolatedArgs({
      lockedModel: LOCKED_MODEL,
      sessionArgs,
    });
    expect(bareArgs).toEqual([
      ...ISOLATED_COMMON_FLAGS,
      "--model",
      "ollama/inkling-2-mini-128k",
      "--models",
      "ollama/inkling-2-mini-128k",
      ...sessionArgs,
    ]);

    const birdArgs = buildIsolatedArgs({
      lockedModel: LOCKED_MODEL,
      sessionArgs,
      birdResources: {
        extensionPaths: [
          BRANDING_EXTENSION_PATH,
          "/b/extensions/lock.ts",
          "/b/vendor/guard.ts",
          "/pkg/vcc/index.ts",
        ],
        systemPromptPath: "/b/SYSTEM.md",
        themePath: "/run/m2/home/launch/agent/themes/wren.json",
        themeName: "wren",
      },
    });
    expect(birdArgs).toEqual([
      "--extension",
      BRANDING_EXTENSION_PATH,
      "--extension",
      "/b/extensions/lock.ts",
      "--extension",
      "/b/vendor/guard.ts",
      "--extension",
      "/pkg/vcc/index.ts",
      "--append-system-prompt",
      "/b/SYSTEM.md",
      "--theme",
      "/run/m2/home/launch/agent/themes/wren.json",
      "--use-theme",
      "wren",
      ...bareArgs,
    ]);
  });
});
