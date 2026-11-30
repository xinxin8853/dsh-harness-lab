/**
 * tui.ts —— MiniAgent 的 TypeScript 命令行版本。
 *
 * 由 src/core/agent_loop.py 与 src/core/agent.py 重写而来，单文件即可运行：
 *
 *     npm run tui
 *
 * 流程：
 *   1. 用 readline 读取用户输入，维持多轮会话；
 *   2. 让 DeepSeek 扮演「网络信息采集规划专家」，输出 JSON 采集计划；
 *   3. 并发调用 Tavily 搜索（原生 fetch），按 URL / 标题去重、过滤噪音来源；
 *   4. 对排名前 3 的结果抓取网页正文（带 SSRF 防护）；
 *   5. 把真实正文作为上下文交回 DeepSeek，生成 Markdown 格式的最终回答。
 *
 * 环境变量：
 *   DEEPSEEK_API_KEY   DeepSeek API Key（必填）
 *   TAVILY_API_KEY     Tavily API Key（缺失时只输出采集计划）
 *   DEEPSEEK_BASE_URL  默认 https://api.deepseek.com
 *   DEEPSEEK_MODEL     默认 deepseek-chat
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";

// ===========================================================================
// 终端 UI：ANSI 颜色、横幅、结果框
// ===========================================================================

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";

const CYAN = "\x1b[36m";

const BRIGHT_RED = "\x1b[91m";
const BRIGHT_GREEN = "\x1b[92m";
const BRIGHT_YELLOW = "\x1b[93m";
const BRIGHT_MAGENTA = "\x1b[95m";
const BRIGHT_CYAN = "\x1b[96m";
const BRIGHT_WHITE = "\x1b[97m";

const MAX_BOX_WIDTH = 88;

function colorEnabled(): boolean {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR) return true;
  return Boolean(process.stdout.isTTY);
}

function colored(text: string, color = "", bold = false): string {
  if (!colorEnabled()) return text;
  const prefix = (bold ? BOLD : "") + color;
  if (!prefix) return text;
  return `${prefix}${text}${RESET}`;
}

function info(text: string): void {
  console.log(colored(text, CYAN));
}

function success(text: string): void {
  console.log(colored(text, BRIGHT_GREEN));
}

function warn(text: string): void {
  console.log(colored(text, BRIGHT_YELLOW));
}

function error(text: string): void {
  console.log(colored(text, BRIGHT_RED));
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

/** 单个字符的终端显示宽度：中文 / emoji 占两格。 */
function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (
    cp === 0x200d || // 零宽连接符
    (cp >= 0x0300 && cp <= 0x036f) || // 组合符
    (cp >= 0xfe00 && cp <= 0xfe0f) // 变体选择符
  ) {
    return 0;
  }
  const wide =
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd);
  return wide ? 2 : 1;
}

function textWidth(text: string): number {
  let width = 0;
  for (const ch of stripAnsi(text)) width += charWidth(ch);
  return width;
}

function padRight(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - textWidth(text)));
}

/** 按显示宽度折行，避免中文 / emoji 把边框撑歪。 */
function wrapText(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const raw of text.split("\n")) {
    if (!raw) {
      lines.push("");
      continue;
    }
    let current = "";
    let currentWidth = 0;
    for (const ch of raw) {
      const w = charWidth(ch);
      if (current && currentWidth + w > width) {
        lines.push(current);
        current = "";
        currentWidth = 0;
      }
      current += ch;
      currentWidth += w;
    }
    lines.push(current);
  }
  return lines.length ? lines : [""];
}

function boxWidth(lines: string[], title?: string): number {
  let content = 0;
  for (const line of lines) content = Math.max(content, textWidth(line));
  if (title) content = Math.max(content, textWidth(title));
  const termWidth = process.stdout.columns || 100;
  const maxWidth = Math.max(20, Math.min(MAX_BOX_WIDTH, termWidth - 4));
  return Math.max(Math.min(content, maxWidth), Math.min(24, maxWidth));
}

function printBox(lines: string[], opts: { title?: string; color?: string } = {}): void {
  const { title, color = BRIGHT_CYAN } = opts;
  const inner = boxWidth(lines, title);
  const body: string[] = [];
  for (const line of lines) body.push(...wrapText(line, inner));
  if (!body.length) body.push("");

  const border = (text: string): string => colored(text, color, true);
  const row = (text: string, rowColor: string, rowBold = false): void => {
    console.log(
      border("│") + " " + colored(padRight(text, inner), rowColor, rowBold) + " " + border("│"),
    );
  };

  console.log(border("╭" + "─".repeat(inner + 2) + "╮"));
  if (title) {
    row(title, BRIGHT_YELLOW, true);
    console.log(border("├" + "─".repeat(inner + 2) + "┤"));
  }
  for (const line of body) row(line, BRIGHT_WHITE);
  console.log(border("╰" + "─".repeat(inner + 2) + "╯"));
}

function printWelcome(): void {
  console.log();
  printBox(
    [
      "🤖  MiniAgent 情报助手已启动 (TypeScript)",
      "",
      "💡  直接输入你的调研需求，我会先规划、再并发检索。",
      "🚪  输入 exit 或 quit 退出，也可以按 Ctrl+C。",
    ],
    { color: BRIGHT_CYAN },
  );
  console.log();
}

