// Tracker 抽象层：Flow 的进度只存在 Tracker 和 git 里（ADR 0013）。
// 本文件只负责选择与构造适配器，所有平台调用都在各适配器文件里。

import path from "node:path";
import { githubTracker } from "./tracker-github.mjs";
import { filesTracker } from "./tracker-files.mjs";

export const TRACKER_KINDS = ["github", "files"];
export const TRACKER_ALIASES = { local: "files" };

export function normalizeTrackerKind(value) {
  const kind = String(value ?? "").trim();
  if (TRACKER_KINDS.includes(kind)) return kind;
  return TRACKER_ALIASES[kind] ?? null;
}

export function trackerDisplayName(kind) {
  if (kind === "github") return "GitHub";
  if (kind === "files") return "文件 Tracker";
  return String(kind ?? "(missing)");
}

export async function readTrackerSetting({ cwd, git }) {
  const text = await git(["config", "--show-scope", "--get", "flow.tracker"], { cwd }).catch(() => "");
  const [scope, kind] = String(text).trim().split(/\s+/);
  const normalized = normalizeTrackerKind(kind);
  if (normalized === null || !["local", "global"].includes(scope)) return null;
  return { kind: normalized, scope };
}

export function trackerSettingLabel(setting) {
  if (setting === null || setting === undefined) return "当前 Tracker：未设置";
  return `当前 Tracker：${trackerDisplayName(setting.kind)}（${setting.scope === "local" ? "本仓库" : "全局"}）`;
}

export function trackerMenu(setting, { recommendGithub = false } = {}) {
  const options = [
    { number: 1, text: "本仓库用文件 Tracker（不用 GitHub）", command: "/flow tracker files", recommendsFiles: true },
    { number: 2, text: "本仓库用 GitHub", command: "/flow tracker github", recommendsFiles: false },
    {
      number: 3,
      text: "所有仓库默认用文件 Tracker（不用 GitHub）",
      command: "/flow tracker files --global",
      recommendsFiles: true,
    },
    { number: 4, text: "所有仓库默认用 GitHub", command: "/flow tracker github --global", recommendsFiles: false },
  ];
  return {
    title: trackerSettingLabel(setting),
    items: options.map(({ recommendsFiles, ...item }) => ({
      ...item,
      recommended: recommendGithub ? recommendsFiles === false : recommendsFiles === true,
    })),
  };
}

export function trackerMenuLines(menu) {
  return [
    menu.title,
    ...menu.items.map((item) => `${item.number}. ${item.text}${item.recommended ? "（推荐）" : ""} → ${item.command}`),
  ];
}

export async function firstFileTrackerNumber({ cwd, git }) {
  if (typeof git !== "function") throw new TypeError("firstFileTrackerNumber needs a git function");
  const refs = await git(
    ["for-each-ref", "--format=%(refname)", "refs/heads/flow-*", "refs/remotes/origin/flow-*"],
    { cwd },
  );
  const messages = await git(["log", "--format=%B", "HEAD"], { cwd }).catch(() => "");
  const numbers = [
    ...String(refs).matchAll(/(?:refs\/heads|refs\/remotes\/origin)\/flow-(\d+)$/gm),
    ...String(messages).matchAll(/#(\d+)/g),
  ].map((match) => Number(match[1]));
  return numbers.length === 0 ? 1 : Math.max(...numbers) + 1;
}

export async function hasGithubRemote({ cwd, git }) {
  const origin = await git(["remote", "get-url", "origin"], { cwd }).catch(() => "");
  return /(?:^|@|\/\/)github\.com(?:$|[/:])/i.test(String(origin).trim());
}

export function createTracker(kind, { cwd, gh, git, fetch, offline = false, now } = {}) {
  if (kind === "github") {
    const resolveGit = typeof git === "function" && cwd !== undefined && cwd !== null
      ? (args, options = {}) => git(args, { cwd, ...options })
      : git;
    return githubTracker({ gh, git: resolveGit, fetch, offline, ...(now === undefined ? {} : { now }) });
  }
  if (kind === "files") {
    if (typeof git !== "function") throw new TypeError("files tracker needs a git function");
    return filesTracker({
      root: async () => {
        const output = await git(["rev-parse", "--git-common-dir"], { cwd });
        const commonDir = path.resolve(cwd ?? process.cwd(), String(output).trim());
        return path.join(commonDir, "flow");
      },
      firstNumber: () => firstFileTrackerNumber({ cwd, git }),
    });
  }
  throw new Error(`unknown tracker kind: ${kind ?? "(missing)"} (expected ${TRACKER_KINDS.join(" or ")})`);
}
