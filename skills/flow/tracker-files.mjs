// 文件 Tracker 适配器：Flow 进度存成本机 git 公共目录下的人可读 Markdown（ADR 0013）。

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const LOCK_MAX_AGE_MS = 30_000;
const LOCK_TOKEN_FILE = "token";
const ISSUE_FIELDS = [
  "title", "state", "labels", "parent", "blockedBy", "createdAt", "closedAt", "closeReason",
];

function parseDocument(text, file) {
  if (!String(text).startsWith("---\n")) throw new Error(`invalid front matter in ${file}`);
  const end = text.indexOf("\n---\n", 4);
  if (end === -1) throw new Error(`missing front matter end in ${file}`);
  const fields = {};
  for (const line of text.slice(4, end).split("\n")) {
    const separator = line.indexOf(": ");
    if (separator === -1) throw new Error(`invalid front matter line in ${file}: ${line}`);
    const key = line.slice(0, separator);
    try {
      fields[key] = JSON.parse(line.slice(separator + 2));
    } catch {
      throw new Error(`invalid JSON value in ${file}: ${key}`);
    }
  }
  return { fields, body: text.slice(end + 5) };
}

function frontMatter(fields, fieldsOrder = ISSUE_FIELDS) {
  const lines = fieldsOrder.map((key) => `${key}: ${JSON.stringify(fields[key])}`);
  return `---\n${lines.join("\n")}\n---\n`;
}

