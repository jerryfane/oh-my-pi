/**
 * Google AI Ultra token exchange and refresh against a fake token endpoint that
 * enforces Google's DPoP rules: P1363 ES256 proofs with only kty/crv/x/y in the
 * header, a code-derived `jti` at sign-in, and the refresh nonce challenge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { getAgentDir, isRecord, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { isDefinitiveOAuthFailure, isInvalidatedOAuthTokenError, OAuthError } from "@oh-my-pi/pi-ai/error";
import { streamGoogleInteractions } from "@oh-my-pi/pi-ai/providers/google-interactions";
import { PASTE_CODE_LOGIN_PROVIDERS } from "@oh-my-pi/pi-ai/registry/derived";
import { DEFAULT_CALLBACK_PORT } from "@oh-my-pi/pi-ai/registry/oauth/callback-server";
import {
	type DpopKey,
	type DpopPublicJwk,
	generateDpopKey,
	parseDpopPrivateJwk,
	signDpopProof,
} from "@oh-my-pi/pi-ai/registry/oauth/dpop";
import {
	GOOGLE_TOKEN_URL,
	GoogleTokenEndpoint,
	loginGoogleAiUltra,
	PER_USER_QUOTA_SCOPE,
	refreshGoogleAiUltra,
	signOutGoogleAiUltra,
} from "@oh-my-pi/pi-ai/registry/oauth/google-ai-ultra";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { providerAccessOff } from "@oh-my-pi/pi-catalog/compat/auth";

interface Proof {
	header: Record<string, unknown>;
	claims: Record<string, unknown>;
	form: URLSearchParams;
}

function decodeSegment(segment: string): Record<string, unknown> {
	return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

function headerJwk(header: Record<string, unknown>): DpopPublicJwk {
	const jwk = header.jwk;
	if (
		!isRecord(jwk) ||
		jwk.kty !== "EC" ||
		jwk.crv !== "P-256" ||
		typeof jwk.x !== "string" ||
		typeof jwk.y !== "string"
	) {
		throw new Error("proof header lacks a P-256 jwk");
	}
	return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

/** Verify a proof's signature as Google does: raw `r || s` over the signing input with the header's key. */
async function verifyProof(
	proof: string,
): Promise<{ header: Record<string, unknown>; claims: Record<string, unknown> }> {
	const [header, claims, signature] = proof.split(".");
	const decodedHeader = decodeSegment(header!);
	const publicKey = await crypto.subtle.importKey(
		"jwk",
		headerJwk(decodedHeader),
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["verify"],
	);
	const rawSignature = Buffer.from(signature!, "base64url");
	expect(rawSignature.length).toBe(64);
	const valid = await crypto.subtle.verify(
		{ name: "ECDSA", hash: "SHA-256" },
		publicKey,
		rawSignature,
		new TextEncoder().encode(`${header}.${claims}`),
	);
	expect(valid).toBe(true);
	return { header: decodedHeader, claims: decodeSegment(claims!) };
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

/** A token endpoint that records every verified proof and answers with `respond`. */
function tokenEndpoint(respond: (proof: Proof, index: number) => Response) {
	const proofs: Proof[] = [];
	const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		expect(String(input)).toBe(GOOGLE_TOKEN_URL);
		const headers = new Headers(init?.headers);
		const verified = await verifyProof(headers.get("DPoP") ?? "");
		const proof = { ...verified, form: new URLSearchParams(String(init?.body)) };
		proofs.push(proof);
		return respond(proof, proofs.length - 1);
	};
	return { proofs, endpoint: new GoogleTokenEndpoint(fetchImpl) };
}

const tokens = { access_token: "ya29.access", expires_in: 3599, token_type: "Bearer" };

async function deviceKey(): Promise<DpopKey> {
	return (await generateDpopKey()).key;
}

