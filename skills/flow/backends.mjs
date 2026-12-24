// Agent backend pure judgments shared by doctor and setup (ADR 0019).

const ok = (id, summary) => ({ id, status: "ok", summary });
const warn = (id, summary, fix) => ({ id, status: "warn", summary, fix });
const fail = (id, summary, fix) => ({ id, status: "fail", summary, fix });
const skip = (id, summary) => ({ id, status: "skip", summary });

// claude 目录里的档位别名：官方订阅下 label 就是 Claude 自家名字；接第三方厂商时
// Orca 会把别名映射到厂商模型，label 变成该模型 id（例如 opus → glm-5.3）。
const CLAUDE_TIER_ALIASES = ["opus", "sonnet", "haiku", "fable"];

export function claudeAliasMappings(models) {
  const mappings = {};
  for (const model of models ?? []) {
    if (!CLAUDE_TIER_ALIASES.includes(model.id)) continue;
    const label = String(model.label ?? "");
    const official = label.toLowerCase().startsWith("claude") || label.toLowerCase() === model.id;
    if (!official && label !== "") mappings[model.id] = label;
  }
  return mappings;
}

export function judgeClaudeBackend(models) {
  const entries = Object.entries(claudeAliasMappings(models)).map(([alias, model]) => `claude/${alias} → ${model}`);
  if (entries.length === 0) return ok("backend-claude", "claude：Anthropic 官方");
  return ok(
    "backend-claude",
    `${entries.join("；")}（第三方厂商，由 Orca 设置 → Agents → Claude 的环境变量决定）`,
  );
}

// 只读解析 codex config.toml 顶层的 model_provider / model_catalog_json 和
// [model_providers.<id>] 的 base_url。任何含 key/token 的行整行跳过：绝不读取、
// 也绝不输出密钥（ADR 0019）。够用的行解析，不引入 TOML 依赖。
export function parseCodexConfig(text) {
  const parsed = { provider: null, baseUrl: null, catalogFile: null };
  let section = null;
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      section = line;
      continue;
    }
    if (/key|token/i.test(line)) continue;
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (match === null) continue;
    const value = tomlValue(match[2]);
    if (section === null) {
      if (match[1] === "model_provider") parsed.provider = value;
      if (match[1] === "model_catalog_json") parsed.catalogFile = value;
      continue;
    }
    const providerSection = /^\[model_providers\.([^\]]+)\]$/.exec(section);
    if (providerSection !== null && providerSection[1] === parsed.provider && match[1] === "base_url")
      parsed.baseUrl = value;
  }
  return parsed;
}

function tomlValue(raw) {
  const text = raw.trim();
  const quoted = /^(['"])(.*)\1(?:\s+#.*)?$/.exec(text);
  if (quoted !== null) return quoted[2];
  return text.replace(/\s+#.*$/, "");
}

export function judgeCodexBackend(configText) {
  const parsed = parseCodexConfig(configText);
  if (parsed.provider === null) return ok("backend-codex", "codex：OpenAI 官方（model_provider 未设置）");
  const endpoint = parsed.baseUrl === null ? "base_url 未设置" : parsed.baseUrl;
  return ok("backend-codex", `codex：provider=${parsed.provider}（${endpoint}）`);
}

export const PURE_VERSION_RE = /^v?\d+(?:\.\d+)*$/;

export function judgePiBackend({ used = false, catalogOk = false, catalogError, version, models = [] } = {}) {
  if (!used) return skip("backend-pi", "Route 未用到 pi，跳过接入检查");
  if (catalogOk) {
    const providers = [
      ...new Set(
        models
          .filter((model) => String(model).includes("/"))
          .map((model) => String(model).split("/")[0]),
      ),
    ];
    return ok(
      "backend-pi",
      providers.length > 0 ? `pi：${providers.join("、")}（每条 Route 可选不同厂商）` : "pi：模型目录可用",
    );
  }
  if (catalogError === undefined) return skip("backend-pi", "pi 的模型目录未查询，跳过接入检查");
  const versionText = String(version ?? "").trim();
  if (version === null)
    return fail(
      "backend-pi",
      "PATH 上没有可用的 pi",
      "安装 @earendil-works/pi-coding-agent；flow 不会自动覆盖已有的 pi 命令",
    );
  if (versionText.includes("Claude Code") || !PURE_VERSION_RE.test(versionText))
    return fail(
      "backend-pi",
      "PATH 上的 pi 不是真 Pi（Orca 1.4.321 起用 Pi RPC 探测模型）",
      "安装 @earendil-works/pi-coding-agent；flow 不会自动覆盖已有的 pi 命令",
    );
  return warn(
    "backend-pi",
    "pi 版本是纯版本号，但模型目录查询失败",
    "确认 Pi 已登录且 Orca 能连上 Pi RPC 后重跑 doctor；或 flowctl routes set 换成目录里已有的模型",
  );
}

export function judgeDshBackend(used = false) {
  if (!used) return skip("backend-dsh", "Route 未用到 dsh，跳过接入检查");
  return ok(
    "backend-dsh",
    "dsh 固定接 DeepSeek；model/effort 只在 Chat 模式下生效，请在 Orca 里把 dsh 设为 Chat 模式",
  );
}
