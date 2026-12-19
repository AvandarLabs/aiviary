/**
 * `@avandar/aiviary-core`: what every bird shares.
 *
 * A bird is a branded harness around the pi coding agent: its own command,
 * home directory, theme, header, system prompt, extensions, and skills. A
 * bird's package calls `runBird` from its entry point and `runBirdSetup` from
 * its setup script. It can use `parseBirdRequest` to make setup decisions
 * without duplicating core argument precedence.
 */
export type { BirdBrand, BirdPalette } from "./brand/brand.ts";
export { findBrandProblems } from "./brand/brand.ts";
export { assertBirdSession } from "./birdSessions/birdSessions.ts";
export type { AssertBirdSessionOptions } from "./birdSessions/birdSessions.ts";
export { runIsolatedPi } from "./isolatedPi/isolatedPi.ts";
export type {
  IsolatedBirdDefinition,
  IsolatedOptions,
} from "./isolatedPi/isolatedPi.ts";
export type {
  BirdDefinition,
  BirdIsolation,
  BirdModelReadiness,
} from "./launch/launch.ts";
export type { BirdSkillPolicy } from "./home/home.ts";
export { resolveBirdHome } from "./launch/launch.ts";
export { Output } from "./output/output.ts";
export { buildPiTheme } from "./piTheme/piTheme.ts";
export { askIfMissing } from "./prompt/prompt.ts";
export type { Question } from "./prompt/prompt.ts";
export { renderHeader } from "./header/header.ts";
export { parseBirdRequest, runBird } from "./runBird/runBird.ts";
export type { BirdRequest } from "./runBird/runBird.ts";
export { selectOption } from "./select/select.ts";
export type { SetupBird } from "./setup/setup.ts";
export { runBirdSetup } from "./setup/setup.ts";