function printReply(reply: string): void {
  const text = (reply || "（模型没有返回内容）").trim();
  printBox(text.split("\n"), { title: "🤖 MiniAgent 的回复", color: BRIGHT_MAGENTA });
}

function describeError(exc: unknown): string {
  if (exc instanceof Error) {
    const cause = (exc as Error & { cause?: unknown }).cause;
    const suffix =
      cause instanceof Error
        ? ` (${cause.name}: ${cause.message})`
        : cause
          ? ` (${String(cause)})`
          : "";
    return `${exc.name}: ${exc.message}${suffix}`;
  }
  return String(exc);
}

/**
 * 网络抖动时自动重试一次。
 * 每次重试都重新创建超时信号，避免第一次尝试耗尽整个时间预算。
 */
async function fetchWithRetry(
  label: string,
  url: string,
  makeInit: () => RequestInit,
  attempts = 2,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetch(url, makeInit());
    } catch (exc) {
      lastError = exc;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
  }
  throw new Error(`${label}网络请求失败：${describeError(lastError)}`);
}

// ===========================================================================
// 类型定义
// ===========================================================================

type Role = "system" | "user" | "assistant";

interface ChatMessage {
  role: Role;
  content: string;
}

interface SearchHit {
  title: string;
  url: string;
  content: string;
  score: number;
}

interface Plan {
  goal?: unknown;
  targets?: unknown;
  keywords?: unknown;
  time_range?: unknown;
  max_results?: unknown;
  [key: string]: unknown;
}

interface FetchResult {
  url: string;
  status: number;
  text: string;
  error: string;
}

// ===========================================================================
// 会话历史（对应 session.py）
// ===========================================================================

class Session {
  history: ChatMessage[] = [];

  constructor(systemPrompt?: string) {
    if (systemPrompt) this.add("system", systemPrompt);
  }

  add(role: Role, content: string): void {
    this.history.push({ role, content });
  }

  pop(): ChatMessage {
    const message = this.history.pop();
    if (!message) throw new Error("会话历史为空，无法 pop。");
    return message;
  }

  /** 返回副本，避免调用方误改内部状态。 */
  messages(): ChatMessage[] {
    return this.history.map((message) => ({ ...message }));
  }

  clear(): void {
    this.history = this.history.filter((message) => message.role === "system");
  }

  get length(): number {
    return this.history.length;
  }
}

// ===========================================================================
// DeepSeek 客户端（OpenAI 兼容的 Chat Completions）
// ===========================================================================

const DEEPSEEK_BASE_URL = (process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(
  /\/+$/,
  "",
);
const DEFAULT_MODEL = process.env.DEEPSEEK_MODEL || "deepseek-chat";

interface DeepSeekOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string | null } }>;
}

class DeepSeekClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly temperature: number;
  private readonly maxTokens: number;
  private readonly jsonMode: boolean;

  constructor(options: DeepSeekOptions = {}) {
    const key = options.apiKey ?? process.env.DEEPSEEK_API_KEY;
    if (!key) {
      throw new Error("缺少 API Key：请设置环境变量 DEEPSEEK_API_KEY。");
    }
    this.apiKey = key;
    this.baseUrl = (options.baseUrl ?? DEEPSEEK_BASE_URL).replace(/\/+$/, "");
    this.model = options.model ?? DEFAULT_MODEL;
    this.temperature = options.temperature ?? 0.7;
    this.maxTokens = options.maxTokens ?? 2048;
    this.jsonMode = options.jsonMode ?? false;
  }

  /** 发送完整消息列表，返回模型的纯文本回复；异常交给调用方处理。 */
  async complete(messages: ChatMessage[]): Promise<string> {
    const payload: Record<string, unknown> = {
      model: this.model,
      messages,
      temperature: this.temperature,
      max_tokens: this.maxTokens,
    };
    if (this.jsonMode) payload.response_format = { type: "json_object" };

    const response = await fetchWithRetry("DeepSeek ", `${this.baseUrl}/chat/completions`, () => ({
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120_000),
    }));

    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new Error(`DeepSeek HTTP ${response.status}${detail ? `：${detail}` : ""}`);
    }

    const data = (await response.json()) as ChatCompletionResponse;
    return (data.choices?.[0]?.message?.content ?? "").trim();
  }
}

// ===========================================================================
// Tavily 搜索（直接 fetch 官方 API，不依赖 SDK）
// ===========================================================================

const TAVILY_ENDPOINT = "https://api.tavily.com/search";

interface TavilyItem {
  title?: string;
  url?: string;
  content?: string;
  score?: number;
}

interface TavilyResponse {
  results?: TavilyItem[];
}

class TavilySearcher {
  private readonly apiKey: string;

  constructor(apiKey?: string) {
    const key = apiKey ?? process.env.TAVILY_API_KEY;
    if (!key) {
      throw new Error("缺少 Tavily API Key：请设置环境变量 TAVILY_API_KEY。");
    }
    this.apiKey = key;
  }

