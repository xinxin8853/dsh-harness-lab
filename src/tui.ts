// 最底层兜底：任何网络 / TLS 异步异常都不允许让进程直接退出。
process.on("uncaughtException", (err) => {
  console.error("未捕获异常:", err);
});
process.on("unhandledRejection", (err) => {
  console.error("未处理拒绝:", err);
});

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
 *   DEEPSEEK_API_KEY     DeepSeek API Key（TUI 模式必填；Runner 模式由 --key 传入）
 *   TAVILY_API_KEY       Tavily API Key（缺失时自动降级到 Bing HTML 搜索）
 *   DEEPSEEK_BASE_URL    默认 https://api.deepseek.com
 *   HARNESS_BENCH_MODEL  Runner 指定的模型名，优先级高于 DEEPSEEK_MODEL
 *   DEEPSEEK_MODEL       默认 deepseek-chat
 */

import { BROWSER_HEADERS, BROWSER_USER_AGENT, netDebugLog, netFetch } from "./net-env";

import { execFileSync } from "node:child_process";
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";

// 供子进程 / 支持该变量的 Node 版本使用；当前进程的代理由 undici ProxyAgent 接管。
process.env.NODE_USE_ENV_PROXY = "1";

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

export function describeError(exc: unknown): string {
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
 * 代理 / 网关的 429 / 502 / 503 / 504 也重试，缓解临时代理的偶发错误。
 *
 * 代理说明：net-env.ts 已用 undici ProxyAgent 接管全局 fetch（含 TLS 关闭），
 * 这里保持使用全局 fetch 即可。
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
      // netFetch 会补齐浏览器请求头并附带忽略证书的 dispatcher。
      const response = await netFetch(url, makeInit());
      if ([429, 502, 503, 504].includes(response.status) && attempt < attempts) {
        try {
          await response.body?.cancel();
        } catch {
          // ignore
        }
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
        continue;
      }
      return response;
    } catch (exc) {
      lastError = exc;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
  }
  throw new Error(`${label}网络请求失败：${describeError(lastError)}`);
}

/**
 * 只允许 HTTPS 且指定域名的重定向；搜索引擎限流时会 302 到验证码 /
 * 非 HTTPS 页面，若自动跟随会触发平台反作弊拦截，这里直接拒绝。
 */
async function fetchHtmlWithSafeRedirects(
  label: string,
  startUrl: string,
  allowedHost: (hostname: string) => boolean,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<string> {
  let current = startUrl;
  for (let hop = 0; hop <= 3; hop += 1) {
    const response = await fetchWithRetry(
      label,
      current,
      () => ({
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      }),
      1,
    );
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error(`${label}重定向缺少 Location`);
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new Error(`${label}重定向地址非法`);
      }
      if (next.protocol !== "https:" || !allowedHost(next.hostname)) {
        throw new Error(`${label}重定向到非预期地址: ${next.protocol}//${next.host}`);
      }
      current = next.toString();
      continue;
    }
    if (!response.ok) {
      throw new Error(`${label}HTTP ${response.status}`);
    }
    return response.text();
  }
  throw new Error(`${label}重定向次数过多`);
}

// ===========================================================================
// 类型定义
// ===========================================================================

type Role = "system" | "user" | "assistant" | "tool";

type TextPart = { type: "text"; text: string };
type ImagePart = { type: "image_url"; image_url: { url: string } };
type ContentPart = TextPart | ImagePart;

interface ToolCall {
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: unknown;
  };
}

interface ChatMessage {
  role: Role;
  content: string | ContentPart[];
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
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
  /** 页面里发现的 PDF / 官方公告链接，用于下一层深挖。 */
  links?: string[];
}

/**
 * Runner 轨迹事件。CLI 入口把它逐条写成 trace.jsonl。
 * 只允许标量字段，避免 JSONL 中出现内嵌数组 / 对象导致校验失败。
 */
export interface AgentEvent {
  role: "assistant" | "tool";
  content?: string;
  name?: string;
  arguments?: Record<string, string | number | boolean | null>;
  result?: string;
}

