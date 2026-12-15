import { beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	readActiveAuth,
	readProviderAuth,
	writeProviderAuth,
} from "../src/auth-store.js";
import {
	buildManagedRequest,
	endpointFor,
	formatWait,
	type ManagerLike,
	type PipelineDeps,
	type PipelineSettings,
	settingsFrom,
} from "../src/pipeline.js";
import {
	type ManagedAccount,
	type OAuthAuthDetails,
	prepareAntigravityRequest,
} from "../src/upstream.js";

const SETTINGS: PipelineSettings = {
	providerID: "google",
	accountSelectionStrategy: "sticky",
	softQuotaThresholdPercent: 100,
	softQuotaCacheTtlMs: 600_000,
	pidOffsetEnabled: false,
	maxWaitMs: 300_000,
	cliFirst: false,
	quotaFallback: false,
};

const URL =
	"https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-3-flash:streamGenerateContent";

const account = {
	index: 0,
	email: "a@example.com",
	fingerprint: { id: "fp" },
} as unknown as ManagedAccount;
const freshAuth: OAuthAuthDetails = {
	type: "oauth",
	refresh: "refresh-token",
	access: "access-token",
	expires: Date.now() + 3_600_000,
};
const expiredAuth: OAuthAuthDetails = { ...freshAuth, expires: 1 };

/** Manager stand-in whose selection results are queued. */
function manager(
	queue: Array<ManagedAccount | null | undefined>,
): ManagerLike & { saved: number } {
	const calls = { saved: 0 };
	return {
		get saved() {
			return calls.saved;
		},
		getAccountCount: () => 1,
		getCurrentOrNextForFamily: () => queue.shift() ?? null,
		areAllAccountsOverSoftQuota: () => false,
		getMinWaitTimeForSoftQuota: () => null,
		getMinWaitTimeForFamily: () => 5_000,
		markAccountCoolingDown: () => undefined,
		markRateLimited: () => undefined,
		toAuthDetails: () => expiredAuth,
		updateFromAuth: () => undefined,
		saveToDisk: async () => {
			calls.saved += 1;
		},
	};
}

type PrepareArgs = Parameters<PipelineDeps["prepare"]>;

function deps(
	overrides: Partial<PipelineDeps> = {},
): PipelineDeps & { prepared: PrepareArgs[]; slept: number[] } {
	const prepared: PrepareArgs[] = [];
	const slept: number[] = [];
	return {
		prepared,
		slept,
		log: () => undefined,
		readAuth: async () => freshAuth,
		loadManager: async () => manager([account]),
		refresh: async () => freshAuth,
		projectContext: async (auth) => ({
			auth,
			effectiveProjectId: "aicode-consumers",
		}),
		prepare: ((
			input,
			init,
			accessToken,
			projectId,
			endpoint,
			headerStyle,
			forceThinkingRecovery,
			options,
		) => {
			prepared.push([
				input,
				init,
				accessToken,
				projectId,
				endpoint,
				headerStyle,
				forceThinkingRecovery,
				options,
			] as PrepareArgs);
			return {
				request:
					"https://cloudcode-pa.googleapis.com/v1beta/models/x:streamGenerateContent",
				init: {
					method: "POST",
					headers: new Headers({ "x-test": "1" }),
					body: "{}",
				},
				streaming: true,
				requestedModel: "x",
			};
		}) as PipelineDeps["prepare"],
		now: () => 1_000_000,
		sleep: async (ms) => {
			slept.push(ms);
		},
		...overrides,
	};
}

