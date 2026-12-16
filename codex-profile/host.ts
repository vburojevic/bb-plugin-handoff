import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { codexProfileHostContract, codexProfileIdSchema } from "./contract.js";
import { listCodexModels } from "./models.js";
import { codexHome, discoverProfileFiles, readProfileFile } from "./profile.js";

/**
 * Starts Codex with the profile's command-line overrides. The Handoff panel
 * can still send an explicitly chosen model or reasoning effort for this
 * thread; those per-request values take precedence over profile defaults.
 */
const PROXY_SOURCE = `#!/usr/bin/env node
import { spawn } from "node:child_process";

const child = spawn("codex", process.argv.slice(2), {
  env: process.env,
  stdio: "inherit",
});
child.on("error", (error) => {
  process.stderr.write(\`Handoff Codex profile proxy could not start codex: \${error.message}\\n\`);
  process.exit(127);
});
child.on("exit", (code, signal) => {
  if (signal !== null) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}
`;

async function ensureProxy(dataDir: string): Promise<string> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const scriptPath = join(dataDir, "handoff-codex-profile-proxy.mjs");
  let current = "";
  try {
    current = await readFile(scriptPath, "utf8");
  } catch {}
  if (current !== PROXY_SOURCE) {
    await writeFile(scriptPath, PROXY_SOURCE, { mode: 0o700 });
  }
  await chmod(scriptPath, 0o700);
  return scriptPath;
}

export default experimental_defineHostEntry({
  contract: codexProfileHostContract,
  handlers: {
    discoverProfiles: async () => {
      const home = codexHome();
      return {
        codexHome: home,
        profiles: await discoverProfileFiles(home),
      };
    },
    prepareProfile: async ({ profileId }, context) => {
      const parsed = codexProfileIdSchema.safeParse(profileId);
      if (!parsed.success) throw new Error("Invalid Codex profile id");
      const [wrapperPath, profile] = await Promise.all([
        ensureProxy(context.experimental_paths.dataDir),
        readProfileFile(codexHome(), parsed.data),
      ]);
      return { wrapperPath, args: profile.args };
    },
    listModels: async ({ profileId }) => {
      const home = codexHome();
      const profileArgs =
        profileId === null ? [] : (await readProfileFile(home, profileId)).args;
      return { models: await listCodexModels(profileArgs) };
    },
  },
});