export type AgentEventSink = (event: AgentEvent) => void;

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
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: ToolCall[];
    };
  }>;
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
    // Runner 的模型由平台指定：允许用 HARNESS_BENCH_MODEL 覆盖，
    // 未指定时回退到 DEEPSEEK_MODEL / deepseek-chat。
    this.model = options.model ?? process.env.HARNESS_BENCH_MODEL ?? DEFAULT_MODEL;
    this.temperature = options.temperature ?? 0.7;
    this.maxTokens = options.maxTokens ?? 2048;
    this.jsonMode = options.jsonMode ?? false;
  }

  /** 兼容 --baseurl 已经包含 /chat/completions 的情况。 */
  private endpoint(): string {
    return /\/chat\/completions\/?$/i.test(this.baseUrl)
      ? this.baseUrl
      : `${this.baseUrl}/chat/completions`;
  }

  /** 发送完整消息列表，返回模型的纯文本回复；异常交给调用方处理。 */
  async complete(
    messages: ChatMessage[],
    options: { temperature?: number; maxTokens?: number; timeoutMs?: number } = {},
  ): Promise<string> {
    const response = await this.completeMessage(messages, options);
    return response.content;
  }

  /**
   * 标准 OpenAI Chat Completions（非流式、支持 Function Calling）。
   * 返回 assistant message 的 content 与 tool_calls。
   */
  async completeMessage(
    messages: ChatMessage[],
    options: {
      temperature?: number;
      maxTokens?: number;
      timeoutMs?: number;
      tools?: unknown[];
      toolChoice?: unknown;
    } = {},
  ): Promise<{ content: string; tool_calls: ToolCall[] }> {
    const payload: Record<string, unknown> = {
      model: this.model,
      messages,
      temperature: options.temperature ?? this.temperature,
      max_tokens: options.maxTokens ?? this.maxTokens,
      stream: false,
    };
    if (options.tools?.length) payload.tools = options.tools;
    if (options.toolChoice !== undefined) payload.tool_choice = options.toolChoice;
    if (this.jsonMode) payload.response_format = { type: "json_object" };

    const response = await fetchWithRetry("模型服务 ", this.endpoint(), () => ({
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
    }));

    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new Error(`模型服务 HTTP ${response.status}${detail ? `：${detail}` : ""}`);
    }

    const data = (await response.json()) as ChatCompletionResponse;
    const message = data.choices?.[0]?.message;
    return {
      content: (message?.content ?? "").trim(),
      tool_calls: Array.isArray(message?.tool_calls) ? message.tool_calls : [],
    };
  }
}

// ===========================================================================
// 网络搜索：优先 Tavily；没有 Key 时自动降级到 Bing HTML
// ===========================================================================

interface Searcher {
  search(query: string, maxResults?: number, timeRange?: string | null): Promise<SearchHit[]>;
}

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

class TavilySearcher implements Searcher {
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
        Accept: "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8_000),
    }), 1);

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

/**
 * Bing HTML 搜索。Runner 只提供模型地址与临时凭据，通常没有 TAVILY_API_KEY，
 * 因此这里实现一个不需要额外 Key 的兜底搜索，保证 Agent 仍能联网检索。
 */
class BingSearcher implements Searcher {
  async search(query: string, maxResults = 10, timeRange: string | null = null): Promise<SearchHit[]> {
    const count = Math.min(Math.max(Math.trunc(maxResults) || 10, 1), 30);
    const params = new URLSearchParams({
      q: query,
      count: String(count),
      setlang: "zh-hans",
      form: "QBLH",
    });
    const timeFilter: Record<string, string> = { day: "ez1", week: "ez2", month: "ez3", year: "ez5" };
    const filter = timeRange ? timeFilter[timeRange] : undefined;
    if (filter) params.set("filters", `ex1:"${filter}"`);

    const html = await fetchHtmlWithSafeRedirects(
      "Bing ",
      `https://www.bing.com/search?${params.toString()}`,
      (host) => host === "bing.com" || host === "www.bing.com" || host === "cn.bing.com",
      {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
      6_000,
    );
    return parseBingResults(html, count);
  }
}

function parseBingResults(html: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  // b_algo 是 Bing 的自然结果条目；先按条目切开，再在条目内取标题 / 链接 / 摘要。
  const blocks = html.split(/<li\s+class="b_algo"/i).slice(1);
  for (const block of blocks) {
    const scope = block.slice(0, 8000);
    const titleMatch = /<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(scope);
    if (!titleMatch) continue;

    const url = unwrapBingRedirect(decodeHtmlEntities(titleMatch[1]));
    if (!/^https?:\/\//i.test(url)) continue;

    const key = normalizeUrl(url);
    if (seen.has(key)) continue;
    seen.add(key);

    const snippetMatch = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(scope);
    const title = htmlToText(titleMatch[2]) || url;
    const content = snippetMatch ? htmlToText(snippetMatch[1]) : "";
    hits.push({ title, url, content, score: Math.max(0.1, 1 - hits.length * 0.05) });

    if (hits.length >= limit) break;
  }
  return hits;
}

/** 解码 HTML 实体，供搜索结果链接与标题使用。 */
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => safeCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => safeCodePoint(parseInt(code, 16)));
}

/** Bing 偶尔把结果包在 /ck/a?u=a1<base64> 里，这里还原真实地址。 */
function unwrapBingRedirect(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw, "https://www.bing.com");
  } catch {
    return raw;
  }
  if (/(^|\.)bing\.com$/i.test(url.hostname) && url.pathname.startsWith("/ck/a")) {
    const token = url.searchParams.get("u");
    if (token && token.startsWith("a1")) {
      try {
        const decoded = Buffer.from(token.slice(2), "base64url").toString("utf8");
        if (/^https?:\/\//i.test(decoded)) return decoded;
      } catch {
        // 解码失败时保留原链接
      }
    }
  }
  return url.toString();
}

/**
 * 360 搜索（so.com）HTML 兜底。Bing 对中文人名 / 小众话题的召回很差，
 * 对中文人名 / 小众话题的召回通常好于 Bing。
 */