  async search(query: string, maxResults = 10, timeRange: string | null = null): Promise<SearchHit[]> {
    const payload: Record<string, unknown> = {
      api_key: this.apiKey,
      query,
      max_results: maxResults,
      search_depth: "basic",
      include_answer: false,
    };
    if (timeRange) {
      payload.topic = "news";
      payload.time_range = timeRange;
    }

    const response = await fetchWithRetry("Tavily ", TAVILY_ENDPOINT, () => ({
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    }));

    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new Error(`Tavily HTTP ${response.status}${detail ? `：${detail}` : ""}`);
    }

    const data = (await response.json()) as TavilyResponse;
    const hits: SearchHit[] = [];
    for (const item of data.results ?? []) {
      if (!item.url) continue;
      hits.push({
        title: item.title ?? "",
        url: item.url,
        content: item.content ?? "",
        score: Number(item.score ?? 0) || 0,
      });
    }
    return hits;
  }
}

// ===========================================================================
// 网页抓取（对应 fetcher.py）：限制协议、校验公网地址、限制重定向与体积
// ===========================================================================

const USER_AGENT = "MiniAgent/1.0 (news research)";
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_CHARS = 20_000;
const MAX_REDIRECTS = 3;
const TEXT_CONTENT_TYPES = ["text/html", "application/xhtml+xml", "text/plain"];

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // 链路本地
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0.0/24, TEST-NET-1
    (a === 198 && (b === 18 || b === 19)) || // 基准测试网段
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // 组播 / 保留
  );
}

function isPrivateIPv6(ip: string): boolean {
  const addr = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (addr === "::" || addr === "::1") return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (mapped) return isPrivateIPv4(mapped[1]);
  if (addr.startsWith("fc") || addr.startsWith("fd")) return true; // 唯一本地地址
  if (addr.startsWith("ff")) return true; // 组播
  if (addr.startsWith("2001:db8")) return true; // 文档示例
  if (addr.startsWith("::ffff:")) return true; // 其余 IPv4 映射形式，保守拒绝
  const first = parseInt(addr.split(":")[0] || "0", 16);
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  return false;
}

