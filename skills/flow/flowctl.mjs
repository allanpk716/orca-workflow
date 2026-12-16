#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// =====================================================================
// Pure core: no I/O. Inputs and outputs are strings or JSON-like values.
// =====================================================================

export const DEFAULT_ROUTES_TEXT = `# Default Route table
coordinator = codex / glm-5.3 / low
design = claude / opus / high
review = claude / opus / high
diagnose = claude / opus / high
implement = codex / glm-5.3 / high
report_interval = 30m
`;

export const CODE_LIMIT = 1500;
export const SKILL_MD_LIMIT = 150;
export const SKILL_MARKDOWN_LIMIT = 600;

const CODE_FILES = new Set([
  "skills/flow/flowctl.mjs",
  "install.sh",
  "uninstall.sh",
]);

export const SUBCOMMANDS = [
  "start",
  "next",
  "exec",
  "wait",
  "report",
  "status",
  "stop",
  "resume",
  "routes",
  "preflight",
  "verify",
  "try",
  "contract",
  "budget",
];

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

export function parseRoutes(text) {
  if (typeof text !== "string") {
    throw new TypeError("parseRoutes expects route table text");
  }

  const parsed = { routes: {}, reportInterval: null };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const separator = line.indexOf("=");
    if (separator === -1) {
      throw new Error(`invalid route line: ${rawLine}`);
    }

    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (!key || !value) {
      throw new Error(`invalid route line: ${rawLine}`);
    }

    if (key === "report_interval") {
      if (parsed.reportInterval !== null) {
        throw new Error(`duplicate report_interval: ${value}`);
      }
      parsed.reportInterval = value;
      continue;
    }

    const parts = value.split("/").map((part) => part.trim());
    if (parts.length < 2 || parts.length > 3 || parts.some((part) => !part)) {
      throw new Error(`invalid route value: ${rawLine}`);
    }

    const [agent, model, effort] = parts;
    if (key in parsed.routes) {
      throw new Error(`duplicate route: ${key}`);
    }
    parsed.routes[key] =
      effort === undefined
        ? { agent, model }
        : { agent, model, effort };
  }

  return parsed;
}

export function serializeRoutes(routes) {
  if (routes === null || typeof routes !== "object") {
    throw new TypeError("serializeRoutes expects a parsed route object");
  }

  const lines = [];
  for (const [stage, route] of Object.entries(routes.routes ?? {})) {
    if (route === null || typeof route !== "object") {
      throw new Error(`invalid route: ${stage}`);
    }
    const parts = [route.agent, route.model];
    if (route.effort !== undefined) parts.push(route.effort);
    if (parts.some((part) => typeof part !== "string" || !part)) {
      throw new Error(`invalid route: ${stage}`);
    }
    lines.push(`${stage} = ${parts.join(" / ")}`);
  }

  if (routes.reportInterval !== null && routes.reportInterval !== undefined) {
    lines.push(`report_interval = ${routes.reportInterval}`);
  }

  return `${lines.join("\n")}\n`;
}

function budgetEntries(files) {
  if (!Array.isArray(files)) {
    throw new TypeError("budget functions expect [{path, lines}]");
  }

  return files.map((entry) => {
    if (
      entry === null ||
      typeof entry !== "object" ||
      typeof entry.path !== "string" ||
      !Number.isInteger(entry.lines) ||
      entry.lines < 0
    ) {
      throw new TypeError("budget entries expect {path, lines}");
    }
    return { path: normalizeRepoPath(entry.path), lines: entry.lines };
  });
}

export function summarizeBudget(files) {
  const entries = budgetEntries(files);
  const code = entries.filter((entry) => isCodeFile(entry.path));
  const skillMarkdown = entries.filter((entry) => isSkillMarkdown(entry.path));
  const skillMd = skillMarkdown.filter((entry) => isSkillMd(entry.path));

  return {
    code: {
      files: code,
      lines: code.reduce((total, entry) => total + entry.lines, 0),
      limit: CODE_LIMIT,
    },
    skillMarkdown: {
      files: skillMarkdown,
      lines: skillMarkdown.reduce((total, entry) => total + entry.lines, 0),
      limit: SKILL_MARKDOWN_LIMIT,
    },
    skillMd,
  };
}