describe("signDpopProof", () => {
	it("sends only the public members Google accepts and omits an absent nonce", async () => {
		const key = await deviceKey();
		const { header, claims } = await verifyProof(
			await signDpopProof(key, { htm: "POST", htu: GOOGLE_TOKEN_URL, jti: "j", iat: 1_800_000_000 }),
		);
		expect(header).toEqual({ typ: "dpop+jwt", alg: "ES256", jwk: key.jwk });
		expect(Object.keys(key.jwk).sort()).toEqual(["crv", "kty", "x", "y"]);
		expect(claims).toEqual({ jti: "j", htm: "POST", htu: GOOGLE_TOKEN_URL, iat: 1_800_000_000 });
	});
});

describe("GoogleTokenEndpoint.exchangeCode", () => {
	it("derives jti from the code, sends no nonce, and never retries a refused code", async () => {
		const code = "4/0Ab_code+with/chars";
		const { proofs, endpoint } = tokenEndpoint(() =>
			json({ error: "use_dpop_nonce" }, 400, { "DPoP-Nonce": "sign-in-nonce" }),
		);
		const exchange = endpoint.exchangeCode(
			await deviceKey(),
			{ code, verifier: "v", redirectUri: "http://127.0.0.1:5/oauth2callback" },
			undefined,
		);
		await expect(exchange).rejects.toBeInstanceOf(OAuthError);
		expect(proofs).toHaveLength(1);
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
		expect(proofs[0]!.claims.jti).toBe(Buffer.from(digest).toString("base64url"));
		expect(proofs[0]!.claims.nonce).toBeUndefined();
		expect(proofs[0]!.form.get("grant_type")).toBe("authorization_code");
		expect(proofs[0]!.form.get("code")).toBe(code);
		expect(proofs[0]!.form.get("redirect_uri")).toBe("http://127.0.0.1:5/oauth2callback");
	});
});

describe("GoogleTokenEndpoint.refresh", () => {
	it("answers the nonce challenge once, then reuses the rotated nonce", async () => {
		const key = await deviceKey();
		let serverNonce = "nonce-1";
		const { proofs, endpoint } = tokenEndpoint(proof => {
			if (proof.claims.nonce !== serverNonce) {
				return json({ error: "use_dpop_nonce" }, 400, { "DPoP-Nonce": serverNonce });
			}
			serverNonce = `${serverNonce}+`;
			return json(tokens, 200, { "DPoP-Nonce": serverNonce });
		});

		const first = await endpoint.refresh(key, { refreshToken: "1//refresh" });
		expect(first.tokens.access).toBe("ya29.access");
		expect(first.tokens.refresh).toBeUndefined();
		expect(first.nonce).toBe("nonce-1+");
		expect(proofs.map(p => p.claims.nonce)).toEqual([undefined, "nonce-1"]);
		expect(proofs[0]!.claims.jti).not.toBe(proofs[1]!.claims.jti);
		expect(proofs[1]!.form.get("refresh_token")).toBe("1//refresh");

		await endpoint.refresh(key, { refreshToken: "1//refresh", nonce: first.nonce });
		expect(proofs.map(p => p.claims.nonce)).toEqual([undefined, "nonce-1", "nonce-1+"]);
	});

	it("gives up after one nonce retry", async () => {
		let issued = 0;
		const { proofs, endpoint } = tokenEndpoint(() =>
			json({ error: "use_dpop_nonce" }, 400, { "DPoP-Nonce": `n${issued++}` }),
		);
		await expect(endpoint.refresh(await deviceKey(), { refreshToken: "1//refresh" })).rejects.toBeInstanceOf(
			OAuthError,
		);
		expect(proofs).toHaveLength(2);
	});

	it("re-signs a skewed proof with the server's clock from its Date header", async () => {
		const serverNow = Math.floor(Date.now() / 1000) + 7200;
		const { proofs, endpoint } = tokenEndpoint(proof => {
			if (Math.abs(Number(proof.claims.iat) - serverNow) > 10) {
				return json({ error: "invalid_dpop_proof" }, 400, { Date: new Date(serverNow * 1000).toUTCString() });
			}
			return json(tokens, 200);
		});
		await endpoint.refresh(await deviceKey(), { refreshToken: "1//refresh" });
		expect(proofs).toHaveLength(2);
		expect(Math.abs(Number(proofs[1]!.claims.iat) - serverNow)).toBeLessThanOrEqual(10);
	});

	it("marks an ended grant definitive so the account asks for a new sign-in", async () => {
		const { endpoint } = tokenEndpoint(() =>
			json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400),
		);
		const error = await endpoint.refresh(await deviceKey(), { refreshToken: "1//refresh" }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(OAuthError);
		expect(isDefinitiveOAuthFailure(error)).toBe(true);
	});

	it("keeps a transient refusal retryable", async () => {
		const { endpoint } = tokenEndpoint(() => json({ error: "internal_failure" }, 503));
		const error = await endpoint.refresh(await deviceKey(), { refreshToken: "1//refresh" }).catch((e: unknown) => e);
		expect(isDefinitiveOAuthFailure(error)).toBe(false);
	});
});