/** 解析 URL 并确认所有 A/AAAA 记录都指向公网地址，降低 SSRF 风险。 */
async function assertPublic(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("URL 格式非法");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`不支持的协议: ${parsed.protocol || "(空)"}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new Error("URL 缺少主机名");

  let addresses: Array<{ address: string }>;
  if (isIP(host)) {
    addresses = [{ address: host }];
  } else {
    try {
      addresses = await lookup(host, { all: true });
    } catch {
      throw new Error(`域名无法解析: ${host}`);
    }
  }
  if (!addresses.length) throw new Error(`域名无法解析: ${host}`);

  for (const { address } of addresses) {
    const family = isIP(address);
    const unsafe =
      family === 4 ? isPrivateIPv4(address) : family === 6 ? isPrivateIPv6(address) : true;
    if (unsafe) throw new Error(`拒绝访问非公网地址: ${address}`);
  }
  return parsed;
}

async function readLimited(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) {
    return new Uint8Array(await response.arrayBuffer()).subarray(0, limit);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const take = value.subarray(0, limit - total);
    chunks.push(take);
    total += take.length;
  }
  await reader.cancel().catch(() => undefined);

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function decodeBody(body: Uint8Array, contentType: string): string {
  let encoding = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? "";
  if (!encoding) {
    const head = new TextDecoder("latin1").decode(body.subarray(0, 2048));
    encoding = /charset=["']?([\w-]+)/i.exec(head)?.[1] ?? "utf-8";
  }
  try {
    return new TextDecoder(encoding).decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}

function htmlToText(source: string): string {
  return source
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|nav|header|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote)>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => safeCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => safeCodePoint(parseInt(code, 16)))
    .replace(/\s+/g, " ")
    .trim();
}

function safeCodePoint(code: number): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

interface DownloadResult {
  url: string;
  status: number;
  contentType: string;
  body: Uint8Array;
}

/** 手动跟随重定向，每一跳都重新做公网校验。 */
async function download(startUrl: string, timeoutMs: number): Promise<DownloadResult> {
  let current = await assertPublic(startUrl);
  const deadline = Date.now() + timeoutMs;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const remaining = Math.max(1, deadline - Date.now());
    const response = await fetch(current, {
      redirect: "manual",
      headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml,text/plain,*/*" },
      signal: AbortSignal.timeout(remaining),
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("重定向缺少 Location");
      current = await assertPublic(new URL(location, current).toString());
      continue;
    }

    const contentType = response.headers.get("content-type") ?? "";
    const body = await readLimited(response, MAX_BYTES);
    return { url: response.url || current.toString(), status: response.status, contentType, body };
  }

  throw new Error(`重定向超过 ${MAX_REDIRECTS} 次`);
}

async function fetchPage(url: string, timeoutMs = 10_000): Promise<FetchResult> {
  let downloaded: DownloadResult;
  try {
    downloaded = await download(url, timeoutMs);
  } catch (exc) {
    return { url, status: 0, text: "", error: describeError(exc) };
  }

  const { url: finalUrl, status, contentType, body } = downloaded;
  const lowered = contentType.toLowerCase();
  if (status >= 400) {
    return { url: finalUrl, status, text: "", error: `HTTP ${status}` };
  }
  if (!TEXT_CONTENT_TYPES.some((kind) => lowered.includes(kind))) {
    return {
      url: finalUrl,
      status,
      text: "",
      error: `跳过非文本内容: ${contentType || "未知"}`,
    };
  }

  const raw = decodeBody(body, contentType);
  const text = lowered.includes("text/plain") ? raw : htmlToText(raw);
  return { url: finalUrl, status, text: text.slice(0, MAX_TEXT_CHARS), error: "" };
}

function fetchOk(result: FetchResult): boolean {
  return !result.error && Boolean(result.text);
}

// ===========================================================================
// 来源质量控制（对应 sources.py）
// ===========================================================================

const BLOCKED_DOMAINS = new Set([
  "bckjyw.com",
  "facebook.com",
  "instagram.com",
  "linkedin.com",
  "llnpzc.com",
  "pinterest.com",
  "reddit.com",
  "szslyd.com",
  "tavily.com",
  "threads.net",
  "tiktok.com",
  "twitter.com",
  "x.com",
  "xijianet.com",
  "youtube.com",
  "zljt007.com",
]);

const TRUSTED_DOMAINS = new Set([
  "anthropic.com",
  "apnews.com",
  "bbc.com",
  "bloomberg.com",
  "caixin.com",
  "cls.cn",
  "cnbc.com",
  "deepseek.com",
  "deepmind.google",
  "ft.com",
  "huggingface.co",
  "jiqizhixin.com",
  "leiphone.com",
  "openai.com",
  "qbitai.com",
  "reuters.com",
  "techcrunch.com",
  "technologyreview.com",
  "thepaper.cn",
  "theverge.com",
  "venturebeat.com",
  "wsj.com",
  "yicai.com",
  "zaobao.com.sg",
  "36kr.com",
]);

function domainOf(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.startsWith("www.") ? host.slice(4) : host;
  } catch {
    return "";
  }
}

function matchesDomain(domain: string, candidates: Set<string>): boolean {
  for (const item of candidates) {
    if (domain === item || domain.endsWith("." + item)) return true;
  }
  return false;
}

function isBlocked(domain: string): boolean {
  return matchesDomain(domain, BLOCKED_DOMAINS);
}

/** 0 表示权威来源，1 表示普通来源；用于排序。 */
function sourceWeight(domain: string): number {
  return matchesDomain(domain, TRUSTED_DOMAINS) ? 0 : 1;
}

const LISTING_PAGE_RE = /\/(?:keywords?|tags?|topics?|search|category|categories)\/[^/]+\/?$/i;

function isListingPage(url: string): boolean {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return false;
  }
  if (path.replace(/\//g, "") === "") return true;
  return LISTING_PAGE_RE.test(path);
}

// ===========================================================================
// 采集计划解析与文本工具
// ===========================================================================

const TRACKING_KEYS = new Set(["from", "ref", "scm", "source", "spm"]);
const NEAR_DUPLICATE_THRESHOLD = 0.8;

/** 找出字符串中所有平衡的 {...} 片段，尽量复刻 json.JSONDecoder.raw_decode。 */
function extractJsonObjects(text: string): unknown[] {
  const results: unknown[] = [];
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    const end = findBalancedEnd(text, start);
    if (end === -1) continue;
    try {
      results.push(JSON.parse(text.slice(start, end + 1)));
    } catch {
      // 忽略非法片段，继续尝试后面的起点
    }
  }
  return results;
}

function findBalancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parsePlan(reply: string): Plan | null {
  let text = reply.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) text = fence[1].trim();

  let fallback: Plan | null = null;
  for (const candidate of extractJsonObjects(text)) {
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
      continue;
    }
    const plan = candidate as Plan;
    if ("goal" in plan || "targets" in plan || "keywords" in plan) return plan;
    if (fallback === null) fallback = plan;
  }
  return fallback;
}

function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const text = item.trim();
    const key = text.toLowerCase();
    if (text && !seen.has(key)) {
      seen.add(key);
      result.push(text);
    }
  }
  return result;
}

function cleanMaxResults(value: unknown, fallback = 10): number {
  let number: number;
  if (typeof value === "number") {
    number = value;
  } else if (typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value)) {
    number = Number(value);
  } else {
    return fallback;
  }
  if (!Number.isFinite(number)) return fallback;
  return Math.max(1, Math.min(Math.trunc(number), 50));
}

function buildQuery(keyword: string): string {
  if (/[一-鿿]/.test(keyword)) {
    if (["最新", "新闻", "消息", "动态", "进展"].some((word) => keyword.includes(word))) {
      return keyword;
    }
    return `${keyword} 最新消息`;
  }
  if (/\bnews\b/i.test(keyword)) return keyword;
  return `${keyword} news`;
}

function parseTimeRange(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /(\d+)\s*[天日]/.exec(value);
  if (match) {
    const days = Number(match[1]);
    if (days <= 1) return "day";
    if (days <= 7) return "week";
    if (days <= 31) return "month";
    return "year";
  }
  const lowered = value.toLowerCase();
  if (lowered.includes("week") || value.includes("周")) return "week";
  if (lowered.includes("month") || value.includes("月")) return "month";
  if (lowered.includes("year") || value.includes("年")) return "year";
  if (lowered.includes("day") || value.includes("今天")) return "day";
  return null;
}

function normalizeUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  let host = url.hostname.toLowerCase();
  if (host.startsWith("www.")) host = host.slice(4);

  const query = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    const lowered = key.toLowerCase();
    if (lowered.startsWith("utm_") || TRACKING_KEYS.has(lowered)) continue;
    query.append(key, value);
  }

  const path = url.pathname.replace(/\/+$/, "");
  const search = query.size ? `?${query.toString()}` : "";
  return `${url.protocol}//${host}${path}${search}`;
}

