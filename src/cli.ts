#!/bin/sh
//bin/true; SELF=$(readlink -f "$0"); ROOT=$(CDPATH= cd -- "$(dirname -- "$SELF")/.." && pwd); [ -x "$ROOT/node_modules/.bin/ts-node" ] || { echo "dsh: run 'npm install' in $ROOT first" >&2; exit 1; }; export NODE_USE_ENV_PROXY=1; export NODE_OPTIONS="--require $ROOT/src/preload.cjs${NODE_OPTIONS:+ $NODE_OPTIONS}"; exec "$ROOT/node_modules/.bin/ts-node" --transpile-only --skip-project --compiler-options '{"module":"CommonJS","moduleResolution":"Node","esModuleInterop":true,"target":"ES2022"}' "$SELF" "$@"

/**
 * cli.ts —— harness-bench Runner 入口（程序名 dsh）。
 *
 * 固定调用格式（程序名之后 6 个参数）：
 *
 *   dsh --baseurl <模型地址> --key <临时凭据> prompt "<完整提示词>"
 *
 * 设计约束（来自 Runner 规范）：
 *   1. 全程非交互：不读 stdin、不需要图形界面、跑完自动退出；
 *   2. stdout 只能出现一组 <hb_result>...</hb_result>，内部是一个 UTF-8 JSON 对象；
 *      其余日志全部写到 stderr；
 *   3. outputs 里的文件必须真实落盘，content 是一句话简介；
 *   4. trace 必须是绝对路径的 .jsonl，每行一个完整对象，不能有空行；
 *   5. 凭据不得出现在日志、轨迹和输出中；
 *   6. 成功以状态码 0 退出，失败以非零状态码退出。
 */

import { NETWORK_ENV, netDebugLog } from "./net-env";

import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { format } from "node:util";

import { SimpleAgent, describeError, type AgentEvent } from "./tui";

// 供子进程 / 支持该变量的 Node 版本使用；当前进程的代理由 undici ProxyAgent 接管。
process.env.NODE_USE_ENV_PROXY = "1";

// ===========================================================================
// 命令行参数
// ===========================================================================

interface CliArgs {
  baseurl: string;
  key: string;
  prompt: string;
}

const USAGE = `用法:
  dsh --baseurl <模型地址> --key <临时凭据> prompt "<完整提示词>"

说明:
  --baseurl  本题的模型服务地址，程序会向 <baseurl>/chat/completions 发送 POST 请求。
  --key      本题的临时凭据，请求头使用 Authorization: Bearer <临时凭据>。
  prompt     固定子命令，后接一个字符串；空格、引号、换行和附件链接都会原样保留。
`;

/** 严格解析 3 组固定参数；prompt 的取值不做任何裁剪。 */
function parseArgs(argv: string[]): CliArgs {
  const values = new Map<string, string>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const equalAt = token.indexOf("=");
    const namedWithEquals =
      equalAt > 0 && (token.startsWith("--") || token.startsWith("prompt="));
    const name = namedWithEquals ? token.slice(0, equalAt) : token;

    if (name === "--baseurl" || name === "--key" || name === "prompt") {
      let value: string | undefined;
      if (name !== token) {
        value = token.slice(equalAt + 1);
      } else {
        value = argv[i + 1];
        if (value !== undefined) i += 1;
      }
      if (value === undefined) throw new Error(`参数 ${name} 缺少取值`);
      if (values.has(name)) throw new Error(`参数 ${name} 重复`);
      values.set(name, value);
      continue;
    }

    if (token === "--help" || token === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    }

    throw new Error(`未知参数: ${token}`);
  }

  const baseurl = (values.get("--baseurl") ?? "").trim();
  const key = values.get("--key") ?? "";
  const prompt = values.get("prompt");

  if (!baseurl) throw new Error("缺少 --baseurl");
  if (!key.trim()) throw new Error("缺少 --key");
  if (prompt === undefined) throw new Error("缺少 prompt 子命令");
  if (!prompt.trim()) throw new Error("prompt 不能为空");

  return { baseurl, key, prompt };
}

function validateBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`--baseurl 不是合法 URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`--baseurl 必须使用 http/https: ${raw}`);
  }
  return raw.replace(/\/+$/, "");
}

// ===========================================================================
// 日志与凭据脱敏
// ===========================================================================

function makeRedactor(secret: string): (text: string) => string {
  const needle = secret.trim();
  if (!needle) return (text) => text;
  return (text) => text.split(needle).join("[REDACTED]");
}

/**
 * 把 console.* 全部重定向到 stderr，并统一脱敏。
 * 这样 Agent 内部所有进度日志都不会污染 stdout。
 */
function installStderrLogging(redact: (text: string) => string): void {
  const write = (...args: unknown[]): void => {
    process.stderr.write(redact(format(...args)) + "\n");
  };
  console.log = write;
  console.info = write;
  console.warn = write;
  console.error = write;
  console.debug = write;
}

// ===========================================================================
// trace.jsonl
// ===========================================================================

type TraceRole = "user" | "assistant" | "tool";
type Scalar = string | number | boolean | null;

interface TraceInput {
  role: TraceRole;
  content?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  result?: string;
}

class TraceRecorder {
  readonly path: string;
  private readonly redact: (text: string) => string;
  private seq = 0;

  constructor(path: string, redact: (text: string) => string) {
    this.path = resolve(path);
    this.redact = redact;
    // 先清空，保证同一工作目录重复运行时不会把旧记录串进来。
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, "", { encoding: "utf8" });
  }

  /** 写入一条记录。JSON.stringify 会把换行转义，因此一条记录严格占一行。 */
  record(event: TraceInput): void {
    const line: Record<string, unknown> = {
      seq: this.seq,
      turn: 1,
      time: Date.now(),
      role: event.role,
    };
    this.seq += 1;

    if (event.content !== undefined) line.content = this.redact(event.content);
    if (event.name) line.name = event.name;
    if (event.arguments) line.arguments = this.scalars(event.arguments);
    if (event.result !== undefined) line.result = this.redact(event.result);

    appendFileSync(this.path, JSON.stringify(line) + "\n", { encoding: "utf8" });
  }

  /** 只保留标量，避免轨迹里出现内嵌数组 / 对象。 */
  private scalars(args: Record<string, unknown>): Record<string, Scalar> {
    const out: Record<string, Scalar> = {};
    for (const [key, value] of Object.entries(args)) {
      if (value === undefined) continue;
      if (value === null || typeof value === "number" || typeof value === "boolean") {
        out[key] = value;
      } else if (typeof value === "string") {
        out[key] = this.redact(value);
      } else {
        out[key] = this.redact(String(JSON.stringify(value) ?? value));
      }
    }
    return out;
  }
}

/**
 * trace.jsonl 是 Runner 判分的硬性要求；工作目录不可写时退回
 * ~/.harness-bench 或 /tmp，保证任何情况下都有轨迹文件。
 */
function createTraceRecorder(cwd: string, redact: (text: string) => string): TraceRecorder {
  const candidates = [
    resolve(cwd, "trace.jsonl"),
    resolve(homedir(), ".harness-bench", "runner", "tmp", `trace-${process.pid}.jsonl`),
    resolve(tmpdir(), `dsh-trace-${process.pid}.jsonl`),
  ];
  let lastError: unknown;
  for (const path of candidates) {
    try {
      return new TraceRecorder(path, redact);
    } catch (exc) {
      lastError = exc;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("无法创建 trace.jsonl");
}

// ===========================================================================
// 文件产出：解析模型回答里的 <hb_files> 块并落盘
// ===========================================================================

interface FileSpec {
  path: string;
  content: string;
  description?: string;
}

interface OutputFile {
  path: string;
  content: string;
}

function toFileText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return "";
    }
  }
  return String(value);
}

/**
 * 从最终回答中抽取 <hb_files>JSON</hb_files>。
 * 返回清理后的回答和文件列表；无论解析是否成功，协议块都会从回答里移除。
 */
function extractFileSpecs(answer: string): { answer: string; files: FileSpec[] } {
  const files: FileSpec[] = [];
  const block = /<hb_files>([\s\S]*?)<\/hb_files>/gi;
  let match: RegExpExecArray | null;

  while ((match = block.exec(answer)) !== null) {
    const body = match[1]
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/```\s*$/, "")
      .trim();

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      process.stderr.write("[dsh] <hb_files> 内容不是合法 JSON，已跳过该文件块。\n");
      continue;
    }

    let items: unknown[];
    if (Array.isArray(parsed)) {
      items = parsed;
    } else if (parsed && typeof parsed === "object") {
      const maybeFiles = (parsed as { files?: unknown }).files;
      items = Array.isArray(maybeFiles) ? maybeFiles : [parsed];
    } else {
      items = [];
    }

    for (const raw of items) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const record = raw as Record<string, unknown>;
      const path = typeof record.path === "string" ? record.path.trim() : "";
      if (!path) continue;
      files.push({
        path,
        content: toFileText(record.content),
        description: typeof record.description === "string" ? record.description : undefined,
      });
    }
  }

  const cleaned = answer
    .replace(/<hb_files>[\s\S]*?<\/hb_files>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { answer: cleaned, files };
}

/**
 * 解析模型按 [Save File: path] + 代码块协议产出的文件。
 * 标记行会从最终 answer 中移除，代码块保留（内容本身可能也是答案的一部分）。
 */
