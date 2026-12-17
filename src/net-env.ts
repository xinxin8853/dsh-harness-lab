/**
 * 网络环境初始化。cli.ts / tui.ts 的第一条 import 必须是这里，
 * 保证在任何 TLS 请求之前完成代理与自定义 CA 的配置。
 *
 * 默认策略：严格验证目标证书，但显式信任 Runner 提供的临时 CA。
 * Runner 可能通过 NODE_EXTRA_CA_CERTS / SSL_CERT_FILE / CURL_CA_BUNDLE /
 * REQUESTS_CA_BUNDLE / SSL_CERT_DIR 中的任意一个传递 CA，这里全部读取。
 */
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import * as tls from "node:tls";
import { Agent, ProxyAgent, fetch as undiciFetch, setGlobalDispatcher } from "undici";
import type { Dispatcher } from "undici";

interface TlsCaApi {
  getCACertificates?: (type?: "default" | "system" | "bundled" | "extra") => string[];
  setDefaultCACertificates?: (certs: string[]) => void;
}

const tlsApi = tls as unknown as TlsCaApi;

/**
 * 默认严格验证 TLS 证书，依赖 NODE_EXTRA_CA_CERTS / SSL_CERT_FILE 等
 * 注入的临时 CA（loadCaBundle 会注入 Node 默认证书存储）。
 */
delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

const CA_ENV_KEYS = [
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
];

export interface NetworkEnvStatus {
  proxyKeys: string[];
  caPath: string;
  caPaths: string[];
  caLoaded: boolean;
  caError: string;
  caCount: number;
  insecureTls: boolean;
  undiciApplied: boolean;
  undiciProxy: string;
  undiciError: string;
}

interface CaBundle {
  pems: string[];
  paths: string[];
  errors: string[];
}

/** 读取所有可能承载临时 CA 的环境变量；SSL_CERT_DIR 按目录读取。 */
function readCaBundle(): CaBundle {
  const pems: string[] = [];
  const paths: string[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();

  const addPem = (pem: string, path: string): void => {
    if (!pem.includes("BEGIN CERTIFICATE")) return;
    if (seen.has(pem)) return;
    seen.add(pem);
    pems.push(pem);
    paths.push(path);
  };

  for (const key of CA_ENV_KEYS) {
    const value = process.env[key];
    if (!value) continue;
    try {
      addPem(readFileSync(value, "utf8"), value);
    } catch (exc) {
      errors.push(`${key}=${value}: ${exc instanceof Error ? exc.message : String(exc)}`);
    }
  }

  const certDir = process.env.SSL_CERT_DIR;
  if (certDir) {
    for (const dir of certDir.split(delimiter)) {
      if (!dir) continue;
      try {
        for (const file of readdirSync(dir)) {
          const full = `${dir.replace(/\/+$/, "")}/${file}`;
          try {
            addPem(readFileSync(full, "utf8"), full);
          } catch {
            // 目录里可能有非证书文件，忽略。
          }
        }
      } catch (exc) {
        errors.push(`SSL_CERT_DIR=${dir}: ${exc instanceof Error ? exc.message : String(exc)}`);
      }
    }
  }

  return { pems, paths, errors };
}

function loadCaBundle(bundle: CaBundle): {
  loaded: boolean;
  error: string;
  count: number;
} {
  if (!bundle.pems.length) {
    return { loaded: false, error: bundle.errors.join("; "), count: 0 };
  }

  // 同时注入 Node 默认 CA 存储，覆盖任何仍在使用原生 http(s) 客户端的路径。
  if (tlsApi.getCACertificates && tlsApi.setDefaultCACertificates) {
    try {
      const current = tlsApi.getCACertificates();
      const additions = bundle.pems.filter((pem) => !current.includes(pem));
      if (additions.length) {
        tlsApi.setDefaultCACertificates([...current, ...additions]);
      }
    } catch {
      // 注入失败时下面的 undici 显式 ca 仍然可用。
    }
  }

  const count = tlsApi.getCACertificates?.().length ?? bundle.pems.length;
  return { loaded: true, error: bundle.errors.join("; "), count };
}

function redactProxy(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "on";
  }
}

function installUndiciFetch(): {
  applied: boolean;
  proxy: string;
  error: string;
} {
  const proxyUrl = proxyUrlFromEnv();
  try {
    const dispatcher = dispatcherFor(proxyUrl);
    setGlobalDispatcher(dispatcher);
    globalThis.fetch = undiciFetch as unknown as typeof fetch;
    return { applied: true, proxy: proxyUrl ? redactProxy(proxyUrl) : "", error: "" };
  } catch (exc) {
    return {
      applied: false,
      proxy: "",
      error: exc instanceof Error ? exc.message : String(exc),
    };
  }
}

