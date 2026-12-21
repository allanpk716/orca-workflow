import fs from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { after } from "node:test";

// 兜底清理（issue #107）：测试自己的 finally 漏删、或断言中途抛错没走到
// finally 时，由当前测试（或文件级）的 after 钩子删掉整个 mkdtemp 目录。
// 测试内已有的 fs.rm 清理保持不变（rm 带 force，重复删除无害）。
function rmAfter(dir) {
  after(() => fs.rm(dir, { recursive: true, force: true }));
}

export async function trackedMkdtemp(prefix) {
  const dir = await fs.mkdtemp(prefix);
  rmAfter(dir);
  return dir;
}

export function trackedMkdtempSync(prefix) {
  const dir = mkdtempSync(prefix);
  rmAfter(dir);
  return dir;
}