function extractSaveFileBlocks(answer: string): { answer: string; files: FileSpec[] } {
  const files: FileSpec[] = [];
  const pattern =
    /^[ \t]*\[Save File:\s*([^\]\n]+)\][ \t]*\r?\n\s*```([^\n`]*)\r?\n([\s\S]*?)```/gim;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(answer)) !== null) {
    const path = match[1].trim().replace(/^[`'"“”‘’\s]+|[`'"“”‘’\s]+$/g, "");
    if (!path) continue;
    files.push({
      path,
      content: match[3].replace(/\s+$/, ""),
      description: `${basename(path)}，由模型按 [Save File] 协议生成`,
    });
  }

  const cleaned = answer
    .replace(/^[ \t]*\[Save File:[^\]\n]+\][ \t]*$/gim, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { answer: cleaned, files };
}

/**
 * 模型有时会写成「文件名：result.csv」而不是 [Save File: ...]。
 * 这里做一次宽松兜底，紧跟着代码块的「文件名：」行也视为文件声明。
 */
function extractLooseFileBlocks(answer: string): { answer: string; files: FileSpec[] } {
  const files: FileSpec[] = [];
  const pattern =
    /^[ \t]*(?:文件名|文件|File|Filename)\s*[:：]\s*[`'"“”]?\s*([^`'"“”\n\]]+\.[A-Za-z0-9]{1,10})\s*[`'"“”]?[ \t]*\r?\n\s*```([^\n`]*)\r?\n([\s\S]*?)```/gim;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(answer)) !== null) {
    const path = match[1].trim();
    if (!path) continue;
    files.push({
      path,
      content: match[3].replace(/\s+$/, ""),
      description: `${basename(path)}，由模型按「文件名」声明生成`,
    });
  }

  return { answer, files };
}

// ===========================================================================
// 文件产出兜底：题目明确要求写文件、但模型没有按 [Save File] / <hb_files> 协议输出时，
// 从回答里的合法代码块提取文件名和内容；CSV / JSON 格式不合法时宁可不生成。
// ===========================================================================

const FILE_EXTENSIONS = "txt|csv|md|json|html|htm|tsv|xml|yaml|yml|py|js|ts|sql|log";
const WRITE_VERB_PATTERN =
  "(?:写入|写到|写进|写在|写为|写成|存入|存为|存成|保存到|保存在|保存为|保存成|另存为|" +
  "输出到|输出为|导出到|导出为|生成|创建|放到|放进|" +
  "\\b(?:write|save|export|output|create|generate|produce|store|put)\\b)";
const WRITE_VERB_RE = new RegExp(WRITE_VERB_PATTERN, "i");
const FILE_HINT_RE = new RegExp(`(?:文件|file|\\.(?:${FILE_EXTENSIONS})\\b)`, "i");
const ANY_FILE_NAME_RE = new RegExp(`[\\w./-]+\\.(?:${FILE_EXTENSIONS})\\b`, "gi");

function promptRequestsFile(prompt: string): boolean {
  return WRITE_VERB_RE.test(prompt) && FILE_HINT_RE.test(prompt);
}

/** 找出题目里明确要求写出的文件名（优先取写动词附近的名字）。 */
function requestedOutputFiles(prompt: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const name = raw
      .replace(/^[`'"“”‘’\s([{]+/, "")
      .replace(/[`'"“”‘’\s)\]}>，。；：]+$/, "");
    if (!name || seen.has(name)) return;
    seen.add(name);
    names.push(name);
  };

  const near = new RegExp(
    `${WRITE_VERB_PATTERN}[\\s\\S]{0,60}?([\\w./-]+\\.(?:${FILE_EXTENSIONS}))\\b`,
    "gi",
  );
  for (const match of prompt.matchAll(near)) add(match[1]);

  // 题目没有把文件名放在写动词附近时，退而求其次：只要出现写动词，
  // 就把题目中的文件名都视为候选产出。
  if (!names.length && WRITE_VERB_RE.test(prompt)) {
    for (const match of prompt.matchAll(ANY_FILE_NAME_RE)) add(match[0]);
  }

  return names.slice(0, 5);
}

interface FencedBlock {
  lang: string;
  body: string;
}

function fencedBlocks(answer: string): FencedBlock[] {
  const blocks: FencedBlock[] = [];
  const re = /```([^\n`]*)\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(answer)) !== null) {
    blocks.push({ lang: match[1].trim().toLowerCase(), body: match[2] });
  }
  return blocks;
}

function languageMatches(lang: string, ext: string): boolean {
  const normalized = (lang.split(/\s+/)[0] ?? "").replace(/^language-/, "");
  if (!normalized) return false;
  const aliases: Record<string, string[]> = {
    txt: ["text", "txt", "plaintext", "plain"],
    md: ["md", "markdown", "gfm"],
    json: ["json", "jsonc"],
    csv: ["csv"],
    tsv: ["tsv", "tab"],
    html: ["html", "htm"],
    htm: ["html", "htm"],
    xml: ["xml"],
    yaml: ["yaml", "yml"],
    yml: ["yaml", "yml"],
    py: ["python", "py"],
    js: ["javascript", "js", "node"],
    ts: ["typescript", "ts"],
    sql: ["sql"],
    log: ["log", "text"],
  };
  return (aliases[ext] ?? [ext]).includes(normalized);
}