describe("Google sign-ins held on the credential", () => {
	const SUB = "109969486677617556451";
	let requests: { url: string; headers: Headers; form: URLSearchParams }[];

	/** Answer token/revoke requests with `respond`; every request is recorded. */
	function google(respond: (request: { url: string; headers: Headers; form: URLSearchParams }) => Response): void {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: string | URL | Request, init?: RequestInit) => {
					const request = {
						url: String(input),
						headers: new Headers(init?.headers),
						form: new URLSearchParams(String(init?.body)),
					};
					requests.push(request);
					return respond(request);
				},
				{ preconnect: fetch.preconnect },
			),
		);
	}

	async function storedCredential(): Promise<OAuthCredentials> {
		const { privateJwk } = await generateDpopKey();
		return {
			access: "ya29.old",
			refresh: "1//stored-refresh",
			expires: Date.now() - 1,
			accountId: SUB,
			email: "me@example.com",
			dpopKey: privateJwk,
		};
	}

	beforeEach(() => {
		requests = [];
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("refreshes with the credential's token and key and carries Google's latest nonce to the next refresh", async () => {
		const credential = await storedCredential();
		google(request => {
			const nonce = decodeSegment(request.headers.get("DPoP")!.split(".")[1]!).nonce;
			if (nonce === undefined) return json({ error: "use_dpop_nonce" }, 400, { "DPoP-Nonce": "n1" });
			return json(tokens, 200, { "DPoP-Nonce": nonce === "n1" ? "n2" : "n3" });
		});

		const refreshed = await refreshGoogleAiUltra(credential);
		expect(refreshed).toMatchObject({
			access: "ya29.access",
			refresh: "1//stored-refresh",
			email: "me@example.com",
			dpopKey: credential.dpopKey,
			dpopNonce: "n2",
		});
		expect(requests.map(r => r.form.get("refresh_token"))).toEqual(["1//stored-refresh", "1//stored-refresh"]);

		// A later refresh (another process, after a restart) starts from the stored nonce: no challenge.
		requests = [];
		expect((await refreshGoogleAiUltra(refreshed)).dpopNonce).toBe("n3");
		expect(requests).toHaveLength(1);
	});

	it("asks for a new sign-in when the credential holds no DPoP key", async () => {
		google(() => json(tokens, 200));
		const { dpopKey: _dpopKey, ...keyless } = await storedCredential();
		const error = await refreshGoogleAiUltra(keyless).catch((e: unknown) => e);
		expect(isDefinitiveOAuthFailure(error)).toBe(true);
		expect(requests).toEqual([]);
	});

	it("signing out revokes the refresh token at Google without DPoP", async () => {
		google(() => json({}, 200));
		await signOutGoogleAiUltra(await storedCredential(), {});
		expect(requests).toHaveLength(1);
		expect(requests[0]!.url).toBe("https://oauth2.googleapis.com/revoke");
		expect(requests[0]!.form.get("token")).toBe("1//stored-refresh");
		expect(requests[0]!.headers.has("DPoP")).toBe(false);
	});

	it("reports a revocation Google refuses", async () => {
		google(() => json({ error: "invalid_token" }, 400));
		await expect(signOutGoogleAiUltra(await storedCredential(), {})).rejects.toBeInstanceOf(OAuthError);
	});
});