function titleKey(title: string): string {
  return title.replace(/\s+/g, " ").trim().toLowerCase();
}

/** 与 difflib.SequenceMatcher.ratio() 近似的相似度（LCS 版本）。 */
function sequenceRatio(a: string, b: string): number {
  if (!a.length && !b.length) return 1;
  if (!a.length || !b.length) return 0;

  let previous = new Uint32Array(b.length + 1);
  let current = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = a[i - 1] === b[j - 1] ? previous[j - 1] + 1 : Math.max(previous[j], current[j - 1]);
    }
    [previous, current] = [current, previous];
    current.fill(0);
  }
  return (2 * previous[b.length]) / (a.length + b.length);
}

function dedupeNearTitles(hits: SearchHit[]): { kept: SearchHit[]; removed: number } {
  const kept: SearchHit[] = [];
  const keptTitles: string[] = [];
  let removed = 0;

  for (const hit of hits) {
    // 保留 Unicode 字母与数字（\W 在 Python 中默认识别 Unicode，JS 需要显式处理）。
    const normalized = hit.title.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
    if (
      normalized.length >= 10 &&
      keptTitles.some((other) => sequenceRatio(normalized, other) >= NEAR_DUPLICATE_THRESHOLD)
    ) {
      removed += 1;
      continue;
    }
    kept.push(hit);
    if (normalized) keptTitles.push(normalized);
  }
  return { kept, removed };
}

// ===========================================================================
// Prompt（与 agent.py 保持一致）
// ===========================================================================

const SYSTEM_PROMPT = `你是一名网络信息采集规划专家。
用户会用模糊的自然语言提出调研需求，你需要把它转化为可以直接执行的 JSON 采集计划。

请先用一段话总结你的采集计划，然后再输出 JSON 格式的计划。
总结要用自然、连贯的中文说清楚：打算查什么、去哪些来源查、关注什么时间范围。
JSON 必须放在总结之后、作为回复的最后一部分，并用 \`\`\`json 代码块包裹。
不要输出除「一段总结」和「JSON 计划」之外的内容。

JSON 格式：
{
  "goal": "本次调研要回答的核心问题",
  "targets": ["要检索的目标网站或信息来源"],
  "keywords": ["检索关键词"],
  "time_range": "时间范围，例如 最近7天",
  "max_results": 10
}`;

const ANSWER_SYSTEM_PROMPT = `你是一名严谨的调研分析助手。
用户会提出一个问题，同时你会拿到一次网络检索的结果（标题、URL、摘要，以及部分网页的正文内容）。
请基于这些检索结果，用自然、连贯的中文直接回答用户的问题。

要求：
- 只输出自然语言答案，不要输出 JSON，也不要复述采集计划；
- 优先使用检索结果中的事实，关键结论后用 [序号] 标注来源；
- 如果检索结果不足以回答问题，请如实说明哪些信息缺失，不要编造。
如果你觉得当前搜索结果不足以回答问题，请务必在回答的最后一行输出：[Need More Search: 你的新搜索词]。如果你觉得信息充足，请忽略此指令。`;

/** 「Need More Search」触发后，最多再补充检索的轮数，避免无限循环。 */
const MAX_FOLLOW_UP_ROUNDS = 2;

// ===========================================================================
// SimpleAgent：理解需求 -> 生成采集计划 -> 执行采集 -> 深度阅读作答
// ===========================================================================

interface SimpleAgentOptions {
  llm?: DeepSeekClient;
  searcher?: TavilySearcher;
  systemPrompt?: string;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
}

class SimpleAgent {
  readonly llm: DeepSeekClient;
  readonly session: Session;
  private readonly searcher?: TavilySearcher;
  private readonly systemPrompt: string;

  constructor(options: SimpleAgentOptions = {}) {
    this.llm =
      options.llm ??
      new DeepSeekClient({
        apiKey: options.apiKey,
        model: options.model,
        baseUrl: options.baseUrl,
        temperature: options.temperature ?? 0.3,
        maxTokens: options.maxTokens ?? 4096,
        jsonMode: options.jsonMode ?? false,
      });
    this.searcher = options.searcher;
    this.systemPrompt = options.systemPrompt ?? SYSTEM_PROMPT;
    this.session = new Session(this.systemPrompt);
  }

