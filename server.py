#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""免费 API 中心 - FnOS 独立运行版
免费额度看板 + 多家免费模型统一调用，网关直接内置。
只用 Python 3 标准库: http.server + sqlite3 + urllib + json + secrets
监听 127.0.0.1, 端口取环境变量 PORT (默认 18080)。
看板内容每天从 GitHub 快照刷新（后台线程，绝不阻塞监听）。
数据目录: 环境变量 APP_DATA_DIR, fallback TRIM_PKGVAR, 再 fallback ./data。
包内绝不包含任何真实 API key, 密钥由用户装好后在界面里自行添加。
"""
import json
import os
import re
import secrets
import socket
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

PORT = int(os.environ.get("PORT", "18080"))
HOST = "127.0.0.1"

DATA_DIR = (
    os.environ.get("APP_DATA_DIR")
    or os.environ.get("TRIM_PKGVAR")
    or os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
)
DB_PATH = os.path.join(DATA_DIR, "app.db")

HERE = os.path.dirname(os.path.abspath(__file__))
BOARD_PATH = os.path.join(HERE, "board.html")

DB_LOCK = threading.Lock()


def strip_gateway_prefix(path):
    """剥掉飞牛统一网关保留的完整路径前缀。

    网关转发时路径形如 /app/<appname>/api/chat, 本服务只认 /api/chat。
    /app/<appname> 本身按 / 处理; 无前缀的直接访问原样返回。
    """
    if path == "/app" or path.startswith("/app/"):
        rest = path[4:]  # 去掉 "/app", 剩 "/<appname>/..." 或 "/<appname>"
        parts = rest.split("/", 2)
        if len(parts) >= 3:
            stripped = "/" + parts[2]
        else:
            stripped = "/"
        return stripped or "/"
    return path


def socket_path():
    """FnOS 网关 Unix Socket: 本脚本所在目录下的 app.sock。

    app.tgz 解压到应用的 target 目录，本脚本就在 target 里，网关只认
    target/app.sock。路径绝不能来自环境变量：服务启动时 TRIM_APPDEST
    可能为空，之前会把 socket 建到数据目录里，网关找不到（进程活着，
    网关报 Bad Gateway）。
    """
    return os.path.join(os.path.dirname(os.path.abspath(__file__)),
                        "app.sock")


class UnixHTTPServer(ThreadingHTTPServer):
    address_family = socket.AF_UNIX
    daemon_threads = True


def start_unix_server(sock_path):
    """Bind the FnOS gateway Unix socket.

    Returns the server, or None when binding fails (e.g. the path is
    occupied). A failure here must never kill the process: the TCP
    fallback keeps serving and the gateway simply has no route until
    the socket problem is fixed.
    """
    try:
        os.unlink(sock_path)  # 清掉残留的旧 socket
    except FileNotFoundError:
        pass
    except OSError as e:
        print("center-api: cannot remove stale socket %s: %s"
              % (sock_path, e), flush=True)
    try:
        server = UnixHTTPServer(sock_path, Handler)
    except OSError as e:
        print("center-api: cannot bind unix socket %s: %s; continuing "
              "on TCP only" % (sock_path, e), flush=True)
        return None
    try:
        os.chmod(sock_path, 0o666)
    except OSError as e:
        print("center-api: cannot chmod socket %s: %s" % (sock_path, e),
              flush=True)
    return server




# ------------------------------------------------------------- board refresh
# 看板快照刷新逻辑（自看板 server.py 原样搬运）：启动时只读包内快照与磁盘
# 缓存，不联网；监听起来之后才在后台线程首次刷新，并按周期复查。
SNAPSHOT_URL = os.environ.get(
    "BOARD_SNAPSHOT_URL",
    "https://raw.githubusercontent.com/ttksdhz/free-quota-board/main/board.html",
)
try:
    REFRESH_SECS = int(os.environ.get("BOARD_REFRESH_SECS", "86400"))
    if REFRESH_SECS <= 0:
        raise ValueError("refresh interval must be positive")
except ValueError:
    print("board: invalid BOARD_REFRESH_SECS %r, using 86400"
          % os.environ.get("BOARD_REFRESH_SECS"), flush=True)
    REFRESH_SECS = 86400
FETCH_TIMEOUT = 15  # seconds per snapshot fetch attempt

CACHE_NAME = "board-cache.html"


def cache_path():
    return os.path.join(DATA_DIR, CACHE_NAME)


def looks_like_board(content):
    """True when content looks like a complete board HTML document."""
    if not content or len(content) <= 1024:
        return False
    head = content.lstrip(b"\xef\xbb\xbf \t\r\n").lower()
    return head.startswith(b"<!doctype html>")


def fetch_snapshot(url):
    """Fetch the snapshot. Returns bytes on success, None on any failure."""
    req = urllib.request.Request(
        url, headers={"User-Agent": "free-quota-board/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT) as resp:
            if resp.status != 200:
                print("board refresh: upstream HTTP %s from %s"
                      % (resp.status, url), flush=True)
                return None
            content = resp.read()
    except urllib.error.HTTPError as e:
        print("board refresh: upstream HTTP %s from %s"
              % (e.code, url), flush=True)
        return None
    except urllib.error.URLError as e:
        print("board refresh: cannot reach %s: %s" % (url, e.reason),
              flush=True)
        return None
    except (OSError, ValueError) as e:
        print("board refresh: fetch failed for %s: %s" % (url, e),
              flush=True)
        return None
    if not looks_like_board(content):
        print("board refresh: upstream content from %s is not a complete "
              "HTML document (%d bytes), ignoring" % (url, len(content)),
              flush=True)
        return None
    return content


def write_cache_atomic(path, content):
    """Atomically replace the cache file with new content."""
    tmp = "%s.tmp.%d" % (path, os.getpid())
    with open(tmp, "wb") as f:
        f.write(content)
    os.replace(tmp, path)


# --- Served content, guarded by a lock so refresh swaps are atomic. ---
_board_lock = threading.Lock()
_board = None


def get_board():
    with _board_lock:
        return _board


def set_board(content):
    global _board
    with _board_lock:
        _board = content


def load_initial_board():
    """Bundled board.html -> disk cache (first success wins in reverse
    priority: cache overrides bundled). No network at startup."""
    with open(BOARD_PATH, "rb") as f:
        bundled = f.read()
    content = bundled
    source = "bundled board.html"
    try:
        with open(cache_path(), "rb") as f:
            cached = f.read()
        if looks_like_board(cached):
            content = cached
            source = "cache %s" % cache_path()
        else:
            print("board: cache %s is not a complete HTML document, "
                  "ignoring" % cache_path(), flush=True)
    except FileNotFoundError:
        pass
    except OSError as e:
        print("board: cannot read cache %s: %s" % (cache_path(), e),
              flush=True)
    set_board(content)
    print("board: serving %s (%d bytes)" % (source, len(content)),
          flush=True)
    return content


def refresh_once():
    """One refresh attempt: fetch, and on success swap content + cache."""
    content = fetch_snapshot(SNAPSHOT_URL)
    if content is None:
        return False
    current = get_board()
    if current is not None and content == current:
        print("board refresh: upstream unchanged (%d bytes)"
              % len(content), flush=True)
        return True
    try:
        write_cache_atomic(cache_path(), content)
    except OSError as e:
        print("board refresh: fetched new snapshot (%d bytes) but cannot "
              "write cache %s: %s" % (len(content), cache_path(), e),
              flush=True)
        # Still serve the fresh content in memory even if caching failed.
    set_board(content)
    print("board refresh: updated to new snapshot (%d bytes) from %s"
          % (len(content), SNAPSHOT_URL), flush=True)
    return True


def refresh_loop():
    while True:
        time.sleep(REFRESH_SECS)
        try:
            refresh_once()
        except Exception as e:  # never let the refresher thread die
            print("board refresh: unexpected error: %r" % (e,), flush=True)


# ---------------------------------------------------------------- providers
PROVIDERS = {
    "groq": {
        "name": "Groq",
        "base": "https://api.groq.com/openai/v1",
        "models": ["openai/gpt-oss-120b", "openai/gpt-oss-20b",
                   "qwen/qwen3.8-27b", "allam-2-7b"],
        "guide": "Groq 免费层每日刷新, gpt-oss-120b 限速 30/分钟、1000/天。",
        "quota": "免费额度, 每日刷新",
    },
    "siliconflow": {
        "name": "SiliconFlow 硅基流动",
        "base": "https://api.siliconflow.cn/v1",
        "models": ["Qwen/Qwen3-8B", "Qwen/Qwen3.5-4B", "THUDM/GLM-Z1-9B-0414",
                   "deepseek-ai/DeepSeek-R1-0528-Qwen3-8B",
                   "Qwen/Qwen2.5-7B-Instruct", "THUDM/GLM-4-9B-0414",
                   "tencent/Hunyuan-MT-7B"],
        "guide": "新用户赠金, 按量计费, 余额见 /user/info。",
        "quota": "赠金余额, 用完为止",
    },
    "zhipu": {
        "name": "Zhipu 智谱",
        "base": "https://open.bigmodel.cn/api/paas/v4",
        "models": ["glm-4.7-flash", "glm-4-flash", "glm-4v-flash"],
        "guide": "GLM-4.7-Flash 为普惠模型免费调用, 200K 上下文。",
        "quota": "永久免费(普惠模型)",
    },
    "openrouter": {
        "name": "OpenRouter",
        "base": "https://openrouter.ai/api/v1",
        "models": ["openrouter/free",
                   "nvidia/nemotron-3-ultra-550b-a55b:free",
                   "google/gemma-4-31b-it:free"],
        "guide": "带 :free 后缀的模型免费, 需在官网注册后领取免费 key。",
        "quota": "免费模型, 有速率限制",
    },
    "nvidia": {
        "name": "NVIDIA NIM",
        "base": "https://integrate.api.nvidia.com/v1",
        "models": ["z-ai/glm-5.3-flash", "nvidia/nemotron-3-ultra-550b-a55b",
                   "moonshotai/kimi-k3.1-pro"],
        "guide": "NVIDIA Build 免费层, 需 NVIDIA 账号领取 API key。",
        "quota": "免费层",
    },
    "sambanova": {
        "name": "SambaNova",
        "base": "https://api.sambanova.ai/v1",
        "models": ["gpt-oss-120b",
                   "gemma-4-31B-it", "MiniMax-M3.1-Flash"],
        "guide": "SambaNova Cloud 免费层, 注册即得免费额度。",
        "quota": "免费层",
    },
    "gemini": {
        "name": "Google Gemini",
        "base": "https://generativelanguage.googleapis.com/v1beta/openai/",
        "models": ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro"],
        "guide": "Google AI Studio 免费 key, 需先完成 Google 年龄验证。",
        "quota": "免费层, 有速率限制",
    },
    "aliyun": {
        "name": "阿里云百炼",
        "base": "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "models": ["qwen-turbo", "qwen-plus", "qwen-flash"],
        "guide": "阿里云百炼新用户有免费额度, qwen-flash 免费。",
        "quota": "新用户免费额度",
    },
}
PROVIDER_ORDER = ["groq", "siliconflow", "zhipu", "openrouter",
                  "nvidia", "sambanova", "gemini", "aliyun"]

# ------------------------------------------------------- unified routes (20)
# 与原应用 getstate 返回的 20 条路由完全一致: 名字、标签、按顺序的
# 提供商目标列表。主备援链例如 Groq 120B -> 硅基流动 Qwen3-8B -> GLM-Z1-9B。
ROUTES = [
    {"name": "groq-gpt-oss-120b", "label": "groq-gpt-oss-120b \u00b7 Groq \u4e3b\u529b 120B",
     "targets": [("groq", "openai/gpt-oss-120b"),
                 ("siliconflow", "Qwen/Qwen3-8B"),
                 ("siliconflow", "THUDM/GLM-Z1-9B-0414")]},
    {"name": "groq-gpt-oss-20b", "label": "groq-gpt-oss-20b \u00b7 Groq \u5feb\u901f 20B",
     "targets": [("groq", "openai/gpt-oss-20b"),
                 ("siliconflow", "Qwen/Qwen3.5-4B"),
                 ("siliconflow", "Qwen/Qwen2.5-7B-Instruct")]},
    {"name": "groq-qwen3-27b", "label": "groq-qwen3-27b \u00b7 Groq \u901a\u4e49 27B",
     "targets": [("groq", "qwen/qwen3.8-27b"),
                 ("siliconflow", "Qwen/Qwen3-8B"),
                 ("siliconflow", "THUDM/GLM-Z1-9B-0414")]},
    {"name": "sf-qwen3-8b", "label": "sf-qwen3-8b \u00b7 \u7845\u57fa\u6d41\u52a8 \u901a\u4e49 8B",
     "targets": [("siliconflow", "Qwen/Qwen3-8B"),
                 ("siliconflow", "THUDM/GLM-Z1-9B-0414"),
                 ("groq", "openai/gpt-oss-20b")]},
    {"name": "sf-qwen3.5-4b", "label": "sf-qwen3.5-4b \u00b7 \u7845\u57fa\u6d41\u52a8 \u901a\u4e49 3.5 4B",
     "targets": [("siliconflow", "Qwen/Qwen3.5-4B"),
                 ("siliconflow", "Qwen/Qwen2.5-7B-Instruct"),
                 ("groq", "openai/gpt-oss-20b")]},
    {"name": "sf-glm-z1-9b", "label": "sf-glm-z1-9b \u00b7 \u7845\u57fa\u6d41\u52a8 GLM \u63a8\u7406 9B",
     "targets": [("siliconflow", "THUDM/GLM-Z1-9B-0414"),
                 ("groq", "openai/gpt-oss-20b"),
                 ("siliconflow", "Qwen/Qwen3-8B")]},
    {"name": "sf-deepseek-r1-qwen3-8b", "label": "sf-deepseek-r1-qwen3-8b \u00b7 \u7845\u57fa\u6d41\u52a8 R1 \u84b8\u998f",
     "targets": [("siliconflow", "deepseek-ai/DeepSeek-R1-0528-Qwen3-8B"),
                 ("siliconflow", "THUDM/GLM-Z1-9B-0414"),
                 ("groq", "openai/gpt-oss-120b")]},
    {"name": "sf-qwen2.5-7b", "label": "sf-qwen2.5-7b \u00b7 \u7845\u57fa\u6d41\u52a8 \u901a\u4e49 2.5 7B",
     "targets": [("siliconflow", "Qwen/Qwen2.5-7B-Instruct"),
                 ("siliconflow", "Qwen/Qwen3.5-4B"),
                 ("groq", "openai/gpt-oss-20b")]},
    {"name": "openrouter-free", "label": "openrouter-free \u00b7 OpenRouter \u514d\u8d39\u8def\u7531",
     "targets": [("openrouter", "openrouter/free"),
                 ("groq", "openai/gpt-oss-120b"),
                 ("siliconflow", "Qwen/Qwen3-8B")]},
    {"name": "openrouter-qwen3-8b-free", "label": "openrouter-qwen3-8b-free \u00b7 OpenRouter \u901a\u4e49 8B \u514d\u8d39",
     "targets": [("openrouter", "qwen/qwen3-8b:free"),
                 ("siliconflow", "Qwen/Qwen3-8B"),
                 ("groq", "openai/gpt-oss-20b")]},
    {"name": "openrouter-gpt-oss-20b-free", "label": "openrouter-gpt-oss-20b-free \u00b7 OpenRouter GPT-OSS 20B \u514d\u8d39",
     "targets": [("openrouter", "openai/gpt-oss-20b:free"),
                 ("groq", "openai/gpt-oss-20b"),
                 ("siliconflow", "Qwen/Qwen3-8B")]},
    {"name": "nvidia-llama-nemotron", "label": "nvidia-llama-nemotron \u00b7 NVIDIA Nemotron 49B",
     "targets": [("nvidia", "nvidia/llama-3.3-nemotron-super-49b-v1.5"),
                 ("groq", "openai/gpt-oss-120b"),
                 ("siliconflow", "Qwen/Qwen3-8B")]},
    {"name": "nvidia-glm-5.3-flash", "label": "nvidia-glm-5.3-flash \u00b7 NVIDIA GLM-5.3-Flash",
     "targets": [("nvidia", "z-ai/glm-5.3-flash"),
                 ("zhipu", "glm-4-flash"),
                 ("groq", "openai/gpt-oss-20b")]},
    {"name": "sambanova-llama-70b", "label": "sambanova-llama-70b \u00b7 SambaNova Llama 70B",
     "targets": [("sambanova", "Meta-Llama-3.3-70B-Instruct"),
                 ("groq", "openai/gpt-oss-120b"),
                 ("siliconflow", "Qwen/Qwen3-8B")]},
    {"name": "sambanova-gpt-oss-120b", "label": "sambanova-gpt-oss-120b \u00b7 SambaNova GPT-OSS 120B",
     "targets": [("sambanova", "gpt-oss-120b"),
                 ("groq", "openai/gpt-oss-120b"),
                 ("siliconflow", "Qwen/Qwen3-8B")]},
    {"name": "zhipu-glm-4.7-flash", "label": "zhipu-glm-4.7-flash \u00b7 \u667a\u8c31 GLM-4.7-Flash",
     "targets": [("zhipu", "glm-4.7-flash"),
                 ("siliconflow", "Qwen/Qwen3-8B"),
                 ("groq", "openai/gpt-oss-120b")]},
    {"name": "zhipu-glm-4-flash", "label": "zhipu-glm-4-flash \u00b7 \u667a\u8c31 GLM-4-Flash",
     "targets": [("zhipu", "glm-4-flash"),
                 ("groq", "openai/gpt-oss-20b"),
                 ("siliconflow", "Qwen/Qwen3.5-4B")]},
    {"name": "zhipu-glm-4v-flash", "label": "zhipu-glm-4v-flash \u00b7 \u667a\u8c31 GLM-4V-Flash \u89c6\u89c9",
     "targets": [("zhipu", "glm-4v-flash"),
                 ("siliconflow", "Qwen/Qwen3-8B"),
                 ("groq", "openai/gpt-oss-20b")]},
    {"name": "gemini-2.5-flash", "label": "gemini-2.5-flash \u00b7 Gemini 2.5 Flash",
     "targets": [("gemini", "gemini-2.5-flash"),
                 ("openrouter", "openrouter/free"),
                 ("groq", "openai/gpt-oss-120b")]},
    {"name": "aliyun-qwen-turbo", "label": "aliyun-qwen-turbo \u00b7 \u767e\u70bc \u901a\u4e49 Turbo",
     "targets": [("aliyun", "qwen-turbo"),
                 ("siliconflow", "Qwen/Qwen3-8B"),
                 ("groq", "openai/gpt-oss-20b")]},
]

ROUTE_MAP = {r["name"]: r for r in ROUTES}

def _cat(provider, model, display, free_kind, kind, route):
    return {"provider": provider, "model": model, "modelId": model,
            "displayName": display, "freeKind": free_kind, "kind": kind,
            "route": route,
            "quota": PROVIDERS[provider]["quota"]}

# 免费模型目录: 与原应用 getstate 的 catalog 完全一致, 共 29 条。
CATALOG = [
    _cat("groq", "openai/gpt-oss-120b", "GPT-OSS 120B", "\u514d\u8d39\u5c42", "\u5bf9\u8bdd", "groq-gpt-oss-120b"),
    _cat("groq", "openai/gpt-oss-20b", "GPT-OSS 20B", "\u514d\u8d39\u5c42", "\u5bf9\u8bdd", "groq-gpt-oss-20b"),
    _cat("groq", "qwen/qwen3.8-27b", "Qwen3.8 27B", "\u514d\u8d39\u5c42", "\u5bf9\u8bdd", "groq-qwen3-27b"),
    _cat("groq", "allam-2-7b", "ALLaM 2 7B", "\u514d\u8d39\u5c42", "\u5bf9\u8bdd", None),
    _cat("siliconflow", "Qwen/Qwen3-8B", "Qwen3 8B", "\u957f\u671f\u514d\u8d39", "\u5bf9\u8bdd", "sf-qwen3-8b"),
    _cat("siliconflow", "Qwen/Qwen3.5-4B", "Qwen3.5 4B", "\u957f\u671f\u514d\u8d39", "\u5bf9\u8bdd", "sf-qwen3.5-4b"),
    _cat("siliconflow", "Qwen/Qwen2.5-7B-Instruct", "Qwen2.5 7B Instruct", "\u957f\u671f\u514d\u8d39", "\u5bf9\u8bdd", "sf-qwen2.5-7b"),
    _cat("siliconflow", "THUDM/GLM-4-9B-0414", "GLM-4 9B", "\u957f\u671f\u514d\u8d39", "\u5bf9\u8bdd", None),
    _cat("siliconflow", "THUDM/GLM-Z1-9B-0414", "GLM-Z1 9B", "\u957f\u671f\u514d\u8d39", "\u63a8\u7406", "sf-glm-z1-9b"),
    _cat("siliconflow", "deepseek-ai/DeepSeek-R1-0528-Qwen3-8B", "DeepSeek R1 \u84b8\u998f 8B", "\u957f\u671f\u514d\u8d39", "\u63a8\u7406", "sf-deepseek-r1-qwen3-8b"),
    _cat("siliconflow", "tencent/Hunyuan-MT-7B", "\u6df7\u5143\u7ffb\u8bd1 7B", "\u957f\u671f\u514d\u8d39", "\u7ffb\u8bd1", None),
    _cat("zhipu", "glm-4.7-flash", "GLM-4.7-Flash", "\u957f\u671f\u514d\u8d39", "\u5bf9\u8bdd", "zhipu-glm-4.7-flash"),
    _cat("zhipu", "glm-4-flash", "GLM-4-Flash", "\u957f\u671f\u514d\u8d39", "\u5bf9\u8bdd", "zhipu-glm-4-flash"),
    _cat("zhipu", "glm-4v-flash", "GLM-4V-Flash", "\u957f\u671f\u514d\u8d39", "\u89c6\u89c9", "zhipu-glm-4v-flash"),
    _cat("gemini", "gemini-2.5-flash", "Gemini 2.5 Flash", "\u514d\u8d39\u5c42", "\u5bf9\u8bdd", "gemini-2.5-flash"),
    _cat("gemini", "gemini-2.5-flash-lite", "Gemini 2.5 Flash-Lite", "\u514d\u8d39\u5c42", "\u5bf9\u8bdd", None),
    _cat("gemini", "gemini-2.5-pro", "Gemini 2.5 Pro", "\u514d\u8d39\u5c42", "\u5bf9\u8bdd", None),
    _cat("openrouter", "openrouter/free", "\u514d\u8d39\u6a21\u578b\u81ea\u52a8\u8def\u7531", ":free \u514d\u8d39", "\u5bf9\u8bdd", "openrouter-free"),
    _cat("openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free", "Nemotron 3 Ultra 550B", ":free \u514d\u8d39", "\u63a8\u7406", None),
    _cat("openrouter", "google/gemma-4-31b-it:free", "Gemma 4 31B", ":free \u514d\u8d39", "\u5bf9\u8bdd", None),
    _cat("aliyun", "qwen-turbo", "\u901a\u4e49\u5343\u95ee Turbo", "\u65b0\u4eba\u989d\u5ea6", "\u5bf9\u8bdd", "aliyun-qwen-turbo"),
    _cat("aliyun", "qwen-plus", "\u901a\u4e49\u5343\u95ee Plus", "\u65b0\u4eba\u989d\u5ea6", "\u5bf9\u8bdd", None),
    _cat("aliyun", "qwen-flash", "\u901a\u4e49\u5343\u95ee Flash", "\u65b0\u4eba\u989d\u5ea6", "\u5bf9\u8bdd", None),
    _cat("nvidia", "z-ai/glm-5.3-flash", "GLM-5.3-Flash", "\u514d\u8d39\u8bd5\u7528", "\u5bf9\u8bdd", "nvidia-glm-5.3-flash"),
    _cat("nvidia", "nvidia/nemotron-3-ultra-550b-a55b", "Nemotron 3 Ultra 550B", "\u514d\u8d39\u8bd5\u7528", "\u63a8\u7406", None),
    _cat("nvidia", "moonshotai/kimi-k3.1-pro", "Kimi K3.1 Pro", "\u514d\u8d39\u8bd5\u7528", "\u5bf9\u8bdd", None),
    _cat("sambanova", "gpt-oss-120b", "GPT-OSS 120B", "\u514d\u8d39\u5c42", "\u5bf9\u8bdd", "sambanova-gpt-oss-120b"),
    _cat("sambanova", "gemma-4-31B-it", "Gemma 4 31B", "\u514d\u8d39\u5c42", "\u5bf9\u8bdd", None),
    _cat("sambanova", "MiniMax-M3.1-Flash", "MiniMax M3.1 Flash", "\u514d\u8d39\u5c42", "\u5bf9\u8bdd", None),
]



# ------------------------------------------------------------------ database
def _connect():
    os.makedirs(DATA_DIR, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


DB = _connect()


def init_db():
    with DB_LOCK:
        DB.executescript("""
        CREATE TABLE IF NOT EXISTS api_keys (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            provider TEXT NOT NULL,
            label TEXT NOT NULL DEFAULT '',
            key TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS call_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            unified_model TEXT NOT NULL,
            provider TEXT NOT NULL,
            provider_model TEXT NOT NULL,
            status TEXT NOT NULL,
            error TEXT NOT NULL DEFAULT '',
            prompt_tokens INTEGER NOT NULL DEFAULT 0,
            completion_tokens INTEGER NOT NULL DEFAULT 0,
            latency_ms INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS quota_snapshots (
            key_id INTEGER NOT NULL,
            provider TEXT NOT NULL,
            label TEXT NOT NULL DEFAULT '',
            scope TEXT NOT NULL DEFAULT '',
            remaining_requests TEXT,
            limit_requests TEXT,
            remaining_tokens TEXT,
            limit_tokens TEXT,
            balance TEXT,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (key_id, scope)
        );
        CREATE TABLE IF NOT EXISTS settings (
            k TEXT PRIMARY KEY,
            v TEXT NOT NULL
        );
        """)
        DB.commit()


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def mask_key(key):
    if not key:
        return ""
    if len(key) <= 7:
        return key[:3] + "…"
    return key[:3] + "…" + key[-4:]


def get_setting(k):
    row = DB.execute("SELECT v FROM settings WHERE k=?", (k,)).fetchone()
    return row["v"] if row else None


def set_setting(k, v):
    with DB_LOCK:
        DB.execute("INSERT INTO settings(k,v) VALUES(?,?) "
                   "ON CONFLICT(k) DO UPDATE SET v=excluded.v", (k, v))
        DB.commit()


def get_or_create_master_key():
    mk = get_setting("master_key")
    if not mk:
        mk = "sk-unified-" + secrets.token_urlsafe(32)
        set_setting("master_key", mk)
    return mk


def get_keys(provider=None):
    with DB_LOCK:
        if provider:
            rows = DB.execute(
                "SELECT * FROM api_keys WHERE provider=? ORDER BY id",
                (provider,)).fetchall()
        else:
            rows = DB.execute(
                "SELECT * FROM api_keys ORDER BY provider, id").fetchall()
    out = []
    for r in rows:
        out.append({"id": r["id"], "provider": r["provider"],
                    "label": r["label"], "keyMasked": mask_key(r["key"]),
                    "created_at": r["created_at"]})
    return out


def get_key_row(key_id):
    row = DB.execute("SELECT * FROM api_keys WHERE id=?", (key_id,)).fetchone()
    return row


def get_key_for_provider(provider):
    row = DB.execute(
        "SELECT * FROM api_keys WHERE provider=? ORDER BY id LIMIT 1",
        (provider,)).fetchone()
    return row


def log_call(unified_model, provider, provider_model, status, error="",
             prompt_tokens=0, completion_tokens=0, latency_ms=0):
    with DB_LOCK:
        DB.execute(
            "INSERT INTO call_logs(unified_model, provider, provider_model,"
            " status, error, prompt_tokens, completion_tokens, latency_ms,"
            " created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (unified_model, provider, provider_model, status, error,
             prompt_tokens, completion_tokens, latency_ms, now_iso()))
        DB.commit()


def save_quota(key_id, provider, label, scope, headers):
    """从响应头里提取剩余额度并保存快照。"""
    def pick(*names):
        for n in names:
            v = headers.get(n)
            if v is not None:
                return str(v)
        return None
    rem_req = pick("x-ratelimit-remaining-requests",
                   "x-ratelimit-remaining-request", "x-remaining-requests")
    lim_req = pick("x-ratelimit-limit-requests",
                   "x-ratelimit-limit-request", "x-limit-requests")
    rem_tok = pick("x-ratelimit-remaining-tokens",
                   "x-ratelimit-remaining-token", "x-remaining-tokens")
    lim_tok = pick("x-ratelimit-limit-tokens",
                   "x-ratelimit-limit-token", "x-limit-tokens")
    if rem_req is None and lim_req is None and rem_tok is None and lim_tok is None:
        return
    with DB_LOCK:
        DB.execute(
            "INSERT INTO quota_snapshots(key_id, provider, label, scope,"
            " remaining_requests, limit_requests, remaining_tokens,"
            " limit_tokens, balance, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)"
            " ON CONFLICT(key_id, scope) DO UPDATE SET"
            " remaining_requests=excluded.remaining_requests,"
            " limit_requests=excluded.limit_requests,"
            " remaining_tokens=excluded.remaining_tokens,"
            " limit_tokens=excluded.limit_tokens,"
            " updated_at=excluded.updated_at",
            (key_id, provider, label, scope or "chat",
             rem_req, lim_req, rem_tok, lim_tok, None, now_iso()))
        DB.commit()


def get_quotas():
    with DB_LOCK:
        rows = DB.execute(
            "SELECT * FROM quota_snapshots ORDER BY provider, key_id").fetchall()
    return [dict(r) for r in rows]


def get_logs(limit=100):
    with DB_LOCK:
        rows = DB.execute(
            "SELECT * FROM call_logs ORDER BY id DESC LIMIT ?",
            (limit,)).fetchall()
    return [dict(r) for r in rows]


# ------------------------------------------------------------------ http out
def http_json(base, path, key, payload=None, method="GET", timeout=30):
    """调提供商 OpenAI 兼容接口, 返回 (status, headers_dict, parsed_json_or_text)。"""
    url = base.rstrip("/") + path
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", "Bearer " + key)
    req.add_header("Content-Type", "application/json")
    if payload is not None and "openrouter" in base:
        req.add_header("HTTP-Referer", "http://localhost")
        req.add_header("X-Title", "mian-fei-api-zhong-xin")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", "replace")
            headers = {k.lower(): v for k, v in resp.headers.items()}
            try:
                return resp.status, headers, json.loads(body)
            except json.JSONDecodeError:
                return resp.status, headers, {"raw": body}
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        headers = {k.lower(): v for k, v in (e.headers or {}).items()}
        try:
            return e.code, headers, json.loads(body)
        except json.JSONDecodeError:
            return e.code, headers, {"raw": body, "error": body[:500]}
    except Exception as e:  # 超时 / DNS / 连接失败等, 不崩溃
        return 0, {}, {"error": str(e)}


def provider_error_text(parsed):
    if isinstance(parsed, dict):
        err = parsed.get("error")
        if isinstance(err, dict):
            return str(err.get("message") or err.get("code") or err)
        if isinstance(err, str):
            return err
        if parsed.get("message"):
            return str(parsed["message"])
        if parsed.get("raw"):
            return str(parsed["raw"])[:300]
        if parsed.get("error"):
            return str(parsed["error"])[:300]
    return "未知错误"


def try_route(unified_model, messages):
    """按路由 targets 顺序逐个尝试, 返回 (ok, result_dict, attempts)。"""
    route = ROUTE_MAP[unified_model]
    attempts = []
    for provider, provider_model in route["targets"]:
        key_row = get_key_for_provider(provider)
        if key_row is None:
            attempts.append({"provider": provider, "model": provider_model,
                             "ok": False,
                             "error": "未添加 %s 的密钥" % PROVIDERS[provider]["name"]})
            continue
        base = PROVIDERS[provider]["base"]
        t0 = time.time()
        status, headers, parsed = http_json(
            base, "/chat/completions", key_row["key"],
            {"model": provider_model, "messages": messages, "stream": False},
            method="POST", timeout=60)
        latency_ms = int((time.time() - t0) * 1000)
        if status == 200 and isinstance(parsed, dict) and parsed.get("choices"):
            usage = parsed.get("usage") or {}
            pt = int(usage.get("prompt_tokens") or 0)
            ct = int(usage.get("completion_tokens") or 0)
            save_quota(key_row["id"], provider, key_row["label"],
                       "chat", headers)
            log_call(unified_model, provider, provider_model, "ok",
                     prompt_tokens=pt, completion_tokens=ct,
                     latency_ms=latency_ms)
            content = ""
            try:
                content = parsed["choices"][0]["message"].get("content") or ""
            except (KeyError, IndexError, TypeError):
                content = ""
            attempts.append({"provider": provider, "model": provider_model,
                             "ok": True, "latency_ms": latency_ms})
            return True, {"provider": provider,
                          "providerName": PROVIDERS[provider]["name"],
                          "model": provider_model,
                          "content": content,
                          "prompt_tokens": pt, "completion_tokens": ct,
                          "latency_ms": latency_ms}, attempts
        err = provider_error_text(parsed)
        if status == 0:
            err = "连接失败: " + err
        else:
            err = "HTTP %s: %s" % (status, err)
        log_call(unified_model, provider, provider_model, "error", error=err,
                 latency_ms=latency_ms)
        attempts.append({"provider": provider, "model": provider_model,
                         "ok": False, "error": err})
    summary = "；".join("%s(%s): %s" % (a["provider"], a["model"], a["error"])
                        for a in attempts)
    return False, {"error": "全部提供商均失败: " + summary}, attempts




# ------------------------------------------------------------------ handlers
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 静默, 不刷日志
        pass

    # -- helpers ------------------------------------------------------
    def _send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(self, body, content_type, status=200):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length > 0 else b""
        if not raw:
            return {}
        try:
            obj = json.loads(raw.decode("utf-8"))
            return obj if isinstance(obj, dict) else {}
        except (json.JSONDecodeError, UnicodeDecodeError):
            return {}

    def _getstate(self):
        mk = get_or_create_master_key()
        guides = {pid: {"name": PROVIDERS[pid]["name"],
                        "guide": PROVIDERS[pid]["guide"],
                        "quota": PROVIDERS[pid]["quota"],
                        "models": PROVIDERS[pid]["models"]}
                  for pid in PROVIDER_ORDER}
        return {
            "ok": True,
            "keys": get_keys(),
            "catalog": CATALOG,
            "routes": [{"name": r["name"], "label": r["label"],
                        "targets": [{"provider": p, "model": m}
                                    for p, m in r["targets"]]}
                       for r in ROUTES],
            "guides": guides,
            "quota": get_quotas(),
            "logs": get_logs(100),
            "masterKeyMasked": mask_key(mk),
        }

    # -- routing ------------------------------------------------------
    def do_GET(self):
        parsed = urlparse(self.path)
        path = strip_gateway_prefix(parsed.path.rstrip("/") or "/")
        if path == "/healthz":
            self._send_json({"status": "ok"})
        elif path == "/":
            self._serve_file("home.html")
        elif path == "/board":
            self._serve_board()
        elif path in ("/console", "/index.html"):
            self._serve_file("index.html")
        elif path == "/api/getstate":
            self._send_json(self._getstate())
        elif path == "/v1/models":
            self._v1_models()
        else:
            self._send_json({"ok": False, "error": "未找到: " + path}, 404)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = strip_gateway_prefix(parsed.path.rstrip("/") or "/")
        body = self._read_json()
        if path == "/api/addkey":
            self._addkey(body)
        elif path == "/api/deletekey":
            self._deletekey(body)
        elif path == "/api/testkey":
            self._testkey(body)
        elif path == "/api/listlivemodels":
            self._list_live_models(body)
        elif path == "/api/refreshquota":
            self._refresh_quota(body)
        elif path == "/api/chat":
            self._chat(body)
        elif path == "/api/masterkey":
            self._masterkey(body)
        elif path == "/v1/chat/completions":
            self._v1_chat(body)
        else:
            self._send_json({"ok": False, "error": "未找到: " + path}, 404)

    # -- static -------------------------------------------------------
    def _serve_file(self, name):
        file_path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                 name)
        try:
            with open(file_path, "rb") as f:
                data = f.read()
        except OSError:
            self._send_json({"ok": False, "error": name + " 缺失"}, 500)
            return
        self._send_bytes(data, "text/html; charset=utf-8")

    def _serve_board(self):
        board = get_board()
        if board is None:
            self._send_json({"ok": False, "error": "看板尚未加载"}, 500)
            return
        self._send_bytes(board, "text/html; charset=utf-8")

    # -- /api/* -------------------------------------------------------
    def _addkey(self, body):
        provider = str(body.get("provider") or "").strip()
        label = str(body.get("label") or "").strip()
        # 粘贴密钥时自动去掉全部空白字符(原应用硅基流动密钥带空格导致校验失败)
        key = re.sub(r"\s+", "", str(body.get("key") or ""))
        if provider not in PROVIDERS:
            self._send_json({"ok": False, "error": "未知提供商: " + provider})
            return
        if not key:
            self._send_json({"ok": False, "error": "密钥不能为空"})
            return
        if not label:
            label = PROVIDERS[provider]["name"]
        with DB_LOCK:
            cur = DB.execute(
                "INSERT INTO api_keys(provider, label, key, created_at)"
                " VALUES(?,?,?,?)",
                (provider, label, key, now_iso()))
            DB.commit()
            key_id = cur.lastrowid
        self._send_json({"ok": True, "id": key_id, "keys": get_keys()})

    def _deletekey(self, body):
        try:
            key_id = int(body.get("id"))
        except (TypeError, ValueError):
            self._send_json({"ok": False, "error": "id 无效"})
            return
        with DB_LOCK:
            DB.execute("DELETE FROM api_keys WHERE id=?", (key_id,))
            DB.execute("DELETE FROM quota_snapshots WHERE key_id=?", (key_id,))
            DB.commit()
        self._send_json({"ok": True, "keys": get_keys()})

    def _testkey(self, body):
        try:
            key_id = int(body.get("id"))
        except (TypeError, ValueError):
            self._send_json({"ok": False, "error": "id 无效"})
            return
        row = get_key_row(key_id)
        if row is None:
            self._send_json({"ok": False, "error": "密钥不存在"})
            return
        base = PROVIDERS[row["provider"]]["base"]
        status, _h, parsed = http_json(base, "/models", row["key"],
                                       timeout=30)
        if status == 200 and isinstance(parsed, dict) and parsed.get("data") is not None:
            count = len(parsed["data"])
            self._send_json({"ok": True, "available": True,
                             "modelCount": count,
                             "message": "可用, 可见 %d 个模型" % count})
        else:
            self._send_json({"ok": True, "available": False,
                             "modelCount": 0,
                             "message": "不可用: " + provider_error_text(parsed),
                             "status": status})

    def _list_live_models(self, body):
        try:
            key_id = int(body.get("id"))
        except (TypeError, ValueError):
            self._send_json({"ok": False, "error": "id 无效"})
            return
        row = get_key_row(key_id)
        if row is None:
            self._send_json({"ok": False, "error": "密钥不存在"})
            return
        base = PROVIDERS[row["provider"]]["base"]
        status, _h, parsed = http_json(base, "/models", row["key"],
                                       timeout=30)
        if status == 200 and isinstance(parsed, dict) and parsed.get("data") is not None:
            catalog_models = set(PROVIDERS[row["provider"]]["models"])
            models = []
            for item in parsed["data"]:
                mid = item.get("id") if isinstance(item, dict) else str(item)
                if mid:
                    models.append({"id": mid, "inCatalog": mid in catalog_models})
            self._send_json({"ok": True, "models": models})
        else:
            self._send_json({"ok": False,
                             "error": "获取失败: " + provider_error_text(parsed),
                             "status": status})

    def _refresh_quota(self, body):
        try:
            key_id = int(body.get("id"))
        except (TypeError, ValueError):
            self._send_json({"ok": False, "error": "id 无效"})
            return
        row = get_key_row(key_id)
        if row is None:
            self._send_json({"ok": False, "error": "密钥不存在"})
            return
        provider = row["provider"]
        if provider == "siliconflow":
            status, _h, parsed = http_json(
                PROVIDERS[provider]["base"], "/user/info", row["key"],
                timeout=30)
            if status == 200 and isinstance(parsed, dict):
                data = parsed.get("data") or parsed
                balance = data.get("balance")
                if balance is None:
                    balance = data.get("totalBalance")
                total = data.get("totalBalance")
                with DB_LOCK:
                    DB.execute(
                        "INSERT INTO quota_snapshots(key_id, provider, label,"
                        " scope, balance, updated_at) VALUES(?,?,?,?,?,?)"
                        " ON CONFLICT(key_id, scope) DO UPDATE SET"
                        " balance=excluded.balance,"
                        " updated_at=excluded.updated_at",
                        (key_id, provider, row["label"], "balance",
                         str(balance) if balance is not None else None,
                         now_iso()))
                    DB.commit()
                self._send_json({"ok": True, "balance": balance,
                                 "totalBalance": total,
                                 "message": "余额: %s" % balance})
            else:
                self._send_json({"ok": False,
                                 "error": "刷新失败: "
                                 + provider_error_text(parsed)})
        else:
            self._send_json({
                "ok": True,
                "message": "%s 的额度来自调用响应头(x-ratelimit-* / "
                           "x-remaining-*), 聊天调用后自动记录; "
                           "无单独查询接口。" % PROVIDERS[provider]["name"]})

    def _chat(self, body):
        model = str(body.get("model") or "").strip()
        messages = body.get("messages")
        if model not in ROUTE_MAP:
            self._send_json({"ok": False, "error": "未知统一模型: " + model})
            return
        if not isinstance(messages, list) or not messages:
            self._send_json({"ok": False, "error": "messages 不能为空"})
            return
        ok, result, attempts = try_route(model, messages)
        if ok:
            self._send_json({"ok": True, "model": model, **result,
                             "attempts": attempts})
        else:
            self._send_json({"ok": False, "model": model, **result,
                             "attempts": attempts})

    def _masterkey(self, body):
        action = str(body.get("action") or "").strip()
        if action == "show":
            self._send_json({"ok": True,
                             "masterKey": get_or_create_master_key()})
        elif action == "regenerate":
            mk = "sk-unified-" + secrets.token_urlsafe(32)
            set_setting("master_key", mk)
            self._send_json({"ok": True, "masterKey": mk,
                             "masterKeyMasked": mask_key(mk)})
        elif action == "masked":
            mk = get_or_create_master_key()
            self._send_json({"ok": True, "masterKeyMasked": mask_key(mk)})
        else:
            self._send_json({"ok": False,
                             "error": "未知 action: " + action})


    # -- OpenAI compatible /v1/* --------------------------------------
    def _check_master_key(self):
        auth = self.headers.get("Authorization") or ""
        if not auth.startswith("Bearer "):
            return False
        return secrets.compare_digest(auth[7:].strip(),
                                      get_or_create_master_key())

    def _v1_models(self):
        if not self._check_master_key():
            self._send_json({"error": {"message": "无效的统一总 key",
                                       "type": "invalid_request_error",
                                       "code": "invalid_api_key"}}, 401)
            return
        self._send_json({
            "object": "list",
            "data": [{"id": r["name"], "object": "model",
                      "created": 0, "owned_by": "unified"}
                     for r in ROUTES]})

    def _v1_chat(self, body):
        if not self._check_master_key():
            self._send_json({"error": {"message": "无效的统一总 key",
                                       "type": "invalid_request_error",
                                       "code": "invalid_api_key"}}, 401)
            return
        model = str(body.get("model") or "").strip()
        messages = body.get("messages")
        if model not in ROUTE_MAP:
            self._send_json({"error": {"message": "未知模型: " + model,
                                       "type": "invalid_request_error",
                                       "code": "model_not_found"}}, 404)
            return
        if not isinstance(messages, list) or not messages:
            self._send_json({"error": {"message": "messages 不能为空",
                                       "type": "invalid_request_error",
                                       "code": "invalid_request"}}, 400)
            return
        ok, result, _attempts = try_route(model, messages)
        if not ok:
            self._send_json({"error": {"message": result.get("error", "调用失败"),
                                       "type": "server_error",
                                       "code": "all_providers_failed"}}, 502)
            return
        self._send_json({
            "id": "chatcmpl-" + secrets.token_hex(12),
            "object": "chat.completion",
            "created": int(time.time()),
            "model": model,
            "choices": [{"index": 0,
                         "message": {"role": "assistant",
                                     "content": result["content"]},
                         "finish_reason": "stop"}],
            "usage": {"prompt_tokens": result["prompt_tokens"],
                      "completion_tokens": result["completion_tokens"],
                      "total_tokens": result["prompt_tokens"]
                      + result["completion_tokens"]},
        })


def main():
    init_db()
    get_or_create_master_key()
    load_initial_board()
    # 1. Unix Socket first: it is the FnOS gateway route. A bind failure
    #    only logs; the TCP fallback below keeps serving.
    sock_path = socket_path()
    unix_server = start_unix_server(sock_path)
    unix_thread = None
    if unix_server is not None:
        print("center-api listening on unix:%s data=%s"
              % (sock_path, DATA_DIR), flush=True)
        unix_thread = threading.Thread(target=unix_server.serve_forever,
                                       daemon=True)
        unix_thread.start()
    # 2. TCP fallback, guarded: a leftover process holding the port (e.g.
    #    after an overlay install) must not kill the whole process.
    tcp_server = None
    try:
        tcp_server = ThreadingHTTPServer((HOST, PORT), Handler)
    except OSError as e:
        print("center-api: cannot bind TCP %s:%d: %s; serving on Unix "
              "socket only" % (HOST, PORT, e), flush=True)
    if tcp_server is not None:
        print("center-api listening on %s:%d data=%s"
              % (HOST, PORT, DATA_DIR), flush=True)
    # 3. Snapshot refresh only after both listeners are up, and the first
    #    fetch in its own thread, so a slow/unreachable upstream can never
    #    delay serving.
    refresher = threading.Thread(target=refresh_loop, daemon=True)
    refresher.start()
    print("board: auto-refresh every %d seconds from %s"
          % (REFRESH_SECS, SNAPSHOT_URL), flush=True)
    threading.Thread(target=refresh_once, daemon=True).start()
    # 4. Keep the process alive on whichever listener(s) survived. If
    #    both failed there is nothing to serve, so exit.
    try:
        if tcp_server is not None:
            tcp_server.serve_forever()
        elif unix_thread is not None:
            unix_thread.join()
        else:
            print("center-api: no listener could be started, exiting",
                  flush=True)
    except KeyboardInterrupt:
        pass
    finally:
        if tcp_server is not None:
            tcp_server.shutdown()
            tcp_server.server_close()
        if unix_server is not None:
            unix_server.shutdown()
            unix_server.server_close()
            try:
                os.unlink(sock_path)
            except OSError:
                pass


if __name__ == "__main__":
    main()
