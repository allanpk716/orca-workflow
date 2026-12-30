import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function flowStateDir() {
  const home = process.env.HOME || os.userInfo().homedir;
  const stateHome = process.env.XDG_STATE_HOME || path.join(home, ".local/state");
  return path.join(stateHome, "orca-workflow");
}

export function flowTempRoot() {
  const configured = process.env.FLOW_TEMP_ROOT;
  if (configured !== undefined && configured !== "") return path.resolve(configured);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return path.join("/tmp", `flow-${uid}`);
}

export function safeTempName(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "flow";
}

export function flowTempPaths({ checkout, flowId, dispatchName }) {
  if (!Number.isInteger(flowId) || flowId <= 0) throw new Error(`invalid Flow ID: ${flowId}`);
  let real;
  try {
    real = realpathSync(checkout);
  } catch {
    throw new Error(`无法解析主检出目录的真实路径：${checkout}`);
  }
  const root = flowTempRoot();
  const checkoutName = safeTempName(path.basename(real));
  const digest = createHash("sha256").update(real).digest("hex").slice(0, 8);
  const repoDir = path.join(root, `${checkoutName}-${digest}`);
  const flowDir = path.join(repoDir, String(flowId));
  return { root, repoDir, flowDir, dispatchDir: path.join(flowDir, safeTempName(dispatchName ?? "")) };
}

async function ensureFlowTempRoot(root) {
  const stat = await fs.lstat(root).catch(() => null);
  if (stat === null) {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    await fs.chmod(root, 0o700);
    return;
  }
  if (stat.isSymbolicLink()) throw new Error(`临时目录根是符号链接，拒绝使用：${root}`);
  if (!stat.isDirectory()) throw new Error(`临时目录根不是目录：${root}`);
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== null && stat.uid !== uid)
    throw new Error(`临时目录根不属于当前用户（属主 ${stat.uid}），拒绝使用：${root}`);
}

export async function ensureFlowTempDir({ checkout, flowId, dispatchName }) {
  const paths = flowTempPaths({ checkout, flowId, dispatchName });
  await ensureFlowTempRoot(paths.root);
  for (const dir of [paths.repoDir, paths.flowDir, paths.dispatchDir]) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.chmod(dir, 0o700);
  }
  return paths.dispatchDir;
}

export function flowTempRootExists() {
  try {
    lstatSync(flowTempRoot());
    return true;
  } catch {
    return false;
  }
}

export async function removeFlowTempDir({ checkout, flowId }) {
  const root = flowTempRoot();
  const rootStat = await fs.lstat(root).catch(() => null);
  if (rootStat === null) return;
  if (rootStat.isSymbolicLink()) throw new Error(`临时目录根是符号链接，拒绝删除：${root}`);
  const { flowDir } = flowTempPaths({ checkout, flowId });
  const relative = path.relative(root, flowDir);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error(`临时目录不在根目录之下，拒绝删除：${flowDir}`);
  await fs.rm(flowDir, { recursive: true, force: true });
}
