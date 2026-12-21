// Tracker 抽象层：Flow 的进度只存在 Tracker 和 git 里（ADR 0013）。
// 本文件只负责选择与构造适配器，所有平台调用都在各适配器文件里。

import { githubTracker } from "./tracker-github.mjs";

export const TRACKER_KINDS = ["github", "local"];

export async function readTrackerSetting({ cwd, git }) {
  const text = await git(["config", "--show-scope", "--get", "flow.tracker"], { cwd }).catch(() => "");
  const [scope, kind] = String(text).trim().split(/\s+/);
  if (!TRACKER_KINDS.includes(kind) || !["local", "global"].includes(scope)) return null;
  return { kind, scope };
}

export function createTracker(kind, { cwd, gh, git } = {}) {
  if (kind === "github") return githubTracker({ gh });
  if (kind === "local") throw new Error("local tracker is not implemented yet");
  throw new Error(`unknown tracker kind: ${kind ?? "(missing)"} (expected ${TRACKER_KINDS.join(" or ")})`);
}
