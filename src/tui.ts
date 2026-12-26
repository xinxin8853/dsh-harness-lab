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
  retryDelayMs = 600,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      // netFetch 会补齐浏览器请求头并附带忽略证书的 dispatcher。
      const response = await netFetch(url, makeInit());
      if ([429, 500, 502, 503, 504].includes(response.status) && attempt < attempts) {
        try {
          await response.body?.cancel();
        } catch {
          // ignore
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
        continue;
      }
      return response;
    } catch (exc) {
      lastError = exc;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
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
  /** 页面内同站链接（分页、列表、详情页），供模型继续抓取。 */
  pageLinks?: string[];
  /** 页面中的内容图片链接（榜单截图、图表等），可用 web_fetch 继续读取。 */
  images?: string[];
  /** 图片 URL 抓取成功后返回的 data URL，用于交给多模态模型解析。 */
  imageDataUrl?: string;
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
    finish_reason?: string;
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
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
      allowReasoningFallback?: boolean;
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

    const totalBudgetMs = Math.max(5_000, options.timeoutMs ?? 60_000);
    const callDeadline = Date.now() + totalBudgetMs;
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${this.apiKey}`,
    };
    const body = JSON.stringify(payload);
    let response: Response | null = null;
    let lastError: unknown;
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      const remaining = callDeadline - Date.now();
      if (remaining < 1_500) break;
      const attemptTimeout = Math.min(45_000, remaining);
      try {
        response = await netFetch(this.endpoint(), {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(attemptTimeout),
        });
        if ([429, 500, 502, 503, 504].includes(response.status) && attempt < 12) {
          const left = callDeadline - Date.now();
          if (left > 2_500) {
            try {
              await response.body?.cancel();
            } catch {
              // ignore
            }
            await new Promise((resolve) =>
              setTimeout(resolve, Math.min(1_500 * attempt, 3_000, left - 1_500)),
            );
            response = null;
            continue;
          }
        }
        break;
      } catch (exc) {
        lastError = exc;
        const left = callDeadline - Date.now();
        if (attempt >= 12 || left <= 2_000) break;
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(1_200 * attempt, 2_500, left - 1_000)),
        );
      }
    }
    if (!response) {
      throw new Error(`模型服务 网络请求失败：${describeError(lastError)}`);
    }

    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new Error(`模型服务 HTTP ${response.status}${detail ? `：${detail}` : ""}`);
    }

    const data = (await response.json()) as ChatCompletionResponse;
    const choice = data.choices?.[0];
    const message = choice?.message;
    const content = (message?.content ?? "").trim();
    const reasoning = (message?.reasoning_content ?? "").trim();
    const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    if (!content && !toolCalls.length) {
      netDebugLog(
        `MODEL_EMPTY finish=${choice?.finish_reason ?? ""} keys=${Object.keys(message ?? {}).join(",")} reasoningLen=${reasoning.length}`,
      );
    }
    return {
      content: content || (options.allowReasoningFallback ? reasoning : ""),
      tool_calls: toolCalls,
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
function bingLooksLikeDictionaryNoise(hits: SearchHit[]): boolean {
  if (!hits.length) return false;
  const noise = hits.filter((hit) => {
    const hay = `${hit.title} ${hit.url} ${hit.content}`;
    return (
      /(?:hanyuguoxue|zdic\.net|hgcha\.com|zidian\.com\.cn|chazidian|kangxizidian|iciba\.com|cambridge)/i.test(
        hit.url,
      ) ||
      /(?:汉语文字|的意思与解释|的拼音|的笔顺|部首|笔画|组词|字典释义)/.test(hay)
    );
  }).length;
  return noise >= Math.ceil(hits.length / 2);
}

class BingSearcher implements Searcher {
  private async fetchBing(query: string, count: number, timeRange: string | null): Promise<SearchHit[]> {
    const params = new URLSearchParams({
      q: query,
      count: String(count),
      setlang: "zh-hans",
      form: "QBLH",
    });
    const timeFilter: Record<string, string> = { day: "ez1", week: "ez2", month: "ez3", year: "ez5" };
    const filter = timeRange ? timeFilter[timeRange] : undefined;
    if (filter) params.set("filters", `ex1:"${filter}"`);

    const headers = {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    };
    const allowed = (host: string) =>
      host === "bing.com" || host === "www.bing.com" || host === "cn.bing.com";
    let html: string;
    try {
      html = await fetchHtmlWithSafeRedirects(
        "Bing ",
        `https://www.bing.com/search?${params.toString()}`,
        allowed,
        headers,
        5_000,
      );
    } catch (firstError) {
      try {
        html = await fetchHtmlWithSafeRedirects(
          "Bing ",
          `https://cn.bing.com/search?${params.toString()}`,
          allowed,
          headers,
          5_000,
        );
      } catch {
        throw firstError;
      }
    }
    return parseBingResults(html, count);
  }

  async search(query: string, maxResults = 10, timeRange: string | null = null): Promise<SearchHit[]> {
    const count = Math.min(Math.max(Math.trunc(maxResults) || 10, 1), 30);
    const hits = await this.fetchBing(query, count, timeRange);
    if (!bingLooksLikeDictionaryNoise(hits)) return hits;
    // Bing 有时会把中文多词查询错误切分成单字词典结果；改用首个核心词加引号重试一次。
    const firstToken = query
      .split(/\s+/)
      .map((token) => token.replace(/[^\p{L}\p{N}_-]/gu, ""))
      .find((token) => token.length >= 2);
    if (!firstToken) return hits;
    try {
      const retryHits = await this.fetchBing(`"${firstToken}"`, count, timeRange);
      return retryHits.length ? retryHits : hits;
    } catch {
      return hits;
    }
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

    // 360 的移动版 / 桌面版验证码策略可能交替触发：两个端点都尝试，
    // 只有两者都失败时才进入冷却并切换 Bing。
    if (soCooldownActive()) throw new Error("360 冷却中，切换 Bing");

    const headers = {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    };
    const attempts = [
      {
        url: `https://m.so.com/s?${params.toString()}`,
        allowed: (host: string) => host === "m.so.com" || host === "www.so.com" || host === "so.com",
      },
      {
        url: `https://www.so.com/s?${params.toString()}`,
        allowed: (host: string) => host === "www.so.com" || host === "so.com",
      },
    ];

    let lastError: unknown;
    let captchaSeen = 0;
    for (const attempt of attempts) {
      try {
        const html = await withSoSlot(() =>
          fetchHtmlWithSafeRedirects("360 ", attempt.url, attempt.allowed, headers, 5_000),
        );
        if (/访问异常|安全验证|验证码/.test(html.slice(0, 8000))) {
          captchaSeen += 1;
          lastError = new Error("360 触发访问限制");
          continue;
        }
        const hits = parseSoResults(html, count);
        if (hits.length) return hits;
        lastError = new Error("360 返回空结果");
      } catch (exc) {
        lastError = exc;
        if (/captcha|非预期地址/i.test(describeError(exc))) {
          captchaSeen += 1;
          continue;
        }
      }
    }
    if (captchaSeen > 0) {
      setSoCooldown(30_000);
    }
    throw lastError instanceof Error ? lastError : new Error("360 搜索失败");
  }
}

const SO_LOCK_PATH = "/tmp/.dsh-so.lock";
const SO_COOLDOWN_PATH = "/tmp/.dsh-so.cooldown";
const SO_LAST_PATH = "/tmp/.dsh-so.last";
const SO_MIN_INTERVAL_MS = 1_800;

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

const BAIDU_COOLDOWN_PATH = "/tmp/.dsh-baidu.cooldown";

function baiduCooldownActive(): boolean {
  try {
    const until = Number(readFileSync(BAIDU_COOLDOWN_PATH, "utf8").trim());
    const now = Date.now();
    return Number.isFinite(until) && until > now && until < now + 10 * 60_000;
  } catch {
    return false;
  }
}