describe("Google re-consent", () => {
	const SUB = "109969486677617556451";
	const EMAIL = "me@example.com";
	const originalAgentDir = getAgentDir();

	// The re-consent request lives in the agent dir: each test gets its own.
	beforeEach(() => {
		setAgentDir(TempDir.createSync("@pi-google-reconsent-").path());
	});

	afterEach(() => {
		setAgentDir(originalAgentDir);
	});

	function idToken(authorize: URL): string {
		const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
		return `${segment({ alg: "RS256" })}.${segment({
			iss: "https://accounts.google.com",
			aud: authorize.searchParams.get("client_id"),
			exp: Math.floor(Date.now() / 1000) + 3600,
			nonce: authorize.searchParams.get("nonce"),
			sub: SUB,
			email: EMAIL,
		})}.sig`;
	}

	/** One browser sign-in where Google grants `grant`; returns the authorize URL omp opened and the login. */
	async function signIn(grant: {
		scope: string;
		refresh?: string;
	}): Promise<{ authorize: URL; credentials?: OAuthCredentials; error?: unknown }> {
		let authorize: URL | undefined;
		try {
			const credentials = await loginGoogleAiUltra({
				onAuth: ({ url }) => {
					authorize = new URL(url);
				},
				onManualCodeInput: async () =>
					`${authorize!.searchParams.get("redirect_uri")}?code=4/code&state=${authorize!.searchParams.get("state")}`,
				fetch: async () =>
					json(
						{
							...tokens,
							scope: grant.scope,
							id_token: idToken(authorize!),
							...(grant.refresh ? { refresh_token: grant.refresh } : {}),
						},
						200,
					),
			});
			return { authorize: authorize!, credentials };
		} catch (error) {
			return { authorize: authorize!, error };
		}
	}

	const fullGrant = { scope: `openid email ${PER_USER_QUOTA_SCOPE}`, refresh: "1//refresh" };

	it("a normal first sign-in asks neither for consent nor for an account, and keeps the grant's key", async () => {
		const { authorize, credentials, error } = await signIn(fullGrant);
		expect(error).toBeUndefined();
		expect(authorize.searchParams.has("prompt")).toBe(false);
		expect(authorize.searchParams.has("login_hint")).toBe(false);
		expect(credentials).toMatchObject({ refresh: "1//refresh", accountId: SUB });
		expect(parseDpopPrivateJwk(credentials?.dpopKey)).toBeDefined();
	});

	it("a sign-in without the plan scope stays signed in with the plan off, and forces consent for that account once", async () => {
		const short = await signIn({ scope: "openid email", refresh: "1//refresh" });
		expect(short.error).toBeUndefined();
		expect(short.credentials).toMatchObject({ email: EMAIL, refresh: "1//refresh" });
		expect(providerAccessOff("google-ai-ultra", short.credentials?.scope)).toBe(true);

		const retry = await signIn(fullGrant);
		expect(retry.authorize.searchParams.get("prompt")).toBe("consent");
		expect(retry.authorize.searchParams.get("login_hint")).toBe(EMAIL);
		expect(retry.error).toBeUndefined();

		const after = await signIn(fullGrant);
		expect(after.authorize.searchParams.has("prompt")).toBe(false);
		expect(after.authorize.searchParams.has("login_hint")).toBe(false);
	});

	it("a sign-in without a refresh token forces consent next time", async () => {
		const short = await signIn({ scope: fullGrant.scope });
		expect(short.error).toBeInstanceOf(OAuthError);
		const retry = await signIn(fullGrant);
		expect(retry.authorize.searchParams.get("prompt")).toBe("consent");
		expect(retry.authorize.searchParams.get("login_hint")).toBe(EMAIL);
	});

	it("Gemini refusing a token for missing scopes shows the plan off, keeps the sign-in, and forces consent", async () => {
		const model = buildModel({
			id: "gemini-4-hydrogen",
			name: "gemini-4-hydrogen",
			api: "google-interactions",
			provider: "google-ai-ultra",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_048_576,
			maxTokens: 65_536,
		});
		const body = {
			error: {
				code: 403,
				message: "Request had insufficient authentication scopes.",
				status: "PERMISSION_DENIED",
				details: [
					{
						"@type": "type.googleapis.com/google.rpc.ErrorInfo",
						reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
						domain: "googleapis.com",
					},
				],
			},
		};
		const message = await streamGoogleInteractions(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
			{ apiKey: "ya29.access", fetch: async () => json(body, 403), providerRetryWait: async () => {} },
		).result();

		expect(message.errorMessage).toContain("plan is off");
		expect(message.errorMessage).toContain("/login google-ai-ultra");
		expect(isInvalidatedOAuthTokenError(message)).toBe(false);
		const retry = await signIn(fullGrant);
		expect(retry.authorize.searchParams.get("prompt")).toBe("consent");
		expect(retry.authorize.searchParams.has("login_hint")).toBe(false);
	});
});