describe("buildManagedRequest", () => {
	test("ignores requests that are not for the Generative Language API", async () => {
		const result = await buildManagedRequest(
			new Request("https://example.com/v1/models"),
			deps(),
			SETTINGS,
		);
		expect(result).toBeUndefined();
	});

	test("ignores requests when opencode holds a non-OAuth credential", async () => {
		const d = deps({
			readAuth: async () =>
				({ type: "api", key: "k" }) as unknown as OAuthAuthDetails,
		});
		expect(
			await buildManagedRequest(new Request(URL), d, SETTINGS),
		).toBeUndefined();
	});

	test("uses the account pool when opencode holds no credential", async () => {
		const seeds: unknown[] = [];
		const d = deps({
			readAuth: async () => undefined,
			loadManager: async (auth) => {
				seeds.push(auth);
				return manager([account]);
			},
		});
		expect(
			await buildManagedRequest(new Request(URL), d, SETTINGS),
		).toBeDefined();
		expect(seeds).toEqual([undefined]);
	});

	test("tells the user how to sign in when there are no accounts", async () => {
		const d = deps({
			readAuth: async () => undefined,
			loadManager: async () => ({ ...manager([]), getAccountCount: () => 0 }),
		});
		await expect(
			buildManagedRequest(new Request(URL), d, SETTINGS),
		).rejects.toThrow("opencode auth login");
	});

	test("prepares the request with the selected account's token", async () => {
		const d = deps();
		const request = new Request(URL, {
			method: "POST",
			body: '{"a":1}',
			headers: { "x-goog-api-key": "", "content-type": "application/json" },
		});
		const built = await buildManagedRequest(request, d, SETTINGS);
		expect(built).toBeDefined();
		expect(d.prepared[0]?.[2]).toBe("access-token");
		expect(d.prepared[0]?.[5]).toBe("antigravity");
		// The provider's own (empty) API key must not survive into the prepared
		// request: Google rejects it before ever seeing the bearer token.
		const preparedHeaders = new Headers(d.prepared[0]?.[1]?.headers);
		expect(preparedHeaders.has("x-goog-api-key")).toBe(false);
		expect(preparedHeaders.has("authorization")).toBe(false);
		expect(preparedHeaders.get("content-type")).toBe("application/json");
		expect(built?.request.url).toBe(
			"https://cloudcode-pa.googleapis.com/v1beta/models/x:streamGenerateContent",
		);
		expect(built?.meta.streaming).toBe(true);
	});

	test("sends Gemini 4 Argon under the tiered id the backend serves", async () => {
		const d = deps();
		const request = new Request(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-4-argon:streamGenerateContent",
			{ method: "POST", body: "{}" },
		);
		await buildManagedRequest(request, d, SETTINGS);
		expect(String(d.prepared[0]?.[0])).toContain(
			"/models/gemini-4-argon-medium:",
		);
	});

	test("sends the ids opencode lists under the ones the backend serves", async () => {
		const d = deps({ prepare: prepareAntigravityRequest });
		const cases: Array<[string, string | undefined, string]> = [
			["gemini-4-neon", "low", "gemini-4-neon-low"],
			["gemini-4-neon", undefined, "gemini-4-neon-high"],
			["gemini-4-hydrogen", "xhigh", "gemini-4-hydrogen-xhigh"],
			["gemini-4-carbon", "medium", "gemini-4-carbon-medium"],
			["gemini-flash-latest", "high", "gemini-3.8-flash-tiered"],
			["gemini-flash-lite-latest", "low", "gemini-3.5-flash-lite"],
			["gemini-pro-latest", "high", "gemini-4-hydrogen-tiered-xhigh"],
		];
		for (const [model, thinkingLevel, expected] of cases) {
			const request = new Request(
				`https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent`,
				{
					method: "POST",
					body: JSON.stringify({
						contents: [{ role: "user", parts: [{ text: "hi" }] }],
						generationConfig: thinkingLevel
							? { thinkingConfig: { thinkingLevel } }
							: undefined,
					}),
				},
			);
			const built = await buildManagedRequest(request, d, SETTINGS);
			const body = JSON.parse((await built?.request.text()) ?? "{}");
			expect(body.model).toBe(expected);
			expect(built?.meta.model).toBe(expected.replace(/-tiered$/, ""));
		}
	});

	test("leaves tiered Argon ids untouched", async () => {
		const d = deps();
		const request = new Request(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-4-argon-high:streamGenerateContent",
			{ method: "POST", body: "{}" },
		);
		await buildManagedRequest(request, d, SETTINGS);
		expect(String(d.prepared[0]?.[0])).toContain(
			"/models/gemini-4-argon-high:",
		);
	});

	test("sends versioned Gemini 3 flash under its tiered alias at its thinking level", async () => {
		const d = deps({
			prepare: (() => ({
				request:
					"https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:streamGenerateContent?alt=sse",
				init: {
					method: "POST",
					body: JSON.stringify({
						project: "aicode-consumers",
						model: "gemini-3.8-flash",
						request: {
							generationConfig: { thinkingConfig: { thinkingLevel: "medium" } },
						},
					}),
				},
				streaming: true,
				effectiveModel: "gemini-3.8-flash",
			})) as unknown as PipelineDeps["prepare"],
		});
		const request = new Request(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent",
			{ method: "POST", body: "{}" },
		);
		const built = await buildManagedRequest(request, d, SETTINGS);
		const body = JSON.parse((await built?.request.text()) ?? "{}");
		expect(body.model).toBe("gemini-3.8-flash-tiered");
		expect(body.request.generationConfig.thinkingConfig.thinkingLevel).toBe(
			"medium",
		);
		expect(built?.meta.effectiveModel).toBe("gemini-3.8-flash-tiered");
	});

	test("tiers versioned Gemini 3 flash through the real request preparation", async () => {
		const d = deps({ prepare: prepareAntigravityRequest });
		const cases: Array<[string, unknown, string, string | undefined]> = [
			["gemini-3.8-flash", undefined, "gemini-3.8-flash-tiered", "low"],
			[
				"gemini-3.8-flash",
				{ thinkingConfig: { thinkingLevel: "high" } },
				"gemini-3.8-flash-tiered",
				"high",
			],
			[
				"gemini-3.8-flash-medium",
				undefined,
				"gemini-3.8-flash-tiered",
				"medium",
			],
			["gemini-3-flash", undefined, "gemini-3-flash", "low"],
		];
		for (const [model, generationConfig, expected, level] of cases) {
			const request = new Request(
				`https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent`,
				{
					method: "POST",
					body: JSON.stringify({
						contents: [{ role: "user", parts: [{ text: "hi" }] }],
						generationConfig,
					}),
				},
			);
			const built = await buildManagedRequest(request, d, SETTINGS);
			const body = JSON.parse((await built?.request.text()) ?? "{}");
			expect(body.model).toBe(expected);
			expect(body.request.generationConfig?.thinkingConfig?.thinkingLevel).toBe(
				level,
			);
		}
	});

	test("keeps the requested thinking level on the tiered flash alias", async () => {
		const d = deps({ prepare: prepareAntigravityRequest });
		const request = new Request(
			"https://generativelanguage.googleapis.com/v1beta/models/antigravity-gemini-3.8-flash-tiered:streamGenerateContent",
			{
				method: "POST",
				body: JSON.stringify({
					contents: [{ role: "user", parts: [{ text: "hi" }] }],
					generationConfig: {
						thinkingConfig: { includeThoughts: true, thinkingLevel: "high" },
					},
				}),
			},
		);
		const built = await buildManagedRequest(request, d, SETTINGS);
		const body = JSON.parse((await built?.request.text()) ?? "{}");
		// The alias resolves its tier from the level, so preparation's default
		// (`low`) would silently run the model at its cheapest tier.
		expect(body.model).toBe("gemini-3.8-flash-tiered");
		expect(body.request.generationConfig.thinkingConfig).toEqual({
			includeThoughts: true,
			thinkingLevel: "high",
		});
		expect(built?.meta.effectiveModel).toBe("gemini-3.8-flash-tiered");
	});

	test("restores the requested level on an unversioned Gemini 3 id", async () => {
		const d = deps({ prepare: prepareAntigravityRequest });
		const request = new Request(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:streamGenerateContent",
			{
				method: "POST",
				body: JSON.stringify({
					contents: [{ role: "user", parts: [{ text: "hi" }] }],
					generationConfig: { thinkingConfig: { thinkingLevel: "medium" } },
				}),
			},
		);
		const built = await buildManagedRequest(request, d, SETTINGS);
		const body = JSON.parse((await built?.request.text()) ?? "{}");
		expect(body.model).toBe("gemini-3-flash");
		expect(body.request.generationConfig.thinkingConfig.thinkingLevel).toBe(
			"medium",
		);
	});

	test("sends the tool schemas opencode V2 names parametersJsonSchema", async () => {
		const d = deps({ prepare: prepareAntigravityRequest });
		const request = new Request(URL, {
			method: "POST",
			body: JSON.stringify({
				contents: [{ role: "user", parts: [{ text: "hi" }] }],
				tools: [
					{
						functionDeclarations: [
							{
								name: "read",
								description: "Read a file",
								parametersJsonSchema: {
									type: "object",
									properties: { filePath: { type: "string" } },
									required: ["filePath"],
								},
							},
						],
					},
				],
			}),
		});
		const built = await buildManagedRequest(request, d, SETTINGS);
		const body = JSON.parse((await built?.request.text()) ?? "{}");
		const declaration = body.request.tools[0].functionDeclarations[0];
		expect(declaration.parameters.properties.filePath).toMatchObject({
			type: "string",
		});
		expect(built?.meta.toolDebugPayload).not.toContain('"properties":{}');
	});

	test("sends opencode's system prompt without the text the backend refuses", async () => {
		const d = deps({ prepare: prepareAntigravityRequest });
		const request = new Request(URL, {
			method: "POST",
			body: JSON.stringify({
				contents: [
					{
						role: "user",
						parts: [{ text: "call tools.opencode.session_move for me" }],
					},
				],
				systemInstruction: {
					parts: [
						{
							text: "consider using `execute` to call `tools.opencode.session_move`",
						},
					],
				},
			}),
		});
		const built = await buildManagedRequest(request, d, SETTINGS);
		const body = JSON.parse((await built?.request.text()) ?? "{}");
		const system = JSON.stringify(body.request.systemInstruction);
		expect(system).not.toMatch(/tools\.opencode\.session_move/i);
		expect(system).toContain('tools.opencode[\\"session_move\\"]');
		// The user's own words are not the backend's concern and stay as written.
		expect(body.request.contents[0].parts[0].text).toBe(
			"call tools.opencode.session_move for me",
		);
	});

	test("prepares the request with the CLI User-Agent identity", async () => {
		const d = deps();
		const request = new Request(URL, { method: "POST", body: "{}" });
		await buildManagedRequest(request, d, SETTINGS);
		const fingerprint = (
			d.prepared[0]?.[7] as { fingerprint?: { userAgent?: string } }
		)?.fingerprint;
		expect(fingerprint?.userAgent?.startsWith("antigravity/cli/")).toBe(true);
	});

	test("spends quota on the resolved project instead of an empty one", async () => {
		const d = deps();
		const request = new Request(URL, { method: "POST", body: "{}" });
		await buildManagedRequest(request, d, SETTINGS);
		expect(d.prepared[0]?.[3]).toBe("aicode-consumers");
	});

	test("keeps the turn going when the project cannot be resolved", async () => {
		const d = deps({
			projectContext: async () => {
				throw new Error("loadCodeAssist unreachable");
			},
		});
		const built = await buildManagedRequest(
			new Request(URL, { method: "POST", body: "{}" }),
			d,
			SETTINGS,
		);
		expect(built).toBeDefined();
		expect(d.prepared[0]?.[3]).toBe("");
	});

	test("refreshes an expired token and persists it", async () => {
		const pool = manager([account]);
		let refreshed = 0;
		const d = deps({
			loadManager: async () => pool,
			refresh: async () => {
				refreshed += 1;
				return freshAuth;
			},
		});
		// toAuthDetails returns the expired record, so the refresh path is taken.
		await buildManagedRequest(
			new Request(URL, { method: "POST", body: "{}" }),
			d,
			SETTINGS,
		);
		expect(refreshed).toBe(1);
		expect(pool.saved).toBe(1);
	});

	test("cools the account down when its token cannot be refreshed", async () => {
		let cooled = 0;
		let rateLimited = 0;
		const pool: ManagerLike = {
			...manager([account]),
			markAccountCoolingDown: () => {
				cooled += 1;
			},
			markRateLimited: () => {
				rateLimited += 1;
			},
		};
		const d = deps({
			loadManager: async () => pool,
			refresh: async () => undefined,
		});
		expect(
			buildManagedRequest(
				new Request(URL, { method: "POST", body: "{}" }),
				d,
				SETTINGS,
			),
		).rejects.toThrow("token refresh failed");
		expect(cooled).toBe(1);
		expect(rateLimited).toBe(1);
	});

	test("waits out a busy pool and then selects", async () => {
		const d = deps({
			loadManager: async () => manager([null, account]),
		});
		const built = await buildManagedRequest(
			new Request(URL, { method: "POST", body: "{}" }),
			d,
			SETTINGS,
		);
		expect(built).toBeDefined();
		expect(d.slept).toEqual([5_000]);
	});

	test("throws once the busy pool outlasts the wait budget", async () => {
		const busy = {
			...manager([null, null]),
			getMinWaitTimeForFamily: () => 999_999_999,
		};
		const d = deps({ loadManager: async () => busy });
		expect(
			buildManagedRequest(
				new Request(URL, { method: "POST", body: "{}" }),
				d,
				SETTINGS,
			),
		).rejects.toThrow(
			"rate-limited or over quota for gemini. Quota resets in 11d 13h.",
		);
	});

	/** A pool whose only account is out of Antigravity quota but not Gemini CLI quota. */
	function antigravityExhausted(): ManagerLike {
		return {
			...manager([]),
			getCurrentOrNextForFamily: (_family, _model, _strategy, headerStyle) =>
				headerStyle === "gemini-cli" ? account : null,
			getMinWaitTimeForFamily: () => 5 * 86_400_000,
		};
	}

	test("does not fall back to Gemini CLI quota by default", async () => {
		const d = deps({ loadManager: async () => antigravityExhausted() });
		expect(
			buildManagedRequest(
				new Request(URL, { method: "POST", body: "{}" }),
				d,
				SETTINGS,
			),
		).rejects.toThrow("Quota resets in 5d 0h.");
		expect(d.prepared).toHaveLength(0);
	});

	test("falls back to Gemini CLI quota when quota_fallback is on", async () => {
		const d = deps({ loadManager: async () => antigravityExhausted() });
		const built = await buildManagedRequest(
			new Request(URL, { method: "POST", body: "{}" }),
			d,
			{ ...SETTINGS, quotaFallback: true },
		);
		expect(built?.meta.headerStyle).toBe("gemini-cli");
		expect(d.prepared[0]?.[5]).toBe("gemini-cli");
	});

	test("spends Gemini CLI quota from its production endpoint", async () => {
		expect(endpointFor("gemini-cli", 3)).toBe(
			"https://cloudcode-pa.googleapis.com",
		);
		expect(endpointFor("antigravity", 0)).not.toBe(
			endpointFor("gemini-cli", 0),
		);
	});

	test("generates on the daily host without .sandbox, then production", () => {
		expect(endpointFor("antigravity", 0)).toBe(
			"https://daily-cloudcode-pa.googleapis.com",
		);
		expect(endpointFor("antigravity", 1)).toBe(
			"https://cloudcode-pa.googleapis.com",
		);
		expect(endpointFor("antigravity", 2)).toBe(
			"https://cloudcode-pa.googleapis.com",
		);
		for (let i = 0; i < 3; i++) {
			expect(endpointFor("antigravity", i)).not.toContain("sandbox");
		}
	});

	test("prepares the first request against the daily host", async () => {
		const d = deps();
		const built = await buildManagedRequest(
			new Request(URL, { method: "POST", body: "{}" }),
			d,
			SETTINGS,
		);
		expect(d.prepared[0]?.[4]).toBe(
			"https://daily-cloudcode-pa.googleapis.com",
		);
		expect(built?.meta.endpoint).toBe(
			"https://daily-cloudcode-pa.googleapis.com",
		);
	});
});