/** 严格的 CSV/TSV 解析。格式不合法时返回 null。 */
function parseDelimited(text: string, delimiter: string): string[][] | null {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  const pushField = (): void => {
    row.push(field);
    field = "";
  };
  const pushRow = (): void => {
    pushField();
    rows.push(row);
    row = [];
  };

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      // 引号只能出现在字段开头（允许前面有空白）。
      if (field.trim() === "") {
        field = "";
        inQuotes = true;
        i += 1;
        continue;
      }
      return null;
    }
    if (ch === delimiter) {
      pushField();
      i += 1;
      continue;
    }
    if (ch === "\n") {
      pushRow();
      i += 1;
      continue;
    }
    if (ch === "\r") {
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }

  if (inQuotes) return null;
  if (field.length > 0 || row.length > 0) pushRow();
  while (rows.length && rows[rows.length - 1].every((cell) => cell.trim() === "")) {
    rows.pop();
  }
  return rows;
}

/**
 * 只接受真正的分隔文本：至少两行、列数一致，且不是 Markdown 表格。
 * allowSingleColumn 仅用于模型明确声明为 CSV/TSV 的代码块或 <hb_files>；
 * 整段回答直接当 CSV 时要求至少两列，避免把普通段落误判成 CSV。
 */
function isValidDelimited(text: string, ext: string, allowSingleColumn: boolean): boolean {
  const delimiter = ext === "tsv" ? "\t" : ",";
  const rows = parseDelimited(text.trim(), delimiter);
  if (!rows || rows.length < 2) return false;

  const columns = rows[0].length;
  if (columns < (allowSingleColumn ? 1 : 2)) return false;
  if (rows.some((row) => row.length !== columns)) return false;

  // 拒绝 Markdown 表格：单元格以 | 开头或结尾。
  if (rows.some((row) => row.some((cell) => /^\s*\|/.test(cell) || /\|\s*$/.test(cell)))) {
    return false;
  }
  return rows.slice(1).some((row) => row.some((cell) => cell.trim() !== ""));
}

function isValidJsonFile(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text.trim());
    return value !== null && typeof value === "object";
  } catch {
    return false;
  }
}

/** JSON 文件只从合法 JSON 代码块或「整段回答就是 JSON」中提取，不扫描正文。 */
function extractJsonFileContent(answer: string): string {
  const blocks = fencedBlocks(answer);

  for (const block of blocks) {
    if (!languageMatches(block.lang, "json")) continue;
    const body = block.body.trim();
    if (isValidJsonFile(body)) return ensureTrailingNewline(body);
  }

  for (const block of blocks) {
    // 没有语言标注的代码块也接受，但内容必须整体是合法 JSON。
    if (block.lang && !languageMatches(block.lang, "json")) continue;
    const body = block.body.trim();
    if (isValidJsonFile(body)) return ensureTrailingNewline(body);
  }

  return "";
}

/** CSV / TSV 只从合法代码块或纯 CSV 回答中提取，绝不把 Markdown 表格改写成 CSV。 */
function extractDelimitedFileContent(answer: string, ext: string): string {
  const blocks = fencedBlocks(answer);

  for (const block of blocks) {
    if (!languageMatches(block.lang, ext)) continue;
    const body = block.body.trim();
    if (isValidDelimited(body, ext, true)) return ensureTrailingNewline(body);
  }

  for (const block of blocks) {
    if (block.lang && !languageMatches(block.lang, ext)) {
      const plain = block.lang.split(/\s+/)[0];
      if (!["text", "plaintext", "plain"].includes(plain)) continue;
    }
    const body = block.body.trim();
    if (isValidDelimited(body, ext, false)) return ensureTrailingNewline(body);
  }

  return "";
}

function ensureTrailingNewline(text: string): string {
  const trimmed = text.replace(/\s+$/, "");
  return trimmed ? `${trimmed}\n` : "";
}

/** 按目标扩展名，从模型回答中挑选最像文件内容的片段。 */
function pickFileContent(answer: string, filePath: string): string {
  const ext = extname(filePath).toLowerCase().replace(/^\./, "") || "txt";

  // .csv / .tsv / .json 走严格路径：没有合法内容就返回空串，
  // 由调用方放弃生成该文件，绝不把 Markdown 表格硬转成 CSV。
  if (ext === "json") return extractJsonFileContent(answer);
  if (ext === "csv" || ext === "tsv") return extractDelimitedFileContent(answer, ext);

  const blocks = fencedBlocks(answer);
  const matching = blocks.filter((block) => languageMatches(block.lang, ext));
  const candidates = matching.length ? matching : blocks;

  if (ext === "html" || ext === "htm") {
    const htmlBlock = candidates.find((block) => /<\w+[\s>]/.test(block.body));
    if (htmlBlock) return ensureTrailingNewline(htmlBlock.body);
  }

  if (candidates.length) {
    const largest = [...candidates].sort((a, b) => b.body.length - a.body.length)[0];
    return ensureTrailingNewline(largest.body);
  }

  return ensureTrailingNewline(answer);
}