describe("Google AI Ultra loopback port and remote-browser paste flow", () => {
	const SUB = "109969486677617556451";
	const EMAIL = "me@example.com";
	const originalAgentDir = getAgentDir();

	beforeEach(() => {
		setAgentDir(TempDir.createSync("@pi-google-port-").path());
	});

	afterEach(() => {
		setAgentDir(originalAgentDir);
	});

	function idToken(authorize: URL): string {
		const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
		return `${segment({ alg: "RS256" })}.${segment({
			iss: "https://accounts.google.com",
			aud: authorize.searchParams.get("client_id"),
			exp: Math.floor(Date.now() / 1000) + 3600,
			nonce: authorize.searchParams.get("nonce"),
			sub: SUB,
			email: EMAIL,
		})}.sig`;
	}

	it("advertises paste-code support so remote browsers can finish with a manual paste", () => {
		expect(PASTE_CODE_LOGIN_PROVIDERS.has("google-ai-ultra")).toBe(true);
	});

	it("binds 127.0.0.1:54545 when free, serves /launch -> accounts.google.com, and finishes in one paste", async () => {
		let authInfo: { url: string; launchUrl?: string } | undefined;
		let exchangeRedirectUri: string | undefined;
		let pastePrompts = 0;

		const credentials = await loginGoogleAiUltra({
			onAuth: info => {
				authInfo = info;
			},
			onManualCodeInput: async () => {
				pastePrompts += 1;
				expect(authInfo?.launchUrl).toBe(`http://127.0.0.1:${DEFAULT_CALLBACK_PORT}/launch`);
				// Verify the live /launch route 302-redirects to Google with redirect_uri on 54545.
				const launchResponse = await fetch(authInfo!.launchUrl!, { redirect: "manual" });
				expect(launchResponse.status).toBe(302);
				const location = new URL(launchResponse.headers.get("location") ?? "");
				expect(location.origin).toBe("https://accounts.google.com");
				expect(location.searchParams.get("redirect_uri")).toBe(
					`http://127.0.0.1:${DEFAULT_CALLBACK_PORT}/oauth2callback`,
				);
				const state = location.searchParams.get("state") ?? "";
				return `http://127.0.0.1:${DEFAULT_CALLBACK_PORT}/oauth2callback?state=${encodeURIComponent(state)}&code=4%2F0Ab_remote_code&scope=openid+email`;
			},
			fetch: async (_input, init) => {
				const form = new URLSearchParams(String(init?.body));
				exchangeRedirectUri = form.get("redirect_uri") ?? undefined;
				expect(form.get("code")).toBe("4/0Ab_remote_code");
				return json(
					{
						...tokens,
						scope: `openid email ${PER_USER_QUOTA_SCOPE}`,
						refresh_token: "1//refresh",
						id_token: idToken(new URL(authInfo!.url)),
					},
					200,
				);
			},
		});

		expect(pastePrompts).toBe(1);
		expect(exchangeRedirectUri).toBe(`http://127.0.0.1:${DEFAULT_CALLBACK_PORT}/oauth2callback`);
		expect(credentials).toMatchObject({ access: "ya29.access", refresh: "1//refresh", accountId: SUB });
	});

	it("falls back to an ephemeral 127.0.0.1 port when 54545 is already bound", async () => {
		const blocker = Bun.serve({
			hostname: "127.0.0.1",
			port: DEFAULT_CALLBACK_PORT,
			reusePort: false,
			fetch: () => new Response("occupied", { status: 500 }),
		});
		const progress: string[] = [];
		let authInfo: { url: string; launchUrl?: string } | undefined;
		try {
			const credentials = await loginGoogleAiUltra({
				onAuth: info => {
					authInfo = info;
				},
				onProgress: msg => progress.push(msg),
				onManualCodeInput: async () => {
					const authorize = new URL(authInfo!.url);
					const redirectUri = authorize.searchParams.get("redirect_uri") ?? "";
					const state = authorize.searchParams.get("state") ?? "";
					return `${redirectUri}?code=4%2Ffallback_code&state=${encodeURIComponent(state)}`;
				},
				fetch: async () =>
					json(
						{
							...tokens,
							scope: `openid email ${PER_USER_QUOTA_SCOPE}`,
							refresh_token: "1//refresh",
							id_token: idToken(new URL(authInfo!.url)),
						},
						200,
					),
			});

			const authorize = new URL(authInfo!.url);
			const redirectUri = new URL(authorize.searchParams.get("redirect_uri") ?? "");
			expect(redirectUri.hostname).toBe("127.0.0.1");
			expect(redirectUri.pathname).toBe("/oauth2callback");
			expect(Number(redirectUri.port)).toBeGreaterThan(0);
			expect(Number(redirectUri.port)).not.toBe(DEFAULT_CALLBACK_PORT);
			expect(authInfo!.launchUrl).toBe(`http://127.0.0.1:${redirectUri.port}/launch`);
			expect(
				progress.some(
					msg =>
						msg.includes(`Preferred port ${DEFAULT_CALLBACK_PORT} unavailable`) &&
						msg.includes(`using port ${redirectUri.port}`),
				),
			).toBe(true);
			expect(credentials).toMatchObject({ access: "ya29.access", refresh: "1//refresh" });
		} finally {
			blocker.stop(true);
		}
	});

	it("rejects a pasted callback URL with a mismatched state and accepts the matching one", async () => {
		let authInfo: { url: string; launchUrl?: string } | undefined;
		let pastePrompts = 0;
		const exchangedCodes: string[] = [];

		const credentials = await loginGoogleAiUltra({
			onAuth: info => {
				authInfo = info;
			},
			onManualCodeInput: async () => {
				pastePrompts += 1;
				const authorize = new URL(authInfo!.url);
				const redirectUri = authorize.searchParams.get("redirect_uri") ?? "";
				const state = authorize.searchParams.get("state") ?? "";
				if (pastePrompts === 1) {
					return `${redirectUri}?code=wrong-code&state=wrong-state`;
				}
				// Also verifies scheme-less address-bar copy from a mobile browser.
				return `${redirectUri.replace(/^http:\/\//, "")}?code=good-code&state=${encodeURIComponent(state)}`;
			},
			fetch: async (_input, init) => {
				const form = new URLSearchParams(String(init?.body));
				exchangedCodes.push(form.get("code") ?? "");
				return json(
					{
						...tokens,
						scope: `openid email ${PER_USER_QUOTA_SCOPE}`,
						refresh_token: "1//refresh",
						id_token: idToken(new URL(authInfo!.url)),
					},
					200,
				);
			},
		});

		expect(pastePrompts).toBe(2);
		expect(exchangedCodes).toEqual(["good-code"]);
		expect(credentials).toMatchObject({ access: "ya29.access", refresh: "1//refresh" });
	});
});
