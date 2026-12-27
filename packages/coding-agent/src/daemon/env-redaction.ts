/**
 * Redaction rules for daemon-persisted unit environments (`daemon.db` `envs`
 * table and MCP `module_state` snapshots). Keeps secret values in daemon RAM
 * only while allowing non-secret environments to survive daemon crashes.
 */
import {
	CONNECTION_URL_PASSWORD_SOURCE,
	CREDENTIAL_PATTERNS,
	CREDENTIAL_PREFIX_RULES,
	SECRET_ENV_PATTERNS,
} from "../secrets/patterns";

/**
 * Standard non-secret system/path/identifier env variables whose names happen
 * to match generic redaction tokens (e.g. `AUTH_`, `PASS$`, `KEY$`). Exempted
 * from name-only matching so services inheriting the user's shell env do not
 * lose crash-restart capability; their values are still checked for embedded
 * URL passwords and credential prefixes.
 */
const NON_SECRET_ENV_NAMES = new Set([
	"SSH_AUTH_SOCK",
	"SSH_ASKPASS",
	"GIT_ASKPASS",
	"SUDO_ASKPASS",
	"GPG_KEY",
	"GPG_KEY_ID",
	"PASSENGER_ROOT",
	"PWD",
	"OLDPWD",
]);

/**
 * Additional env-name patterns beyond {@link SECRET_ENV_PATTERNS} whose values
 * must never be written to `daemon.db`:
 * - `*_PASS*` (e.g. `SMTP_PASS`, `MY_PASSWD`, `MY_PASSPHRASE`, `PGPASSFILE`)
 * - `DATABASE_URL` and `*_DATABASE_URL`
 * - plural / shorthand credential names (`*_KEYS`, `*_SECRETS`, `*_TOKENS`,
 *   `*_PASSWORDS`, `*_CREDENTIALS`, `*_PAT`, `*_PWD` — never bare `PWD`/`OLDPWD`)
 */
const EXTRA_DAEMON_SECRET_ENV_NAME_RE =
	/(?:^|_)PASS|(?:^|_)DATABASE_URL$|PASS(?:WORD|WD|PHRASE|FILE)|(?:^|_)(?:KEYS|SECRETS|TOKENS|PASSWORDS|CREDENTIALS|PAT)(?:_|$)|_PWD(?:_|$)/i;

const EMBEDDED_URL_PASSWORD_RE = new RegExp(CONNECTION_URL_PASSWORD_SOURCE, "i");
const URL_SCHEME_CHAR_RE = /^[a-z][a-z0-9+.-]*$/i;

const COMPILED_CREDENTIAL_PATTERNS = CREDENTIAL_PATTERNS.map(pattern => ({
	regex: new RegExp(pattern.source, pattern.flags ?? ""),
	literalPrefixes: pattern.literalPrefixes?.map(p => p.toLowerCase()),
}));

const COMPILED_PREFIX_RULES = CREDENTIAL_PREFIX_RULES.map(rule => ({
	regex: new RegExp(rule.source, "i"),
	isLiteral: /^[A-Za-z0-9_ -]+$/.test(rule.source),
	lower: rule.source.toLowerCase(),
}));

/**
 * Linear-time check for any `scheme://user:password@host` substring in `value`.
 * Anchors each scan at `"://"` so long unbroken strings without URLs return in O(1)
 * without quadratic regex backtracking.
 */
export function hasEmbeddedUrlPassword(value: string): boolean {
	if (!value.includes("://")) return false;
	let searchFrom = 0;
	while (searchFrom < value.length) {
		const idx = value.indexOf("://", searchFrom);
		if (idx === -1) return false;
		// Walk backward up to 32 chars to find the scheme start.
		let schemeStart = idx;
		const minStart = Math.max(0, idx - 32);
		while (schemeStart > minStart && /[a-z0-9+.-]/i.test(value[schemeStart - 1]!)) {
			schemeStart--;
		}
		if (schemeStart < idx && URL_SCHEME_CHAR_RE.test(value.slice(schemeStart, idx))) {
			// Bound the authority slice to the next whitespace or end of string.
			let end = idx + 3;
			while (end < value.length && !/\s/.test(value[end]!)) end++;
			if (EMBEDDED_URL_PASSWORD_RE.test(value.slice(schemeStart, end))) return true;
		}
		searchFrom = idx + 3;
	}
	return false;
}

/** Mask the password component of a `scheme://user:password@host` URL, if present. */
export function redactUrlPassword(url: string): { url: string; redacted: boolean } {
	if (!hasEmbeddedUrlPassword(url)) return { url, redacted: false };
	const masked = url.replace(
		new RegExp(CONNECTION_URL_PASSWORD_SOURCE, "gi"),
		(match, password: string) => match.slice(0, match.length - password.length - 1) + "[redacted]@",
	);
	return { url: masked, redacted: masked !== url };
}

function hasCredentialShapedValue(value: string): boolean {
	if (value.length < 8) return false;
	const lower = value.toLowerCase();
	for (const rule of COMPILED_PREFIX_RULES) {
		if (rule.isLiteral) {
			if (lower.includes(rule.lower)) return true;
		} else if (rule.regex.test(value)) {
			return true;
		}
	}
	for (const pattern of COMPILED_CREDENTIAL_PATTERNS) {
		if (pattern.literalPrefixes && !pattern.literalPrefixes.some(prefix => lower.includes(prefix))) {
			continue;
		}
		if (pattern.regex.test(value)) return true;
	}
	return false;
}

/**
 * Whether `name=value` is a secret whose value must remain in daemon RAM only
 * and never be written to `daemon.db` (or its `-wal`/`-shm` side files).
 */
export function isPersistedSecretEnv(name: string, value: string): boolean {
	if (hasEmbeddedUrlPassword(value) || hasCredentialShapedValue(value)) return true;
	if (NON_SECRET_ENV_NAMES.has(name.toUpperCase())) return false;
	return SECRET_ENV_PATTERNS.test(name) || EXTRA_DAEMON_SECRET_ENV_NAME_RE.test(name);
}

/** Partition `env` into non-secret entries safe for `daemon.db` and sorted redacted key names. */
export function partitionPersistedEnv(
	env: Record<string, string>,
	existingRedacted?: readonly string[],
): { persistedEnv: Record<string, string>; redactedEnvKeys: string[] } {
	const persistedEnv: Record<string, string> = {};
	const redacted = new Set<string>(existingRedacted);
	for (const name of Object.keys(env).sort()) {
		const value = env[name];
		if (isPersistedSecretEnv(name, value)) {
			redacted.add(name);
		} else {
			persistedEnv[name] = value;
		}
	}
	return { persistedEnv, redactedEnvKeys: [...redacted].sort() };
}