function setBaiduCooldown(ms = 60_000): void {
  try {
    writeFileSync(BAIDU_COOLDOWN_PATH, String(Date.now() + ms));
  } catch {
    // ignore
  }
}

/** 百度 HTML 搜索：中文长尾与社交平台主页摘要的补充来源。 */
class BaiduSearcher implements Searcher {
  async search(query: string, maxResults = 10, _timeRange: string | null = null): Promise<SearchHit[]> {
    if (baiduCooldownActive()) throw new Error("百度冷却中，切换其他引擎");
    const count = Math.min(Math.max(Math.trunc(maxResults) || 10, 1), 20);
    const params = new URLSearchParams({ wd: query, rn: String(count) });
    const html = await withSoSlot(() =>
      fetchHtmlWithSafeRedirects(
        "Baidu ",
        `https://www.baidu.com/s?${params.toString()}`,
        (host) => host === "www.baidu.com" || host === "baidu.com",
        {
          "User-Agent": BROWSER_USER_AGENT,
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
        5_500,
      ),
    );
    if (/<title>[^<]*(?:安全验证|验证码)|百度安全验证/i.test(html.slice(0, 12000))) {
      setBaiduCooldown(60_000);
      throw new Error("百度触发访问限制");
    }
    const hits = parseBaiduResults(html, count);
    if (!hits.length) throw new Error("百度返回空结果");
    return hits;
  }
}

function parseBaiduResults(html: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const starts: number[] = [];
  const openRe = /<div[^>]+class="[^"]*\bresult\b[^"]*\bc-container\b[^"]*"[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(html))) starts.push(match.index);

  for (let i = 0; i < starts.length && hits.length < limit; i += 1) {
    const block = html.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : starts[i] + 30_000);
    const muMatch = /\bmu="([^"]+)"/i.exec(block);
    const titleMatch = /<h3[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    let rawUrl = muMatch
      ? decodeHtmlEntities(muMatch[1])
      : titleMatch
        ? decodeHtmlEntities(titleMatch[1])
        : "";
    if (/^http:\/\/www\.baidu\.com\/link/i.test(rawUrl)) {
      rawUrl = rawUrl.replace(/^http:/i, "https:");
    }
    if (!/^https?:\/\//i.test(rawUrl)) continue;

    const key = normalizeUrl(rawUrl);
    if (seen.has(key)) continue;
    seen.add(key);

    const cleanBlock = block.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, "");
    const title = titleMatch ? htmlToText(titleMatch[2]) || rawUrl : rawUrl;
    const afterTitleRaw = cleanBlock.includes("</h3>")
      ? cleanBlock.slice(cleanBlock.indexOf("</h3>") + 5)
      : cleanBlock;
    const afterTitle = afterTitleRaw.slice(0, 16_000);
    const summaryClassMatch =
      /<(?:p|div|span)[^>]+class="[^"]*summary-text[^"]*"[^>]*>([\s\S]*?)<\/(?:p|div|span)>/i.exec(
        afterTitle,
      );
    const clampMatch =
      /<(?:p|div|span)[^>]+class="[^"]*(?:cos-line-clamp-3|line-clamp-[234]|cos-text-body|content-right|content-abstract)[^"]*"[^>]*>([\s\S]*?)<\/(?:p|div|span)>/i.exec(
        afterTitle,
      );
    let content = summaryClassMatch
      ? htmlToText(summaryClassMatch[1])
      : clampMatch
        ? htmlToText(clampMatch[1])
        : "";
    if (!content) {
      content = htmlToText(afterTitle).trim().slice(0, 600);
    }
    hits.push({
      title,
      url: rawUrl,
      content: content.replace(/\s+/g, " ").trim().slice(0, 800),
      score: Math.max(0.1, 1 - hits.length * 0.05),
    });
  }
  return hits;
}

const SOGOU_COOLDOWN_PATH = "/tmp/.dsh-sogou.cooldown";

function sogouCooldownActive(): boolean {
  try {
    const until = Number(readFileSync(SOGOU_COOLDOWN_PATH, "utf8").trim());
    const now = Date.now();
    return Number.isFinite(until) && until > now && until < now + 10 * 60_000;
  } catch {
    return false;
  }
}

function setSogouCooldown(ms = 60_000): void {
  try {
    writeFileSync(SOGOU_COOLDOWN_PATH, String(Date.now() + ms));
  } catch {
    // ignore
  }
}

/** 搜狗移动版 HTML 搜索：中文长尾与社交平台/第三方数据页的补充来源。 */
class SogouSearcher implements Searcher {
  async search(query: string, maxResults = 10, _timeRange: string | null = null): Promise<SearchHit[]> {
    if (sogouCooldownActive()) throw new Error("搜狗冷却中，切换其他引擎");
    const count = Math.min(Math.max(Math.trunc(maxResults) || 10, 1), 20);
    const params = new URLSearchParams({ keyword: query });
    const html = await withSoSlot(() =>
      fetchHtmlWithSafeRedirects(
        "Sogou ",
        `https://m.sogou.com/web/searchList.jsp?${params.toString()}`,
        (host) => host === "m.sogou.com" || host === "www.sogou.com" || host === "sogou.com",
        {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 12; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
        5_500,
      ),
    );
    if (/<title>[^<]*(?:验证码|安全验证)|antispider|请输入验证码/i.test(html.slice(0, 12000))) {
      setSogouCooldown(60_000);
      throw new Error("搜狗触发访问限制");
    }
    const hits = parseSogouResults(html, count);
    if (!hits.length) throw new Error("搜狗返回空结果");
    return hits;
  }
}

function parseSogouResults(html: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const re = /<a[^>]+href="([^"]*url=[^"]+)"[^>]*>\s*<h3[^>]*>([\s\S]*?)<\/h3>/gi;
  const matches: Array<{ index: number; href: string; titleHtml: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    matches.push({ index: match.index, href: match[1], titleHtml: match[2] });
  }

  for (let i = 0; i < matches.length && hits.length < limit; i += 1) {
    const current = matches[i];
    let targetUrl = "";
    try {
      const href = decodeHtmlEntities(current.href);
      const parsed = new URL(href, "https://m.sogou.com/");
      targetUrl = parsed.searchParams.get("url") ?? "";
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(targetUrl)) continue;
    const key = normalizeUrl(targetUrl);
    if (seen.has(key)) continue;
    seen.add(key);

    const end = i + 1 < matches.length ? matches[i + 1].index : current.index + 4000;
    const block = html
      .slice(current.index, Math.min(end, current.index + 4000))
      .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, "");
    const afterTitle = block.includes("</h3>") ? block.slice(block.indexOf("</h3>") + 5) : "";
    const title = htmlToText(current.titleHtml) || targetUrl;
    const content = htmlToText(afterTitle);
    // 提取正文摘要：优先取 clamp / click-sugg-content 元素文本，退回标题后的整段文本。
    const snippetMatch =
      /<(?:div|span|p)[^>]+class="[^"]*(?:card_normal_result__clamp|click-sugg-content|clamp\d)[^"]*"[^>]*>([\s\S]*?)<\/(?:div|span|p)>/i.exec(
        afterTitle,
      );
    let snippet = snippetMatch ? htmlToText(snippetMatch[1]) : content;
    snippet = snippet.replace(/\s+/g, " ").trim().slice(0, 600);
    hits.push({
      title,
      url: targetUrl,
      content: snippet,
      score: Math.max(0.1, 1 - hits.length * 0.05),
    });
  }
  return hits;
}

const TOUTIAO_COOLDOWN_PATH = "/tmp/.dsh-toutiao.cooldown";

function toutiaoCooldownActive(): boolean {
  try {
    const until = Number(readFileSync(TOUTIAO_COOLDOWN_PATH, "utf8").trim());
    const now = Date.now();
    return Number.isFinite(until) && until > now && until < now + 10 * 60_000;
  } catch {
    return false;
  }
}