class SoSearcher implements Searcher {
  async search(query: string, maxResults = 10, timeRange: string | null = null): Promise<SearchHit[]> {
    const count = Math.min(Math.max(Math.trunc(maxResults) || 10, 1), 20);
    const params = new URLSearchParams({ q: query, ie: "utf-8" });

    // 360 对高频请求会 302 到 qcaptcha；多任务并发跑分时串行 + 限速，
    // 桌面版优先（移动版更容易触发验证码），移动版作为兜底。
    if (soCooldownActive()) throw new Error("360 冷却中，切换 Bing");

    const headers = {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    };
    const attempts = [
      {
        url: `https://www.so.com/s?${params.toString()}`,
        allowed: (host: string) => host === "www.so.com" || host === "so.com",
      },
      {
        url: `https://m.so.com/s?${params.toString()}`,
        allowed: (host: string) => host === "m.so.com" || host === "www.so.com" || host === "so.com",
      },
    ];

    let lastError: unknown;
    for (const attempt of attempts) {
      try {
        const html = await withSoSlot(() =>
          fetchHtmlWithSafeRedirects("360 ", attempt.url, attempt.allowed, headers, 6_000),
        );
        if (/访问异常|安全验证|验证码/.test(html.slice(0, 8000))) {
          setSoCooldown();
          lastError = new Error("360 触发访问限制，切换 Bing");
          break;
        }
        const hits = parseSoResults(html, count);
        if (hits.length) return hits;
        lastError = new Error("360 返回空结果");
      } catch (exc) {
        lastError = exc;
        if (/captcha|非预期地址/i.test(describeError(exc))) {
          setSoCooldown();
          break;
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error("360 搜索失败");
  }
}

const SO_LOCK_PATH = "/tmp/.dsh-so.lock";
const SO_COOLDOWN_PATH = "/tmp/.dsh-so.cooldown";
const SO_LAST_PATH = "/tmp/.dsh-so.last";
const SO_MIN_INTERVAL_MS = 1_200;

function soCooldownActive(): boolean {
  try {
    const until = Number(readFileSync(SO_COOLDOWN_PATH, "utf8").trim());
    const now = Date.now();
    // 防止并发写入产生异常大的数字导致永久冷却。
    return Number.isFinite(until) && until > now && until < now + 10 * 60_000;
  } catch {
    return false;
  }
}

function setSoCooldown(ms = 60_000): void {
  try {
    writeFileSync(SO_COOLDOWN_PATH, String(Date.now() + ms));
  } catch {
    // ignore
  }
}

/** 跨进程串行化 360 请求，避免 7 道题并发时把引擎打到限流。 */
async function withSoSlot<T>(fn: () => Promise<T>): Promise<T> {
  const start = Date.now();
  for (;;) {
    try {
      const fd = openSync(SO_LOCK_PATH, "wx");
      closeSync(fd);
      try {
        // 全局最小间隔：避免并发 / 连续请求触发 360 验证码。
        try {
          const last = Number(readFileSync(SO_LAST_PATH, "utf8")) || 0;
          const wait = last + SO_MIN_INTERVAL_MS - Date.now();
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
          writeFileSync(SO_LAST_PATH, String(Date.now()));
        } catch {
          // ignore
        }
        return await fn();
      } finally {
        try {
          unlinkSync(SO_LOCK_PATH);
        } catch {
          // ignore
        }
      }
    } catch (exc) {
      const code = (exc as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw exc;
      // 进程异常退出可能留下锁文件；超过 30 秒视为失效。
      if (Date.now() - start > 30_000) {
        try {
          unlinkSync(SO_LOCK_PATH);
        } catch {
          // ignore
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250 + Math.random() * 350));
    }
  }
}

function parseSoResults(html: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();

  // 优先解析移动版（m.so.com）的 g-card 结果；找不到时再退回桌面版结构。
  const mobileBlocks = html.split(/<div[^>]+class="[^"]*\bres-list\b[^"]*"/i).slice(1);
  const blocks =
    mobileBlocks.length > 0 ? mobileBlocks : html.split(/<li class="res-list/i).slice(1);

  for (const block of blocks) {
    const scope = block.slice(0, 10_000);
    const titleMatch =
      /<h3[^>]*class="res-title[^"]*"[^>]*>([\s\S]*?)<\/h3>/i.exec(scope) ??
      /<h3[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(scope);
    if (!titleMatch) continue;

    // data-pcurl / data-mdurl 是真实目标地址；没有时退回 360 跳转链接。
    const realMatch = /data-pcurl="([^"]+)"/i.exec(scope) ?? /data-mdurl="([^"]+)"/i.exec(scope);
    const firstHref = /<h3[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"/i.exec(scope);
    const rawUrl = realMatch ? realMatch[1] : firstHref ? firstHref[1] : "";
    const url = decodeHtmlEntities(rawUrl);
    if (!/^https?:\/\//i.test(url)) continue;

    const key = normalizeUrl(url);
    if (seen.has(key)) continue;
    seen.add(key);

    const titleHtml = titleMatch.length > 2 ? titleMatch[2] : titleMatch[1];
    const snippetMatch =
      /<p[^>]*class="[^"]*summary[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(scope) ??
      /<p[^>]*class="res-desc"[^>]*>([\s\S]*?)<\/p>/i.exec(scope) ??
      /<p[^>]*>([\s\S]*?)<\/p>/i.exec(scope);
    hits.push({
      title: htmlToText(titleHtml) || url,
      url,
      content: snippetMatch ? htmlToText(snippetMatch[1]) : "",
      score: Math.max(0.1, 1 - hits.length * 0.05),
    });

    if (hits.length >= limit) break;
  }
  return hits;
}

/**
 * 中文查询优先走 360，英文查询优先走 Bing；首选引擎没有结果时自动切换。
 */
class HybridSearcher implements Searcher {
  private readonly bing = new BingSearcher();
  private readonly so = new SoSearcher();

  async search(query: string, maxResults = 10, timeRange: string | null = null): Promise<SearchHit[]> {
    // 在本机的网络环境下，360 对中英文长尾查询的召回都明显好于 Bing；
    // 360 被限流时自动切到 Bing，保证仍有结果。
    const engines = [this.so, this.bing];
    let lastError: unknown;

    for (const engine of engines) {
      try {
        const hits = await engine.search(query, maxResults, timeRange);
        if (hits.length) return hits;
      } catch (exc) {
        lastError = exc;
      }
    }
    if (lastError) throw lastError;
    return [];
  }
}

/** Tavily 优先；没有 TAVILY_API_KEY 时使用 360 / Bing 双引擎兜底。 */
function createDefaultSearcher(): Searcher {
  return process.env.TAVILY_API_KEY ? new TavilySearcher() : new HybridSearcher();
}

// ===========================================================================
// 网页抓取（对应 fetcher.py）：限制协议、校验公网地址、限制重定向与体积
// ===========================================================================

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_CHARS = 20_000;
const MAX_REDIRECTS = 6;
const TEXT_CONTENT_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "text/csv",
  "text/tab-separated-values",
  "application/json",
  "application/xml",
  "text/xml",
  "text/markdown",
];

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
    .replace(/&[a-z][a-z0-9]+;/gi, " ")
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

/**
 * Runner 的反作弊代理会拦截明文 HTTP，也会在上游 HTTPS 证书异常时终止任务
 * （例如把 HTTP 强升 HTTPS 后遇到坏证书）。因此只允许标准 HTTPS 目标，
 * HTTP 链接和 HTTP 重定向直接跳过，不向代理发任何请求。
 */
function ensureHttpsUrl(url: URL): URL {
  if (url.protocol !== "https:") {
    throw new Error(`跳过非 HTTPS 地址: ${url.toString()}`);
  }
  return url;
}

/** 手动跟随重定向，每一跳都重新做公网校验。 */
async function download(startUrl: string, timeoutMs: number): Promise<DownloadResult> {
  let current = ensureHttpsUrl(await assertPublic(startUrl));
  const deadline = Date.now() + timeoutMs;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const remaining = Math.max(1, deadline - Date.now());
    const isPdfUrl = /\.pdf(?:[?#]|$)/i.test(current.toString());
    const headers = isPdfUrl
      ? {
          ...BROWSER_HEADERS,
          Accept: "application/pdf,application/octet-stream;q=0.9,*/*;q=0.8",
          "Accept-Encoding": "identity",
        }
      : { ...BROWSER_HEADERS };
    const response = await netFetch(current, {
      redirect: "manual",
      headers,
      signal: AbortSignal.timeout(remaining),
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("重定向缺少 Location");
      const next = ensureHttpsUrl(new URL(location, current));
      current = await assertPublic(next.toString());
      continue;
    }

    const contentType = response.headers.get("content-type") ?? "";
    const body = await readLimited(response, MAX_BYTES);
    return { url: response.url || current.toString(), status: response.status, contentType, body };
  }

  throw new Error(`重定向超过 ${MAX_REDIRECTS} 次`);
}

function processDownload(downloaded: DownloadResult): FetchResult {
  const { url: finalUrl, status, contentType, body } = downloaded;
  const lowered = contentType.toLowerCase();
  if (status >= 400) {
    return { url: finalUrl, status, text: "", error: `HTTP ${status}` };
  }
  // 公告、财报等关键数据经常只在 PDF 里，直接调用 pdftotext 提取正文。
  if (lowered.includes("application/pdf") || /\.pdf(?:[?#]|$)/i.test(finalUrl)) {
    const text = pdfToText(body);
    if (text) {
      netDebugLog(`PDF_OK url=${finalUrl} bytes=${body.byteLength} chars=${text.length}`);
      return { url: finalUrl, status, text: text.slice(0, MAX_TEXT_CHARS), error: "" };
    }
    const head = Buffer.from(body.slice(0, 24)).toString("hex");
    netDebugLog(`PDF_FAIL url=${finalUrl} bytes=${body.byteLength} ctype=${contentType} head=${head}`);
    // 代理拦截页有时是状态 200 的 HTML：按普通 HTML 处理，至少保留正文和其中的 PDF 链接。
    if (lowered.includes("html")) {
      const raw = decodeBody(body, contentType);
      const htmlText = htmlToText(raw);
      const links = extractPdfLinks(raw, finalUrl);
      return { url: finalUrl, status, text: htmlText.slice(0, MAX_TEXT_CHARS), error: "", links };
    }
    return { url: finalUrl, status, text: "", error: "PDF 文本提取失败" };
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
  // 只有 HTML / XML 需要去标签；CSV、JSON、纯文本保持原样，避免内容被破坏。
  const isMarkup = lowered.includes("html") || lowered.includes("xml");
  const text = isMarkup ? htmlToText(raw) : raw;
  const links = lowered.includes("html") ? extractPdfLinks(raw, finalUrl) : [];
  return { url: finalUrl, status, text: text.slice(0, MAX_TEXT_CHARS), error: "", links };
}

async function fetchPageInner(url: string, timeoutMs = 4_000): Promise<FetchResult> {
  let lastError = "";
  // 网络断连 / 网关 502 时重试一次；重试仍失败也不抛异常，
  // 而是把「网络连接失败」作为结果交给上层写入模型上下文。
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const downloaded = await download(url, timeoutMs);
      if (downloaded.status >= 500 && attempt < 2) {
        lastError = `HTTP ${downloaded.status}`;
        await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
        continue;
      }
      return processDownload(downloaded);
    } catch (exc) {
      lastError = describeError(exc);
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
      }
    }
  }
  warn(`  ⚠️ [web_fetch] ${url} 抓取异常（已重试，跳过该网页）: ${lastError}`);
  netDebugLog(`FETCH_ERROR url=${url} ${lastError}`);
  return { url, status: 0, text: "", error: "跳过抓取" };
}

/**
 * web_fetch 的最外层兜底：整个函数体都包在 try...catch 里。
 * 任何 HTTPS / 证书 / TLS / socket / ECONNRESET / 超时异常都直接吞掉，
 * 返回空文本，绝不让异常冒泡导致 Agent 进程以 exit status 1 崩溃。
 */
async function fetchPage(url: string, timeoutMs = 4_000): Promise<FetchResult> {
  try {
    return await fetchPageInner(url, timeoutMs);
  } catch (exc) {
    const message = describeError(exc);
    warn(`  ⚠️ [web_fetch] ${url} 抓取异常（已忽略，跳过该网页）: ${message}`);
    netDebugLog(`FETCH_THROW url=${url} ${message}`);
    return { url, status: 0, text: "", error: "跳过抓取" };
  }
}

/** 从 HTML 中挑出 PDF 链接；财报 / 公告的关键数字通常只在 PDF 正文里。 */
function extractPdfLinks(html: string, baseUrl: string): string[] {
  const links: string[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/<a[^>]+href=["']([^"']+)["']/gi)) {
    let url: URL;
    try {
      url = new URL(decodeHtmlEntities(match[1]), baseUrl);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    const full = url.toString();
    if (!/\.pdf(?:[?#]|$)/i.test(full)) continue;
    const key = normalizeUrl(full);
    if (seen.has(key)) continue;
    seen.add(key);
    links.push(full);
    if (links.length >= 5) break;
  }
  return links;
}

/** 用系统 pdftotext 从 stdin 读取 PDF，输出纯文本；不可用时返回空串。 */
function pdfToText(body: Uint8Array): string {
  try {
    const output = execFileSync("pdftotext", ["-layout", "-", "-"], {
      input: Buffer.from(body),
      maxBuffer: 20 * 1024 * 1024,
      timeout: 20_000,
      encoding: "utf8",
    });
    return output
      .replace(/\u0000/g, "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  } catch {
    return "";
  }
}

function fetchOk(result: FetchResult): boolean {
  return !result.error && Boolean(result.text);
}

function imagePart(dataUrl: string): ImagePart {
  return { type: "image_url", image_url: { url: dataUrl } };
}

const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g;

/** 读取提示词中的附件图片，转成 data URL 供多模态模型使用；失败时静默忽略。 */
async function loadImageAttachments(prompt: string, limit = 3): Promise<string[]> {
  const urls: string[] = [];
  for (const match of prompt.matchAll(MARKDOWN_IMAGE_RE)) {
    if (!urls.includes(match[1])) urls.push(match[1]);
    if (urls.length >= limit) break;
  }

  const images: string[] = [];
  for (const url of urls) {
    try {
      const downloaded = await download(url, 6_000);
      const type = downloaded.contentType.split(";")[0].trim().toLowerCase();
      if (!type.startsWith("image/")) continue;
      if (downloaded.body.byteLength > 5 * 1024 * 1024) continue;
      images.push(`data:${type};base64,${Buffer.from(downloaded.body).toString("base64")}`);
    } catch {
      // 图片读取失败时退回纯文本推理。
    }
  }
  return images;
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

/**
 * 这些站点要么稳定返回 403 / 需要登录，要么只是字典释义页。
 * 保留它们在检索结果里的摘要（摘要仍会交给模型），但不浪费正文抓取名额。
 */
const FETCH_SKIP_DOMAINS = new Set([
  "baike.baidu.com",
  "zhidao.baidu.com",
  "wenku.baidu.com",
  "hanyuguoxue.com",
  "zdic.net",
  "zidian.com.cn",
  "chazidian.com",
  "kangxizidian.com.cn",
  "iciba.com",
  "dictionary.cambridge.org",
  "cambridge.org",
  "work.weixin.qq.com",
  "cnki.net",
  "zhihu.com",
  "weibo.com",
  "douyin.com",
  "bilibili.com",
  "xiaohongshu.com",
  "chatgpt.com",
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

/** 只影响正文抓取优先级，不影响搜索摘要。 */
function shouldSkipFetch(url: string): boolean {
  return matchesDomain(domainOf(url), FETCH_SKIP_DOMAINS);
}

/** 0 表示权威来源，1 表示普通来源；用于排序。 */
function sourceWeight(domain: string): number {
  return matchesDomain(domain, TRUSTED_DOMAINS) ? 0 : 1;
}

const LISTING_PAGE_RE = /\/(?:keywords?|tags?|topics?|search|category|categories)\/[^/]+\/?$/i;

function isListingPage(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  // 360 的 AI 摘要页路径里带 /search/，但它是可读的答案卡片，不能当列表页过滤。
  if (/(^|\.)ai\.so\.com$/i.test(parsed.hostname)) return false;
  const path = parsed.pathname;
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
  // 规划阶段已经要求给出具体关键词；这里不再自动追加「最新消息」，
  // 避免把统计 / 名单类查询带偏到新闻聚合页。
  return keyword.trim();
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

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;
const NON_PAGE_EXTENSION =
  /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|zip|rar|7z|gz|tgz|bz2|tar|mp4|mp3|wav|avi|mov|pdf)(?:[?#].*)?$/i;

/**
 * 提示词里可能直接给出参考链接（含附件链接）。把这些链接排到检索结果前面，
 * 让深度抓取优先阅读用户明确指定的页面。图片 / 压缩包等无法转成文本的链接跳过。
 */
function directUrlHits(message: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  // 图片附件交给多模态输入，不再占用正文抓取名额。
  const imageUrls = new Set<string>();
  for (const match of message.matchAll(MARKDOWN_IMAGE_RE)) imageUrls.add(match[1]);
  for (const match of message.matchAll(URL_PATTERN)) {
    const raw = match[0].replace(/[)\]}>.,;:!?，。；：！？、）】》]+$/u, "");
    if (!raw || NON_PAGE_EXTENSION.test(raw) || imageUrls.has(raw)) continue;
    const key = normalizeUrl(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    hits.push({ title: domainOf(raw) || raw, url: raw, content: "", score: 1.2 });
    if (hits.length >= 5) break;
  }
  return hits;
}

/** 按规范化 URL 合并多组结果，保持传入顺序。 */
function mergeHits(...groups: SearchHit[][]): SearchHit[] {
  const merged: SearchHit[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const hit of group) {
      const key = normalizeUrl(hit.url);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(hit);
    }
  }
  return merged;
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

const TODAY = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());

/**
 * Runner 模式下的文件产出协议。模型把要交付的文件追加在回答末尾，
 * CLI 负责落盘、生成 outputs 并写入 trace；TUI 模式不会附加这段指令。
 */
const FILE_OUTPUT_INSTRUCTION = `文件产出要求：
如果题目需要生成文件，请务必在回复中以标准代码块（如 csv 或 json）的形式输出文件内容，并在代码块前用一行文字标明文件名（如 [Save File: result.csv]），便于系统精确提取。

示例：
[Save File: result.csv]
\`\`\`csv
城市,人口
北京,2189
\`\`\`

规则：
- 每个文件使用一行 [Save File: 文件名]，紧接着放对应的代码块；一次可以输出多个文件。
- 文件名必须与题目要求完全一致（包括大小写和目录）。
- CSV 必须是逗号分隔的规范 CSV；JSON 必须能被 JSON.parse 解析；不要用 Markdown 表格冒充 CSV。
- 不需要生成文件时，不要输出 [Save File: ...]。
- 代码块之外可以写自然语言说明，但不要把文件内容再重复一遍。`;

/** 标准 Function Calling 模式的系统提示词；首次请求只包含它和用户原始 prompt。 */
const TOOL_SYSTEM_PROMPT = `你是一名严谨的网络调研助手。今天是 ${TODAY}。
你可以调用以下工具：
- web_search(query, max_results)：搜索互联网，返回标题、URL 和摘要。
- web_fetch(url)：抓取指定网页的正文（支持 HTML 和 PDF）。

工作方式：
1. 回答需要外部事实、最新信息或原文核对的问题前，先调用 web_search。
2. 如果摘要不足以确认细节，调用 web_fetch 打开权威来源原文；可以多轮搜索和抓取。
3. 工具调用要克制：通常 1-3 次搜索加 1-3 次抓取即可；多次检索仍无结果时，必须基于已有信息给出最终答案，不要无限重试。
4. 收集到足够信息后，不再调用工具，直接用中文给出最终答案。

要求：
- 完整覆盖题目的每个小问，给出明确的数字、日期、名单、排名和结论。
- 关键结论后标注来源 URL。
- 无法确认的信息如实说明，不要编造。
- 如果题目要求生成文件，在最终回答中用 [Save File: 文件名] 标明文件名，并紧接着输出完整内容的代码块。`;

/** OpenAI 标准 tools 定义。 */
const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "web_search",
      description: "搜索互联网，返回标题、URL 和摘要列表",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "搜索关键词" },
          max_results: {
            type: "integer",
            description: "返回结果数量（1-20，默认 10）",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description: "抓取指定 URL 的网页正文（支持 HTML 和 PDF）",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "要抓取的完整 URL" },
        },
        required: ["url"],
      },
    },
  },
];

/** 某些模型会把工具调用以 DSML 文本形式放进 content；兼容解析为标准 tool_calls。 */
function parseDsmlToolCalls(content: string): ToolCall[] {
  if (!/<[｜|]{2}DSML[｜|]{2}\s*invoke/i.test(content)) return [];
  const calls: ToolCall[] = [];
  const invokeRe =
    /<[｜|]{2}DSML[｜|]{2}\s*invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/[｜|]{2}DSML[｜|]{2}\s*invoke>/gi;
  let match: RegExpExecArray | null;
  while ((match = invokeRe.exec(content)) !== null) {
    const name = match[1];
    const body = match[2];
    const params: Record<string, string> = {};
    const paramRe =
      /<[｜|]{2}DSML[｜|]{2}\s*parameter\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/[｜|]{2}DSML[｜|]{2}\s*parameter>/gi;
    let param: RegExpExecArray | null;
    while ((param = paramRe.exec(body)) !== null) {
      params[param[1]] = param[2].trim();
    }
    calls.push({
      id: `dsml_${calls.length}`,
      type: "function",
      function: { name, arguments: JSON.stringify(params) },
    });
  }
  return calls;
}

// ===========================================================================
// SimpleAgent：理解需求 -> 生成采集计划 -> 执行采集 -> 深度阅读作答
// ===========================================================================

interface SimpleAgentOptions {
  llm?: DeepSeekClient;
  searcher?: Searcher;
  systemPrompt?: string;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  /** Runner 模式的事件回调，用于生成 trace.jsonl。 */
  onEvent?: AgentEventSink;
  /** Runner 模式：允许模型通过 <hb_files> 协议产出文件。 */
  fileOutputs?: boolean;
}

export class SimpleAgent {
  readonly llm: DeepSeekClient;
  readonly session: Session;
  private searcher?: Searcher;
  private readonly systemPrompt: string;
  private readonly onEvent?: AgentEventSink;
  private readonly fileOutputs: boolean;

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
    this.systemPrompt = options.systemPrompt ?? TOOL_SYSTEM_PROMPT;
    this.fileOutputs = options.fileOutputs ?? false;
    this.onEvent = options.onEvent;
    this.session = new Session(this.systemPrompt);
  }

  /** 轨迹写入失败不应影响答题，所以这里吞掉回调异常。 */
  private emit(event: AgentEvent): void {
    if (!this.onEvent) return;
    try {
      this.onEvent(event);
    } catch {
      // ignore
    }
  }

  private resolveSearcher(): Searcher {
    if (!this.searcher) this.searcher = createDefaultSearcher();
    return this.searcher;
  }

  /** System Prompt + 历史记录 + 当前用户消息；有附件图片时使用多模态消息体。 */
  private buildMessages(userMessage: string, images: string[] = []): ChatMessage[] {
    const history = this.session.messages().filter((message) => message.role !== "system");
    const content: string | ContentPart[] = images.length
      ? [{ type: "text", text: userMessage }, ...images.map((url) => imagePart(url))]
      : userMessage;
    return [
      { role: "system", content: this.systemPrompt },
      ...history,
      { role: "user", content },
    ];
  }

  /** 执行模型通过 Function Calling 发起的工具调用，返回给模型的文本结果。 */
  private async executeToolCall(call: ToolCall, index: number): Promise<string> {
    const name = call.function?.name ?? "";
    const rawArgs = call.function?.arguments;
    let args: Record<string, unknown> = {};
    try {
      if (typeof rawArgs === "string") {
        args = rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
      } else if (rawArgs && typeof rawArgs === "object") {
        args = rawArgs as Record<string, unknown>;
      }
    } catch {
      return `工具参数解析失败: ${String(rawArgs).slice(0, 200)}`;
    }

    if (name === "web_search") {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const maxResultsNum = Number(args.max_results ?? 10);
      const maxResults = Number.isFinite(maxResultsNum)
        ? Math.min(Math.max(Math.trunc(maxResultsNum), 1), 20)
        : 10;
      if (!query) return "web_search 缺少 query 参数";
      this.emit({
        role: "tool",
        name: "web_search",
        arguments: { query, max_results: maxResults },
        result: "running",
      });
      try {
        const hits = await this.resolveSearcher().search(query, maxResults);
        const text = hits.length
          ? hits
              .map(
                (hit, i) =>
                  `[${i + 1}] ${hit.title || "（无标题）"}\nURL: ${hit.url}\n摘要: ${hit.content
                    .replace(/\s+/g, " ")
                    .slice(0, 400)}`,
              )
              .join("\n\n")
              .slice(0, 6_000)
          : "没有搜索到结果。";
        this.emit({
          role: "tool",
          name: "web_search",
          arguments: { query, max_results: maxResults },
          result: `${hits.length} results`,
        });
        return text;
      } catch (exc) {
        const message = describeError(exc);
        this.emit({
          role: "tool",
          name: "web_search",
          arguments: { query, max_results: maxResults },
          result: `error: ${message}`,
        });
        return `web_search 失败: ${message}`;
      }
    }

    if (name === "web_fetch") {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      if (!url) return "web_fetch 缺少 url 参数";
      this.emit({ role: "tool", name: "web_fetch", arguments: { url }, result: "running" });
      const result = await fetchPage(url, 15_000);
      if (!fetchOk(result)) {
        const message = result.error || "无正文";
        this.emit({
          role: "tool",
          name: "web_fetch",
          arguments: { url },
          result: `error: ${message}`,
        });
        return `web_fetch 失败 (${url}): ${message}`;
      }
      this.emit({
        role: "tool",
        name: "web_fetch",
        arguments: { url },
        result: `${result.status} OK, ${result.text.length} chars`,
      });
      return `URL: ${result.url || url}\n正文:\n${result.text.slice(0, 8_000)}`;
    }

    return `未知工具: ${name || "(空)"} ` + `(call ${call.id ?? index})`;
  }

  /**
   * 标准 OpenAI Function Calling 循环：
   * 首次请求只发送 system 提示词 + 用户原始 prompt + tools；
   * 模型返回 tool_calls 时本地执行工具，并以 role=tool 回传结果，直到模型给出纯文本答案。
   */
  async chat(userMessage: string): Promise<string> {
    this.session.add("user", userMessage);
    const images = await loadImageAttachments(userMessage);
    const systemPrompt = this.fileOutputs
      ? `${this.systemPrompt}\n\n${FILE_OUTPUT_INSTRUCTION}`
      : this.systemPrompt;
    const userContent: string | ContentPart[] = images.length
      ? [{ type: "text", text: userMessage }, ...images.map((url) => imagePart(url))]
      : userMessage;

    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userContent },
    ];

    const MAX_TOOL_ROUNDS = 6;
    const MAX_TOOL_CALLS = 10;
    let executedToolCalls = 0;
    let finalText = "";

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
      const isLast = round >= MAX_TOOL_ROUNDS || executedToolCalls >= MAX_TOOL_CALLS;
      if (isLast && round > 0) {
        messages.push({
          role: "user",
          content:
            "请停止调用工具，基于以上所有工具结果直接给出最终中文答案；无法确认的信息明确说明，不要编造。",
        });
      }
      const requestOptions = {
        temperature: 0.2,
        tools: TOOL_DEFINITIONS,
        toolChoice: isLast ? "none" : "auto",
        timeoutMs: 60_000,
      };

      let response: { content: string; tool_calls: ToolCall[] };
      try {
        response = await this.llm.completeMessage(messages, requestOptions);
      } catch (exc) {
        if (round === 0 && images.length) {
          // 模型不支持图片输入时退回纯文本，仍然保持 system + 用户原始 prompt。
          warn(`⚠️  模型不支持图片输入（${describeError(exc)}），改用纯文本推理。`);
          messages[1] = { role: "user", content: userMessage };
          response = await this.llm.completeMessage(messages, requestOptions);
        } else {
          throw exc;
        }
      }

      let effectiveCalls = response.tool_calls;
      if (!effectiveCalls.length) {
        const dsmlCalls = parseDsmlToolCalls(response.content);
        if (dsmlCalls.length) {
          effectiveCalls = dsmlCalls;
          response = { content: "", tool_calls: dsmlCalls };
        }
      }

      if (response.content) {
        this.emit({ role: "assistant", content: response.content });
      }

      if (!isLast && effectiveCalls.length) {
        const normalizedCalls = effectiveCalls.map((call, index) => ({
          ...call,
          id: call.id ?? `call_${round}_${index}`,
        }));
        messages.push({
          role: "assistant",
          content: response.content,
          tool_calls: normalizedCalls,
        });
        for (const [index, call] of normalizedCalls.entries()) {
          const result = await this.executeToolCall(call, index);
          messages.push({
            role: "tool",
            tool_call_id: call.id ?? `call_${round}_${index}`,
            content: result,
          });
          executedToolCalls += 1;
        }
        continue;
      }

      let content = response.content;
      if (/<[｜|]{2}DSML[｜|]{2}/.test(content)) {
        content = content.replace(/<[｜|]{2}DSML[｜|]{2}[\s\S]*$/i, "").trim();
      }
      finalText = content.trim();
      break;
    }

    if (!finalText) {
      finalText = "无法从现有信息中生成最终答案。";
    }
    this.session.add("assistant", finalText);
    return finalText;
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

// 只有直接运行 tui.ts（npm run tui）时才启动交互界面；
// 被 cli.ts 作为模块导入时不能执行，否则会污染 Runner 的 stdout。
if (require.main === module) {
  void main().catch((exc) => {
    error(`程序异常退出：${describeError(exc)}`);
    process.exitCode = 1;
  });
}
