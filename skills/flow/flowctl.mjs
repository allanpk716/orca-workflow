#!/usr/bin/env node

import fs from "node:fs/promises";
import { execFile as execFileCallback, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const execFile = promisify(execFileCallback);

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

const CODE_FILES = new Set(["skills/flow/flowctl.mjs", "install.sh", "uninstall.sh"]);

export const SUBCOMMANDS = [
  "start", "next", "exec", "wait", "report", "status", "stop", "resume",
  "routes", "preflight", "verify", "try", "contract", "budget",
];

export const ROUTE_STAGES = ["coordinator", "design", "implement", "review", "diagnose"];

const ROUTE_KEYS = new Set([...ROUTE_STAGES, "report_interval"]);
const REPORT_INTERVAL = /^[1-9][0-9]*(?:s|m|h)$/;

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

export function parseRoutes(text, { complete = true } = {}) {
  if (typeof text !== "string") {
    throw new TypeError("parseRoutes expects route table text");
  }

  const parsed = { routes: {}, reportInterval: null };
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index];
    const line = rawLine.replace(/\r$/, "").trim();
    if (!line || line.startsWith("#")) continue;

    const separator = line.indexOf("=");
    if (separator === -1) {
      throw new Error(`invalid route line ${index + 1}: ${line}`);
    }

    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (!key || !value) {
      throw new Error(`invalid route line ${index + 1}: ${line}`);
    }
    if (!ROUTE_KEYS.has(key)) {
      throw new Error(`unknown route key on line ${index + 1}: ${key}`);
    }

    if (key === "report_interval") {
      if (parsed.reportInterval !== null) {
        throw new Error(`duplicate report_interval on line ${index + 1}`);
      }
      if (!REPORT_INTERVAL.test(value)) {
        throw new Error(
          `invalid report_interval on line ${index + 1}: ${value} ` +
            "(expected <positive-number>s, m, or h)",
        );
      }
      parsed.reportInterval = value;
      continue;
    }

    const parts = value.split("/").map((part) => part.trim());
    if (parts.length < 2 || parts.length > 3 || parts.some((part) => !part)) {
      throw new Error(`invalid route value on line ${index + 1}: ${value}`);
    }

    const [agent, model, effort] = parts;
    if (key in parsed.routes) {
      throw new Error(`duplicate route on line ${index + 1}: ${key}`);
    }
    parsed.routes[key] =
      effort === undefined
        ? { agent, model }
        : { agent, model, effort };
  }

  if (complete) {
    const missing = ROUTE_STAGES.filter((stage) => !(stage in parsed.routes));
    if (missing.length > 0) throw new Error(`missing route: ${missing.join(", ")}`);
    if (parsed.reportInterval === null) throw new Error("missing route: report_interval");
  }

  return parsed;
}

export function isReportInterval(value) {
  return typeof value === "string" && REPORT_INTERVAL.test(value);
}

export function serializeRoutes(routes) {
  if (routes === null || typeof routes !== "object") {
    throw new TypeError("serializeRoutes expects a parsed route object");
  }
  const lines = Object.entries(routes.routes ?? {}).map(([stage, route]) => {
    if (route === null || typeof route !== "object") {
      throw new Error(`invalid route: ${stage}`);
    }
    const parts = [route.agent, route.model];
    if (route.effort !== undefined) parts.push(route.effort);
    if (parts.some((part) => typeof part !== "string" || !part)) {
      throw new Error(`invalid route: ${stage}`);
    }
    return `${stage} = ${parts.join(" / ")}`;
  });
  if (routes.reportInterval != null) {
    lines.push(`report_interval = ${routes.reportInterval}`);
  }
  return `${lines.join("\n")}\n`;
}

function replaceRouteLine(text, key, replacement) {
  const lines = text.split("\n");
  let found = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/\r$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator === -1) continue;
    if (line.slice(0, separator).trim() !== key) continue;
    lines[index] = replacement;
    found = true;
    break;
  }

  if (!found) {
    if (text.endsWith("\n")) lines.pop();
    if (lines.length === 1 && lines[0] === "") lines.pop();
    return `${lines.join("\n")}\n${replacement}\n`;
  }

  return lines.join("\n");
}