function pathKey(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
}

function extensionOf(filePath: string): string {
  return extname(filePath).toLowerCase().replace(/^\./, "");
}

function isStrictFile(filePath: string): boolean {
  const ext = extensionOf(filePath);
  return ext === "csv" || ext === "tsv" || ext === "json";
}

/** .csv / .tsv / .json 必须是模型自己给出的合法内容，不能用其他格式冒充。 */
function isFileContentAcceptable(filePath: string, content: string): boolean {
  const ext = extensionOf(filePath);
  if (ext === "json") return isValidJsonFile(content);
  if (ext === "csv" || ext === "tsv") return isValidDelimited(content, ext, true);
  return true;
}

/**
 * 合并模型显式产出的文件与题目要求的文件名：
 * - 模型已经给出正确文件名时直接使用；
 * - 文件名不一致或根本没走 <hb_files> 时，把回答内容写到题目要求的路径。
 */
function planOutputFiles(
  prompt: string,
  extracted: { answer: string; files: FileSpec[] },
  redact: (text: string) => string,
): FileSpec[] {
  const files = extracted.files.map((file) => ({ ...file }));

  // 模型给的严格格式文件不合法 / 内容为空时，尝试从回答中的合法代码块补。
  for (const file of files) {
    if (isStrictFile(file.path) && !isFileContentAcceptable(file.path, file.content)) {
      file.content = pickFileContent(extracted.answer, file.path);
    } else if (!file.content.trim()) {
      file.content = pickFileContent(extracted.answer, file.path);
    }
  }

  if (!promptRequestsFile(prompt)) {
    return files.filter(
      (file) => !isStrictFile(file.path) || isFileContentAcceptable(file.path, file.content),
    );
  }

  const requestedPaths = requestedOutputFiles(prompt);

  for (const requestedPath of requestedPaths) {
    const exact = files.find((file) => pathKey(file.path) === pathKey(requestedPath));
    if (exact && isFileContentAcceptable(exact.path, exact.content)) continue;
    if (exact) files.splice(files.indexOf(exact), 1);

    const ext = extensionOf(requestedPath);
    let content = "";

    if (isStrictFile(requestedPath)) {
      // .csv / .tsv / .json 只接受同扩展名的合法模型文件，或回答中的合法代码块。
      const sameExt = files.find(
        (file) =>
          extensionOf(file.path) === ext && isFileContentAcceptable(file.path, file.content),
      );
      content = sameExt ? sameExt.content : pickFileContent(extracted.answer, requestedPath);
    } else {
      const source =
        files.find(
          (file) => basename(pathKey(file.path)) === basename(pathKey(requestedPath)),
        ) ?? files[0];
      content =
        source && source.content.trim()
          ? source.content
          : pickFileContent(extracted.answer, requestedPath);
    }

    if (!content.trim()) {
      // 题目明确要求的文件必须交付：格式不合法也不报错中断，
      // 宁可生成空文件，让 Runner 正常拿到 outputs。
      process.stderr.write(
        redact(
          `[dsh] 题目要求 ${requestedPath}，但模型没有输出合法的 ${ext.toUpperCase() || "文本"} 内容，已生成空文件。\n`,
        ),
      );
      files.push({
        path: requestedPath,
        content: "",
        description: `${basename(requestedPath)}，题目要求但模型未给出合法内容，已生成空文件`,
      });
      continue;
    }

    files.push({
      path: requestedPath,
      content,
      description: `${basename(requestedPath)}，按题目要求从回答中提取生成`,
    });
    process.stderr.write(
      redact(`[dsh] 题目要求写入 ${requestedPath}，已从模型输出中提取内容落盘。\n`),
    );
  }

  // 只有题目没指定文件名时才用 answer.txt 兜底；
  // 指定了 .csv / .json 等格式但没有合法内容时，上面已按题目路径生成空文件。
  if (!files.length && !requestedPaths.length) {
    const fallback = "answer.txt";
    const content = pickFileContent(extracted.answer, fallback);
    if (content.trim()) {
      files.push({
        path: fallback,
        content,
        description: `${fallback}，按题目要求从回答中提取生成`,
      });
      process.stderr.write(
        redact(`[dsh] 题目要求生成文件但未识别到文件名，已写入 ${fallback}。\n`),
      );
    }
  }

  // 题目明确要求的路径即使内容为空也保留，保证文件一定落盘；
  // 其余严格格式文件仍要求内容合法。
  const requiredPaths = new Set(requestedPaths.map(pathKey));
  return files.filter(
    (file) =>
      requiredPaths.has(pathKey(file.path)) ||
      !isStrictFile(file.path) ||
      isFileContentAcceptable(file.path, file.content),
  );
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** 相对路径按本题工作目录解析；工作目录之外的绝对路径退回文件名，避免越界写入。 */
function safeTarget(rawPath: string, cwd: string): string | null {
  const cleaned = rawPath.replace(/^file:\/\//i, "").trim();
  if (!cleaned || cleaned.includes("\0")) return null;

  const target = isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd, cleaned);
  if (isInside(cwd, target)) return target;

  const fallback = resolve(cwd, basename(cleaned));
  return isInside(cwd, fallback) ? fallback : null;
}

function persistFiles(
  specs: FileSpec[],
  cwd: string,
  trace: TraceRecorder,
  redact: (text: string) => string,
): OutputFile[] {
  const outputs: OutputFile[] = [];
  const written = new Set<string>();

  for (const spec of specs) {
    const target = safeTarget(spec.path, cwd);
    if (!target || written.has(target)) continue;
    written.add(target);

    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, spec.content, { encoding: "utf8" });

      const relPath = relative(cwd, target).split("\\").join("/") || basename(target);
      const size = Buffer.byteLength(spec.content, "utf8");
      const description =
        (spec.description ?? "").trim() || `${basename(relPath)}，共 ${size} 字节`;

      outputs.push({ path: relPath, content: description });
      trace.record({
        role: "tool",
        name: "write_file",
        arguments: { path: relPath },
        result: `写入成功，${size} 字节`,
      });
    } catch (exc) {
      process.stderr.write(redact(`[dsh] 写入文件失败 ${spec.path}: ${describeError(exc)}\n`));
    }
  }

  return outputs;
}

