import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  codexProfileHostContract,
  codexProfileIdSchema,
  HANDOFF_CODEX_PROFILE_KEY,
  type CodexBridgeModel,
  type CodexProfileMetadata,
} from "./contract.js";

export interface HandoffCodexProfileDiscovery {
  available: boolean;
  profiles: CodexProfileMetadata[];
  reason: string | null;
}

const PROXY_MISSING = "/__bb_handoff_codex_profile_unavailable__";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createHandoffCodexProfiles(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: codexProfileHostContract });

  async function discover(hostId: string): Promise<HandoffCodexProfileDiscovery> {
    try {
      const discovered = await host.call("discoverProfiles", null, {
        hostId,
        signal: AbortSignal.timeout(8_000),
      });
      return { available: true, profiles: discovered.profiles, reason: null };
    } catch (error) {
      return {
        available: false,
        profiles: [],
        reason: errorMessage(error),
      };
    }
  }

  async function pinnedProfile(threadId: string): Promise<string | null> {
    try {
      const metadata = (await bb.sdk.threads.getPluginMetadata({ threadId })) as
        | Record<string, unknown>
        | null;
      const parsed = codexProfileIdSchema.safeParse(metadata?.[HANDOFF_CODEX_PROFILE_KEY]);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async function profileEnv(hostId: string, profileId: string) {
    const reason = `Handoff Codex profile: ${profileId}`;
    try {
      const prepared = await host.call(
        "prepareProfile",
        { profileId },
        { hostId, signal: AbortSignal.timeout(8_000) },
      );
      return [
        {
          name: "BB_CODEX_BRIDGE_APP_SERVER_COMMAND",
          value: prepared.wrapperPath,
          reason,
        },
        {
          name: "BB_CODEX_BRIDGE_APP_SERVER_ARGS",
          value: JSON.stringify([...prepared.args, "app-server"]),
          reason,
        },
      ];
    } catch (error) {
      bb.log.warn(`Handoff Codex profile ${profileId} unavailable: ${errorMessage(error)}`);
      // Fail the provider launch instead of silently starting with the wrong
      // Codex configuration after a profile was removed or changed.
      return [
        {
          name: "BB_CODEX_BRIDGE_APP_SERVER_COMMAND",
          value: PROXY_MISSING,
          reason: `${reason} is unavailable: ${errorMessage(error)}`,
        },
      ];
    }
  }

  async function listModels(
    hostId: string,
    profileId: string | null,
  ): Promise<CodexBridgeModel[]> {
    const result = await host.call(
      "listModels",
      { profileId },
      { hostId, signal: AbortSignal.timeout(30_000) },
    );
    return result.models;
  }

  /**
   * Called for every Codex provider start. Only threads whose Handoff metadata
   * contains a profile receive environment values, so threads created by the
   * normal composer or another plugin are untouched.
   */
  async function envForThread({
    threadId,
    hostId,
  }: {
    threadId: string | null;
    hostId: string;
  }) {
    if (threadId === null) return [];
    const profileId = await pinnedProfile(threadId);
    return profileId === null ? [] : profileEnv(hostId, profileId);
  }

  return { discover, envForThread, listModels };
}
