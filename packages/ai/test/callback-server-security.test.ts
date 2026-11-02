import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import {
	canBindIpv6Loopback,
	mockIpv4OnlyInterfaces,
	type StartedCallbackFlow,
	startCallbackFlow,
} from "./helpers/uai2";

class IssuerGuardedFlow extends OAuthCallbackFlow {
	readonly expectedIssuer: string;

	constructor(expectedIssuer: string) {
		super({}, { preferredPort: 0 });
		this.expectedIssuer = expectedIssuer;
	}
	async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string }> {
		const url = new URL(this.expectedIssuer);
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set("state", state);
		return { url: url.toString() };
	}

	async exchangeToken(code: string): Promise<OAuthCredentials> {
		return { access: code, refresh: "refresh", expires: Date.now() + 60_000 };
	}

	override onAuthorizeRedirect(url: URL): void {
		// Mirrors MCPOAuthFlow: compare the RFC 9207 `iss` parameter against the
		// authorization-server issuer; a legacy AS omits `iss`.
		const iss = url.searchParams.get("iss");
		if (iss === null) return;
		// Mirror the real flow's message shape so the untrusted value actually
		// reaches the failure page. A constant message would leave the escaping
		// assertions in the tests below unfalsifiable.
		if (iss !== this.expectedIssuer) {
			throw new Error(`OAuth iss mismatch (RFC 9207): expected ${this.expectedIssuer}, got ${iss}`);
		}
	}
}

/**
 * Whether this host can bind the IPv6 loopback at all. Probed with `Bun.serve`
 * rather than the flow's own `os.networkInterfaces()` check, so a broken
 * production probe fails loudly instead of skipping into a false green (same
 * guard as `callback-server-dual-stack.test.ts`).
 */
const ipv6Loopback = (() => {
	try {
		Bun.serve({ hostname: "::1", port: 0, fetch: () => new Response("probe") }).stop(true);
		return true;
	} catch {
		return false;
	}
})();

const ipv6Loopback = canBindIpv6Loopback();

/** Run `body` against a live flow, always tearing it down. */
async function withFlow(body: (flow: StartedCallbackFlow) => Promise<void>) {
	const flow = await startCallbackFlow();
	try {
		await body(flow);
	} finally {
		await flow.stop();
	}
}

const callbackUrl = (redirectUri: string, params: Record<string, string>) =>
	`${redirectUri}?${new URLSearchParams(params)}`;

async function pageState(response: Response): Promise<unknown> {
	const { document } = parseHTML(await response.text());
	expect(document.getElementById("injected")).toBeNull();
	return JSON.parse(document.getElementById("server-state")?.textContent ?? "");
}