export function calculateBudget(files) {
  const summary = summarizeBudget(files);
  const violations = [];

  if (summary.code.lines > CODE_LIMIT) {
    violations.push(
      `code budget exceeded: ${summary.code.lines} lines > ${CODE_LIMIT} ` +
        `(${summary.code.files.map((entry) => entry.path).join(", ")})`,
    );
  }

  for (const entry of summary.skillMd) {
    if (entry.lines > SKILL_MD_LIMIT) {
      violations.push(
        `SKILL.md exceeds ${SKILL_MD_LIMIT} lines: ${entry.path} ` +
          `(${entry.lines} lines)`,
      );
    }
  }

  if (summary.skillMarkdown.lines > SKILL_MARKDOWN_LIMIT) {
    violations.push(
      `skill markdown total exceeds ${SKILL_MARKDOWN_LIMIT} lines: ` +
        `${summary.skillMarkdown.lines} lines ` +
        `(${summary.skillMarkdown.files.map((entry) => entry.path).join(", ")})`,
    );
  }

  return { ok: violations.length === 0, violations };
}

function helpText() {
  return `Usage: flowctl <subcommand> [arguments]

Subcommands:
${SUBCOMMANDS.map((command) => `  ${command}`).join("\n")}

Implemented in this skeleton: budget, routes default, routes show.
Everything else prints "not implemented" and exits with code 2.`;
}

// =====================================================================
// Adapter layer. All orca/gh calls are collected here.
// They are deliberately empty shells until later tickets.
// =====================================================================

async function callOrca(command, args) {
  throw new Error(`not implemented: orca ${command} ${JSON.stringify(args)}`);
}

async function callGh(command, args) {
  throw new Error(`not implemented: gh ${command} ${JSON.stringify(args)}`);
}

// Local file I/O needed by the skeleton commands. No external process calls.

function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

function routesFilePath() {
  if (process.env.FLOW_ROUTES_FILE) return process.env.FLOW_ROUTES_FILE;
  const configHome =
    process.env.XDG_CONFIG_HOME ?? `${process.env.HOME ?? ""}/.config`;
  return path.join(configHome, "orca-workflow", "routes");
}

async function readRoutesFile(filePath = routesFilePath()) {
  return fs.readFile(filePath, "utf8");
}

function lineCount(content) {
  return content.split("\n").length - 1;
}

async function collectBudgetFiles(root = repoRoot()) {
  const files = [];

  async function walk(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const filePath = path.join(directory, entry.name);
      const relative = normalizeRepoPath(path.relative(root, filePath));
      if (entry.isDirectory()) {
        await walk(filePath);
      } else if (entry.isFile() && (isCodeFile(relative) || isSkillMarkdown(relative))) {
        const content = await fs.readFile(filePath, "utf8");
        files.push({ path: relative, lines: lineCount(content) });
      }
    }
  }

  await walk(root);
  files.sort((left, right) => left.path.localeCompare(right.path));
  return files;
}

async function printBudget() {
  const files = await collectBudgetFiles();
  const summary = summarizeBudget(files);
  const result = calculateBudget(files);

  console.log(`code: ${summary.code.lines}/${CODE_LIMIT} lines`);
  for (const entry of summary.code.files) {
    console.log(`  ${entry.path}: ${entry.lines}`);
  }

  console.log(
    `skill markdown: ${summary.skillMarkdown.lines}/${SKILL_MARKDOWN_LIMIT} lines`,
  );
  for (const entry of summary.skillMarkdown.files) {
    console.log(`  ${entry.path}: ${entry.lines}`);
  }

  for (const entry of summary.skillMd) {
    console.log(
      `SKILL.md ${entry.path}: ${entry.lines}/${SKILL_MD_LIMIT} lines`,
    );
  }

  if (!result.ok) {
    for (const violation of result.violations) console.error(violation);
    process.exitCode = 1;
    return;
  }

  console.log("budget: ok");
}

async function runRoutes(command) {
  if (command === "default") {
    process.stdout.write(DEFAULT_ROUTES_TEXT);
    return;
  }

  if (command === "show") {
    const filePath = routesFilePath();
    try {
      process.stdout.write(await readRoutesFile(filePath));
    } catch (error) {
      console.error(`cannot read Route table: ${filePath}: ${error.message}`);
      process.exitCode = 1;
    }
    return;
  }

  console.error(`not implemented: routes ${command ?? ""}`.trimEnd());
  process.exitCode = 2;
}

async function runCli() {
  const command = process.argv[2];
  if (command === "--help" || command === "-h") {
    console.log(helpText());
    return;
  }

  if (command === "budget") {
    await printBudget();
    return;
  }

  if (command === "routes") {
    await runRoutes(process.argv[3]);
    return;
  }

  console.error(`not implemented: ${command ?? "(missing subcommand)"}`);
  process.exitCode = 2;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  runCli().catch((error) => {
    console.error(error.stack ?? String(error));
    process.exitCode = 1;
  });
}