export function setRoutesText(text, key, value) {
  parseRoutes(text, { complete: false });
  if (key === "report_interval") {
    if (!isReportInterval(value)) {
      throw new Error(
        `invalid report_interval: ${value} ` +
          "(expected <positive-number>s, m, or h)",
      );
    }
    return replaceRouteLine(text, key, `report_interval = ${value}`);
  }
  if (!ROUTE_STAGES.includes(key)) {
    throw new Error(`unknown route key: ${key}`);
  }
  if (value === null || typeof value !== "object") {
    throw new TypeError("setRoutesText expects a route object");
  }
  const parts = [value.agent, value.model];
  if (value.effort !== undefined) parts.push(value.effort);
  if (parts.some((part) => typeof part !== "string" || !part)) {
    throw new Error(`invalid route for ${key}`);
  }
  return replaceRouteLine(text, key, `${key} = ${parts.join(" / ")}`);
}

export function normalizeCatalog(installed, modelResults) {
  const modelsByAgent = new Map(
    modelResults.map((result) => [result.agent, result.models ?? []]),
  );
  return {
    agents: installed.agents
      .map((agent) => {
        const models = (modelsByAgent.get(agent.id) ?? []).map((model) => ({
          id: model.id,
          label: model.label ?? model.id,
          isDefault: model.isDefault === true,
          efforts: (model.efforts ?? []).map((effort) => ({
            value: effort.value,
            label: effort.label ?? effort.value,
          })),
          defaultEffort: model.defaultEffort ?? null,
        }));
        return { id: agent.id, name: agent.name ?? agent.id, models };
      })
      .filter((agent) => agent.models.length > 0),
  };
}

export function validateRoute(route, catalog) {
  const agent = catalog.agents.find((entry) => entry.id === route.agent);
  if (agent === undefined) {
    throw new Error(`agent "${route.agent}" is not installed`);
  }
  const model = agent.models.find((entry) => entry.id === route.model);
  if (model === undefined) {
    throw new Error(`agent "${route.agent}" does not have model "${route.model}"`);
  }
  if (route.effort === undefined) return;
  const efforts = model.efforts.map((entry) => entry.value);
  if (!efforts.includes(route.effort)) {
    throw new Error(
      `${route.agent}/${route.model} does not support effort ` +
        `"${route.effort}" (supported: ${efforts.join(", ")})`,
    );
  }
}

export function validateRoutes(routes, catalog) {
  for (const stage of ROUTE_STAGES) validateRoute(routes.routes[stage], catalog);
}

export function buildRoutesMenu(routes, catalog) {
  return {
    stages: ROUTE_STAGES.map((key) => ({
      key,
      current: {
        agent: routes.routes[key].agent,
        model: routes.routes[key].model,
        effort: routes.routes[key].effort ?? null,
      },
      note:
        key === "coordinator"
          ? "Only affects the next Flow or the next resume"
          : "Takes effect on the next dispatch",
    })),
    agents: catalog.agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      models: agent.models.map((model) => ({
        id: model.id,
        label: model.label,
        isDefault: model.isDefault,
        efforts: model.efforts.map((effort) => effort.value),
        defaultEffort: model.defaultEffort,
      })),
    })),
    reportInterval: routes.reportInterval,
  };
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