/** Record every hostname the flow hands to `Bun.serve` while still binding for real. */
function recordBoundHostnames(): (string | undefined)[] {
	const serve = Bun.serve;
	const hostnames: (string | undefined)[] = [];
	vi.spyOn(Bun, "serve").mockImplementation(options => {
		hostnames.push(options.hostname);
		return serve(options);
	});
	return hostnames;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("OAuthCallbackFlow callback security", () => {
	it.each([
		["markup", "</ScRiPt><script id=injected>globalThis.callbackInjected=1</script><b>denied & retry</b>"],
		["replacement patterns", "$& $' $" + "` $$"],
	])("preserves %s in provider errors as inert page data without a valid state", (_, errorText) =>
		withFlow(async ({ redirectUri }) => {
			const response = await fetch(
				callbackUrl(redirectUri, { error: "access_denied", error_description: errorText }),
			);
			expect(response.status).toBe(500);
			expect(await pageState(response)).toEqual({ ok: false, error: `Authorization failed: ${errorText}` });
		}),
	);

	it("preserves callback codes containing markup and replacement patterns", () =>
		withFlow(async ({ redirectUri, state, login }) => {
			const code = "</script><script id=injected>globalThis.callbackInjected=1</script> $& $'";
			const response = await fetch(callbackUrl(redirectUri, { code, state }));
			expect(response.status).toBe(200);
			expect((await login).access).toBe(`access-${code}`);
			expect(await pageState(response)).toEqual({ ok: true, code, state });
		}));

	it("keeps waiting after invalid callback requests and accepts the legitimate callback", () =>
		withFlow(async ({ redirectUri, state, login }) => {
			for (const invalid of [
				callbackUrl(redirectUri, { error: "access_denied", error_description: "Denied" }),
				redirectUri,
				callbackUrl(redirectUri, { code: "attacker-code", state: "wrong-state" }),
			]) {
				expect((await fetch(invalid)).status).toBe(500);
			}
			expect((await fetch(callbackUrl(redirectUri, { code: "legitimate-code", state }))).status).toBe(200);
			expect((await login).access).toBe("access-legitimate-code");
		}));

	it("surfaces provider denials that carry the expected state instead of waiting for the timeout", () =>
		withFlow(async ({ redirectUri, state, login }) => {
			const response = await fetch(
				callbackUrl(redirectUri, { error: "access_denied", error_description: "User denied", state }),
			);
			// Declining consent is a choice: the page reads as canceled, not failed.
			expect(response.status).toBe(200);
			expect(await pageState(response)).toMatchObject({ ok: false, canceled: true });
			await expect(login).rejects.toThrow("Authorization failed: User denied");
		}));

	it("binds localhost callbacks to the loopback literals only, IPv4 first", async () => {
		const hostnames = recordBoundHostnames();
		await withFlow(async () => {
			expect(hostnames[0]).toBe("127.0.0.1");
			expect(hostnames.every(hostname => hostname === "127.0.0.1" || hostname === "::1")).toBe(true);
			// The ::1 companion keeps a wildcard-bound dev server from answering
			// `localhost` traffic the browser resolved to ::1 (#8081).
			if (ipv6Loopback) expect(hostnames).toContain("::1");
		});
	});

	it("serves IPv4 alone without attempting ::1 when the host has no IPv6 loopback", async () => {
		mockIpv4OnlyInterfaces();
		const hostnames = recordBoundHostnames();
		// No ::1 attempt: a misleading bind error can never be misread as a port collision.
		await withFlow(async () => expect(hostnames).toEqual(["127.0.0.1"]));
	});

	it("rejects a callback whose RFC 9207 issuer does not match the authorization server", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		const authFired = Promise.withResolvers<OAuthAuthInfo>();
		flow.ctrl = { onAuth: info => authFired.resolve(info), signal: abort.signal };
		const login = flow.login();
		void login.catch(() => undefined);
		const info = await authFired.promise;

		try {
			const authUrl = new URL(info.url);
			const redirectUri = authUrl.searchParams.get("redirect_uri");
			const state = authUrl.searchParams.get("state");
			if (!redirectUri || !state) throw new Error("OAuth test flow did not advertise its callback parameters");

			const attacker = `${redirectUri}?code=stolen-code&state=${encodeURIComponent(state)}&iss=${encodeURIComponent("https://attacker.example.com")}`;
			const attackerResponse = await fetch(attacker);
			expect(attackerResponse.status).toBe(500);
			const page = await attackerResponse.text();
			expect(page).toContain('"ok":false');
			expect(page).toContain("OAuth iss mismatch");
			await expect(login).rejects.toThrow("OAuth iss mismatch");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("accepts a callback whose RFC 9207 issuer matches the discovered authorization server", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		const authFired = Promise.withResolvers<OAuthAuthInfo>();
		flow.ctrl = { onAuth: info => authFired.resolve(info), signal: abort.signal };
		const login = flow.login();
		void login.catch(() => undefined);
		const info = await authFired.promise;

		try {
			const authUrl = new URL(info.url);
			const redirectUri = authUrl.searchParams.get("redirect_uri");
			const state = authUrl.searchParams.get("state");
			if (!redirectUri || !state) throw new Error("OAuth test flow did not advertise its callback parameters");

			const legitimate = `${redirectUri}?code=legitimate-code&state=${encodeURIComponent(state)}&iss=${encodeURIComponent("https://auth.example.com/tenant")}`;
			const response = await fetch(legitimate);
			expect(response.status).toBe(200);
			expect((await login).access).toBe("legitimate-code");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("accepts a legacy callback that omits the iss parameter", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		const authFired = Promise.withResolvers<OAuthAuthInfo>();
		flow.ctrl = { onAuth: info => authFired.resolve(info), signal: abort.signal };
		const login = flow.login();
		void login.catch(() => undefined);
		const info = await authFired.promise;

		try {
			const authUrl = new URL(info.url);
			const redirectUri = authUrl.searchParams.get("redirect_uri");
			const state = authUrl.searchParams.get("state");
			if (!redirectUri || !state) throw new Error("OAuth test flow did not advertise its callback parameters");

			const response = await fetch(`${redirectUri}?code=legacy-code&state=${encodeURIComponent(state)}`);
			expect(response.status).toBe(200);
			expect((await login).access).toBe("legacy-code");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("rejects a pasted redirect whose RFC 9207 issuer does not match", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		flow.ctrl = {
			onAuth: () => {},
			onManualCodeInput: async () =>
				"https://localhost/callback?code=stolen-code&iss=https%3A%2F%2Fattacker.example.com",
			signal: abort.signal,
		};
		const login = flow.login();
		void login.catch(() => undefined);
		try {
			await expect(login).rejects.toThrow("OAuth iss mismatch");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("accepts a pasted redirect whose RFC 9207 issuer matches", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		flow.ctrl = {
			onAuth: () => {},
			onManualCodeInput: async () =>
				"https://localhost/callback?code=legitimate-code&iss=https%3A%2F%2Fauth.example.com%2Ftenant",
			signal: abort.signal,
		};
		const login = flow.login();
		void login.catch(() => undefined);
		try {
			expect((await login).access).toBe("legitimate-code");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("rejects a pasted bare query string whose RFC 9207 issuer does not match", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		flow.ctrl = {
			onAuth: () => {},
			onManualCodeInput: async () => "code=stolen-code&iss=https%3A%2F%2Fattacker.example.com",
			signal: abort.signal,
		};
		const login = flow.login();
		void login.catch(() => undefined);
		try {
			await expect(login).rejects.toThrow("OAuth iss mismatch");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("HTML-escapes untrusted issuer text in the callback failure page", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		const authFired = Promise.withResolvers<OAuthAuthInfo>();
		flow.ctrl = { onAuth: info => authFired.resolve(info), signal: abort.signal };
		const login = flow.login();
		void login.catch(() => undefined);
		const info = await authFired.promise;
		try {
			const authUrl = new URL(info.url);
			const redirectUri = authUrl.searchParams.get("redirect_uri");
			const state = authUrl.searchParams.get("state");
			if (!redirectUri || !state) throw new Error("OAuth test flow did not advertise its callback parameters");
			const injected = `${redirectUri}?code=x&state=${encodeURIComponent(state)}&iss=${encodeURIComponent("</script><script>alert(1)</script>")}`;
			const response = await fetch(injected);
			const page = await response.text();
			expect(response.status).toBe(500);
			// The injected `iss` must actually reach the page, or this test
			// proves nothing: assert the JSON-escaped form is present and no
			// raw `</script>` survives to close the script element early.
			expect(page).toContain("\\u003c/script\\u003e");
			expect(page).not.toContain("</script><script>alert");
			await expect(login).rejects.toThrow("OAuth iss mismatch");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("rejects a pasted hash-prefixed fragment whose RFC 9207 issuer does not match", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		flow.ctrl = {
			onAuth: () => {},
			onManualCodeInput: async () => "#code=stolen-code&iss=https%3A%2F%2Fattacker.example.com",
			signal: abort.signal,
		};
		const login = flow.login();
		void login.catch(() => undefined);
		try {
			await expect(login).rejects.toThrow("OAuth iss mismatch");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("skips the issuer guard for a pasted bare authorization code", async () => {
		// A bare code is not a callback URL, so the flow must not synthesize one
		// and invoke the guard: a strict server (iss advertised) would otherwise
		// reject every bare paste. The probe throws on any hook invocation, so a
		// successful exchange proves the hook was skipped.
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		flow.onAuthorizeRedirect = () => {
			throw new Error("issuer guard must not run for a bare pasted code");
		};
		const abort = new AbortController();
		flow.ctrl = {
			onAuth: () => {},
			onManualCodeInput: async () => "legitimate-code",
			signal: abort.signal,
		};
		const login = flow.login();
		void login.catch(() => undefined);
		try {
			expect((await login).access).toBe("legitimate-code");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("accepts a pasted bare query string whose RFC 9207 issuer matches", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		flow.ctrl = {
			onAuth: () => {},
			onManualCodeInput: async () => "code=legitimate-code&iss=https%3A%2F%2Fauth.example.com%2Ftenant",
			signal: abort.signal,
		};
		const login = flow.login();
		void login.catch(() => undefined);
		try {
			expect((await login).access).toBe("legitimate-code");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("rejects a callback whose RFC 9207 issuer does not match the authorization server", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		const authFired = Promise.withResolvers<OAuthAuthInfo>();
		flow.ctrl = { onAuth: info => authFired.resolve(info), signal: abort.signal };
		const login = flow.login();
		void login.catch(() => undefined);
		const info = await authFired.promise;

		try {
			const authUrl = new URL(info.url);
			const redirectUri = authUrl.searchParams.get("redirect_uri");
			const state = authUrl.searchParams.get("state");
			if (!redirectUri || !state) throw new Error("OAuth test flow did not advertise its callback parameters");

			const attacker = `${redirectUri}?code=stolen-code&state=${encodeURIComponent(state)}&iss=${encodeURIComponent("https://attacker.example.com")}`;
			const attackerResponse = await fetch(attacker);
			expect(attackerResponse.status).toBe(500);
			const page = await attackerResponse.text();
			expect(page).toContain('"ok":false');
			expect(page).toContain("OAuth iss mismatch");
			await expect(login).rejects.toThrow("OAuth iss mismatch");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("accepts a callback whose RFC 9207 issuer matches the discovered authorization server", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		const authFired = Promise.withResolvers<OAuthAuthInfo>();
		flow.ctrl = { onAuth: info => authFired.resolve(info), signal: abort.signal };
		const login = flow.login();
		void login.catch(() => undefined);
		const info = await authFired.promise;

		try {
			const authUrl = new URL(info.url);
			const redirectUri = authUrl.searchParams.get("redirect_uri");
			const state = authUrl.searchParams.get("state");
			if (!redirectUri || !state) throw new Error("OAuth test flow did not advertise its callback parameters");

			const legitimate = `${redirectUri}?code=legitimate-code&state=${encodeURIComponent(state)}&iss=${encodeURIComponent("https://auth.example.com/tenant")}`;
			const response = await fetch(legitimate);
			expect(response.status).toBe(200);
			expect((await login).access).toBe("legitimate-code");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("accepts a legacy callback that omits the iss parameter", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		const authFired = Promise.withResolvers<OAuthAuthInfo>();
		flow.ctrl = { onAuth: info => authFired.resolve(info), signal: abort.signal };
		const login = flow.login();
		void login.catch(() => undefined);
		const info = await authFired.promise;

		try {
			const authUrl = new URL(info.url);
			const redirectUri = authUrl.searchParams.get("redirect_uri");
			const state = authUrl.searchParams.get("state");
			if (!redirectUri || !state) throw new Error("OAuth test flow did not advertise its callback parameters");

			const response = await fetch(`${redirectUri}?code=legacy-code&state=${encodeURIComponent(state)}`);
			expect(response.status).toBe(200);
			expect((await login).access).toBe("legacy-code");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("rejects a pasted redirect whose RFC 9207 issuer does not match", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		flow.ctrl = {
			onAuth: () => {},
			onManualCodeInput: async () =>
				"https://localhost/callback?code=stolen-code&iss=https%3A%2F%2Fattacker.example.com",
			signal: abort.signal,
		};
		const login = flow.login();
		void login.catch(() => undefined);
		try {
			await expect(login).rejects.toThrow("OAuth iss mismatch");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("accepts a pasted redirect whose RFC 9207 issuer matches", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		flow.ctrl = {
			onAuth: () => {},
			onManualCodeInput: async () =>
				"https://localhost/callback?code=legitimate-code&iss=https%3A%2F%2Fauth.example.com%2Ftenant",
			signal: abort.signal,
		};
		const login = flow.login();
		void login.catch(() => undefined);
		try {
			expect((await login).access).toBe("legitimate-code");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("rejects a pasted bare query string whose RFC 9207 issuer does not match", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		flow.ctrl = {
			onAuth: () => {},
			onManualCodeInput: async () => "code=stolen-code&iss=https%3A%2F%2Fattacker.example.com",
			signal: abort.signal,
		};
		const login = flow.login();
		void login.catch(() => undefined);
		try {
			await expect(login).rejects.toThrow("OAuth iss mismatch");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("HTML-escapes untrusted issuer text in the callback failure page", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		const authFired = Promise.withResolvers<OAuthAuthInfo>();
		flow.ctrl = { onAuth: info => authFired.resolve(info), signal: abort.signal };
		const login = flow.login();
		void login.catch(() => undefined);
		const info = await authFired.promise;
		try {
			const authUrl = new URL(info.url);
			const redirectUri = authUrl.searchParams.get("redirect_uri");
			const state = authUrl.searchParams.get("state");
			if (!redirectUri || !state) throw new Error("OAuth test flow did not advertise its callback parameters");
			const injected = `${redirectUri}?code=x&state=${encodeURIComponent(state)}&iss=${encodeURIComponent("</script><script>alert(1)</script>")}`;
			const response = await fetch(injected);
			const page = await response.text();
			expect(response.status).toBe(500);
			// The injected `iss` must actually reach the page, or this test
			// proves nothing: assert the JSON-escaped form is present and no
			// raw `</script>` survives to close the script element early.
			expect(page).toContain("\\u003c/script\\u003e");
			expect(page).not.toContain("</script><script>alert");
			await expect(login).rejects.toThrow("OAuth iss mismatch");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("rejects a pasted hash-prefixed fragment whose RFC 9207 issuer does not match", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		flow.ctrl = {
			onAuth: () => {},
			onManualCodeInput: async () => "#code=stolen-code&iss=https%3A%2F%2Fattacker.example.com",
			signal: abort.signal,
		};
		const login = flow.login();
		void login.catch(() => undefined);
		try {
			await expect(login).rejects.toThrow("OAuth iss mismatch");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("skips the issuer guard for a pasted bare authorization code", async () => {
		// A bare code is not a callback URL, so the flow must not synthesize one
		// and invoke the guard: a strict server (iss advertised) would otherwise
		// reject every bare paste. The probe throws on any hook invocation, so a
		// successful exchange proves the hook was skipped.
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		flow.onAuthorizeRedirect = () => {
			throw new Error("issuer guard must not run for a bare pasted code");
		};
		const abort = new AbortController();
		flow.ctrl = {
			onAuth: () => {},
			onManualCodeInput: async () => "legitimate-code",
			signal: abort.signal,
		};
		const login = flow.login();
		void login.catch(() => undefined);
		try {
			expect((await login).access).toBe("legitimate-code");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});

	it("accepts a pasted bare query string whose RFC 9207 issuer matches", async () => {
		const flow = new IssuerGuardedFlow("https://auth.example.com/tenant");
		const abort = new AbortController();
		flow.ctrl = {
			onAuth: () => {},
			onManualCodeInput: async () => "code=legitimate-code&iss=https%3A%2F%2Fauth.example.com%2Ftenant",
			signal: abort.signal,
		};
		const login = flow.login();
		void login.catch(() => undefined);
		try {
			expect((await login).access).toBe("legitimate-code");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});
});
});
