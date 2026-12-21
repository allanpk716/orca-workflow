// Tracker 抽象层：Flow 的进度只存在 Tracker 和 git 里（ADR 0013）。
// 本文件只负责选择与构造适配器，所有平台调用都在各适配器文件里。

import path from "node:path";
import { githubTracker } from "./tracker-github.mjs";
import { localTracker } from "./tracker-local.mjs";

export const TRACKER_KINDS = ["github", "local"];

export async function readTrackerSetting({ cwd, git }) {
  const text = await git(["config", "--show-scope", "--get", "flow.tracker"], { cwd }).catch(() => "");
  const [scope, kind] = String(text).trim().split(/\s+/);
  if (!TRACKER_KINDS.includes(kind) || !["local", "global"].includes(scope)) return null;
  return { kind, scope };
}

export function trackerSettingLabel(setting) {
  if (setting === null || setting === undefined) return "当前 Tracker：未设置";
  return `当前 Tracker：${setting.kind}（${setting.scope === "local" ? "本仓库" : "全局"}）`;
}

export function trackerMenu(setting, { recommendGithub = false } = {}) {
  const options = [
    { number: 1, text: "本仓库用本地模式", command: "/flow tracker local", recommendsLocal: true },
    { number: 2, text: "本仓库用 GitHub", command: "/flow tracker github", recommendsLocal: false },
    { number: 3, text: "所有仓库默认用本地模式", command: "/flow tracker local --global", recommendsLocal: true },
    { number: 4, text: "所有仓库默认用 GitHub", command: "/flow tracker github --global", recommendsLocal: false },
  ];
  return {
    title: trackerSettingLabel(setting),
    items: options.map(({ recommendsLocal, ...item }) => ({
      ...item,
      recommended: recommendGithub ? recommendsLocal === false : recommendsLocal === true,
    })),
  };
}

export function trackerMenuLines(menu) {
  return [
    menu.title,
    ...menu.items.map((item) => `${item.number}. ${item.text}${item.recommended ? "（推荐）" : ""} → ${item.command}`),
  ];
}

export async function hasGithubRemote({ cwd, git }) {
  const origin = await git(["remote", "get-url", "origin"], { cwd }).catch(() => "");
  return /(?:^|@|\/\/)github\.com(?:$|[/:])/i.test(String(origin).trim());
}

export function createTracker(kind, { cwd, gh, git } = {}) {
  if (kind === "github") return githubTracker({ gh });
  if (kind === "local") {
    if (typeof git !== "function") throw new TypeError("local tracker needs a git function");
    return localTracker({
      root: async () => {
        const output = await git(["rev-parse", "--git-common-dir"], { cwd });
        const commonDir = path.resolve(cwd ?? process.cwd(), String(output).trim());
        return path.join(commonDir, "flow");
      },
    });
  }
  throw new Error(`unknown tracker kind: ${kind ?? "(missing)"} (expected ${TRACKER_KINDS.join(" or ")})`);
}
