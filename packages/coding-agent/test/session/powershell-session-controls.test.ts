import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { AuthStorage, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { PsHost, PsRunOptions, PsRunResult } from "@oh-my-pi/pi-natives";
import { $which, TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { createAgentSession } from "../../src/sdk";
import type { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "../../src/slash-commands/acp-builtins";
import { disposeAllPsHosts, setPsHostSpawnerForTests } from "../../src/tools/pshost-manager";
import {
	cfgPowerShellComposerControl,
	cfgPowerShellDefaultEdition,
	cfgPowerShellEnabled,
	cfgPowerShellLoadMode,
} from "../../src/tools/settings";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const hasRuntime = Boolean((await $which("pwsh")) || (await $which("powershell.exe")));
const suite = hasRuntime ? describe : describe.skip;

interface FakeHostRecord {
	shellPath: string | undefined;
	disposed: boolean;
	runs: string[];
}

function makeFakeHost(record: FakeHostRecord, pid: number): PsHost {
	return {
		pid,
		get alive() {
			return !record.disposed;
		},
		start: async () => {},
		run: async (
			options: PsRunOptions,
			onChunk?: (err: Error | null, chunk: string) => void,
		): Promise<PsRunResult> => {
			record.runs.push(options.command);
			const editionTag = record.shellPath === "powershell.exe" ? "powershell" : "pwsh";
			onChunk?.(null, `${editionTag}:${options.command}`);
			return {
				execId: record.runs.length,
				exitCode: 0,
				hadErrors: false,
				timedOut: false,
				cancelled: false,
			};
		},
		dispose: async () => {
			record.disposed = true;
		},
	} as unknown as PsHost;
}

suite("AgentSession PowerShell visibility, edition, and /ps controls", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;
	let tempDir: TempDir;
	let sessions: AgentSession[] = [];
	let spawnedHosts: FakeHostRecord[] = [];

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		tempDir = TempDir.createSync("@omp-ps-session-controls-");
	});

	afterEach(async () => {
		for (const session of sessions) await session.dispose();
		sessions = [];
		await disposeAllPsHosts();
		setPsHostSpawnerForTests(null);
		spawnedHosts = [];
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	async function createSession(
		overrides: Record<string, unknown>,
	): Promise<{ session: AgentSession; settings: Settings }> {
		const settings = Settings.isolated(overrides);
		let nextPid = 9000;
		setPsHostSpawnerForTests(async options => {
			const record: FakeHostRecord = { shellPath: options.shellPath, disposed: false, runs: [] };
			spawnedHosts.push(record);
			return makeFakeHost(record, ++nextPid);
		});
		const cwd = tempDir.path();
		const { session } = await createAgentSession({
			cwd,
			agentDir: tempDir.join("agent"),
			sessionManager: SessionManager.inMemory(cwd),
			authStorage,
			modelRegistry,
			settings,
			model,
			disableExtensionDiscovery: true,
			contextFiles: [],
			skills: [],
			enableMCP: false,
			enableLsp: false,
		});
		sessions.push(session);
		return { session, settings };
	}

	it("cycles discoverable -> essential -> hidden session-only without mutating settings", async () => {
		const { session, settings } = await createSession({
			"powershell.enabled": false,
			"powershell.composerControl": true,
		});

		// Starts hidden when powershell.enabled is false.
		expect(session.getPowerShellState()).toEqual({ visibility: "hidden", edition: "pwsh" });
		expect(session.getActiveToolNames()).not.toContain("powershell");
		expect(session.getMountedToolCommandNames()).not.toContain("powershell");

		// hidden -> discoverable (mounted command, not top-level).
		expect(await session.cyclePowerShellVisibility()).toBe("discoverable");
		expect(session.getActiveToolNames()).not.toContain("powershell");
		expect(session.getMountedToolCommandNames()).toContain("powershell");
		expect(cfgPowerShellEnabled.get(settings)).toBe(false);
		expect(cfgPowerShellLoadMode.get(settings)).toBe("discoverable");

		// discoverable -> essential (top-level tool, not mounted).
		expect(await session.cyclePowerShellVisibility()).toBe("essential");
		expect(session.getActiveToolNames()).toContain("powershell");
		expect(session.getMountedToolCommandNames()).not.toContain("powershell");
		expect(cfgPowerShellLoadMode.get(settings)).toBe("discoverable");

		// essential -> hidden (removed from both active and mounted).
		expect(await session.cyclePowerShellVisibility()).toBe("hidden");
		expect(session.getActiveToolNames()).not.toContain("powershell");
		expect(session.getMountedToolCommandNames()).not.toContain("powershell");
		expect(cfgPowerShellEnabled.get(settings)).toBe(false);
	});

	it("toggles edition independently without waking hidden visibility and runs % in hidden mode", async () => {
		const { session, settings } = await createSession({
			"powershell.enabled": false,
			"powershell.composerControl": true,
		});

		expect(session.getPowerShellState()).toEqual({ visibility: "hidden", edition: "pwsh" });

		// Switching edition never wakes visibility and never mutates settings.
		expect(session.togglePowerShellEdition()).toBe("powershell");
		expect(session.getPowerShellState()).toEqual({ visibility: "hidden", edition: "powershell" });
		expect(cfgPowerShellDefaultEdition.get(settings)).toBe("pwsh");
		expect(session.getActiveToolNames()).not.toContain("powershell");
		expect(session.getMountedToolCommandNames()).not.toContain("powershell");

		// % prompt command still works in hidden mode and honors the session edition override.
		const run = await session.executePowerShell("Get-Date");
		expect(run.output).toBe("powershell:Get-Date");
		expect(spawnedHosts).toHaveLength(1);
		expect(spawnedHosts[0]?.shellPath).toBe("powershell.exe");
		expect(spawnedHosts[0]?.disposed).toBe(false);

		// Switching back to pwsh uses the pwsh host on the next % command without waking visibility.
		expect(session.togglePowerShellEdition()).toBe("pwsh");
		const pwshRun = await session.executePowerShell("1 + 1");
		expect(pwshRun.output).toBe("pwsh:1 + 1");
		expect(session.getPowerShellVisibility()).toBe("hidden");
	});

	it("blocks % when both powershell.enabled and powershell.composerControl are false", async () => {
		const { session } = await createSession({
			"powershell.enabled": false,
			"powershell.composerControl": false,
		});

		await expect(session.executePowerShell("1 + 1")).rejects.toThrow(/disabled in settings/i);
		expect(spawnedHosts).toHaveLength(0);
	});

	it("disposes warm PsHosts and clears overrides when powershell.enabled is turned off in settings", async () => {
		const { session, settings } = await createSession({});
		cfgPowerShellEnabled.set(settings, true);
		cfgPowerShellComposerControl.set(settings, true);
		await Bun.sleep(50);

		// Warm up a session host via %.
		await session.executePowerShell("Get-Location");
		expect(spawnedHosts).toHaveLength(1);
		expect(spawnedHosts[0]?.disposed).toBe(false);

		// Override visibility to essential, then disable powershell.enabled in settings.
		await session.setPowerShellVisibility("essential");
		expect(session.getActiveToolNames()).toContain("powershell");

		cfgPowerShellEnabled.set(settings, false);
		// Wait for queued setting reconciliation and host teardown.
		await Bun.sleep(50);

		expect(session.powerShellVisibilityOverride).toBeUndefined();
		expect(session.getPowerShellVisibility()).toBe("hidden");
		expect(session.getActiveToolNames()).not.toContain("powershell");
		expect(session.getMountedToolCommandNames()).not.toContain("powershell");
		expect(spawnedHosts[0]?.disposed).toBe(true);
	});

	it("supports /ps subcommands for non-Tern parity", async () => {
		const { session } = await createSession({
			"powershell.enabled": false,
			"powershell.composerControl": true,
		});

		const output: string[] = [];
		const runCmd = async (input: string) => {
			output.length = 0;
			const handled = await executeAcpBuiltinSlashCommand(input, {
				session,
				sessionManager: session.sessionManager,
				settings: session.settings,
				cwd: tempDir.path(),
				output: text => {
					output.push(text);
				},
				refreshCommands: async () => {},
				reloadPlugins: async () => {},
			});
			expect(handled !== false && "consumed" in handled && handled.consumed).toBe(true);
			return output.join("\n");
		};

		expect(await runCmd("/ps")).toContain("hidden · pwsh");
		expect(await runCmd("/ps disc")).toContain("discoverable · pwsh");
		expect(session.getMountedToolCommandNames()).toContain("powershell");

		expect(await runCmd("/ps ess")).toContain("essential · pwsh");
		expect(session.getActiveToolNames()).toContain("powershell");

		expect(await runCmd("/ps powershell")).toContain("edition set to powershell");
		expect(session.getPowerShellEdition()).toBe("powershell");

		await session.executePowerShell("Get-Host");
		expect(spawnedHosts[0]?.disposed).toBe(false);
		expect(await runCmd("/ps reset")).toContain("Disposed pooled PowerShell hosts");
		expect(spawnedHosts[0]?.disposed).toBe(true);

		expect(await runCmd("/ps hidden")).toContain("hidden from model");
		expect(session.getPowerShellVisibility()).toBe("hidden");
	});
});
