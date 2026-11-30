"""fetcher.py —— 抓取网页并提取正文。

URL 来自搜索引擎，属于外部输入，因此安全边界是重点：
- 仅允许 http/https；
- 解析域名并拒绝内网、回环、链路本地等非公网地址，降低 SSRF 风险；
- 手动跟随最多 3 次重定向，每一跳都重新校验；
- 连接/读取超时，单页最多读取 2 MB；
- 只处理 HTML、XHTML、纯文本，其余类型跳过。
"""

from __future__ import annotations

import ipaddress
import re
import socket
from dataclasses import dataclass
from urllib.parse import urljoin, urlsplit

import charset_normalizer
import httpx
from lxml import etree, html

USER_AGENT = "MiniAgent/1.0 (news research)"
MAX_BYTES = 2 * 1024 * 1024
MAX_TEXT_CHARS = 20_000
MAX_REDIRECTS = 3

_TEXT_TYPES = ("text/html", "application/xhtml+xml", "text/plain")


@dataclass(frozen=True)
class FetchResult:
    url: str
    status: int
    text: str
    error: str = ""

    @property
    def ok(self) -> bool:
        return not self.error and bool(self.text)


class UnsafeURLError(ValueError):
    pass


def _assert_public(url: str) -> str:
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https"):
        raise UnsafeURLError(f"不支持的协议: {parts.scheme or '(空)'}")
    host = parts.hostname
    if not host:
        raise UnsafeURLError("URL 缺少主机名")
    port = parts.port or (443 if parts.scheme == "https" else 80)
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise UnsafeURLError(f"域名无法解析: {host}") from exc
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_multicast
            or ip.is_reserved
            or ip.is_unspecified
        ):
            raise UnsafeURLError(f"拒绝访问非公网地址: {ip}")
    return url


def _html_to_text(source: str) -> str:
    try:
        tree = html.fromstring(source)
    except (etree.ParserError, ValueError):
        return source
    for node in tree.xpath("//script|//style|//noscript|//nav|//header|//footer|//aside|//form"):
        node.drop_tree()
    return re.sub(r"\s+", " ", tree.text_content()).strip()


def _decode(body: bytes, content_type: str) -> str:
    match = re.search(r"charset=[\"']?([\w-]+)", content_type, re.IGNORECASE)
    if match:
        encoding = match.group(1)
    else:
        meta = re.search(rb"charset=[\"']?([\w-]+)", body[:2048], re.IGNORECASE)
        encoding = meta.group(1).decode("ascii", "ignore") if meta else ""
    if not encoding:
        detected = charset_normalizer.detect(body)
        encoding = detected.get("encoding") or "utf-8"
    return body.decode(encoding, errors="replace")


def _download(url: str, timeout: float) -> tuple[str, int, str, bytes]:
    current = _assert_public(url)
    limits = httpx.Timeout(timeout, connect=min(timeout, 5.0))
    with httpx.Client(
        headers={"User-Agent": USER_AGENT},
        timeout=limits,
        follow_redirects=False,
    ) as client:
        for _ in range(MAX_REDIRECTS + 1):
            with client.stream("GET", current) as response:
                if response.is_redirect:
                    location = response.headers.get("location")
                    if not location:
                        raise httpx.HTTPError("重定向缺少 Location")
                    current = _assert_public(urljoin(current, location))
                    continue
                body = bytearray()
                for chunk in response.iter_bytes():
                    body.extend(chunk)
                    if len(body) >= MAX_BYTES:
                        break
                return (
                    str(response.url),
                    response.status_code,
                    response.headers.get("content-type", ""),
                    bytes(body),
                )
    raise httpx.HTTPError(f"重定向超过 {MAX_REDIRECTS} 次")


def fetch(url: str, timeout: float = 10.0) -> FetchResult:
    try:
        final_url, status, content_type, body = _download(url, timeout)
    except (UnsafeURLError, httpx.HTTPError, OSError) as exc:
        return FetchResult(url=url, status=0, text="", error=f"{type(exc).__name__}: {exc}")

    lowered = content_type.lower()
    if status >= 400:
        return FetchResult(url=final_url, status=status, text="", error=f"HTTP {status}")
    if not any(kind in lowered for kind in _TEXT_TYPES):
        return FetchResult(
            url=final_url,
            status=status,
            text="",
            error=f"跳过非文本内容: {content_type or '未知'}",
        )

    raw = _decode(body, content_type)
    text = raw if "text/plain" in lowered else _html_to_text(raw)
    return FetchResult(url=final_url, status=status, text=text[:MAX_TEXT_CHARS])


if __name__ == "__main__":
    import sys

    for target in sys.argv[1:]:
        result = fetch(target)
        print(f"[{result.status}] {result.url} -> {len(result.text)} chars {result.error}")
        if result.text:
            print(result.text[:500])