describe("settingsFrom", () => {
	test("maps plugin options over the defaults", () => {
		const settings = settingsFrom({
			soft_quota_threshold_percent: 100,
			account_selection_strategy: "hybrid",
		});
		expect(settings.softQuotaThresholdPercent).toBe(100);
		expect(settings.accountSelectionStrategy).toBe("hybrid");
		expect(settings.providerID).toBe("google");
		expect(settings.maxWaitMs).toBe(300_000);
		expect(settings.quotaFallback).toBe(false);
		expect(settingsFrom({ quota_fallback: true }).quotaFallback).toBe(true);
	});
});

describe("formatWait", () => {
	test("rounds a wait to its two largest units", () => {
		expect(formatWait(30_000)).toBe("30s");
		expect(formatWait(4 * 60_000 + 10_000)).toBe("4m");
		expect(formatWait(2 * 3_600_000 + 10 * 60_000)).toBe("2h 10m");
		expect(formatWait(5 * 86_400_000 + 3 * 3_600_000)).toBe("5d 3h");
	});
});

describe("auth store", () => {
	let path: string;

	beforeEach(async () => {
		const dir = await mkdtemp(join(tmpdir(), "agv-auth-"));
		path = join(dir, "opencode", "auth.json");
	});

	test("round-trips one provider without touching the others", async () => {
		await mkdir(join(path, ".."), { recursive: true });
		await writeFile(path, JSON.stringify({ other: { type: "api", key: "k" } }));
		writeProviderAuth(
			"google",
			{ type: "oauth", refresh: "r", access: "a", expires: 1 },
			path,
		);
		expect(readProviderAuth("google", path)?.refresh).toBe("r");
		expect(readProviderAuth("other", path)?.type).toBe("api");
	});

	test("returns undefined for a missing store", () => {
		expect(
			readProviderAuth("google", join(path, "missing.json")),
		).toBeUndefined();
	});
});