// ===========================================================================
// 结果输出
// ===========================================================================

interface RunnerOutput {
  answer: string;
  outputs: OutputFile[];
  trace: string;
}

let resultWritten = false;

function writeResult(result: RunnerOutput, redact: (text: string) => string): void {
  const json = redact(JSON.stringify(result, null, 2));
  process.stdout.write(`<hb_result>\n${json}\n</hb_result>\n`);
  resultWritten = true;
}

/** 保证 trace 文件至少有两行合法记录；空文件会被 Runner 视为“没有执行轨迹”。 */
function ensureTraceFile(
  path: string,
  prompt: string,
  answer: string,
  redact: (text: string) => string,
): void {
  try {
    if (readFileSync(path, "utf8").trim()) return;
  } catch {
    // 文件不可读时继续尝试重写。
  }
  try {
    const now = Date.now();
    const user = { seq: 0, turn: 1, time: now, role: "user", content: redact(prompt) };
    const assistant = { seq: 1, turn: 1, time: now, role: "assistant", content: redact(answer) };
    writeFileSync(path, `${JSON.stringify(user)}\n${JSON.stringify(assistant)}\n`, {
      encoding: "utf8",
    });
  } catch {
    // ignore
  }
}

/**
 * 本地诊断副本：Runner 的临时目录会被清理，这里把题目、答案和轨迹
 * 另存到 ~/.harness-bench/diagnostics，便于复盘失败原因。
 * 任何异常都吞掉，不能影响正常跑分。
 */
function dumpDiagnostics(
  prompt: string,
  answer: string,
  outputs: OutputFile[],
  tracePath: string,
  redact: (text: string) => string,
): void {
  try {
    const dir = resolve(homedir(), ".harness-bench", "diagnostics");
    mkdirSync(dir, { recursive: true });
    let trace = "";
    try {
      trace = readFileSync(tracePath, "utf8");
    } catch {
      // 轨迹不可读时只保存答案。
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = resolve(dir, `${stamp}-${process.pid}.json`);
    writeFileSync(
      file,
      redact(JSON.stringify({ prompt, answer, outputs, trace }, null, 2)),
      { encoding: "utf8" },
    );
  } catch {
    // ignore
  }
}

// ===========================================================================
// 代理环境：Node 的 --use-env-proxy 让全局 fetch 读取 HTTP_PROXY/HTTPS_PROXY
// ===========================================================================

const PROXY_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
];

function envProxyActive(): boolean {
  return (
    process.env.DSH_ENV_PROXY === "1" ||
    process.execArgv.includes("--use-env-proxy") ||
    /(^|\s)--use-env-proxy(\s|$)/.test(process.env.NODE_OPTIONS ?? "")
  );
}

/** 只打印协议 + 主机，避免把代理 URL 里的用户名/密码写进日志。 */
function describeProxyValue(value: string | undefined): string {
  if (!value) return "off";
  try {
    const url = new URL(value);
    return `on (${url.protocol}//${url.host})`;
  } catch {
    return "on";
  }
}