  /** System Prompt + 历史记录 + 当前用户消息。 */
  private buildMessages(userMessage: string): ChatMessage[] {
    const history = this.session.messages().filter((message) => message.role !== "system");
    return [
      { role: "system", content: this.systemPrompt },
      ...history,
      { role: "user", content: userMessage },
    ];
  }

  /** 把用户输入转成采集计划并执行，再让模型基于检索结果作答。 */
  async chat(userMessage: string): Promise<string> {
    const messages = this.buildMessages(userMessage);
    this.session.add("user", userMessage);

    let reply: string;
    try {
      reply = await this.llm.complete(messages);
    } catch (exc) {
      this.session.pop();
      throw exc;
    }

    const plan = parsePlan(reply);
    let hits = await this.runPlan(plan);

    if (!hits.length) {
      this.session.add("assistant", reply);
      return reply;
    }

    let answer = "";
    // 下一轮只需要重新抓取「补充搜索」新增的结果，避免重复请求旧网页。
    let pendingHits = hits;

    for (let round = 0; round <= MAX_FOLLOW_UP_ROUNDS; round += 1) {
      // ==== 深度爬取正文：取前 3 条，避免请求过多导致卡顿 ====
      info("\n🕸️  开始深度爬取网页正文...");
      const topHits = pendingHits.slice(0, 3);
      const fetchedContexts: string[] = [];

      const fetched = await Promise.all(
        topHits.map(async (hit) => ({ hit, result: await fetchPage(hit.url, 8000) })),
      );
      for (const { hit, result } of fetched) {
        if (fetchOk(result)) {
          console.log(colored(`\n[Tool Call] -> web_fetch`, BRIGHT_YELLOW, true));
          console.log(`  URL: ${hit.url}`);
          console.log(colored(`[Tool Result] <- web_fetch: 200 OK (${result.text.length} chars)`, BRIGHT_GREEN));
          // 截取前 3000 字，避免超出 token 限制
          fetchedContexts.push(`【${hit.title}】\n来源: ${hit.url}\n正文：${result.text.slice(0, 3000)}`);
          success(`  ✅ [爬取成功] ${domainOf(hit.url)} - ${hit.title.slice(0, 20)}...`);
        } else {
          console.log(colored(`\n[Tool Call] -> web_fetch`, BRIGHT_YELLOW, true));
          console.log(`  URL: ${hit.url}`);
          console.log(colored(`[Tool Result] <- web_fetch: ERROR (${result.error})`, BRIGHT_RED));
          warn(`  ⚠️ [爬取失败] ${domainOf(hit.url)} - 使用搜索摘要替代 (${result.error})`);
        }
      }

      if (!fetchedContexts.length) {
        warn("  ⚠️  正文爬取全部失败，将降级使用搜索引擎摘要作答。");
      }

      try {
        answer = await this.answerWithResults(userMessage, plan, hits, fetchedContexts);
      } catch (exc) {
        this.session.add("assistant", reply);
        error(`⚠️  [回答生成失败] ${describeError(exc)}`);
        return reply;
      }

      if (!answer.trim()) {
        this.session.add("assistant", reply);
        return reply;
      }

      // ==== 多轮工具调用：模型认为信息不足时自动补充搜索 ====
      const needSearchMatch = /\[Need More Search:\s*(.+?)\]/.exec(answer);
      if (!needSearchMatch || round >= MAX_FOLLOW_UP_ROUNDS) break;

      const newQuery = needSearchMatch[1].trim();
      if (!newQuery) break;

      console.log(
        colored(
          `\n🔄 [多轮规划触发] Agent 认为信息不足，自动发起补充搜索：${newQuery}`,
          BRIGHT_YELLOW,
          true,
        ),
      );

      const freshHits = await this.supplementalSearch(newQuery, hits);
      if (!freshHits.length) {
        warn("  ⚠️  补充搜索没有返回新的有效结果，直接使用当前答案。");
        break;
      }

      hits = [...freshHits, ...hits];
      pendingHits = freshHits;
    }

    // 去掉模型可能残留的「需要补充搜索」标记，避免展示给用户。
    const finalAnswer = answer.replace(/\[Need More Search:\s*.+?\]/g, "").trim() || answer;
    this.session.add("assistant", finalAnswer);
    return finalAnswer;
  }

