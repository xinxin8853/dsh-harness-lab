"""sources.py —— 来源质量控制策略。

两层策略：
1. 硬过滤：社媒、UGC、聚合卡片等噪音直接丢弃；
2. 软排序：一手/权威来源优先，其余按相关性分数排队。
"""

from __future__ import annotations

import re
from urllib.parse import urlsplit

BLOCKED_DOMAINS = {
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
}

TRUSTED_DOMAINS = {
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
}

# 这些海外权威媒体普遍启用 Cloudflare、付费墙或地区限制，正文抓取成功率极低。
# 对它们直接使用 Tavily 摘要，避免在注定失败的请求上浪费时间。
SUMMARY_ONLY_DOMAINS = {
    "apnews.com",
    "bbc.com",
    "bbc.co.uk",
    "bloomberg.com",
    "businessinsider.com",
    "cnbc.com",
    "cnn.com",
    "economist.com",
    "forbes.com",
    "ft.com",
    "nytimes.com",
    "reuters.com",
    "scmp.com",
    "theguardian.com",
    "theverge.com",
    "technologyreview.com",
    "washingtonpost.com",
    "wired.com",
    "wsj.com",
}


def domain_of(url: str) -> str:
    host = urlsplit(url).netloc.lower()
    host = host.rsplit("@", 1)[-1].split(":", 1)[0]
    return host[4:] if host.startswith("www.") else host


def _matches(domain: str, candidates: set[str]) -> bool:
    return any(domain == item or domain.endswith("." + item) for item in candidates)


def is_blocked(domain: str) -> bool:
    return _matches(domain, BLOCKED_DOMAINS)


def source_weight(domain: str) -> int:
    """0 表示权威来源，1 表示普通来源；用于排序。"""
    return 0 if _matches(domain, TRUSTED_DOMAINS) else 1


def is_summary_only_domain(domain: str) -> bool:
    """是否跳过正文抓取、直接使用 Tavily 摘要（反爬 / 付费墙站点）。"""
    return _matches(domain, SUMMARY_ONLY_DOMAINS)


_LISTING_RE = re.compile(
    r"/(?:keywords?|tags?|topics?|search|category|categories)/[^/]+/?$",
    re.IGNORECASE,
)


def is_listing_page(url: str) -> bool:
    """识别关键词聚合页、标签页、搜索结果页等非文章页面。"""
    path = urlsplit(url).path
    if path.strip("/") == "":
        return True
    return bool(_LISTING_RE.search(path))
