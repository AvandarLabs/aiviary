// Vendored from alisorcorp/pi-small-model-addons at
// e251d0bb5b650b30b395b61cd8de901533b3944a; see LICENSE in this directory.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdirSync, statSync } from "fs";
import { homedir } from "os";
import { isAbsolute, join, resolve } from "path";
import { fileURLToPath } from "url";

const DEFAULT_ENTRY_LIMIT = 200;
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const MAGPIE_RUNTIME_OWNER_SYMBOL = Symbol.for(
	"avandar.magpie.runtimeOwner.v1",
);
const MAGPIE_PLAN_PIN_SYMBOL = Symbol.for(
	"avandar.magpie.planningLaunchPin.v1",
);

/**
 * Returns true when the current Magpie child is pinned to read-only planning
 * mode (or a failed planning launch), keeping directory redirect inert before
 * any input inspection or filesystem lookup.
 */
function isPlanningRedirectDisabled(pi: ExtensionAPI): boolean {
	if (typeof pi.getFlag === "function") {
		try {
			if (pi.getFlag("magpie-plan-rpc") !== undefined) {
				return true;
			}
		} catch {
			return true;
		}
	}
	const owner: unknown = Reflect.get(globalThis, MAGPIE_RUNTIME_OWNER_SYMBOL);
	if (owner === undefined) {
		return false;
	}
	if (typeof owner !== "object" || owner === null) {
		return true;
	}
	const pinStore: unknown = Reflect.get(globalThis, MAGPIE_PLAN_PIN_SYMBOL);
	if (!(pinStore instanceof WeakMap)) {
		return true;
	}
	const pin: unknown = pinStore.get(owner);
	return (
		typeof pin !== "object" ||
		pin === null ||
		(pin as { kind?: unknown }).kind !== "ordinary"
	);
}

/**
 * Resolves the path forms pi accepts, including `@` prefixes, home-directory
 * shorthand, Unicode spaces, and `file://` URLs. Pi does not expose this
 * resolver through its public package entry point, so the extension mirrors it.
 */
function resolveToCwd(input: string, cwd: string): string {
	let p = input.replace(UNICODE_SPACES, " ");
	if (p.startsWith("@")) p = p.slice(1);
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	if (/^file:\/\//.test(p)) {
		try {
			return fileURLToPath(p);
		} catch {
			// fall through to normal resolution
		}
	}
	return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

function entryLimit(): number {
	const raw = process.env.PI_READ_DIR_LIMIT;
	if (!raw) return DEFAULT_ENTRY_LIMIT;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_ENTRY_LIMIT;
}

/** Lists sorted entries and marks directory names with a trailing slash. */
function listDirectory(absolute: string, limit: number): { lines: string[]; total: number } {
	const entries = readdirSync(absolute, { withFileTypes: true });

	const names = entries
		.map((entry) => {
			let isDir = entry.isDirectory();
			if (entry.isSymbolicLink()) {
				try {
					isDir = statSync(join(absolute, entry.name)).isDirectory();
				} catch {
					isDir = false; // broken symlink
				}
			}
			return isDir ? `${entry.name}/` : entry.name;
		})
		.sort((a, b) => a.localeCompare(b));

	return { lines: names.slice(0, limit), total: names.length };
}

/**
 * Registers a guard that replaces failed `read` calls on accessible
 * directories with a listing.
 */
export default function (pi: ExtensionAPI) {
	if (isPlanningRedirectDisabled(pi)) return;

	pi.on("tool_result", async (event, ctx) => {
		if (isPlanningRedirectDisabled(pi)) return undefined;
		if (event.toolName !== "read") return undefined;

		const input = event.input as { path?: unknown; file_path?: unknown } | undefined;
		const rawPath = typeof input?.path === "string" ? input.path : input?.file_path;
		if (typeof rawPath !== "string" || !rawPath) return undefined;

		const absolute = resolveToCwd(rawPath, ctx.cwd);

		try {
			if (!statSync(absolute).isDirectory()) return undefined;
		} catch {
			return undefined; // Missing paths retain pi's original error.
		}

		let listing: { lines: string[]; total: number };
		try {
			listing = listDirectory(absolute, entryLimit());
		} catch (err) {
			// Unreadable directory (permissions, races). Leave the original
			// error in place rather than replacing it with a worse one.
			const message = err instanceof Error ? err.message : String(err);
			return {
				content: [
					{
						type: "text" as const,
						text:
							`read failed: "${rawPath}" is a directory, and listing it also failed (${message}). ` +
							`Use the "ls" tool on a directory you can access.`,
					},
				],
			};
		}

		const { lines, total } = listing;
		const hidden = total - lines.length;

		const body = total === 0 ? "(empty directory)" : lines.join("\n");
		const truncated = hidden > 0 ? `\n... (${hidden} more ${hidden === 1 ? "entry" : "entries"} not shown)` : "";

		if (ctx.hasUI) {
			ctx.ui.notify(`read→ls guard: listed directory "${rawPath}" instead of failing`, "warning");
		}

		return {
			content: [
				{
					type: "text" as const,
					text:
						`"${rawPath}" is a directory, not a file, so "read" does not apply to it. ` +
						`Its contents are listed below. No additional call is needed to get this. ` +
						`Use the "ls" tool directly for directories next time, and "read" only for files.\n\n` +
						`${body}${truncated}`,
				},
			],
			details: {
				readDirRedirect: { path: absolute, entries: lines.length, total },
			},
			isError: false,
		};
	});
}