async function atomicWrite(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.tmp-${randomUUID()}`);
  await fs.writeFile(temporary, content);
  try {
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function lockIdentity(directory) {
  const stats = await fs.stat(directory);
  const token = await fs.readFile(path.join(directory, LOCK_TOKEN_FILE), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  return { mtimeMs: stats.mtimeMs, token };
}

const sameLock = (held, taken) =>
  held.token !== null
    ? held.token === taken.token
    : taken.token === null && held.mtimeMs === taken.mtimeMs;

const LOCK_RENAME_CONTENTION_CODES = new Set(["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"]);

export function isLockRenameContention(code, lockExists) {
  return lockExists === true && LOCK_RENAME_CONTENTION_CODES.has(code);
}

async function lockDirectoryExists(lock) {
  try {
    return (await fs.stat(lock)).isDirectory();
  } catch {
    return false;
  }
}

async function claimLock(root, token) {
  const lock = path.join(root, "lock");
  const claim = path.join(root, `lock.claim-${randomUUID()}`);
  await fs.mkdir(claim);
  await fs.writeFile(path.join(claim, LOCK_TOKEN_FILE), token);
  try {
    // token 随锁一起原子出现；POSIX 可替换空 lock，Windows/NTFS 会视为竞争并等超时回收。
    await fs.rename(claim, lock);
    return true;
  } catch (error) {
    await fs.rm(claim, { recursive: true, force: true });
    // EEXIST/ENOTEMPTY 本身证明 rename 当时目标已存在；释放竞态下 stat 可能已看不到它。
    const lockExisted = error.code === "EEXIST" || error.code === "ENOTEMPTY"
      ? true
      : await lockDirectoryExists(lock);
    if (isLockRenameContention(error.code, lockExisted)) return false;
    throw error;
  }
}

async function releaseLock(root, token) {
  const lock = path.join(root, "lock");
  const released = path.join(root, `lock.released-${randomUUID()}`);
  try {
    await fs.rename(lock, released);
  } catch {
    // 锁已不存在（例如持锁超过 30 秒被回收）或暂时无法移动；残留锁交给超时回收。
    return;
  }
  const held = await lockIdentity(released).catch(() => null);
  if (held === null || held.token !== token) {
    // 拿走的可能是别人的锁：原样放回；放不回去也绝不删除。
    if (held !== null) await fs.rename(released, lock).catch(() => {});
    return;
  }
  await fs.rm(released, { recursive: true, force: true });
}

// beforeReclaim 是测试注入点：在读完残留锁标识之后、rename 之前触发，用来编排并发竞态。
export async function withLock(root, operation, { beforeReclaim = null } = {}) {
  const lock = path.join(root, "lock");
  await fs.mkdir(root, { recursive: true });
  const token = randomUUID();
  for (;;) {
    if (await claimLock(root, token)) break;
    let held;
    try {
      held = await lockIdentity(lock);
    } catch (identityError) {
      // 持锁方可能恰好在 claim 失败之后、读取标识之前释放了锁。
      if (identityError.code !== "ENOENT") throw identityError;
      continue;
    }
    if (Date.now() - held.mtimeMs <= LOCK_MAX_AGE_MS) {
      await delay(20);
      continue;
    }
    // 残留锁先 rename 成唯一名字，再核对标识：拿走的如果不是刚才那把旧锁，要原样放回。
    const abandoned = path.join(root, `lock.abandoned-${randomUUID()}`);
    if (beforeReclaim !== null) await beforeReclaim();
    try {
      await fs.rename(lock, abandoned);
    } catch (renameError) {
      if (renameError.code !== "ENOENT") throw renameError;
      continue;
    }
    const taken = await lockIdentity(abandoned);
    if (!sameLock(held, taken)) {
      await fs.rename(abandoned, lock).catch(() => {});
      continue;
    }
    await fs.rm(abandoned, { recursive: true, force: true });
  }
  try {
    return await operation();
  } finally {
    await releaseLock(root, token);
  }
}

async function readIssueFile(root, number) {
  const file = path.join(root, "issues", String(number), "issue.md");
  const parsed = parseDocument(await fs.readFile(file, "utf8"), file);
  return { fields: parsed.fields, body: parsed.body };
}

async function writeIssueFile(root, number, fields, body) {
  await atomicWrite(
    path.join(root, "issues", String(number), "issue.md"),
    frontMatter({ ...fields, state: String(fields.state ?? "open").toLowerCase() }) + body,
  );
}

async function commentFiles(root, number) {
  const directory = path.join(root, "issues", String(number), "comments");
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return entries
    .filter((entry) => entry.isFile() && /^\d{4,}\.md$/.test(entry.name))
    .map((entry) => path.join(directory, entry.name))
    .sort();
}

async function issueNumbers(root) {
  const directory = path.join(root, "issues");
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return entries
    .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
    .map((entry) => Number(entry.name))
    .sort((left, right) => left - right);
}

async function readComments(root, number) {
  const comments = [];
  for (const file of await commentFiles(root, number)) {
    const parsed = parseDocument(await fs.readFile(file, "utf8"), file);
    const sequence = Number(path.basename(file, ".md"));
    comments.push({
      id: `${number}/${String(sequence).padStart(4, "0")}`,
      body: parsed.body,
      createdAt: parsed.fields.createdAt,
      url: `/flow issue show ${number}`,
    });
  }
  return comments.sort((left, right) =>
    String(left.createdAt).localeCompare(String(right.createdAt)) ||
    String(left.id).localeCompare(String(right.id)),
  );
}

export function filesTracker({ root, firstNumber }) {
  // root 对外是路径；createTracker 是同步接口，因此内部可传一个懒解析 root 的函数。
  if (root === undefined) throw new TypeError("filesTracker expects a root");
  let resolvedRoot;
  const getRoot = async () => {
    if (resolvedRoot === undefined) {
      const value = typeof root === "function" ? await root() : await root;
      if (typeof value !== "string" || value.length === 0)
        throw new TypeError("filesTracker expects a root path");
      resolvedRoot = path.resolve(value);
    }
    return resolvedRoot;
  };

  return {
    kind: "files",
    supportsPullRequests: false,

    ref(number) {
      const id = Number(number);
      if (!Number.isInteger(id) || id <= 0) throw new Error(`invalid file issue number: ${number}`);
      return `/flow issue show ${id}`;
    },

    async check() {
      const rootPath = await getRoot();
      try {
        await fs.mkdir(rootPath, { recursive: true });
      } catch (error) {
        const failure = new Error(`file tracker root is not usable: ${error.message}`);
        failure.fix = `check that ${rootPath} exists and is writable`;
        throw failure;
      }
    },

    async ensureLabels() {
      return [];
    },

    async createIssue({ title, body, labels = [], parent = null, blockedBy = [] } = {}) {
      return withLock(await getRoot(), async () => {
        const rootPath = await getRoot();
        const nextFile = path.join(rootPath, "next-id");
        const current = await fs.readFile(nextFile, "utf8").catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        let number;
        if (current === null) {
          const first = firstNumber === undefined ? 1 : await firstNumber();
          number = first;
          if (!Number.isInteger(number) || number <= 0)
            throw new Error(`invalid first number in file tracker: ${number}`);
        } else {
          number = Number(current.trim());
          if (!Number.isInteger(number) || number <= 0)
            throw new Error(`invalid next-id in file tracker: ${current.trim()}`);
        }
        await atomicWrite(nextFile, `${number + 1}\n`);
        const fields = {
          title: title ?? "",
          state: "open",
          labels: Array.isArray(labels) ? labels : [labels],
          parent: parent ?? null,
          blockedBy: (blockedBy ?? []).map(Number),
          createdAt: new Date().toISOString(),
          closedAt: null,
          closeReason: null,
        };
        await writeIssueFile(rootPath, number, fields, body ?? "");
        return { number, url: this.ref(number) };
      });
    },

    async addComment(number, body) {
      const rootPath = await getRoot();
      const id = Number(number);
      await readIssueFile(rootPath, id);
      const directory = path.join(rootPath, "issues", String(id), "comments");
      await fs.mkdir(directory, { recursive: true });
      for (;;) {
        const entries = new Set(await fs.readdir(directory));
        let sequence = 1;
        while (entries.has(`${String(sequence).padStart(4, "0")}.md`) ||
               entries.has(`${String(sequence).padStart(4, "0")}.resv`)) sequence += 1;
        const name = String(sequence).padStart(4, "0");
        const createdAt = new Date().toISOString();
        const temporary = path.join(directory, `.tmp-${randomUUID()}.md`);
        await fs.writeFile(temporary, frontMatter({ createdAt }, ["createdAt"]) + body);
        try {
          // 直接硬链接抢占最终文件名：link 是原子操作，EEXIST 说明别的并发写入者抢到了这个序号。
          await fs.link(temporary, path.join(directory, `${name}.md`));
        } catch (error) {
          await fs.rm(temporary, { force: true });
          if (error.code === "EEXIST") continue;
          throw error;
        }
        await fs.rm(temporary, { force: true });
        return { id: `${id}/${name}`, url: this.ref(id), createdAt };
      }
    },

    async editComment(commentId, body) {
      const rootPath = await getRoot();
      const match = /^(\d+)\/(\d{4,})$/.exec(String(commentId ?? ""));
      if (match === null) throw new Error(`invalid file comment id: ${commentId}`);
      const [number, sequence] = [Number(match[1]), match[2]];
      const file = path.join(rootPath, "issues", String(number), "comments", `${sequence}.md`);
      const parsed = parseDocument(await fs.readFile(file, "utf8"), file);
      await atomicWrite(
        file,
        frontMatter(
          { createdAt: parsed.fields.createdAt, updatedAt: new Date().toISOString() },
          ["createdAt", "updatedAt"],
        ) + body,
      );
    },

    async getIssue(number) {
      const rootPath = await getRoot();
      const id = Number(number);
      const issue = await readIssueFile(rootPath, id);
      return {
        number: id,
        title: issue.fields.title,
        body: issue.body,
        state: String(issue.fields.state ?? "").toUpperCase(),
        labels: issue.fields.labels ?? [],
        url: this.ref(id),
        parent: issue.fields.parent ?? null,
        comments: await readComments(rootPath, id),
      };
    },

    async listIssues({ state = "open", label = null, withComments = false } = {}) {
      const rootPath = await getRoot();
      const wanted = String(state ?? "open").toLowerCase();
      if (!["open", "closed", "all"].includes(wanted))
        throw new Error(`invalid issue state: ${state} (expected open, closed, or all)`);
      const rows = [];
      for (const number of await issueNumbers(rootPath)) {
        const issue = await readIssueFile(rootPath, number);
        const issueState = String(issue.fields.state ?? "").toLowerCase();
        if (wanted !== "all" && issueState !== wanted) continue;
        if (label !== null && !(issue.fields.labels ?? []).includes(label)) continue;
        const row = {
          number,
          title: issue.fields.title,
          state: issueState.toUpperCase(),
          labels: issue.fields.labels ?? [],
          url: this.ref(number),
          parent: issue.fields.parent ?? null,
        };
        if (withComments) row.body = issue.body;
        if (withComments) row.comments = await readComments(rootPath, number);
        rows.push(row);
      }
      return rows;
    },

    async listTickets(flowId) {
      const rootPath = await getRoot();
      const parent = Number(flowId);
      const rows = [];
      for (const number of await issueNumbers(rootPath)) {
        const issue = await readIssueFile(rootPath, number);
        if (issue.fields.parent !== parent) continue;
        rows.push({
          number,
          title: issue.fields.title,
          state: String(issue.fields.state ?? "").toUpperCase(),
          url: this.ref(number),
          labels: issue.fields.labels ?? [],
          blockedBy: issue.fields.blockedBy ?? [],
        });
      }
      return rows;
    },

    async ticketSummary(flowId) {
      const tickets = await this.listTickets(flowId);
      return {
        completed: tickets.filter((ticket) => ticket.state === "CLOSED").length,
        total: tickets.length,
      };
    },

    async issueStates(numbers) {
      const rootPath = await getRoot();
      const states = new Map();
      for (const number of numbers ?? []) {
        const issue = await readIssueFile(rootPath, Number(number)).catch(() => null);
        states.set(Number(number), issue === null ? null : String(issue.fields.state ?? "").toUpperCase());
      }
      return states;
    },

    async editIssueBody(number, body) {
      const rootPath = await getRoot();
      return withLock(rootPath, async () => {
        const issue = await readIssueFile(rootPath, Number(number));
        await writeIssueFile(rootPath, Number(number), issue.fields, body ?? "");
      });
    },

    async setLabels(number, { add = [], remove = [] } = {}) {
      const rootPath = await getRoot();
      return withLock(rootPath, async () => {
        const issue = await readIssueFile(rootPath, Number(number));
        const additions = Array.isArray(add) ? add : [add];
        const removals = new Set(Array.isArray(remove) ? remove : [remove]);
        const labels = [...new Set([...issue.fields.labels, ...additions])].filter((label) => !removals.has(label));
        await writeIssueFile(rootPath, Number(number), { ...issue.fields, labels }, issue.body);
      });
    },

    async closeIssue(number, { reason = "completed", comment = null } = {}) {
      if (!["completed", "not planned"].includes(reason))
        throw new Error(`invalid close reason: ${reason} (expected completed or not planned)`);
      const rootPath = await getRoot();
      if (comment !== null && comment !== undefined) await this.addComment(number, comment);
      return withLock(rootPath, async () => {
        const issue = await readIssueFile(rootPath, Number(number));
        await writeIssueFile(rootPath, Number(number), {
          ...issue.fields,
          state: "closed",
          closedAt: new Date().toISOString(),
          closeReason: reason,
        }, issue.body);
      });
    },
  };
}
