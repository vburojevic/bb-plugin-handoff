import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { TomlDate, parse, stringify } from "smol-toml";
import type { CodexProfileMetadata } from "./contract.js";

const PROFILE_FILE = /^([A-Za-z0-9_-]+)\.config\.toml$/u;
const MAX_PROFILE_BYTES = 512 * 1024;
const KEY_SEGMENT = /^[A-Za-z0-9_-]+$/u;
const PATH_SETTINGS = new Set(["log_dir", "model_catalog_json"]);
const UI_STATE_SETTINGS = new Set(["desktop", "projects", "tui"]);

type TomlValue = unknown;

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CODEX_HOME?.trim();
  return configured === undefined || configured === ""
    ? join(homedir(), ".codex")
    : configured;
}

function profilePath(home: string, id: string): string {
  return join(home, `${id}.config.toml`);
}

function profileMetadata(
  id: string,
  config: Record<string, TomlValue>,
): CodexProfileMetadata {
  const stringValue = (key: string): string | null => {
    const value = config[key];
    return typeof value === "string" ? value : null;
  };
  return {
    id,
    model: stringValue("model"),
    modelProvider: stringValue("model_provider"),
    reasoningEffort: stringValue("model_reasoning_effort"),
  };
}

function tomlKey(segment: string): string {
  return KEY_SEGMENT.test(segment) ? segment : JSON.stringify(segment);
}

function scalarToml(value: TomlValue, path: string): string {
  const text = stringify({ value }).trim();
  const prefix = "value = ";
  if (!text.startsWith(prefix) || text.includes("\n[")) {
    throw new Error(
      `Codex profile setting ${path} cannot be represented as an app-server override`,
    );
  }
  return text.slice(prefix.length);
}

function flattenOverrides(
  value: Record<string, TomlValue>,
  prefix: string[] = [],
  output: string[] = [],
): string[] {
  for (const [key, child] of Object.entries(value)) {
    if (prefix.length === 0 && UI_STATE_SETTINGS.has(key)) continue;
    const next = [...prefix, key];
    const path = next.map(tomlKey).join(".");
    if (
      child !== null &&
      typeof child === "object" &&
      !Array.isArray(child) &&
      !(child instanceof TomlDate)
    ) {
      flattenOverrides(child as Record<string, TomlValue>, next, output);
      continue;
    }
    let overrideValue = child;
    if (
      typeof child === "string" &&
      PATH_SETTINGS.has(key) &&
      (child === "~" || child.startsWith("~/"))
    ) {
      overrideValue =
        child === "~" ? homedir() : join(homedir(), child.slice(2));
    }
    output.push(`${path}=${scalarToml(overrideValue, path)}`);
  }
  return output;
}

export async function readProfileFile(
  home: string,
  id: string,
): Promise<{ metadata: CodexProfileMetadata; args: string[] }> {
  const path = profilePath(home, id);
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`Codex profile ${id} is not a file`);
  if (info.size > MAX_PROFILE_BYTES) {
    throw new Error(`Codex profile ${id} exceeds 512 KiB`);
  }
  const source = await readFile(path, "utf8");
  let config: Record<string, TomlValue>;
  try {
    config = parse(source) as Record<string, TomlValue>;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Cannot parse Codex profile ${id}: ${message}`);
  }
  if (config.profile !== undefined || config.profiles !== undefined) {
    throw new Error(
      `Codex profile ${id} uses legacy nested profiles; use top-level keys instead`,
    );
  }
  const overrides = flattenOverrides(config);
  const args = overrides.flatMap((override) => ["-c", override]);
  return { metadata: profileMetadata(id, config), args };
}

export async function discoverProfileFiles(
  home: string,
): Promise<CodexProfileMetadata[]> {
  let entries;
  try {
    entries = await readdir(home, { withFileTypes: true });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Cannot read Codex home ${home}: ${message}`);
  }
  const profiles: CodexProfileMetadata[] = [];
  for (const entry of entries) {
    const match = PROFILE_FILE.exec(entry.name);
    if (match === null || !entry.isFile()) continue;
    const id = match[1];
    const info = await stat(join(home, entry.name));
    if (info.size > MAX_PROFILE_BYTES) continue;
    try {
      profiles.push((await readProfileFile(home, id)).metadata);
    } catch {
      // One malformed profile must not hide the others from the picker.
    }
  }
  return profiles.sort((a, b) => a.id.localeCompare(b.id));
}
