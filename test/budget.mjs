#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const CODE_LIMIT = 3000;
export const LINE_LIMIT = 120;
export const SKILL_MD_LIMIT = 150;
export const SKILL_MARKDOWN_LIMIT = 600;

const CODE_FILES = new Set(["skills/flow/flowctl.mjs", "install.sh", "uninstall.sh"]);

function normalizeRepoPath(value) {
  return String(value).replaceAll("\\", "/").replace(/^\.\//, "");
}
function isCodeFile(value) {
  return CODE_FILES.has(normalizeRepoPath(value));
}
function isSkillMarkdown(value) {
  const filePath = normalizeRepoPath(value);
  return filePath.startsWith("skills/") && filePath.endsWith(".md");
}
function isSkillMd(value) {
  return /(^|\/)SKILL\.md$/.test(normalizeRepoPath(value));
}

export function calculateBudget(files) {
  const entries = files.map((entry) => ({
    path: normalizeRepoPath(entry.path),
    lines: entry.lines,
    longLines: entry.longLines ?? [],
  }));
  const code = entries.filter((entry) => isCodeFile(entry.path));
  const skillMarkdown = entries.filter((entry) => isSkillMarkdown(entry.path));
  const skillMd = skillMarkdown.filter((entry) => isSkillMd(entry.path));
  const total = (list) => list.reduce((sum, entry) => sum + entry.lines, 0);
  const violations = [];
  if (total(code) > CODE_LIMIT) {
    const paths = code.map((entry) => entry.path).join(", ");
    violations.push(
      `code budget exceeded: ${total(code)} lines > ${CODE_LIMIT} (${paths})`,
    );
  }
  for (const entry of code) {
    for (const longLine of entry.longLines) {
      violations.push(
        `line too long: ${entry.path}:${longLine.line} ` +
          `(${longLine.chars} chars > ${LINE_LIMIT})`,
      );
    }
  }
  for (const entry of skillMd) {
    if (entry.lines > SKILL_MD_LIMIT) violations.push(`SKILL.md exceeds ${SKILL_MD_LIMIT} lines: ${entry.path} (${entry.lines} lines)`);
  }
  if (total(skillMarkdown) > SKILL_MARKDOWN_LIMIT) {
    const paths = skillMarkdown.map((entry) => entry.path).join(", ");
    violations.push(`skill markdown total exceeds ${SKILL_MARKDOWN_LIMIT} lines: ${total(skillMarkdown)} lines (${paths})`);
  }
  return {
    code,
    skillMarkdown,
    skillMd,
    codeLines: total(code),
    skillMarkdownLines: total(skillMarkdown),
    ok: violations.length === 0,
    violations,
  };
}

function collectLines(content) {
  const split = content.split("\n");
  const lines = split.slice(0, split.at(-1) === "" ? -1 : undefined);
  const longLines = [];
  for (const [index, line] of lines.entries()) {
    const chars = [...line].length;
    if (chars > LINE_LIMIT) longLines.push({ line: index + 1, chars });
  }
  return { lines: lines.length, longLines };
}

function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

export async function collectBudgetFiles(root = repoRoot()) {
  const files = [];

  async function walk(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const filePath = path.join(directory, entry.name);
      const relative = normalizeRepoPath(path.relative(root, filePath));
      if (entry.isDirectory()) {
        await walk(filePath);
      } else if (entry.isFile() && (isCodeFile(relative) || isSkillMarkdown(relative))) {
        const content = await fs.readFile(filePath, "utf8");
        const { lines, longLines } = collectLines(content);
        files.push({ path: relative, lines, longLines: isCodeFile(relative) ? longLines : [] });
      }
    }
  }

  await walk(root);
  files.sort((left, right) => left.path.localeCompare(right.path));
  return files;
}

async function printBudget() {
  const result = calculateBudget(await collectBudgetFiles());
  console.log(`code: ${result.codeLines}/${CODE_LIMIT} lines`);
  for (const entry of result.code) console.log(`  ${entry.path}: ${entry.lines}`);
  console.log(`skill markdown: ${result.skillMarkdownLines}/${SKILL_MARKDOWN_LIMIT} lines`);
  for (const entry of result.skillMarkdown) console.log(`  ${entry.path}: ${entry.lines}`);
  for (const entry of result.skillMd) console.log(`SKILL.md ${entry.path}: ${entry.lines}/${SKILL_MD_LIMIT} lines`);
  if (!result.ok) {
    for (const violation of result.violations) console.error(violation);
    process.exitCode = 1;
    return;
  }
  console.log("budget: ok");
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  printBudget().catch((error) => {
    console.error(`budget: ${error.message}`);
    process.exitCode = 1;
  });
}
