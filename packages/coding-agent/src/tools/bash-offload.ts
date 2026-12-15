/**
 * Opt-in, fail-open remote offload for heavy bash commands via `fleet-job run`.
 *
 * Only simple, single-segment, non-interactive, non-piped, non-redirected commands
 * inside a git checkout matching a configured `bashOffload.rules` entry are wrapped.
 * When `fleet-job` exits with code 3 (no remote batch slot available; guaranteed not run)
 * or is missing at runtime, execution transparently falls back to running locally.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { $which } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import {
	type BashOffloadRule,
	cfgBashOffloadBinary,
	cfgBashOffloadBypassEnv,
	cfgBashOffloadEnabled,
	cfgBashOffloadRole,
	cfgBashOffloadRules,
} from "../exec/settings";

const BARE_SAFE = /^[A-Za-z0-9_./:@%+=,-]+$/;
const ENV_ASSIGNMENT_PREFIX = /^([A-Za-z_][A-Za-z0-9_]*)=/;
const ENV_APPEND_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*\+=/;
const HOST_LOCAL_PATH_PREFIXES = ["/root/", "/home/", "/tmp/", "/var/", "/mnt/", "/srv/", "/etc/"];

/** Shell builtins and wrappers that must stay local or are already offloading. */
const DISALLOWED_COMMAND_HEADS = new Set([
	".",
	":",
	"[",
	"[[",
	"alias",
	"bg",
	"break",
	"builtin",
	"cd",
	"command",
	"continue",
	"declare",
	"dirs",
	"disown",
	"echo",
	"env",
	"eval",
	"exec",
	"exit",
	"export",
	"false",
	"fg",
	"fleet-job",
	"fleetup",
	"getopts",
	"hash",
	"history",
	"jobs",
	"kill",
	"let",
	"local",
	"nohup",
	"popd",
	"printf",
	"pushd",
	"pwd",
	"read",
	"readonly",
	"return",
	"set",
	"setsid",
	"shift",
	"shopt",
	"source",
	"ssh",
	"su",
	"sudo",
	"suspend",
	"systemd-run",
	"test",
	"time",
	"times",
	"trap",
	"true",
	"type",
	"typeset",
	"ulimit",
	"umask",
	"unalias",
	"unset",
	"wait",
]);

function shellQuote(value: string): string {
	return BARE_SAFE.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

export interface ParsedSimpleOffloadCommand {
	envAssignments: Array<{ name: string; value: string }>;
	argv: string[];
	commandWithoutEnv: string;
}

interface ScannedWord {
	value: string;
	raw: string;
	start: number;
}

/**
 * Parse a single simple shell command suitable for direct `fleet-job run -- <argv>` execution.
 * Returns `null` (fail-open to local) on any shell control operator, pipe, redirect, subshell,
 * command/variable substitution, tilde expansion, comment, builtin, wrapper, or host-local path.
 */
export function parseSimpleOffloadCommand(command: string): ParsedSimpleOffloadCommand | null {
	const trimmed = command.trim();
	if (trimmed.length === 0) return null;

	const words: ScannedWord[] = [];
	let i = 0;

	while (i < trimmed.length) {
		while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "\t")) i++;
		if (i >= trimmed.length) break;

		const start = i;
		let value = "";
		let inSingle = false;
		let inDouble = false;

		if (trimmed[i] === "#" || trimmed[i] === "~") return null;

		while (i < trimmed.length) {
			const ch = trimmed[i];
			if (inSingle) {
				if (ch === "'") {
					inSingle = false;
				} else {
					value += ch;
				}
				i++;
				continue;
			}
			if (inDouble) {
				if (ch === '"') {
					inDouble = false;
					i++;
					continue;
				}
				if (ch === "$" || ch === "`") return null;
				if (ch === "\\") {
					if (i + 1 >= trimmed.length) return null;
					const next = trimmed[i + 1];
					if (next === "\n" || next === "\r") return null;
					if (next === '"' || next === "\\" || next === "$" || next === "`") {
						value += next;
					} else {
						value += `\\${next}`;
					}
					i += 2;
					continue;
				}
				value += ch;
				i++;
				continue;
			}

			if (ch === " " || ch === "\t") break;
			if (
				ch === ";" ||
				ch === "&" ||
				ch === "|" ||
				ch === "\n" ||
				ch === "\r" ||
				ch === "<" ||
				ch === ">" ||
				ch === "(" ||
				ch === ")" ||
				ch === "{" ||
				ch === "}" ||
				ch === "$" ||
				ch === "`" ||
				ch === "*" ||
				ch === "?" ||
				ch === "[" ||
				ch === "]"
			) {
				return null;
			}
			if (ch === "'") {
				inSingle = true;
				i++;
				continue;
			}
			if (ch === '"') {
				inDouble = true;
				i++;
				continue;
			}
			if (ch === "\\") {
				if (i + 1 >= trimmed.length) return null;
				const next = trimmed[i + 1];
				if (next === "\n" || next === "\r") return null;
				value += next;
				i += 2;
				continue;
			}
			// Reject unquoted tilde right after `=` in an env assignment (e.g. FOO=~/bar).
			if (ch === "~" && value.endsWith("=")) return null;
			value += ch;
			i++;
		}

		if (inSingle || inDouble) return null;
		words.push({ value, raw: trimmed.slice(start, i), start });
	}

	if (words.length === 0) return null;

	const envAssignments: Array<{ name: string; value: string }> = [];
	let idx = 0;
	while (idx < words.length) {
		const word = words[idx];
		if (ENV_APPEND_PREFIX.test(word.raw)) return null;
		const match = ENV_ASSIGNMENT_PREFIX.exec(word.raw);
		if (!match) break;
		const eqPos = word.value.indexOf("=");
		envAssignments.push({ name: match[1], value: word.value.slice(eqPos + 1) });
		idx++;
	}

	if (idx >= words.length) return null;

	const argv = words.slice(idx).map(w => w.value);
	const head = argv[0];
	if (!head || head.startsWith("-") || DISALLOWED_COMMAND_HEADS.has(head)) return null;

	for (const arg of argv) {
		if (HOST_LOCAL_PATH_PREFIXES.some(prefix => arg.startsWith(prefix))) {
			return null;
		}
	}

	return {
		envAssignments,
		argv,
		commandWithoutEnv: trimmed.slice(words[idx].start),
	};
}