/** 用子进程确认代理变量确实被继承（Runner 要求检查子进程环境）。 */
function probeChildProxyEnv(): string {
  const keys = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "NODE_EXTRA_CA_CERTS",
    "NODE_USE_ENV_PROXY",
    "NODE_TLS_REJECT_UNAUTHORIZED",
  ];
  try {
    const script = `const keys=${JSON.stringify(keys)};console.log(keys.filter((k)=>process.env[k]).join(","))`;
    const out = execFileSync(process.execPath, ["-e", script], {
      env: process.env,
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || "(none)";
  } catch (exc) {
    return `check failed: ${describeError(exc)}`;
  }
}

/**
 * 如果 Runner 直接以 `node dist/cli.js` 启动，参数里没有 --use-env-proxy，
 * 这里带 flag 重新执行一次，确保所有 fetch 都走代理。
 */
function ensureEnvProxy(): void {
  // undici ProxyAgent 已经显式接管代理，无需再靠 Node 的原生 flag 重启。
  if (NETWORK_ENV.undiciApplied) return;

  const hasProxy = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].some(
    (key) => Boolean(process.env[key]),
  );
  if (!hasProxy || envProxyActive()) return;

  const script = process.argv[1];
  if (!script) return;
  const probe = spawnSync(process.execPath, ["--use-env-proxy", "-e", "0"], {
    stdio: "ignore",
    timeout: 5000,
  });
  if (probe.status !== 0) return;

  process.stderr.write("[dsh] 检测到代理环境变量，正在用 --use-env-proxy 重新启动。\n");
  const child = spawnSync(
    process.execPath,
    ["--use-env-proxy", ...process.execArgv, script, ...process.argv.slice(2)],
    { stdio: "inherit", env: { ...process.env, DSH_ENV_PROXY: "1" } },
  );
  process.exit(child.status ?? 0);
}

function reportProxyConfig(): void {
  const parts = PROXY_KEYS.map((key) => `${key}=${describeProxyValue(process.env[key])}`);
  process.stderr.write(`[dsh] 代理环境: ${parts.join(" ")}\n`);
  const proxyMode = NETWORK_ENV.undiciApplied
    ? "enabled (undici ProxyAgent)"
    : envProxyActive()
      ? "enabled (--use-env-proxy)"
      : "disabled";
  process.stderr.write(`[dsh] 代理模式: ${proxyMode}\n`);
  process.stderr.write(`[dsh] 子进程环境检查: ${probeChildProxyEnv()}\n`);

  const hasProxy = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].some(
    (key) => Boolean(process.env[key]),
  );
  const proxyActive = NETWORK_ENV.undiciApplied || envProxyActive();
  process.stderr.write(
    `[dsh] 代理生效: ${
      hasProxy
        ? proxyActive
          ? "yes"
          : "no (代理未生效，请求可能绕过代理)"
        : "no (未设置 HTTP_PROXY/HTTPS_PROXY)"
    }\n`,
  );

  const caSources = NETWORK_ENV.caPaths.length
    ? NETWORK_ENV.caPaths.join(", ")
    : NETWORK_ENV.caPath || "off";
  const caStatus = NETWORK_ENV.caLoaded
    ? `已加载 (${NETWORK_ENV.caCount} 个根证书)`
    : NETWORK_ENV.caError
      ? `加载失败/未找到: ${NETWORK_ENV.caError}`
      : "off";
  process.stderr.write(`[dsh] CA 证书: ${caSources} (${caStatus})\n`);
  const caTrust = NETWORK_ENV.caLoaded
    ? "yes"
    : NETWORK_ENV.caPath
      ? "load-failed"
      : "no";
  process.stderr.write(`[dsh] TLS 校验: 已启用 (信任临时 CA=${caTrust})\n`);

  const undiciStatus = NETWORK_ENV.undiciApplied
    ? NETWORK_ENV.undiciProxy
      ? `applied (${NETWORK_ENV.undiciProxy})`
      : "applied (direct)"
    : NETWORK_ENV.undiciError
      ? `failed: ${NETWORK_ENV.undiciError}`
      : "not applied";
  process.stderr.write(`[dsh] undici 代理: ${undiciStatus}\n`);
}

// ===========================================================================
// 主流程
// ===========================================================================