function setToutiaoCooldown(ms = 60_000): void {
  try {
    writeFileSync(TOUTIAO_COOLDOWN_PATH, String(Date.now() + ms));
  } catch {
    // ignore
  }
}

/** 头条搜索：中文资讯、知乎/微博/抖音内容镜像与第三方报道的补充来源。 */
class ToutiaoSearcher implements Searcher {
  async search(query: string, maxResults = 10, _timeRange: string | null = null): Promise<SearchHit[]> {
    if (toutiaoCooldownActive()) throw new Error("头条搜索冷却中，切换其他引擎");
    const count = Math.min(Math.max(Math.trunc(maxResults) || 10, 1), 20);
    const params = new URLSearchParams({ keyword: query, pd: "synthesis" });
    const html = await withSoSlot(() =>
      fetchHtmlWithSafeRedirects(
        "Toutiao ",
        `https://so.toutiao.com/search?${params.toString()}`,
        (host) => host === "toutiao.com" || host.endsWith(".toutiao.com"),
        {
          "User-Agent": BROWSER_USER_AGENT,
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
        5_500,
      ),
    );
    if (!/<title>[^<]*头条搜索/i.test(html.slice(0, 6000))) {
      if (/验证码|安全验证|captcha/i.test(html.slice(0, 6000))) {
        setToutiaoCooldown(60_000);
      }
      throw new Error("头条搜索触发访问限制");
    }
    const hits = parseToutiaoResults(html, count);
    if (!hits.length) throw new Error("头条搜索返回空结果");
    return hits;
  }
}

function extractBalancedJson(text: string, start: number): { raw: string; end: number } | null {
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
      if (depth === 0) return { raw: text.slice(start, i + 1), end: i + 1 };
    }
  }
  return null;
}

function parseToutiaoResults(html: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  const marker = "call(T,{ data: ";
  let cursor = 0;
  while (hits.length < limit) {
    const at = html.indexOf(marker, cursor);
    if (at < 0) break;
    cursor = at + marker.length;
    const parsed = extractBalancedJson(html, cursor);
    if (!parsed) break;
    cursor = parsed.end;
    let obj: Record<string, any>;
    try {
      obj = JSON.parse(parsed.raw) as Record<string, any>;
    } catch {
      continue;
    }
    const d = (obj.data ?? obj) as Record<string, any>;
    const disp = (d.display ?? {}) as Record<string, any>;
    const em = (disp.emphasized ?? {}) as Record<string, any>;
    const titleRaw =
      (disp.title && typeof disp.title.text === "string" ? disp.title.text : "") ||
      (typeof em.title === "string" ? em.title : "") ||
      (typeof d.title === "string" ? d.title : "");
    const summaryRaw =
      (typeof disp.summary_text === "string" ? disp.summary_text : "") ||
      (typeof em.summary_text === "string" ? em.summary_text : "") ||
      (disp.summary && typeof disp.summary.text === "string" ? disp.summary.text : "");
    let url =
      (typeof d.open_url === "string" ? d.open_url : "") ||
      (typeof d.url === "string" ? d.url : "") ||
      (typeof obj.open_url === "string" ? obj.open_url : "");
    if (!url || (!titleRaw && !summaryRaw)) continue;
    url = decodeHtmlEntities(url);
    try {
      if (url.includes("h5_url=")) {
        const parsedUrl = new URL(url, "https://so.toutiao.com");
        const real = parsedUrl.searchParams.get("h5_url");
        if (real) url = real;
      } else if (url.startsWith("//")) {
        url = `https:${url}`;
      } else if (url.startsWith("/")) {
        url = `https://www.toutiao.com${url}`;
      }
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(url)) continue;
    const key = normalizeUrl(url);
    if (seen.has(key)) continue;
    seen.add(key);

    const title = htmlToText(decodeHtmlEntities(titleRaw)) || url;
    const content = htmlToText(decodeHtmlEntities(summaryRaw)).replace(/\s+/g, " ").trim().slice(0, 800);
    hits.push({
      title,
      url,
      content,
      score: Math.max(0.1, 1 - hits.length * 0.05),
    });
  }
  return hits;
}

/**
 * 中文查询优先走 360，其次搜狗、头条、百度，最后 Bing；首选引擎没有结果时自动切换。
 */
class HybridSearcher implements Searcher {
  private readonly bing = new BingSearcher();
  private readonly baidu = new BaiduSearcher();
  private readonly sogou = new SogouSearcher();
  private readonly toutiao = new ToutiaoSearcher();
  private readonly so = new SoSearcher();