Implemented: budget, contract, routes default/show/menu/set.
Everything else prints "not implemented" and exits with code 2.`;
}

// =====================================================================
// Adapter layer. All orca/gh calls are collected here.
// =====================================================================

export async function callOrca(command, args, options = {}) {
  const invocation = `orca ${command} ${args.join(" ")}`.trim();
  let stdout = "";
  let processError = null;
  try {
    ({ stdout } = await execFile("orca", [command, ...args], {
      timeout: options.timeout ?? 30_000,
      maxBuffer: 4 * 1024 * 1024,
    }));
  } catch (error) {
    processError = error;
    if (typeof error.stdout === "string") stdout = error.stdout;
  }

  let response;
  try {
    response = JSON.parse(stdout);
  } catch {
    throw new Error(
      processError
        ? `${invocation} failed: ${processError.message}`
        : `${invocation} returned invalid JSON`,
    );
  }
  if (response?.ok !== true) {
    throw new Error(response?.error?.message ?? `${invocation} failed`);
  }
  if (processError) {
    throw new Error(`${invocation} failed: ${processError.message}`);
  }
  return response.result;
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

async function readAndParseRoutes(filePath = routesFilePath(), options = {}) {
  let text;
  try {
    text = await readRoutesFile(filePath);
  } catch (error) {
    throw new Error(`cannot read Route table ${filePath}: ${error.message}`);
  }
  return { text, routes: parseRoutes(text, options) };
}

export async function fetchRoutesCatalog(call = callOrca) {
  const installed = await call("agent", ["installed", "--json"]);
  const results = await Promise.all(
    installed.agents.map(async (agent) => {
      try {
        return await call("agent", [
          "models",
          "--agent",
          agent.id,
          "--json",
        ]);
      } catch {
        return null;
      }
    }),
  );
  return normalizeCatalog(installed, results.filter(Boolean));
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

async function runRoutes(command, args = []) {
  if (command === "default") {
    process.stdout.write(DEFAULT_ROUTES_TEXT);
    return;
  }

  if (command === "show") {
    const { text } = await readAndParseRoutes();
    process.stdout.write(text);
    return;
  }

  if (command === "menu" && args[0] === "--json") {
    const { routes } = await readAndParseRoutes();
    const menu = buildRoutesMenu(routes, await fetchRoutesCatalog());
    console.log(JSON.stringify(menu, null, 2));
    return;
  }

  if (command === "set") {
    const { text } = await readAndParseRoutes(routesFilePath(), {
      complete: false,
    });
    const [key, ...values] = args;
    if (key === "report_interval") {
      if (values.length !== 1) {
        throw new Error("usage: routes set report_interval <duration>");
      }
      const next = setRoutesText(text, key, values[0]);
      await fs.writeFile(routesFilePath(), next, "utf8");
      console.log(`report_interval = ${values[0]}`);
      return;
    }
    if (!ROUTE_STAGES.includes(key)) {
      throw new Error(`unknown route key: ${key ?? "(missing)"}`);
    }
    if (values.length < 2 || values.length > 3) {
      throw new Error("usage: routes set <stage> <agent> <model> [effort]");
    }
    const route = { agent: values[0], model: values[1] };
    if (values[2] !== undefined) route.effort = values[2];
    validateRoute(route, await fetchRoutesCatalog());
    const next = setRoutesText(text, key, route);
    await fs.writeFile(routesFilePath(), next, "utf8");
    const parts = [route.agent, route.model];
    if (route.effort !== undefined) parts.push(route.effort);
    console.log(`${key} = ${parts.join(" / ")}`);
    return;
  }

  throw new Error(
    command === "menu"
      ? "usage: routes menu --json"
      : `not implemented: routes ${command ?? ""}`.trimEnd(),
  );
}

async function runContract() {
  await new Promise((resolve) => {
    const child = spawn(process.execPath, ["--test", "contract/"], {
      cwd: repoRoot(),
      stdio: "inherit",
    });
    child.on("error", (error) => {
      console.error(`flowctl: cannot run contract tests: ${error.message}`);
      process.exitCode = 1;
      resolve();
    });
    child.on("close", (code) => {
      process.exitCode = code ?? 1;
      resolve();
    });
  });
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
    await runRoutes(process.argv[3], process.argv.slice(4));
    return;
  }

  if (command === "contract") {
    await runContract();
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
    console.error(`flowctl: ${error.message}`);
    process.exitCode = 1;
  });
}