function isTruthyEnvValue(value: string | undefined): boolean {
	if (value === undefined) return false;
	const normalized = value.trim().toLowerCase();
	return (
		normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no" && normalized !== "off"
	);
}

function isBypassedByEnv(
	envAssignments: ReadonlyArray<{ name: string; value: string }>,
	inheritedEnv: Record<string, string | undefined>,
	bypassNames: readonly string[],
): boolean {
	if (bypassNames.length === 0) return false;
	for (const rawName of bypassNames) {
		if (typeof rawName !== "string") continue;
		const name = rawName.trim();
		if (name.length === 0) continue;
		let effective = inheritedEnv[name];
		for (const assignment of envAssignments) {
			if (assignment.name === name) {
				effective = assignment.value;
			}
		}
		if (isTruthyEnvValue(effective)) return true;
	}
	return false;
}

function isInsideGitRepo(cwd: string): boolean {
	let dir = path.resolve(cwd);
	while (true) {
		if (fs.existsSync(path.join(dir, ".git"))) return true;
		const parent = path.dirname(dir);
		if (parent === dir) return false;
		dir = parent;
	}
}

function resolveExecutable(binary: string, whichFn: (name: string) => string | null): string | null {
	const trimmed = binary.trim();
	if (trimmed.length === 0) return null;
	if (trimmed.includes("/") || trimmed.includes("\\")) {
		try {
			fs.accessSync(trimmed, fs.constants.X_OK);
			return trimmed;
		} catch {
			return null;
		}
	}
	return whichFn(trimmed);
}

function matchOffloadRule(commandWithoutEnv: string, rules: readonly BashOffloadRule[]): BashOffloadRule | null {
	for (const rule of rules) {
		if (!rule || typeof rule.pattern !== "string" || rule.pattern.trim().length === 0) continue;
		if (rule.flags !== undefined && typeof rule.flags !== "string") continue;
		try {
			const regex = new RegExp(rule.pattern, rule.flags ?? "");
			if (regex.test(commandWithoutEnv)) return rule;
		} catch {
			// Skip invalid regex patterns
		}
	}
	return null;
}

export interface BashOffloadOptions {
	command: string;
	cwd: string;
	settings: Settings;
	toolCommands?: ReadonlySet<string>;
	env?: Record<string, string | undefined>;
	pty?: boolean;
	isService?: boolean;
	isVirtualCwd?: boolean;
	which?: (binary: string) => string | null;
}

export type BashOffloadResult =
	| { offloaded: false }
	| {
			offloaded: true;
			command: string;
			notice: string;
			binary: string;
	  };