  async search(query: string, maxResults = 10, timeRange: string | null = null): Promise<SearchHit[]> {
    // 在本机的网络环境下，360 / 搜狗 / 头条对中文长尾查询的召回明显好于 Bing；
    // 首选引擎被限流时依次切换，并在首选引擎有结果时补充另一引擎的前几条结果，
    // 以覆盖不同索引来源（例如社交平台帖子的新闻镜像页）。
    const engines: Array<{ name: string; engine: Searcher }> = [
      { name: "so", engine: this.so },
      { name: "sogou", engine: this.sogou },
      { name: "toutiao", engine: this.toutiao },
      { name: "baidu", engine: this.baidu },
      { name: "bing", engine: this.bing },
    ];
    let lastError: unknown;
    let primaryName = "";
    let primaryEngine: Searcher | null = null;
    let hits: SearchHit[] = [];
    const searchStartedAt = Date.now();
    const MAX_SEARCH_LATENCY_MS = 10_000;

    for (const item of engines) {
      if (Date.now() - searchStartedAt > MAX_SEARCH_LATENCY_MS) break;
      try {
        const found = await item.engine.search(query, maxResults, timeRange);
        if (found.length) {
          hits = found;
          primaryName = item.name;
          primaryEngine = item.engine;
          break;
        }
      } catch (exc) {
        lastError = exc;
      }
    }
    if (!primaryEngine) {
      if (lastError) throw lastError;
      return [];
    }

    const secondaryOrder =
      primaryName === "toutiao"
        ? [this.sogou, this.baidu, this.bing]
        : primaryName === "bing"
          ? []
          : [this.toutiao, this.sogou, this.bing, this.baidu];
    const seen = new Set(hits.map((hit) => normalizeUrl(hit.url)));
    let added = 0;
    for (const secondary of secondaryOrder) {
      if (secondary === primaryEngine || added >= 6) continue;
      if (Date.now() - searchStartedAt > MAX_SEARCH_LATENCY_MS + 4_000) break;
      try {
        const extra = await secondary.search(query, Math.min(8, maxResults), timeRange);
        for (const hit of extra) {
          const key = normalizeUrl(hit.url);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          hits.push(hit);
          added += 1;
          if (added >= 6) break;
        }
      } catch {
        // 补充引擎失败时尝试下一个，保留主引擎结果。
      }
    }
    return hits;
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
const MAX_TEXT_CHARS = 60_000;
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
  // 去掉主机名末尾的点并拒绝空标签/非法域名，避免证书校验因 host 写法异常而失败。
  const normalizedHostname = parsed.hostname.replace(/\.+$/g, "").toLowerCase();
  if (normalizedHostname !== parsed.hostname) {
    parsed.hostname = normalizedHostname;
  }
  if (/\.\./.test(normalizedHostname) || normalizedHostname.startsWith(".")) {
    throw new Error(`主机名非法: ${normalizedHostname}`);
  }
  const host = normalizedHostname.replace(/^\[|\]$/g, "");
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
async function download(
  startUrl: string,
  timeoutMs: number,
  extraHeaders?: Record<string, string>,
): Promise<DownloadResult> {
  let current = ensureHttpsUrl(await assertPublic(startUrl));
  const deadline = Date.now() + timeoutMs;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const remaining = Math.max(1, deadline - Date.now());
    const currentStr = current.toString();
    const isPdfUrl = /\.pdf(?:[?#]|$)/i.test(currentStr);
    const isImageUrl = /\.(?:png|jpe?g|webp|gif|bmp)(?:[?#]|$)/i.test(currentStr);
    const baseHeaders = isPdfUrl
      ? {
          ...BROWSER_HEADERS,
          Accept: "application/pdf,application/octet-stream;q=0.9,*/*;q=0.8",
          "Accept-Encoding": "identity",
        }
      : isImageUrl
        ? {
            ...BROWSER_HEADERS,
            Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
            "Accept-Encoding": "identity",
          }
        : { ...BROWSER_HEADERS };
    const headers: Record<string, string> = extraHeaders
      ? { ...baseHeaders, ...extraHeaders }
      : baseHeaders;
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

/** 大图在发给多模态模型前用 Pillow 压缩尺寸，降低请求体大小并提高传输稳定性。 */
function compressImageBytes(
  body: Uint8Array,
  mime: string,
): { body: Uint8Array; mime: string } {
  const script = [
    "import sys, io",
    "from PIL import Image",
    "raw = sys.stdin.buffer.read()",
    "im = Image.open(io.BytesIO(raw))",
    "fmt = (im.format or 'PNG').upper()",
    "if fmt == 'JPG': fmt = 'JPEG'",
    "w, h = im.size",
    "changed = False",
    "if 150 <= max(w, h) < 900:",
    "    scale = min(2.0, 1600.0 / max(w, h))",
    "    if scale > 1.05:",
    "        im = im.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)",
    "        changed = True",
    "if max(im.size) > 1600 or len(raw) > 300 * 1024:",
    "    im.thumbnail((1080, 1600))",
    "    changed = True",
    "if not changed:",
    "    sys.stdout.buffer.write(raw)",
    "    sys.exit(0)",
    "out = io.BytesIO()",
    "if fmt == 'JPEG':",
    "    im.convert('RGB').save(out, 'JPEG', quality=88, optimize=True)",
    "elif fmt == 'WEBP':",
    "    im.save(out, 'WEBP', quality=88)",
    "else:",
    "    im.save(out, 'PNG', optimize=True)",
    "sys.stdout.buffer.write(out.getvalue())",
  ].join("\n");
  try {
    const processed = execFileSync("python3", ["-c", script], {
      input: Buffer.from(body),
      maxBuffer: 12 * 1024 * 1024,
      timeout: 8_000,
    });
    if (processed.byteLength > 0) {
      const lowerMime = mime.toLowerCase();
      const outMime = lowerMime.includes("png") || lowerMime.includes("gif")
        ? "image/png"
        : lowerMime.includes("webp")
          ? "image/webp"
          : "image/jpeg";
      return { body: new Uint8Array(processed), mime: outMime };
    }
  } catch (exc) {
    netDebugLog(`IMG_PREP_ERROR ${describeError(exc)}`);
  }
  return { body, mime };
}

function processDownload(downloaded: DownloadResult): FetchResult {
  const { url: finalUrl, status, contentType, body } = downloaded;
  const lowered = contentType.toLowerCase();
  if (status >= 400) {
    return { url: finalUrl, status, text: "", error: `HTTP ${status}` };
  }
  // 榜单截图 / 图表等图片内容：下载后交给多模态模型解析。
  if (lowered.startsWith("image/")) {
    const mime = lowered.split(";")[0].trim();
    if (!/^image\/(?:png|jpe?g|webp|gif|bmp)$/.test(mime)) {
      return { url: finalUrl, status, text: "", error: `跳过非文本内容: ${contentType || "未知"}` };
    }
    if (body.byteLength > 8 * 1024 * 1024) {
      return { url: finalUrl, status, text: "", error: "图片文件过大" };
    }
    const prepared = compressImageBytes(body, mime);
    return {
      url: finalUrl,
      status,
      text: "",
      error: "",
      imageDataUrl: `data:${prepared.mime};base64,${Buffer.from(prepared.body).toString("base64")}`,
    };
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
      const pageLinks = extractPageLinks(raw, finalUrl);
      const images = extractPageImages(raw, finalUrl);
      return {
        url: finalUrl,
        status,
        text: htmlText.slice(0, MAX_TEXT_CHARS),
        error: "",
        links,
        pageLinks,
        images,
      };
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
  const pageLinks = lowered.includes("html") ? extractPageLinks(raw, finalUrl) : [];
  const images = lowered.includes("html") ? extractPageImages(raw, finalUrl) : [];
  return {
    url: finalUrl,
    status,
    text: text.slice(0, MAX_TEXT_CHARS),
    error: "",
    links,
    pageLinks,
    images,
  };
}

async function fetchPageInner(
  url: string,
  timeoutMs = 4_000,
  extraHeaders?: Record<string, string>,
): Promise<FetchResult> {
  let lastError = "";
  // 网络断连 / 网关 502 时重试一次；重试仍失败也不抛异常，
  // 而是把「网络连接失败」作为结果交给上层写入模型上下文。
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const downloaded = await download(url, timeoutMs, extraHeaders);
      if (downloaded.status >= 500 && attempt < 2) {
        lastError = `HTTP ${downloaded.status}`;
        await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
        continue;
      }
      return processDownload(downloaded);
    } catch (exc) {
      lastError = describeError(exc);
      // 超时类错误不再重试，避免单个慢站点耗尽任务时间预算。
      if (/timeout|timed out|aborted/i.test(lastError)) break;
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
      }
    }
  }
  warn(`  ⚠️ [web_fetch] ${url} 抓取异常（已重试，跳过该网页）: ${lastError}`);
  netDebugLog(`FETCH_ERROR url=${url} ${lastError}`);
  return { url, status: 0, text: "", error: describeFetchFailure(lastError) };
}

function describeFetchFailure(raw: string): string {
  const message = raw || "跳过抓取";
  if (/跳过非 HTTPS 地址/i.test(message)) {
    return "该链接不是 HTTPS 地址，已跳过；请尝试改用对应的 https:// 链接。";
  }
  if (/timeout|timed out|aborted/i.test(message)) {
    return "请求超时（站点响应缓慢或连接被中断），已跳过。";
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(message)) {
    return "域名无法解析，已跳过。";
  }
  if (/ECONNRESET|ECONNREFUSED|socket|other side closed/i.test(message)) {
    return "网络连接被中断，已跳过。";
  }
  if (/证书|CERT|SSL|TLS/i.test(message)) {
    return "HTTPS 证书校验失败，已跳过。";
  }
  return `抓取失败（${message.slice(0, 120)}）`;
}

/**
 * web_fetch 的最外层兜底：整个函数体都包在 try...catch 里。
 * 任何 HTTPS / 证书 / TLS / socket / ECONNRESET / 超时异常都直接吞掉，
 * 返回空文本，绝不让异常冒泡导致 Agent 进程以 exit status 1 崩溃。
 */
async function fetchPage(
  url: string,
  timeoutMs = 4_000,
  extraHeaders?: Record<string, string>,
): Promise<FetchResult> {
  try {
    return await fetchPageInner(url, timeoutMs, extraHeaders);
  } catch (exc) {
    const message = describeError(exc);
    warn(`  ⚠️ [web_fetch] ${url} 抓取异常（已忽略，跳过该网页）: ${message}`);
    netDebugLog(`FETCH_THROW url=${url} ${message}`);
    return { url, status: 0, text: "", error: describeFetchFailure(message) };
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

function extractPageLinks(html: string, baseUrl: string): string[] {
  const candidates: Array<{ score: number; order: number; text: string }> = [];
  const seen = new Set<string>();
  let baseHost = "";
  let baseKey = "";
  try {
    const base = new URL(baseUrl);
    baseHost = base.hostname.toLowerCase();
    baseKey = normalizeUrl(base.toString());
  } catch {
    // ignore
  }
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  let order = 0;
  while ((match = anchorRe.exec(html)) !== null) {
    const href = decodeHtmlEntities(match[1]).trim();
    if (!href || href.startsWith("#") || /^(?:javascript|mailto):/i.test(href)) continue;
    let url: URL;
    try {
      url = new URL(href, baseUrl);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    // 只保留同站链接（分页 / 列表 / 详情页），避免把外链噪音交给模型。
    if (baseHost && url.hostname.toLowerCase() !== baseHost) continue;
    if (/\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|jpe?g|png|gif|css|js)(?:[?#]|$)/i.test(url.pathname)) continue;
    url.hash = "";
    const full = url.toString();
    const key = normalizeUrl(full);
    if (!key || key === baseKey || seen.has(key)) continue;
    seen.add(key);

    const innerText = htmlToText(match[2]).replace(/\s+/g, " ").trim().slice(0, 60);
    const attrTitle = /\btitle=["']([^"']+)["']/i.exec(match[0]);
    const attrLabel = /\baria-label=["']([^"']+)["']/i.exec(match[0]);
    const title = innerText || decodeHtmlEntities(attrTitle?.[1] ?? attrLabel?.[1] ?? "").trim().slice(0, 60);
    let score = 0;
    if (/\/list(?:\d+)?\.(?:htm|html|psp|jsp|php|aspx?)$/i.test(url.pathname)) score += 6;
    else if (/\/list\./i.test(url.pathname)) score += 4;
    if (/(?:notice|news|tzgg|gonggao|list|column|index)/i.test(url.pathname)) score += 2;
    if (/\bmore-link\b/i.test(match[0])) score += 5;
    if (/(?:通知|公告|公示|列表|更多|更多|more|查看全部|全部|新闻|动态|本科生|研究生|教务|招生|学院|下一页)/i.test(title)) score += 4;
    if (/\/\d{3,}\/list/i.test(url.pathname)) score += 2;
    if (/(?:login|passport|search|user|member)/i.test(url.pathname)) score -= 3;
    candidates.push({
      score,
      order,
      text: title ? `${title} — ${full}` : full,
    });
    order += 1;
  }
  candidates.sort((a, b) => b.score - a.score || a.order - b.order);
  return candidates.slice(0, 24).map((item) => item.text);
}

/** 识别模型手动抓取的搜索结果页 URL，提取其中的搜索关键词。 */
function searchEngineQueryFromUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  const pick = (...keys: string[]): string => {
    for (const key of keys) {
      const value = parsed.searchParams.get(key);
      if (value && value.trim()) return value.trim();
    }
    return "";
  };
  if ((host === "bing.com" || host.endsWith(".bing.com")) && path.includes("/search")) {
    return pick("q", "query") || null;
  }
  if ((host === "www.baidu.com" || host === "m.baidu.com" || host === "baidu.com") && path.includes("/s")) {
    return pick("wd", "word", "query") || null;
  }
  if (/(?:^|\.)so\.com$/i.test(host) && path.includes("/s")) {
    return pick("q", "query") || null;
  }
  if (/(?:^|\.)sogou\.com$/i.test(host) && (path.includes("/web") || path.includes("searchlist"))) {
    return pick("query", "keyword") || null;
  }
  if (/(?:^|\.)toutiao\.com$/i.test(host) && path.includes("/search")) {
    return pick("keyword", "query", "q") || null;
  }
  if (/(?:^|\.)google\.com$/i.test(host) && path.includes("/search")) {
    return pick("q") || null;
  }
  if (/(?:^|\.)duckduckgo\.com$/i.test(host)) {
    return pick("q") || null;
  }
  if (host.endsWith("yahoo.com") && path.includes("/search")) {
    return pick("p") || null;
  }
  return null;
}

/** 微博链接常被禁止抓取，可映射到新浪新闻的公开镜像页。 */
function weiboMirrorUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!/(?:^|\.)weibo\.(?:com|cn)$/i.test(host)) return null;
  const path = parsed.pathname;
  const statusMatch =
    /\/(?:status|detail)\/(\d{8,})/i.exec(path) ?? /\/(\d+)\/(\d{8,})(?:\/|$)/.exec(path);
  if (statusMatch) {
    const id = statusMatch[statusMatch.length - 1];
    return `https://www.sina.cn/news/detail/${id}.html`;
  }
  const userMatch = /\/u\/(\d+)/i.exec(path) ?? /^\/(\d{5,})(?:\/|$)/.exec(path);
  if (userMatch) {
    return `https://www.sina.cn/media/${userMatch[1]}`;
  }
  return null;
}

/** 提取页面中的内容图片（榜单截图、图表等），过滤头像/图标类资源。 */
function extractPageImages(html: string, baseUrl: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pushUrl = (raw: string): void => {
    if (out.length >= 8) return;
    const decoded = decodeHtmlEntities(raw).trim();
    if (!decoded || decoded.startsWith("data:") || decoded.startsWith("blip:")) return;
    let url: URL;
    try {
      url = new URL(decoded, baseUrl);
    } catch {
      return;
    }
    if (url.protocol === "http:") url.protocol = "https:";
    if (url.protocol !== "https:") return;
    if (!/\.(?:jpe?g|png|webp|gif|bmp)(?:$|[?#])/i.test(url.pathname + url.search)) return;
    // 微博图片 CDN 有多档尺寸，优先用 large 变体以提升截图文字/榜单识别准确率。
    if (/\.sinaimg\.cn$/i.test(url.hostname) && /\/(?:thumbnail|middle|small|thumb|orj\d+)\//i.test(url.pathname)) {
      url.pathname = url.pathname.replace(/\/(?:thumbnail|middle|small|thumb|orj\d+)\//i, "/large/");
    }
    if (/(?:logo|icon|avatar|sprite|qrcode|banner|sina\.png|\/default\/|\/crop\.)/i.test(url.pathname)) return;
    url.hash = "";
    const full = url.toString();
    const key = normalizeUrl(full);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(full);
  };

  for (const meta of html.matchAll(
    /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]*>/gi,
  )) {
    const content = /\bcontent=["']([^"']+)["']/i.exec(meta[0]);
    if (content) pushUrl(content[1]);
  }

  for (const img of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = img[0];
    const width = /\bwidth=["']?(\d+)/i.exec(tag);
    const height = /\bheight=["']?(\d+)/i.exec(tag);
    if ((width && Number(width[1]) < 60) || (height && Number(height[1]) < 60)) continue;
    const src =
      /\b(?:data-src|data-original|data-lazy-src|data-url|src)=["']([^"']+)["']/i.exec(tag);
    if (src) pushUrl(src[1]);
    if (out.length >= 8) break;
  }
  return out;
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

/** 对疑似已停更的旧列表页给出通用提醒，避免把旧版栏目当当前栏目统计。 */
function staleListPageWarning(text: string, pageUrl = ""): string {
  const looksLikeList =
    /(?:总共|共)\s*\d+\s*(?:条|记录)/.test(text) ||
    /每页\s*\d+\s*条/.test(text) ||
    /页码\s*\d+\s*\/\s*\d+/.test(text);
  if (!looksLikeList) return "";
  const dates = Array.from(text.matchAll(/20\d{2}-\d{2}-\d{2}/g), (match) => match[0]).sort();
  if (!dates.length) return "";
  const latest = dates[dates.length - 1];
  const latestTime = Date.parse(`${latest}T00:00:00Z`);
  if (!Number.isFinite(latestTime)) return "";
  const ageDays = Math.floor((Date.now() - latestTime) / 86_400_000);
  if (ageDays <= 150) return "";
  let host = "";
  try {
    host = new URL(pageUrl).hostname;
  } catch {
    // ignore
  }
  const today = new Date().toISOString().slice(0, 10);
  const titleHint = text.trim().split(/\s+/)[0]?.slice(0, 20) ?? "";
  const searchHint = host
    ? `可尝试搜索 "site:${host} ${titleHint} list" 或 "${host} ${titleHint} 最新" 查找官网新版栏目入口；`
    : "";
  return `\n\n[页面提示：今天是 ${today}，该列表页显示的最新条目日期仅为 ${latest}，距今约 ${ageDays} 天，很可能已停止更新，不应直接当作当前维护栏目统计；${searchHint}请比较并寻找最近仍在更新的同名栏目（核对最新发布日期与总记录数）后再统计。]`;
}

function summarizeListPage(text: string): string {
  const countMatch = /(?:总共|共)\s*(\d+)\s*(?:条|记录)/.exec(text);
  const dates = Array.from(text.matchAll(/20\d{2}-\d{2}-\d{2}/g), (m) => m[0]).sort();
  const latest = dates.length ? dates[dates.length - 1] : "";
  const parts: string[] = [];
  if (latest) parts.push(`最新日期 ${latest}`);
  if (countMatch) parts.push(`记录数 ${countMatch[1]}`);
  return parts.join("，");
}

function imagePart(dataUrl: string): ImagePart {
  return { type: "image_url", image_url: { url: dataUrl } };
}

/** 用文件名为图片链接生成变体匹配键（middle/large/wx1 等镜像变体共用同一 key）。 */
function imageRefererKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split("/").filter(Boolean);
    return (segments[segments.length - 1] ?? rawUrl).toLowerCase();
  } catch {
    return rawUrl;
  }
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
    let loaded = false;
    try {
      const downloaded = await download(url, 6_000);
      const type = downloaded.contentType.split(";")[0].trim().toLowerCase();
      if (type.startsWith("image/") && downloaded.body.byteLength <= 5 * 1024 * 1024) {
        images.push(`data:${type};base64,${Buffer.from(downloaded.body).toString("base64")}`);
        loaded = true;
      }
    } catch (exc) {
      netDebugLog(`IMG_ATTACH_ERROR url=${url} ${describeError(exc)}`);
    }
    // 下载失败时仍把原始图片 URL 作为多模态输入，交给模型网关自行获取。
    if (!loaded) images.push(url);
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
  "weibo.cn",
  "douyin.com",
  "bilibili.com",
  "xiaohongshu.com",
  "youtube.com",
  "youtu.be",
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
- web_fetch(url, offset)：抓取指定网页的正文（支持 HTML、PDF 和图片；图片会返回解析出的文字/图表内容，长文可用 offset 分段读取）。

工作方式：
1. 回答需要外部事实、最新信息或原文核对的问题前，先调用 web_search。
2. 不要只看搜索摘要：对最相关的 2-4 条结果调用 web_fetch 阅读正文后再下结论。
3. 当问题涉及机构或公司的公开文件、报告或公告时，优先检索官方原文或原始披露页面，不要只依赖新闻摘要；可以尝试用「主体名称/代码 + 年份 + 报告或公告类型 + 交易所或披露平台 + 全文/PDF」等组合检索，并优先打开标题含「报告/公告/摘要」的结果；web_fetch 返回的页面内 PDF/文件链接可继续调用 web_fetch。
4. 如果检索结果中出现人名、昵称或机构名，可继续检索其全名与公开背景信息；涉及社交平台主页字段（如年龄、所在地、简介）时，可检索该账号的公开资料页、新闻转载页或第三方数据监测平台（如热浪数据、新榜、飞瓜数据、蝉妈妈等）的公开详情页摘要，并注意区分主页自填信息与第三方推断。若搜索摘要中出现同时涉及目标昵称与所问字段的第三方资料页，应优先查看/抓取该页或仔细阅读摘要；题目问了多个字段时，尽量分别给出每个字段，不要因其中一个字段难查就完全放弃。
5. 对同一个问题尝试 2-3 组不同角度的关键词（如全称/简称、英文名、年份、公告或报告类型等）；多次检索无果时，换用更具体的关键词或直接抓取相关页面，不要重复提交相同搜索。当多个来源指向不同领域或不同结论时，应分别检索各假设并比较证据强度，不要只围绕先入为主的判断反复换词搜索。
6. 统计或计数类问题要按时间范围筛选并逐页查看列表，注意页面内的分页/下一页链接，不能只看第一页。若分页列表按时间倒序且页数很多，先用首页和中间页确认日期与页码的对应关系，用二分法/跳跃式读取定位目标时间段所在的页码（页面内的分页链接可直接使用），再抓取覆盖目标时间段的全部页面逐条核对计数，不要只凭抽样的几页估算。必须一直翻到时间范围两端都确认边界（较早一侧的相邻页日期已早于区间起点，较晚一侧也确认区间之后的首条），不能停在中间只报告已读页数量或下界。如果某个栏目页只显示近期条目或没有归档，注意从首页导航、页面内相关链接或检索结果中寻找完整历史列表入口，不要因某一页查不到就断定数量为 0。同一栏目若有改版前后的多个列表入口，应核对最新发布日期与记录总数：如果某入口的最新条目日期明显早于当前日期（例如已停更数月），应视为旧版入口，继续通过站点导航、搜索或页面链接寻找最近仍有更新的当前栏目，并在答案中说明所用栏目地址。若确认存在新旧两个官方列表入口且统计结果不同，请在答案中同时说明当前栏目与旧栏目的口径和条数。
7. 如果 web_fetch 返回的正文被截断，可带 offset 参数继续读取后续内容。
8. 社交平台主页或原帖若禁止抓取，不要反复重试同一站点；可改用检索寻找该账号或帖子在新闻门户、内容聚合站的文字/图片备份页（镜像页也可用 web_fetch 打开），镜像页中的榜单截图/配图可用 web_fetch 读取图片内容。若在第三方转载页/摘要中找到榜单帖的日期、标题或正文句式，可再用这些原文短语精确检索原帖详情页或镜像详情页（例如用 site:镜像域名 + 账号名/短语，或给标题短语加引号）；若找到包含榜单截图的详情页，务必继续用 web_fetch 读取页面内的图片链接。也可依据搜索摘要或其他公开报道作答，并说明无法确认的部分。
9. 工具调用要克制：同一任务 web_search 最多调用 6 次，简单问题通常 1-3 次搜索加 1-3 次抓取即可；不要为同一个事实反复更换关键词搜索，已找到相关线索时优先用 web_fetch 深挖或整理答案；需要逐页核对的计数问题可在预算内逐步翻页。仍无法确认时基于已有信息给出最终答案，不要重复无效调用。
10. 题目附带的图片已经直接提供在对话中，请直接读取图片内容作答；不要重复用 web_fetch 抓取题目附件图片，也不要通过 r.jina.ai 等第三方抓取代理去读取网页。如果网页正文提到榜单/名单/图表以图片形式呈现，或 web_fetch 结果中列出了「页面中的图片链接」，请调用 web_fetch 打开对应图片链接，它会返回图片解析结果（文字、名单、图表数值等）。某个 URL 抓取失败或超时后不要反复重试同一地址，应换用其他来源继续调查。
11. 查找论文或作者信息时，可先用 Crossref / OpenAlex / Semantic Scholar 等公开学术 API 按主题 + 期刊缩小到论文标题与作者英文名（结果太长可用 offset 继续读），再结合学院新闻、教师主页、成果公示等检索中文姓名；也可以用论文英文标题或英文作者名 + 学院名称再检索一次，学院官网新闻稿常会写明中文姓名。若某站点拒绝访问，改用搜索引擎摘要或其他数据库交叉核对，不要反复抓取同一受限页面。
12. 收集到足够信息后，不再调用工具，直接用中文给出最终答案。

要求：
- 完整覆盖题目的每个小问，给出明确的数字、日期、名单、排名和结论。
- 关键结论后标注来源 URL。
- 无法确认的信息如实说明，不要编造；禁止按英文拼音推断中文姓名（不得出现“按拼音对应/拼音推断”并当作确定答案），中文姓名必须由中文网页明确写出，否则只给出英文署名并注明“中文姓名未能确认”。
- 如果某个具体条目无法完全核实，但根据已确认的频道/节目/机构定位可以较有把握地判断其所属领域或类别，请先给出最可能的领域结论并说明依据与推断性质，不要只回复“无法确认”。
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
      description: "抓取指定 URL 的网页正文（支持 HTML 和 PDF，长文可带 offset 分段读取）",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "要抓取的完整 URL" },
          offset: {
            type: "integer",
            description: "正文起始字符位置，默认 0；页面被截断时用于继续读取后续内容",
          },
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
  private searchCalls = 0;
  private imageReferers = new Map<string, string>();
  private attachmentUrls = new Set<string>();
  private chatDeadline = 0;
  private searchCache = new Map<string, string>();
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

  /** 用多模态模型解析图片内容（网页榜单截图、图表等）。 */
  private async describeImage(dataUrl: string, sourceUrl: string): Promise<string> {
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: "你是一个细致的图像信息提取助手。只根据图片中实际可见的内容作答，不要猜测或编造。",
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text:
              "请仔细查看这张图片并完整提取信息：\n" +
              "1. 如果图片包含文字、榜单、排名、表格、列表或截图，请按原有顺序逐条列出全部文字、昵称、数字和标题，不要遗漏；榜单类图片请明确列出排名第一及完整名单，注意区分形近字并仔细核对每个昵称用字和数字；\n" +
              "2. 如果图片是折线图、柱状图或其他图表，请说明坐标轴、图例，以及各条曲线在不同横轴区间的相对高低和关键数值；\n" +
              "3. 如果是其他图片，请客观描述主体内容。",
          },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      },
    ];
    let lastError = "";
    const deadline = this.chatDeadline || Date.now() + 45_000;
    const maxAttempts = deadline - Date.now() > 40_000 ? 2 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const remaining = deadline - Date.now();
      if (remaining < 8_000) {
        lastError = lastError || "时间预算不足";
        break;
      }
      try {
        const response = await this.llm.completeMessage(messages, {
          temperature: 0.1,
          maxTokens: 5000,
          timeoutMs: Math.min(40_000, Math.max(8_000, remaining - 5_000)),
          allowReasoningFallback: true,
        });
        const text = response.content.trim();
        if (text) return text;
        lastError = "模型返回空内容";
      } catch (exc) {
        lastError = describeError(exc);
        netDebugLog(`IMG_DESCRIBE_ERROR url=${sourceUrl} ${lastError}`);
      }
    }
    warn(`  ⚠️ [web_fetch] 图片解析失败 (${sourceUrl}): ${lastError}`);
    return "";
  }

  /** 将搜索结果统一格式化为模型可读文本。 */
  private formatSearchHits(hits: SearchHit[]): string {
    if (!hits.length) return "没有搜索到结果。";
    return hits
      .map((hit, i) => {
        const reportCandidate =
          /\.pdf(?:[?#]|$)/i.test(hit.url) ||
          /(报告|公告|年报|半年报|季报|业绩|摘要|披露|official|report|annual|interim)/i.test(
            hit.title,
          );
        const mirrorCandidate =
          /(?:^|\.)sina\.cn$/i.test(domainOf(hit.url)) &&
          /(?:news\/detail|media|article)/i.test(hit.url);
        const tag = reportCandidate
          ? "★[报告/官方候选] "
          : mirrorCandidate
            ? "★[转载/镜像候选] "
            : "";
        const mirror = weiboMirrorUrl(hit.url);
        const mirrorLine = mirror && mirror !== hit.url ? `\n镜像: ${mirror}` : "";
        return `${tag}[${i + 1}] ${hit.title || "（无标题）"}\nURL: ${hit.url}${mirrorLine}\n摘要: ${hit.content
          .replace(/\s+/g, " ")
          .slice(0, 600)}`;
      })
      .join("\n\n")
      .slice(0, 15_000);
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
      const MAX_SEARCH_CALLS = 12;
      const cacheKey = `search:${query}|${maxResults}`;
      const cached = this.searchCache.get(cacheKey);
      if (cached) {
        this.emit({
          role: "tool",
          name: "web_search",
          arguments: { query, max_results: maxResults },
          result: `cached results`,
        });
        return cached;
      }
      if (this.searchCalls >= MAX_SEARCH_CALLS) {
        const message = `本轮 web_search 调用已达上限（${MAX_SEARCH_CALLS} 次），请直接基于已有搜索结果作答，或用 web_fetch 打开已有链接继续核查。`;
        this.emit({
          role: "tool",
          name: "web_search",
          arguments: { query, max_results: maxResults },
          result: `error: ${message}`,
        });
        return message;
      }
      try {
        const hits = await this.resolveSearcher().search(query, maxResults);
        this.searchCalls += 1;
        const text = this.formatSearchHits(hits);
        this.searchCache.set(cacheKey, text);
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
      if (this.attachmentUrls.has(url)) {
        const message = "该图片已作为附件直接提供在对话中，请直接读取对话中的图片内容作答，无需再调用 web_fetch 抓取该附件。";
        this.emit({
          role: "tool",
          name: "web_fetch",
          arguments: { url },
          result: "error: attachment image already provided",
        });
        return message;
      }
      const searchQuery = searchEngineQueryFromUrl(url);
      if (searchQuery) {
        const MAX_SEARCH_CALLS = 12;
        if (this.searchCalls >= MAX_SEARCH_CALLS) {
          const message = `本轮搜索类调用已达上限（${MAX_SEARCH_CALLS} 次），请直接基于已有结果作答。`;
          this.emit({
            role: "tool",
            name: "web_fetch",
            arguments: { url },
            result: `error: ${message}`,
          });
          return message;
        }
        const routedCacheKey = `search:${searchQuery}|10`;
        const routedCached = this.searchCache.get(routedCacheKey);
        if (routedCached) {
          this.emit({
            role: "tool",
            name: "web_fetch",
            arguments: { url },
            result: `rerouted cached search`,
          });
          return routedCached;
        }
        try {
          const hits = await this.resolveSearcher().search(searchQuery, 10);
          this.searchCalls += 1;
          const routedText = this.formatSearchHits(hits);
          this.searchCache.set(routedCacheKey, routedText);
          this.emit({
            role: "tool",
            name: "web_fetch",
            arguments: { url },
            result: `rerouted search: ${hits.length} results`,
          });
          return routedText;
        } catch (exc) {
          const message = describeError(exc);
          this.emit({
            role: "tool",
            name: "web_fetch",
            arguments: { url },
            result: `error: ${message}`,
          });
          return `web_fetch 搜索失败 (${searchQuery}): ${message}`;
        }
      }
      const mirrorUrl = weiboMirrorUrl(url);
      const fetchUrl = mirrorUrl ?? url;
      if (shouldSkipFetch(fetchUrl)) {
        const message = `该站点（${domainOf(fetchUrl)}）通常禁止抓取或为字典/登录页，已跳过；请改用其他权威来源或搜索摘要。`;
        this.emit({
          role: "tool",
          name: "web_fetch",
          arguments: { url },
          result: `error: ${message}`,
        });
        return message;
      }
      const referer =
        this.imageReferers.get(fetchUrl) ?? this.imageReferers.get(imageRefererKey(fetchUrl));
      let extraHeaders: Record<string, string> | undefined;
      if (referer) {
        try {
          extraHeaders = { Referer: `${new URL(referer).origin}/` };
        } catch {
          extraHeaders = undefined;
        }
      }
      const result = await fetchPage(fetchUrl, 10_000, extraHeaders);
      if (result.imageDataUrl) {
        const description = await this.describeImage(result.imageDataUrl, result.url || url);
        if (description) {
          this.emit({
            role: "tool",
            name: "web_fetch",
            arguments: { url },
            result: `image analyzed, ${description.length} chars`,
          });
          return `URL: ${result.url || url}\n图片解析结果:\n${description}`;
        }
        const message = "图片解析失败或无内容";
        this.emit({
          role: "tool",
          name: "web_fetch",
          arguments: { url },
          result: `error: ${message}`,
        });
        return `web_fetch 失败 (${url}): ${message}`;
      }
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
      for (const imageUrl of result.images ?? []) {
        const pageUrl = result.url || fetchUrl;
        this.imageReferers.set(imageUrl, pageUrl);
        this.imageReferers.set(imageRefererKey(imageUrl), pageUrl);
      }
      this.emit({
        role: "tool",
        name: "web_fetch",
        arguments: { url },
        result: `${result.status} OK, ${result.text.length} chars`,
      });
      const offsetNum = Number(args.offset ?? 0);
      const offset = Number.isFinite(offsetNum) ? Math.max(0, Math.trunc(offsetNum)) : 0;
      const isPdf = /\.pdf(?:[?#]|$)/i.test(url) || /\.pdf(?:[?#]|$)/i.test(result.url || "");
      const limit = isPdf ? 24_000 : 20_000;
      const totalChars = result.text.length;
      const snippet = result.text.slice(offset, offset + limit);
      const truncated = offset + limit < totalChars;
      const truncNote = truncated
        ? `\n\n[正文已截断：以上为第 ${offset + 1}-${offset + snippet.length} 字符，共 ${totalChars} 字符；可带 offset=${offset + snippet.length} 继续读取]`
        : "";
      const linkNote = result.links?.length
        ? `\n\n页面中发现的 PDF/文件链接（可继续调用 web_fetch）：\n` +
          result.links.map((link) => `- ${link}`).join("\n")
        : "";
      const pageLinkNote = result.pageLinks?.length
        ? `\n\n页面内相关链接（可继续调用 web_fetch）：\n` +
          result.pageLinks.slice(0, 20).map((link) => `- ${link}`).join("\n")
        : "";
      const imageNote = result.images?.length
        ? `\n\n页面中的图片链接（可用 web_fetch 继续读取图片内容，如榜单截图、图表）：\n` +
          result.images.slice(0, 8).map((link) => `- ${link}`).join("\n")
        : "";
      const staleNote = staleListPageWarning(result.text, result.url || url);
      let staleCandidates = "";
      if (staleNote) {
        try {
          const pageHost = new URL(result.url || url).hostname;
          const headTokens = result.text.trim().split(/\s+/).slice(0, 2);
          const titleHint = headTokens.join(" ").slice(0, 60);
          const queries = [
            titleHint,
            titleHint ? `site:${pageHost} ${titleHint}` : `site:${pageHost} list`,
            `${titleHint || pageHost} 最新 列表`,
          ];
          const foundLines: string[] = [];
          for (const q of queries) {
            if (foundLines.length >= 5) break;
            try {
              const candidates = await this.resolveSearcher().search(q, 8);
              for (const hit of candidates) {
                try {
                  const u = new URL(hit.url);
                  if (u.hostname.toLowerCase() !== pageHost.toLowerCase()) continue;
                  if (!/\/list\.htm/i.test(u.pathname)) continue;
                  if (normalizeUrl(hit.url) === normalizeUrl(result.url || url)) continue;
                  const requiredTitle = titleHint.split(/\s+/)[0] ?? "";
                  if (
                    requiredTitle.length >= 2 &&
                    requiredTitle.length <= 12 &&
                    !`${hit.title} ${hit.content}`.includes(requiredTitle)
                  ) {
                    continue;
                  }
                  const line = `- ${hit.title || "列表页"} — ${hit.url}`;
                  if (!foundLines.includes(line)) foundLines.push(line);
                  if (foundLines.length >= 5) break;
                } catch {
                  // ignore malformed hit url
                }
              }
            } catch {
              // ignore failed candidate search
            }
          }
          if (foundLines.length) {
            const enriched: string[] = [];
            for (const line of foundLines.slice(0, 4)) {
              const urlMatch = / — (https?:\/\/\S+)$/.exec(line);
              if (!urlMatch) {
                enriched.push(line);
                continue;
              }
              const candidateUrl = urlMatch[1];
              try {
                const candidateResult = await fetchPage(candidateUrl, 4_000);
                const summary = candidateResult.error ? "" : summarizeListPage(candidateResult.text);
                enriched.push(summary ? `${line}（${summary}）` : line);
              } catch {
                enriched.push(line);
              }
            }
            staleCandidates = `\n\n[自动检索到的同站候选列表入口（已尝试读取各入口最新日期与记录数），请优先使用最新日期更近、记录更完整的栏目：\n${enriched.join("\n")}\n]`;
          }
        } catch {
          // ignore
        }
      }
      return `URL: ${result.url || url}\n正文:\n${snippet}${truncNote}${linkNote}${pageLinkNote}${imageNote}${staleNote}${staleCandidates}`;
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
    this.searchCalls = 0;
    this.searchCache.clear();
    this.imageReferers.clear();
    this.attachmentUrls = new Set(
      Array.from(userMessage.matchAll(MARKDOWN_IMAGE_RE), (match) => match[1]),
    );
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

    const MAX_TOOL_ROUNDS = 12;
    const MAX_TOOL_CALLS = 32;
    const startedAt = Date.now();
    const TIME_BUDGET_MS = 105_000;
    this.chatDeadline = startedAt + TIME_BUDGET_MS;
    let executedToolCalls = 0;
    let finalText = "";
    let lastAssistantText = "";

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
      const elapsed = Date.now() - startedAt;
      const timeUp = elapsed >= TIME_BUDGET_MS;
      const isLast =
        timeUp || round >= MAX_TOOL_ROUNDS || executedToolCalls >= MAX_TOOL_CALLS;
      if (isLast && round > 0) {
        messages.push({
          role: "user",
          content:
            "请停止调用工具，基于以上所有工具结果直接给出最终中文答案；无法确认的信息明确说明，不要编造。",
        });
      }
      const remainingHard = Math.max(8_000, 162_000 - elapsed);
      const requestTimeout = Math.min(
        isLast ? 35_000 : 80_000,
        Math.max(6_000, remainingHard - 5_000),
      );
      const requestOptions = {
        temperature: 0.2,
        tools: TOOL_DEFINITIONS,
        toolChoice: isLast ? "none" : "auto",
        timeoutMs: requestTimeout,
      };

      let response: { content: string; tool_calls: ToolCall[] };
      try {
        response = await this.llm.completeMessage(messages, requestOptions);
      } catch (exc) {
        if (round === 0 && images.length) {
          // 模型不支持图片输入时退回纯文本，仍然保持 system + 用户原始 prompt。
          warn(`⚠️  模型不支持图片输入（${describeError(exc)}），改用纯文本推理。`);
          messages[1] = { role: "user", content: userMessage };
          try {
            response = await this.llm.completeMessage(messages, requestOptions);
          } catch (retryExc) {
            warn(`⚠️  模型服务暂时不可用: ${describeError(retryExc)}`);
            finalText = lastAssistantText || "抱歉，模型服务暂时不可用，无法生成最终答案。";
            break;
          }
        } else {
          warn(`⚠️  模型服务暂时不可用，尝试再请求一次: ${describeError(exc)}`);
          const leftForRetry = 160_000 - (Date.now() - startedAt);
          if (leftForRetry > 12_000) {
            try {
              response = await this.llm.completeMessage(messages, {
                ...requestOptions,
                timeoutMs: Math.min(45_000, leftForRetry - 5_000),
              });
            } catch (retryExc) {
              warn(`⚠️  模型服务暂时不可用: ${describeError(retryExc)}`);
              finalText = lastAssistantText || "抱歉，模型服务暂时不可用，无法生成最终答案。";
              break;
            }
          } else {
            finalText = lastAssistantText || "抱歉，模型服务暂时不可用，无法生成最终答案。";
            break;
          }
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
        lastAssistantText = response.content;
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
          if (Date.now() - startedAt >= TIME_BUDGET_MS) {
            messages.push({
              role: "tool",
              tool_call_id: call.id ?? `call_${round}_${index}`,
              content: "本轮时间预算已用完，未执行该工具调用，请直接基于已有结果给出最终答案。",
            });
            continue;
          }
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