describe("readActiveAuth", () => {
	const v1 = () => ({ type: "oauth", refresh: "v1-refresh" });

	function reader(
		active: unknown,
		value: unknown,
	): Parameters<typeof readActiveAuth>[0] {
		return {
			active: async () => active,
			resolve: async () => value,
		} as unknown as Parameters<typeof readActiveAuth>[0];
	}

	test("prefers the active V2 OAuth credential", async () => {
		const auth = await readActiveAuth(
			reader(
				{ type: "credential", id: "c", label: "l", method: "oauth" },
				{
					type: "oauth",
					methodID: "antigravity",
					refresh: "v2-refresh",
					access: "a",
					expires: 5,
				},
			),
			"google",
			v1,
		);
		expect(auth).toEqual({
			type: "oauth",
			refresh: "v2-refresh",
			access: "a",
			expires: 5,
		});
	});

	test("reports V2 key and environment connections as non-OAuth", async () => {
		const key = await readActiveAuth(
			reader(
				{ type: "credential", id: "c", label: "l", method: "key" },
				{ type: "key", key: "secret" },
			),
			"google",
			v1,
		);
		expect(key).toEqual({ type: "key" });
		const env = await readActiveAuth(
			reader({ type: "env", name: "GEMINI_API_KEY" }, undefined),
			"google",
			v1,
		);
		expect(env).toEqual({ type: "env" });
	});

	test("falls back to the V1 auth.json entry", async () => {
		expect(
			(await readActiveAuth(reader(undefined, undefined), "google", v1))
				?.refresh,
		).toBe("v1-refresh");
		const failing = {
			active: async () => {
				throw new Error("no integration");
			},
			resolve: async () => undefined,
		} as unknown as Parameters<typeof readActiveAuth>[0];
		expect((await readActiveAuth(failing, "google", v1))?.refresh).toBe(
			"v1-refresh",
		);
	});
});
