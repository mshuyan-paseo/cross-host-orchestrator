import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** R200 policy persistence primitives (moved verbatim from dsh-policy-service.ts in rework #1 S6). */
export const DSH_POLICY_AUTHORITY_FILE = "dsh-policy-authority.json";
export const DSH_POLICY_MIRROR_FILE = "dsh-policy-mirror.json";

export function resolveDshPolicyDataDir(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const explicit = typeof env.PASEO_PLUGIN_DATA_DIR === "string" ? env.PASEO_PLUGIN_DATA_DIR.trim() : "";
  if (explicit.length > 0) return resolve(explicit);
  const paseoHome = typeof env.PASEO_HOME === "string" && env.PASEO_HOME.trim().length > 0 ? env.PASEO_HOME.trim() : join(home, ".paseo");
  return join(paseoHome, "plugin-data", "cross-host-orchestrator");
}

export function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value), { encoding: "utf8" });
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw error;
  }
}

export function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}