/** 拟真浏览器请求头：所有 netFetch 默认携带，避免被目标站或代理按爬虫拦截。 */
export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

export const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent": BROWSER_USER_AGENT,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  "Accept-Encoding": "gzip, deflate, br",
  Connection: "keep-alive",
  "Upgrade-Insecure-Requests": "1",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Sec-Fetch-User": "?1",
  "Cache-Control": "no-cache",
  Pragma: "no-cache",
};

/** 持久化调试日志：Runner 清理临时目录后仍可复盘请求链路。 */
export function netDebugLog(line: string): void {
  try {
    appendFileSync(
      join(homedir(), ".harness-bench", "net-debug.log"),
      `${new Date().toISOString()} [${process.pid}] ${line}\n`,
    );
  } catch {
    // ignore
  }
}

/** 从环境变量读取代理；支持大小写和 ALL_PROXY，缺少协议时补 http://。 */
function proxyUrlFromEnv(): string {
  const raw =
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy ??
    process.env.ALL_PROXY ??
    process.env.all_proxy ??
    "";
  if (!raw) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
}

let cachedProxyUrl = "";
let cachedProxyDispatcher: Dispatcher | null = null;
let directDispatcher: Dispatcher | null = null;

function dispatcherFor(proxyUrl: string): Dispatcher {
  if (!proxyUrl) {
    directDispatcher ??= new Agent();
    return directDispatcher;
  }

  if (cachedProxyUrl === proxyUrl && cachedProxyDispatcher) {
    return cachedProxyDispatcher;
  }

  try {
    // 不传 rejectUnauthorized / checkServerIdentity，使用 Node 默认 TLS 校验；
    // 临时 CA 通过 NODE_EXTRA_CA_CERTS + loadCaBundle 注入默认证书存储。
    cachedProxyDispatcher = new ProxyAgent({ uri: proxyUrl });
    cachedProxyUrl = proxyUrl;
    return cachedProxyDispatcher;
  } catch (exc) {
    console.error(
      "[DEBUG] ProxyAgent 创建失败:",
      exc instanceof Error ? exc.message : String(exc),
    );
    cachedProxyDispatcher = null;
    cachedProxyUrl = "";
    directDispatcher ??= new Agent();
    return directDispatcher;
  }
}

/**
 * 所有 HTTP 请求都通过这个包装器显式携带 dispatcher 与浏览器请求头。
 * 代理地址在调用时从环境变量读取，绝不依赖全局 setGlobalDispatcher。
 */
export function netFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const proxyUrl = proxyUrlFromEnv();
  const dispatcher = dispatcherFor(proxyUrl);
  console.error("[DEBUG] 使用代理:", proxyUrl ? redactProxy(proxyUrl) : "(直连)");
  netDebugLog(`FETCH proxy=${proxyUrl ? redactProxy(proxyUrl) : "(direct)"} url=${String(input)}`);

  const headers = new Headers(init.headers);
  for (const [key, value] of Object.entries(BROWSER_HEADERS)) {
    if (!headers.has(key)) headers.set(key, value);
  }
  return undiciFetch(
    input as Parameters<typeof undiciFetch>[0],
    { ...init, headers, dispatcher } as Parameters<typeof undiciFetch>[1],
  ) as unknown as Promise<Response>;
}

// 必须在模块加载时立即设置，子进程会继承。
process.env.NODE_USE_ENV_PROXY = "1";

const bundle = readCaBundle();
// 让子进程也能通过 Node 的标准变量读到同一份 CA。
if (!process.env.NODE_EXTRA_CA_CERTS && bundle.paths[0]) {
  process.env.NODE_EXTRA_CA_CERTS = bundle.paths[0];
}

const caInfo = loadCaBundle(bundle);
const undici = installUndiciFetch();

export const NETWORK_ENV: NetworkEnvStatus = {
  proxyKeys: ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"].filter(
    (key) => Boolean(process.env[key]),
  ),
  caPath: process.env.NODE_EXTRA_CA_CERTS ?? bundle.paths[0] ?? "",
  caPaths: bundle.paths,
  caLoaded: caInfo.loaded,
  caError: caInfo.error,
  caCount: caInfo.count,
  insecureTls: false,
  undiciApplied: undici.applied,
  undiciProxy: undici.proxy,
  undiciError: undici.error,
};
