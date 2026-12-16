import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { CodexBridgeModel } from "./contract.js";

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_PAGES = 20;
const MAX_STDERR_BYTES = 8_000;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function modelRecord(value: unknown): CodexBridgeModel | null {
  if (value === null || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  const model =
    typeof item.model === "string" && item.model.length > 0
      ? item.model
      : typeof item.id === "string" && item.id.length > 0
        ? item.id
        : null;
  if (model === null) return null;
  const efforts = Array.isArray(item.supportedReasoningEfforts)
    ? item.supportedReasoningEfforts.flatMap((entry) => {
        if (entry === null || typeof entry !== "object") return [];
        const option = entry as Record<string, unknown>;
        if (
          typeof option.reasoningEffort !== "string" ||
          typeof option.description !== "string"
        ) {
          return [];
        }
        return [
          {
            reasoningEffort: option.reasoningEffort,
            description: option.description,
          },
        ];
      })
    : [];
  return {
    model,
    displayName: typeof item.displayName === "string" ? item.displayName : model,
    isDefault: item.isDefault === true,
    defaultReasoningEffort:
      typeof item.defaultReasoningEffort === "string"
        ? item.defaultReasoningEffort
        : "",
    supportedReasoningEfforts: efforts,
  };
}

/**
 * Ask a profile-configured Codex app server for its own model catalog. This
 * keeps model discovery scoped to the import/handoff path and avoids the
 * host-wide catalog state another plugin may use for its own composer.
 */
export async function listCodexModels(profileArgs: string[]): Promise<CodexBridgeModel[]> {
  const child = spawn("codex", [...profileArgs, "app-server"], {
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map<number, PendingRequest>();
  let nextId = 1;
  let stderr = "";
  let exited = false;

  const failAll = (error: Error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  child.on("error", (error) => failAll(error));
  child.on("exit", (code, signal) => {
    exited = true;
    failAll(
      new Error(
        `Codex app-server exited before returning models (${signal ?? `code ${code ?? 1}`}).`,
      ),
    );
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    if (stderr.length < MAX_STDERR_BYTES) {
      stderr += chunk.toString();
      stderr = stderr.slice(0, MAX_STDERR_BYTES);
    }
  });

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof message.id !== "number") return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error !== undefined) {
      const error =
        message.error !== null && typeof message.error === "object"
          ? String((message.error as { message?: unknown }).message ?? "Codex model/list failed")
          : "Codex model/list failed";
      request.reject(new Error(error));
    } else {
      request.resolve(message.result);
    }
  });

  const request = (method: string, params: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (exited) {
        reject(new Error("Codex app-server is not running."));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            `Timed out waiting for Codex ${method}${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
          ),
        );
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const notify = (method: string): void => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  };

  try {
    await request("initialize", {
      clientInfo: { name: "bb-handoff", title: "BB Handoff", version: "1" },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    notify("initialized");

    const models: CodexBridgeModel[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = (await request("model/list", {
        includeHidden: false,
        ...(cursor === null ? {} : { cursor }),
      })) as { data?: unknown; nextCursor?: unknown };
      if (Array.isArray(result.data)) {
        models.push(
          ...result.data.flatMap((entry) => {
            const model = modelRecord(entry);
            return model === null ? [] : [model];
          }),
        );
      }
      cursor = typeof result.nextCursor === "string" ? result.nextCursor : null;
      if (cursor === null) break;
    }
    return models;
  } finally {
    lines.close();
    child.stdin.end();
    child.kill("SIGTERM");
    const killTimer = setTimeout(() => {
      if (!exited) child.kill("SIGKILL");
    }, 1_000);
    killTimer.unref();
  }
}