async function run(): Promise<number> {
  // 必须在任何 fetch 之前完成：必要时带 --use-env-proxy 重启自身。
  ensureEnvProxy();
  reportProxyConfig();

  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (exc) {
    process.stderr.write(`[dsh] ${describeError(exc)}\n\n${USAGE}`);
    return 2;
  }

  const redact = makeRedactor(args.key);
  installStderrLogging(redact);

  // 防御性兜底：网络 / TLS / 子模块的异步异常不应让整个进程直接退出。
  process.on("unhandledRejection", (reason) => {
    process.stderr.write(redact(`[dsh] 未处理的异步异常（已忽略）: ${describeError(reason)}\n`));
  });
  process.on("uncaughtException", (exc) => {
    process.stderr.write(redact(`[dsh] 未捕获异常（已忽略）: ${describeError(exc)}\n`));
  });

  const cwd = process.cwd();
  // trace 是 Runner 判分的硬性要求：参数校验前就创建，网络异常时也一定有轨迹。
  const trace = createTraceRecorder(cwd, redact);
  try {
    trace.record({ role: "user", content: args.prompt });
  } catch {
    // 写入失败时下面的 ensureTraceFile 还会再尝试一次。
  }

  let baseurl: string;
  try {
    baseurl = validateBaseUrl(args.baseurl);
  } catch (exc) {
    const message = `执行失败: ${describeError(exc)}`;
    process.stderr.write(redact(`[dsh] ${message}\n`));
    try {
      trace.record({ role: "assistant", content: message });
    } catch {
      ensureTraceFile(trace.path, args.prompt, message, redact);
    }
    try {
      writeResult({ answer: message, outputs: [], trace: trace.path }, redact);
    } catch {
      // ignore
    }
    return 2;
  }

  // 只打印 origin，便于排查 502 时确认模型地址，不泄露路径中的凭据。
  try {
    process.stderr.write(`[dsh] 模型地址: ${new URL(baseurl).origin}\n`);
  } catch {
    // ignore
  }
  netDebugLog(
    `START baseurl=${(() => { try { return new URL(baseurl).origin; } catch { return "?"; } })()} ` +
      `proxyKeys=${NETWORK_ENV.proxyKeys.join(",")} ca=${NETWORK_ENV.caPaths.join(",")} ` +
      `caLoaded=${NETWORK_ENV.caLoaded} undici=${NETWORK_ENV.undiciApplied}`,
  );
  netDebugLog(`PROMPT ${args.prompt.slice(0, 140).replace(/\n/g, " ")}`);

  let answer = "";
  let outputs: OutputFile[] = [];
  let exitCode = 0;

  try {
    const agent = new SimpleAgent({
      apiKey: args.key,
      baseUrl: baseurl,
      model: process.env.HARNESS_BENCH_MODEL || process.env.DEEPSEEK_MODEL,
      onEvent: (event: AgentEvent) => trace.record(event),
      fileOutputs: true,
    });

    const rawAnswer = await agent.chat(args.prompt);
    // 新协议：[Save File: 文件名] + 标准代码块；旧的 <hb_files> 仍兼容。
    const legacy = extractFileSpecs(rawAnswer);
    const saved = extractSaveFileBlocks(legacy.answer);
    const loose = extractLooseFileBlocks(saved.answer);
    const extracted = {
      answer: loose.answer,
      files: [...legacy.files, ...saved.files, ...loose.files],
    };
    const plannedFiles = planOutputFiles(args.prompt, extracted, redact);
    outputs = persistFiles(plannedFiles, cwd, trace, redact);

    if (extracted.answer) {
      answer = extracted.answer;
    } else if (outputs.length) {
      answer = `已生成文件：${outputs.map((file) => file.path).join("、")}`;
    } else {
      answer = rawAnswer.trim() || "（模型未返回内容）";
    }

    trace.record({ role: "assistant", content: answer });
  } catch (exc) {
    exitCode = 1;
    answer = `执行失败: ${describeError(exc)}`;
    netDebugLog(`AGENT_ERROR ${answer}`);
    process.stderr.write(redact(`[dsh] ${answer}\n`));
    try {
      trace.record({ role: "assistant", content: answer });
    } catch {
      // trace 已经不可写时只能放弃；下面的 writeResult 仍会让 Runner 看到失败信息。
    }
  }

  ensureTraceFile(trace.path, args.prompt, answer, redact);
  dumpDiagnostics(args.prompt, answer, outputs, trace.path, redact);

  try {
    writeResult({ answer, outputs, trace: trace.path }, redact);
  } catch (exc) {
    process.stderr.write(redact(`[dsh] 写出结果失败: ${describeError(exc)}\n`));
    exitCode = 1;
  }

  return exitCode;
}

void run()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((exc) => {
    const message = `执行失败: ${describeError(exc)}`;
    process.stderr.write(`[dsh] 未捕获异常: ${describeError(exc)}\n`);
    // 最外层兜底：即使 run() 在创建 trace 之前就抛异常，也要给 Runner
    // 一个合法的 trace.jsonl 和 <hb_result>，避免整题 0 分。
    if (!resultWritten) {
      const index = process.argv.indexOf("prompt");
      const prompt = index >= 0 ? process.argv[index + 1] ?? "" : "";
      const now = Date.now();
      const lines =
        `${JSON.stringify({ seq: 0, turn: 1, time: now, role: "user", content: prompt })}\n` +
        `${JSON.stringify({ seq: 1, turn: 1, time: now, role: "assistant", content: message })}\n`;
      const candidates = [
        resolve(process.cwd(), "trace.jsonl"),
        resolve(tmpdir(), `dsh-trace-${process.pid}.jsonl`),
      ];
      for (const tracePath of candidates) {
        try {
          mkdirSync(dirname(tracePath), { recursive: true });
          writeFileSync(tracePath, lines, { encoding: "utf8" });
          const result = { answer: message, outputs: [], trace: tracePath };
          process.stdout.write(`<hb_result>\n${JSON.stringify(result, null, 2)}\n</hb_result>\n`);
          resultWritten = true;
          break;
        } catch {
          // 尝试下一个候选路径。
        }
      }
    }
    process.exitCode = 1;
  });
