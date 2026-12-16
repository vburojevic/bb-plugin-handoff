import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BbPluginApi, JsonValue } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { discoverProfileFiles, readProfileFile } from "../codex-profile/profile";
import { createHandoffCodexProfiles } from "../codex-profile/service";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

function makeFakePlugin(options: {
  metadata?: Record<string, Record<string, unknown> | null>;
  prepare?: (profileId: string, hostId: string) => unknown;
}) {
  const calls: Array<{ method: string; input: JsonValue; hostId: string }> = [];
  const bb = {
    sdk: {
      threads: {
        getPluginMetadata: async ({ threadId }: { threadId: string }) =>
          options.metadata?.[threadId] ?? null,
      },
    },
    hosts: {
      experimental_client: () => ({
        call: async (
          method: string,
          input: JsonValue,
          context: { hostId: string },
        ) => {
          calls.push({ method, input, hostId: context.hostId });
          if (method === "discoverProfiles") {
            return {
              codexHome: "/home/test/.codex",
              profiles: [
                {
                  id: "work",
                  model: "gpt-work",
                  modelProvider: "openai",
                  reasoningEffort: "high",
                },
              ],
            };
          }
          if (method === "prepareProfile") {
            const { profileId } = input as { profileId: string };
            return (
              options.prepare?.(profileId, context.hostId) ?? {
                wrapperPath: `/tmp/${context.hostId}/handoff-codex-profile-proxy.mjs`,
                args: ['model="gpt-work"'],
              }
            );
          }
          if (method === "listModels") {
            return {
              models: [
                {
                  model: "gpt-work",
                  displayName: "GPT Work",
                  isDefault: true,
                  defaultReasoningEffort: "high",
                  supportedReasoningEfforts: [
                    { reasoningEffort: "high", description: "High" },
                  ],
                },
              ],
            };
          }
          throw new Error(`Unexpected host method ${method}`);
        },
      }),
    },
    log: { warn: () => {} },
  };
  return { bb: bb as unknown as BbPluginApi, calls };
}

describe("Handoff Codex profiles", () => {
  it("discovers profiles on the selected executor", async () => {
    const { bb, calls } = makeFakePlugin({});
    const result = await createHandoffCodexProfiles(bb).discover("host-b");

    expect(result).toMatchObject({
      available: true,
      profiles: [{ id: "work", model: "gpt-work" }],
      reason: null,
    });
    expect(calls).toEqual([
      { method: "discoverProfiles", input: null, hostId: "host-b" },
    ]);
  });

  it("contributes a profile only to a thread pinned by Handoff", async () => {
    const { bb, calls } = makeFakePlugin({
      metadata: {
        thr_handoff: { codexProfile: "work" },
        thr_other: {},
      },
    });
    const profiles = createHandoffCodexProfiles(bb);

    const env = await profiles.envForThread({
      threadId: "thr_handoff",
      hostId: "host-b",
    });
    expect(env).toEqual([
      {
        name: "BB_CODEX_BRIDGE_APP_SERVER_COMMAND",
        value: "/tmp/host-b/handoff-codex-profile-proxy.mjs",
        reason: "Handoff Codex profile: work",
      },
      {
        name: "BB_CODEX_BRIDGE_APP_SERVER_ARGS",
        value: JSON.stringify(['model="gpt-work"', "app-server"]),
        reason: "Handoff Codex profile: work",
      },
    ]);

    await expect(
      profiles.envForThread({ threadId: "thr_other", hostId: "host-b" }),
    ).resolves.toEqual([]);
    await expect(
      profiles.envForThread({ threadId: null, hostId: "host-b" }),
    ).resolves.toEqual([]);
    expect(calls.map((call) => call.method)).toEqual(["prepareProfile"]);
  });

  it("fails the provider launch if a pinned profile disappeared", async () => {
    const { bb } = makeFakePlugin({
      metadata: { thr_handoff: { codexProfile: "work" } },
      prepare: () => {
        throw new Error("missing profile file");
      },
    });

    const env = await createHandoffCodexProfiles(bb).envForThread({
      threadId: "thr_handoff",
      hostId: "host-b",
    });
    expect(env).toEqual([
      expect.objectContaining({
        name: "BB_CODEX_BRIDGE_APP_SERVER_COMMAND",
        value: "/__bb_handoff_codex_profile_unavailable__",
      }),
    ]);
  });

  it("asks the target host for the selected profile's model catalog", async () => {
    const { bb, calls } = makeFakePlugin({});
    const result = await createHandoffCodexProfiles(bb).listModels("host-b", "work");

    expect(result).toEqual([
      expect.objectContaining({
        model: "gpt-work",
        isDefault: true,
      }),
    ]);
    expect(calls).toEqual([
      { method: "listModels", input: { profileId: "work" }, hostId: "host-b" },
    ]);
  });
});

describe("Handoff Codex profile files", () => {
  it("discovers top-level profiles and converts settings to Codex overrides", async () => {
    const home = await mkdtemp(join(tmpdir(), "handoff-codex-profile-"));
    temporaryDirectories.push(home);
    await writeFile(
      join(home, "work.config.toml"),
      [
        'model = "gpt-work"',
        'model_provider = "openai"',
        'model_reasoning_effort = "high"',
        'approval_policy = "never"',
        "[desktop]",
        'theme = "dark"',
      ].join("\n"),
      "utf8",
    );
    await writeFile(join(home, "broken.config.toml"), "not = [valid", "utf8");

    await expect(discoverProfileFiles(home)).resolves.toEqual([
      {
        id: "work",
        model: "gpt-work",
        modelProvider: "openai",
        reasoningEffort: "high",
      },
    ]);
    await expect(readProfileFile(home, "work")).resolves.toEqual({
      metadata: {
        id: "work",
        model: "gpt-work",
        modelProvider: "openai",
        reasoningEffort: "high",
      },
      args: [
        "-c",
        'model="gpt-work"',
        "-c",
        'model_provider="openai"',
        "-c",
        'model_reasoning_effort="high"',
        "-c",
        'approval_policy="never"',
      ],
    });
  });
});
