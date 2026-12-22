// ADR 0013：pr stage 模板直接用 gh 的例外只有三条 CI 命令，其余文本仍不得出现 gh。
export function stripGhCiExceptions(text) {
  return text
    .replaceAll("gh pr checks", "")
    .replaceAll("gh run view", "")
    .replaceAll("gh run rerun", "");
}
