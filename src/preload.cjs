// 由 node -r 加载，必须早于 ts-node 和所有应用模块执行。
// 使用 undici 显式接管所有 fetch / 并发抓取请求；
// TLS 校验保持开启，依赖 NODE_EXTRA_CA_CERTS 注入的临时 CA。
process.env.NODE_USE_ENV_PROXY = "1";

try {
  const undici = require("undici");
  const proxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    "";

  let dispatcher;
  try {
    dispatcher = proxy ? new undici.ProxyAgent({ uri: proxy }) : new undici.Agent();
  } catch {
    dispatcher = new undici.Agent();
  }

  try {
    const url = new URL(proxy);
    console.error("[DEBUG] 使用代理:", proxy ? `${url.protocol}//${url.host}` : "(直连)");
  } catch {
    console.error("[DEBUG] 使用代理:", proxy ? "(on)" : "(直连)");
  }

  undici.setGlobalDispatcher(dispatcher);
  globalThis.fetch = undici.fetch;
} catch {
  // undici 不可用时退回原生 fetch（Node 默认会读取 NODE_EXTRA_CA_CERTS）。
}