  /** 多轮问答时按模型给出的新搜索词补检索，并过滤无效 / 重复结果。 */
  private async supplementalSearch(query: string, existing: SearchHit[]): Promise<SearchHit[]> {
    let searcher = this.searcher;
    if (!searcher) {
      try {
        searcher = new TavilySearcher();
      } catch (exc) {
        warn(`⚠️  [补充检索跳过] ${describeError(exc)}`);
        return [];
      }
    }

    console.log(colored(`\n[Tool Call] -> web_search`, BRIGHT_YELLOW, true));
    console.log(`  Query: ${query}`);

    let results: SearchHit[];
    try {
      results = await searcher.search(query, 10);
    } catch (exc) {
      console.log(colored(`[Tool Result] <- web_search: ERROR (${describeError(exc)})`, BRIGHT_RED));
      return [];
    }
    console.log(colored(`[Tool Result] <- web_search: ${results.length} results`, BRIGHT_GREEN));

    const knownUrls = new Set(existing.map((hit) => normalizeUrl(hit.url)));
    const knownTitles = new Set(existing.map((hit) => titleKey(hit.title)).filter(Boolean));

    const fresh: SearchHit[] = [];
    for (const hit of results) {
      if (isBlocked(domainOf(hit.url)) || isListingPage(hit.url)) continue;
      const urlKey = normalizeUrl(hit.url);
      const tKey = titleKey(hit.title);
      if (knownUrls.has(urlKey) || (tKey && knownTitles.has(tKey))) continue;
      knownUrls.add(urlKey);
      if (tKey) knownTitles.add(tKey);
      fresh.push(hit);
    }

    // 与 runPlan 保持一致：权威来源小幅加权。
    return fresh.sort((a, b) => {
      const weightA = sourceWeight(domainOf(a.url));
      const weightB = sourceWeight(domainOf(b.url));
      const adjustedA = a.score + (weightA === 0 ? 0.08 : 0);
      const adjustedB = b.score + (weightB === 0 ? 0.08 : 0);
      return adjustedB - adjustedA || weightA - weightB;
    });
  }

  /** 把真实网页正文作为上下文交给模型，生成 Markdown 格式回答。 */
  private async answerWithResults(
    userMessage: string,
    plan: Plan | null,
    hits: SearchHit[],
    fetchedContexts: string[],
  ): Promise<string> {
    const goal = plan?.goal;
    const parts: string[] = [`用户的问题：${userMessage}`];
    if (typeof goal === "string" && goal.trim()) {
      parts.push(`调研目标：${goal.trim()}`);
    }

    if (fetchedContexts.length) {
      parts.push("以下是从部分网页中抓取到的真实正文内容：\n\n" + fetchedContexts.join("\n\n"));
      parts.push("请优先基于上述正文内容回答。");
    } else {
      parts.push("未成功抓取到网页正文，以下提供搜索引擎摘要：");
    }

    parts.push(
      `\n以下是全部 ${hits.length} 条检索结果（请根据序号进行来源标注）：\n` +
        this.formatResults(hits),
    );
    parts.push("\n\n请综合以上信息回答问题，并**使用 Markdown 表格或列表排版**，以便于阅读。");

    return this.llm.complete([
      { role: "system", content: ANSWER_SYSTEM_PROMPT },
      { role: "user", content: parts.join("\n\n") },
    ]);
  }

  /** 把检索结果格式化成带序号、可标注来源的纯文本上下文。 */
  private formatResults(hits: SearchHit[], limit = 30, snippet = 300): string {
    const blocks: string[] = [];
    for (const [index, hit] of hits.slice(0, limit).entries()) {
      let content = hit.content.replace(/\s+/g, " ").trim();
      if (content.length > snippet) content = content.slice(0, snippet) + "…";
      blocks.push(
        `[${index + 1}] ${hit.title || "（无标题）"}\n` +
          `    URL: ${hit.url}\n` +
          `    摘要: ${content || "（无摘要）"}`,
      );
    }
    return blocks.join("\n\n");
  }

