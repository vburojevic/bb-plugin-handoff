import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** Own plugin-metadata key used to pin a profile on a Handoff-created thread. */
export const HANDOFF_CODEX_PROFILE_KEY = "codexProfile";

export const codexProfileIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/u);

export const codexProfileMetadataSchema = z.object({
  id: codexProfileIdSchema,
  model: z.string().nullable(),
  modelProvider: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
});

export type CodexProfileMetadata = z.infer<typeof codexProfileMetadataSchema>;

export const codexBridgeModelSchema = z.object({
  model: z.string().min(1),
  displayName: z.string(),
  isDefault: z.boolean(),
  defaultReasoningEffort: z.string(),
  supportedReasoningEfforts: z.array(
    z.object({
      reasoningEffort: z.string(),
      description: z.string(),
    }),
  ),
});

export type CodexBridgeModel = z.infer<typeof codexBridgeModelSchema>;

export const codexProfileHostContract = defineRpcContract({
  discoverProfiles: {
    input: z.null(),
    output: z.object({
      codexHome: z.string(),
      profiles: z.array(codexProfileMetadataSchema).max(256),
    }),
  },
  prepareProfile: {
    input: z.object({ profileId: codexProfileIdSchema }),
    output: z.object({
      wrapperPath: z.string().min(1),
      args: z.array(z.string()).max(2048),
    }),
  },
  listModels: {
    input: z.object({ profileId: codexProfileIdSchema.nullable() }),
    output: z.object({
      models: z.array(codexBridgeModelSchema).max(512),
    }),
  },
});