/**
 * Decide whether to wrap a bash command in `fleet-job run` with fail-open local fallback on exit 3.
 */
export function resolveBashOffload(options: BashOffloadOptions): BashOffloadResult {
	if (options.pty || options.isService || options.isVirtualCwd) return { offloaded: false };
	if (!cfgBashOffloadEnabled.get(options.settings)) return { offloaded: false };

	const rules = cfgBashOffloadRules.get(options.settings);
	if (!Array.isArray(rules) || rules.length === 0) return { offloaded: false };

	const parsed = parseSimpleOffloadCommand(options.command);
	if (!parsed) return { offloaded: false };

	if (options.toolCommands?.has(parsed.argv[0])) return { offloaded: false };

	const bypassNames = cfgBashOffloadBypassEnv.get(options.settings);
	const inheritedEnv = options.env ?? process.env;
	if (isBypassedByEnv(parsed.envAssignments, inheritedEnv, bypassNames)) {
		return { offloaded: false };
	}

	const rule = matchOffloadRule(parsed.commandWithoutEnv, rules);
	if (!rule) return { offloaded: false };

	if (!isInsideGitRepo(options.cwd)) return { offloaded: false };

	const binaryName = cfgBashOffloadBinary.get(options.settings);
	const resolvedBinary = resolveExecutable(binaryName, options.which ?? $which);
	if (!resolvedBinary) return { offloaded: false };

	const fleetArgs: string[] = [resolvedBinary, "run"];

	const configuredRole = cfgBashOffloadRole.get(options.settings);
	if (typeof configuredRole === "string" && configuredRole.trim().length > 0) {
		fleetArgs.push("--role", configuredRole.trim());
	}
	if (typeof rule.cpu === "number" && Number.isFinite(rule.cpu) && rule.cpu >= 1) {
		fleetArgs.push("--cpu", String(Math.floor(rule.cpu)));
	}
	if (typeof rule.memGb === "number" && Number.isFinite(rule.memGb) && rule.memGb >= 1) {
		fleetArgs.push("--mem", String(Math.floor(rule.memGb)));
	}
	if (typeof rule.diskGb === "number" && Number.isFinite(rule.diskGb) && rule.diskGb >= 1) {
		fleetArgs.push("--disk", String(Math.floor(rule.diskGb)));
	}
	if (Array.isArray(rule.needs)) {
		const validNeeds = rule.needs.map(n => (typeof n === "string" ? n.trim() : "")).filter(n => n.length > 0);
		if (validNeeds.length > 0) {
			fleetArgs.push("--needs", validNeeds.join(","));
		}
	}
	if (Array.isArray(rule.out)) {
		for (const outPath of rule.out) {
			if (typeof outPath === "string" && outPath.trim().length > 0) {
				fleetArgs.push("--out", outPath.trim());
			}
		}
	}
	if (typeof rule.waitMax === "string" && rule.waitMax.trim().length > 0) {
		fleetArgs.push("--wait-max", rule.waitMax.trim());
	}

	fleetArgs.push("--");
	if (parsed.envAssignments.length > 0) {
		fleetArgs.push("env", ...parsed.envAssignments.map(a => `${a.name}=${a.value}`));
	}
	fleetArgs.push(...parsed.argv);

	const binQuoted = shellQuote(resolvedBinary);
	const remoteCmd = fleetArgs.map(shellQuote).join(" ");
	const localCmd = [
		...parsed.envAssignments.map(a => `${a.name}=${shellQuote(a.value)}`),
		...parsed.argv.map(shellQuote),
	].join(" ");

	// Run via fleet-job; fall back to local execution ONLY if fleet-job exits 3 (guaranteed not run)
	// or if the binary disappeared before execution. Every other exit code (0, test failure, 125, 130)
	// is preserved without double-running locally, and `(exit ...)` keeps persistent shells alive.
	const wrapped =
		`if [ -x ${binQuoted} ]; then ` +
		`__omp_offload_rc=0; ${remoteCmd} || __omp_offload_rc=$?; ` +
		`if [ "$__omp_offload_rc" -eq 3 ]; then ` +
		`printf '[omp-offload: no remote batch slot available (exit 3); falling back locally]\\n' >&2; ` +
		`${localCmd}; ` +
		`else (exit "$__omp_offload_rc"); fi; ` +
		`else ${localCmd}; fi`;

	return {
		offloaded: true,
		command: wrapped,
		notice: `[offloaded via ${path.basename(resolvedBinary)} (falls back locally on exit 3)]`,
		binary: resolvedBinary,
	};
}