  private async runPlan(plan: Plan | null): Promise<SearchHit[]> {
    if (!plan || Object.keys(plan).length === 0) {
      error("⚠️  [规划失败] 模型没有返回合法的 JSON 采集计划。");
      return [];
    }

    const targets = cleanList(plan.targets);
    const keywords = cleanList(plan.keywords);
    const maxResults = cleanMaxResults(plan.max_results);
    const timeRange = parseTimeRange(plan.time_range);

    console.log(colored("═".repeat(56), CYAN));
    console.log(
      colored(`🎯 采集目标：${typeof plan.goal === "string" && plan.goal ? plan.goal : "未指定"}`, BRIGHT_WHITE, true),
    );
    console.log(`🌐 目标网站：${targets.join(", ") || "未指定"}`);
    console.log(`🔑 检索关键词：${keywords.join(", ") || "未指定"}`);
    console.log(`🕒 时间范围：${typeof plan.time_range === "string" ? plan.time_range : "未指定"}`);
    console.log(`📦 单次条数：${maxResults}`);

    if (!targets.length || !keywords.length) {
      warn("⏭️  [跳过] 目标网站或关键词为空，没有可执行的内容。");
      console.log(colored("═".repeat(56), CYAN));
      return [];
    }

    let searcher = this.searcher;
    if (!searcher) {
      try {
        searcher = new TavilySearcher();
      } catch (exc) {
        warn(`⚠️  [未配置] ${describeError(exc)}`);
        info("💡 [提示] 未设置 TAVILY_API_KEY，本次只输出计划，不执行检索。");
        console.log(colored("═".repeat(56), CYAN));
        return [];
      }
    }

    const queries: string[] = [];
    const seenQueries = new Set<string>();
    for (const keyword of keywords) {
      const query = buildQuery(keyword);
      const key = query.toLowerCase();
      if (!seenQueries.has(key)) {
        seenQueries.add(key);
        queries.push(query);
      }
    }

    const unique = new Map<string, SearchHit>();
    const seenTitles = new Set<string>();
    let failures = 0;

    warn("⏳ 规划完成，正在准备检索任务...");
    // === 新增：打印显式的工具调用 trace ===
    console.log(colored(`\n[Tool Call] -> web_search`, BRIGHT_YELLOW, true));
    console.log(`  Queries: [${queries.join(", ")}]`);
    console.log(`  Max Results: ${maxResults}`);
    console.log(
      colored(
        `🔍 正在并发检索 ${queries.length} 条查询（目标网站 ${targets.length} 个）...`,
        BRIGHT_CYAN,
        true,
      ),
    );

    const settled = await Promise.allSettled(
      queries.map((query) => searcher!.search(query, maxResults, timeRange)),
    );

    settled.forEach((outcome, index) => {
      const query = queries[index];
      if (outcome.status === "rejected") {
        failures += 1;
        error(`  ❌ [失败] 「${query}」${describeError(outcome.reason)}`);
        return;
      }

      let added = 0;
      let blocked = 0;
      for (const hit of outcome.value) {
        if (isBlocked(domainOf(hit.url)) || isListingPage(hit.url)) {
          blocked += 1;
          continue;
        }
        const urlKey = normalizeUrl(hit.url);
        const tKey = titleKey(hit.title);
        if (unique.has(urlKey) || (tKey && seenTitles.has(tKey))) continue;
        unique.set(urlKey, hit);
        if (tKey) seenTitles.add(tKey);
        added += 1;
      }
      success(
        `  ✅ [完成] 「${query}」返回 ${outcome.value.length} 条，新增 ${added} 条，过滤 ${blocked} 条`,
      );
    });

    const ordered = [...unique.values()].sort((a, b) => {
      const weightA = sourceWeight(domainOf(a.url));
      const weightB = sourceWeight(domainOf(b.url));
      const adjustedA = a.score + (weightA === 0 ? 0.08 : 0);
      const adjustedB = b.score + (weightB === 0 ? 0.08 : 0);
      return adjustedB - adjustedA || weightA - weightB;
    });
    const { kept, removed } = dedupeNearTitles(ordered);

    console.log();
    success(
      `✅ 去重后共 ${kept.length} 条结果（近似标题合并 ${removed} 条）` +
        "，按相关性排序、权威来源小幅加权" +
        (failures ? `，${failures} 条查询失败` : ""),
    );
    kept.slice(0, 20).forEach((hit, index) => {
      console.log(`  ${index + 1}. [${hit.score.toFixed(2)}] ${hit.title}`);
      console.log(`     ${domainOf(hit.url)} | ${normalizeUrl(hit.url)}`);
    });
    if (kept.length > 20) console.log(`  ... 其余 ${kept.length - 20} 条略`);
    console.log(colored("✅ 采集计划执行完毕。", BRIGHT_GREEN, true));
    console.log(colored("═".repeat(56), CYAN));
    console.log(colored(`[Tool Result] <- web_search: ${kept.length} results`, BRIGHT_GREEN));
    return kept;
  }
}

// ===========================================================================
// 命令行主循环（对应 agent_loop.py）
// ===========================================================================

async function runRepl(agent: SimpleAgent): Promise<void> {
  printWelcome();

  const rl = createInterface({
    input,
    output,
    terminal: Boolean(process.stdin.isTTY),
  });

  rl.on("SIGINT", () => {
    output.write("\n");
    console.log(colored("👋 已退出 MiniAgent，再见！", CYAN));
    process.exit(0);
  });

  // EOF 时 pending 的 question 可能永远不 settle，这里额外监听 close。
  const closed = new Promise<null>((resolve) => rl.once("close", () => resolve(null)));

  try {
    for (;;) {
      let userInput: string;
      try {
        const answer = await Promise.race([
          rl.question(colored("你: ", BRIGHT_CYAN, true)),
          closed,
        ]);
        if (answer === null) break; // EOF
        userInput = answer.trim();
      } catch {
        // Ctrl+C / Ctrl+D 会让 question 以异常结束
        console.log();
        break;
      }

      if (!userInput) continue;
      if (["exit", "quit"].includes(userInput.toLowerCase())) break;

      console.log();
      try {
        const answer = await agent.chat(userInput);
        console.log();
        console.log(colored("助手: ", BRIGHT_GREEN, true));
        printReply(answer);
      } catch (exc) {
        console.log();
        error(`⚠️  [对话失败] ${describeError(exc)}`);
      }
      console.log();
    }
  } finally {
    rl.close();
  }

  console.log(colored("👋 已退出 MiniAgent，再见！", CYAN));
}

async function main(): Promise<void> {
  let agent: SimpleAgent;
  try {
    agent = new SimpleAgent();
  } catch (exc) {
    error(`无法启动 MiniAgent：${describeError(exc)}`);
    process.exitCode = 1;
    return;
  }
  await runRepl(agent);
}

void main().catch((exc) => {
  error(`程序异常退出：${describeError(exc)}`);
  process.exitCode = 1;
});
