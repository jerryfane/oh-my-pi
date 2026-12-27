/**
 * Redaction rules for daemon-persisted unit environments (`daemon.db` `envs`
 * table and stdio MCP `module_state` snapshots). Keeps secret values in daemon
 * RAM only while allowing non-secret environments to survive daemon crashes.
 */
import { CREDENTIAL_PATTERNS } from "../secrets/patterns";

/**
 * Standard non-secret system/path/identifier env variables whose names happen
 * to match generic redaction tokens (e.g. `AUTH_`, `KEY$`). Exempted from
 * name-only matching so services inheriting the user's shell env do not lose
 * crash-restart capability; their values are still checked for embedded URL
 * passwords and credential shapes.
 */
const NON_SECRET_ENV_NAMES = new Set(["SSH_AUTH_SOCK", "GPG_KEY", "GPG_KEY_ID", "PASSENGER_ROOT", "PWD", "OLDPWD"]);

/** Askpass helper env vars (SSH_ASKPASS, SSH_ASKPASS_REQUIRE, GIT_ASKPASS, VSCODE_GIT_ASKPASS_*). */
const ASKPASS_ENV_NAME_RE = /(?:^|_)ASKPASS(?:_|$)/i;

/**
 * Secret env-name rule matching `omp`'s redaction categories (`KEY`, `SECRET`,
 * `TOKEN`, `PASSWORD`, `PASS`, `AUTH`, `CREDENTIAL`, `PRIVATE`, `OAUTH`) at a
 * name boundary (`^` or `_`), plus compound suffixes (`*TOKEN`, `*SECRET`,
 * `*PASSWORD`, `APIKEY`, `SSHPASS`, `DBPASS`, etc.), plural/shorthand forms
 * (`*_KEYS`, `*_SECRETS`, `*_TOKENS`, `*_PASSWORDS`, `*_CREDENTIALS`, `*_PAT`,
 * `*_PWD`), `*_PASS*`, `PASS{WORD,WD,PHRASE,FILE}`, and `DATABASE_URL` /
 * `*_DATABASE_URL`.
 */
const DAEMON_SECRET_ENV_NAME_RE =
	/(?:^|_)(?:KEYS?|AUTH|CREDENTIALS?|PRIVATE|OAUTH|PAT|PASS)(?:_|$)|(?:SECRETS?|TOKENS?|PASSWORDS?)(?:_|$)|(?:API|ACCESS|AUTH|SIGNING|MASTER|CLIENT|PRIVATE|ENCRYPTION|SSH|DB|PG|MYSQL|FTP|SMTP|PROXY|USER|ADMIN|ROOT|SUDO)(?:KEYS?|PASS)(?:_|$)|(?:^|_)PASS|(?:^|_)DATABASE_URL$|PASS(?:WORD|WD|PHRASE|FILE)|_PWD(?:_|$)/i;

/** Linear-time bounded-scheme URL password detector (max 32-char scheme). */
const BOUNDED_URL_PASSWORD_RE = /[a-z][a-z0-9+.-]{0,31}:\/\/[^/:@?#\s]*:([^/?#\s]+)@/i;

const COMPILED_CREDENTIAL_PATTERNS = CREDENTIAL_PATTERNS.map(pattern => ({
	regex: new RegExp(pattern.source, pattern.flags ?? ""),
	literalPrefixes: pattern.literalPrefixes?.map(p => p.toLowerCase()),
}));

/** Linear-time check for any `scheme://user:password@host` substring in `value`. */
export function hasEmbeddedUrlPassword(value: string): boolean {
	return value.includes("://") && value.includes("@") && BOUNDED_URL_PASSWORD_RE.test(value);
}

function hasCredentialShapedValue(value: string): boolean {
	if (value.length < 8) return false;
	const lower = value.toLowerCase();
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
	if (NON_SECRET_ENV_NAMES.has(name.toUpperCase()) || ASKPASS_ENV_NAME_RE.test(name)) return false;
	return DAEMON_SECRET_ENV_NAME_RE.test(name);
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
