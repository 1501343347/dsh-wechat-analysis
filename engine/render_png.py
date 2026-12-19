#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""wechat-analysis 报告长图渲染脚本。

用 Playwright（Chromium，失败时回退 Edge）打开本地单文件 HTML 报告，
按整页滚动高度输出一张 PNG 长图；当整页过高时分段 clip 截图，再用 Pillow
拼接，避免单次截图触及浏览器纹理尺寸上限。

必须使用装有 playwright 与 Pillow 的渲染用 Python 运行，例如（替换为实际 python 路径）：
    <python-with-playwright> render_png.py ^
        --html report.html --png report.png --meta render_meta.json ^
        [--width 900] [--scale 1.5]

成功退出码 0，stdout 打印一行 JSON；失败非零退出并在 stderr 输出中文原因。
meta 记录 {ok, width, height, pngWidth, pngHeight, scale, ...}：
  width/height 为 CSS 像素（height 取自整页滚动高度），
  pngWidth/pngHeight 为最终 PNG 的像素尺寸。
"""
from __future__ import annotations

import argparse
import io
import json
import math
import os
import re
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import unquote, urlparse

# 单次截图允许的最大设备像素高度（Chromium 纹理上限保守取值）
MAX_CHUNK_DEVICE_PX = 8000
DEFAULT_VIEWPORT_HEIGHT = 900
# 等待模板自检标记 data-analysis-ready="1" 的上限；超时（旧报告/脚本报错）也继续渲染
READY_TIMEOUT_MS = 1500
CHROMIUM_ARGS = [
    "--hide-scrollbars",
    "--force-color-profile=srgb",
    "--disable-gpu",
    "--font-render-hinting=none",
]

EDGE_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


class RenderError(Exception):
    """带中文说明的可预期错误。"""


class ZhArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # type: ignore[override]
        raise RenderError(
            "参数错误：%s（用法：render_png.py --html <html路径或file URL> --png <out.png> --meta <meta.json> [--width 900] [--scale 1.5]）"
            % message
        )


def _reconfig_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        except Exception:
            pass


def out_json(payload: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def write_meta(path_text: str, meta: Dict[str, Any]) -> None:
    if not path_text or not str(path_text).strip():
        return
    path = Path(path_text)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def resolve_html_url(html_arg: str) -> Tuple[str, str]:
    """把 --html 参数（本地路径 / file:// URL / http(s) URL）规整为可加载 URL。"""
    text = (html_arg or "").strip().strip('"')
    if not text:
        raise RenderError("--html 不能为空，请提供 HTML 文件路径或 file:// URL。")
    low = text.lower()
    if low.startswith("http://") or low.startswith("https://"):
        return text, text
    if low.startswith("file:"):
        parsed = urlparse(text)
        raw = unquote(parsed.path or "")
        if re.match(r"^/[A-Za-z]:", raw):
            raw = raw[1:]
        if parsed.netloc and parsed.netloc.lower() != "localhost":
            raw = "//" + parsed.netloc + raw
        path = Path(raw.replace("/", os.sep))
        if not path.is_file():
            raise RenderError("找不到 --html 指向的本地文件：%s" % path)
        return path.resolve().as_uri(), str(path.resolve())
    path = Path(text)
    if not path.is_file():
        raise RenderError("找不到 --html 指向的文件：%s" % path)
    return path.resolve().as_uri(), str(path.resolve())


def launch_browser(playwright: Any) -> Tuple[Any, str]:
    """依次尝试 Playwright 自带 Chromium、系统 Edge（channel / 可执行路径）。"""
    attempts: List[Tuple[str, Dict[str, Any]]] = [
        ("chromium", {}),
        ("msedge-channel", {"channel": "msedge"}),
    ]
    for candidate in EDGE_CANDIDATES:
        if Path(candidate).is_file():
            attempts.append(("msedge-exe", {"executable_path": candidate}))
    errors: List[str] = []
    for name, kwargs in attempts:
        try:
            browser = playwright.chromium.launch(headless=True, args=CHROMIUM_ARGS, **kwargs)
            return browser, name
        except Exception as exc:  # noqa: BLE001
            errors.append("%s: %s" % (name, str(exc).splitlines()[0][:160]))
    raise RenderError("无法启动无头浏览器（已尝试：%s）。" % "；".join(errors))


def wait_page_ready(page: Any) -> None:
    """等待网络空闲、字体就绪与页面自检标记；非关键等待失败不阻断。

    模板的 wa-interactions 脚本完成增强（图表提示、复制、折叠、成员定位、打印钩子）后
    会把 body 的 data-analysis-ready 置为 1。这里只做有界等待：旧报告没有该标记或脚本
    报错时，最多等 READY_TIMEOUT_MS 就继续，后面的截图前清理仍会兜底展开折叠内容。
    """
    try:
        page.wait_for_load_state("load", timeout=30000)
    except Exception:  # noqa: BLE001
        pass
    try:
        page.wait_for_load_state("networkidle", timeout=8000)
    except Exception:  # noqa: BLE001
        pass
    try:
        page.evaluate(
            "() => (document.fonts && document.fonts.ready) ? document.fonts.ready.then(() => true) : true"
        )
    except Exception:  # noqa: BLE001
        pass
    try:
        page.wait_for_function(
            "() => document.body && document.body.getAttribute('data-analysis-ready') === '1'",
            timeout=READY_TIMEOUT_MS,
        )
    except Exception:  # noqa: BLE001
        pass
    page.wait_for_timeout(300)


def measure_page(page: Any) -> Tuple[int, int, bool]:
    info = page.evaluate(
        """() => {
            const doc = document.documentElement;
            const body = document.body || doc;
            const h = Math.max(
                doc.scrollHeight, doc.offsetHeight, doc.clientHeight,
                body.scrollHeight, body.offsetHeight, body.clientHeight
            );
            const w = Math.max(doc.scrollWidth, body.scrollWidth);
            const cw = doc.clientWidth || window.innerWidth;
            return { h: Math.round(h), w: Math.round(w), cw: Math.round(cw) };
        }"""
    )
    height = int(info.get("h") or 0)
    scroll_w = int(info.get("w") or 0)
    client_w = int(info.get("cw") or 0)
    if height <= 0:
        raise RenderError("页面高度为 0，无法截图。")
    overflow_x = scroll_w > client_w + 1 if client_w > 0 else False
    return height, scroll_w, overflow_x


def prepare_for_screenshot(page: Any) -> Dict[str, Any]:
    """截图前把已增强的 HTML 临时还原为“纯文档”，返回清理统计（不写回 HTML，无需恢复）。

    1) 移除全部交互控件/浮层：工具条、复制/收起按钮、图表提示、toast；
    2) 展开 <details> 与脚本折叠内容（移除 hidden / data-wa-collapsed），与打印前 beforeprint 一致；
    3) 注入兜底样式屏蔽可能残留的控件与高亮，等两帧布局稳定后由调用方重新量高再截图。
    """
    script = r"""async () => {
        const doc = document;
        const SELECTORS = ['.wa-toolbar', '.wa-card-actions', '.wa-btn', '.wa-chart-tip', '.wa-toast'];
        const removed = {};
        for (const sel of SELECTORS) {
            const nodes = Array.from(doc.querySelectorAll(sel));
            removed[sel] = nodes.length;
            for (const n of nodes) {
                if (n.parentNode) n.parentNode.removeChild(n);
            }
        }
        let detailsOpened = 0;
        for (const d of Array.from(doc.querySelectorAll('details'))) {
            if (!d.open) {
                d.open = true;
                detailsOpened += 1;
            }
        }
        const hiddenShown = Array.from(doc.querySelectorAll('[hidden]'));
        for (const n of hiddenShown) n.removeAttribute('hidden');
        const foldsShown = Array.from(doc.querySelectorAll('[data-wa-collapsed]'));
        for (const n of foldsShown) n.removeAttribute('data-wa-collapsed');
        for (const n of Array.from(doc.querySelectorAll('[aria-describedby="wa-chart-tip"]'))) {
            n.removeAttribute('aria-describedby');
        }
        for (const n of Array.from(doc.querySelectorAll('.wa-card-flash'))) {
            n.classList.remove('wa-card-flash');
        }
        if (doc.activeElement && typeof doc.activeElement.blur === 'function') doc.activeElement.blur();
        const style = doc.createElement('style');
        style.id = 'wa-render-cleanup';
        style.textContent = '.wa-toolbar,.wa-card-actions,.wa-btn,.wa-chart-tip,.wa-toast{display:none!important}'
            + '.wa-card-flash{animation:none!important;box-shadow:none!important}';
        (doc.head || doc.documentElement).appendChild(style);
        await new Promise(function (resolve) {
            requestAnimationFrame(function () {
                requestAnimationFrame(function () { resolve(true); });
            });
        });
        return {
            removed: removed,
            detailsOpened: detailsOpened,
            hiddenShown: hiddenShown.length,
            foldsShown: foldsShown.length,
            leftover: doc.querySelectorAll(SELECTORS.join(',')).length,
        };
    }"""
    info = page.evaluate(script)
    return info if isinstance(info, dict) else {}


def chunk_plan(total_css: int, scale: float, chunk_css: float) -> List[Tuple[float, float]]:
    """返回 [(y_css, h_css), ...] 分段清单；每段高度乘 scale 后接近整数。"""
    spans: List[Tuple[float, float]] = []
    y = 0.0
    total = float(total_css)
    while y < total - 1e-9:
        h = min(chunk_css, total - y)
        # 让最后一段的设备像素高度尽量落在整数上
        spans.append((round(y, 4), round(h, 4)))
        y += h
    return spans


def render_with_browser(
    url: str,
    width: int,
    scale: float,
) -> Tuple[Any, Dict[str, Any]]:
    """返回 (PIL.Image, info)。"""
    from PIL import Image
    from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        browser, engine = launch_browser(p)
        try:
            context = browser.new_context(
                viewport={"width": width, "height": DEFAULT_VIEWPORT_HEIGHT},
                device_scale_factor=scale,
                locale="zh-CN",
                color_scheme="light",
                ignore_https_errors=True,
            )
            page = context.new_page()
            console_errors: List[str] = []
            page.on("pageerror", lambda err: console_errors.append(str(err)[:200]))
            try:
                response = page.goto(url, wait_until="load", timeout=45000)
                if response is not None and not response.ok and url.lower().startswith("http"):
                    raise RenderError("打开页面失败：HTTP %s" % response.status)
            except RenderError:
                raise
            except Exception as exc:  # noqa: BLE001
                raise RenderError("打开 HTML 页面失败：%s" % str(exc).splitlines()[0][:200])
            wait_page_ready(page)
            try:
                cleanup_info = prepare_for_screenshot(page)
            except Exception as exc:  # noqa: BLE001
                raise RenderError("截图前清理交互控件失败：%s" % str(exc).splitlines()[0][:200])
            if cleanup_info.get("leftover"):
                raise RenderError("截图前仍有 %s 个交互控件未清理，已中止。" % cleanup_info.get("leftover"))
            css_height, scroll_width, overflow_x = measure_page(page)

            full_device_h = css_height * scale
            chunks = 0
            if full_device_h <= MAX_CHUNK_DEVICE_PX + 0.5:
                png_bytes = page.screenshot(full_page=True, type="png", animations="disabled")
                image = Image.open(io.BytesIO(png_bytes)).convert("RGB")
                chunks = 1
                method = "full_page"
            else:
                # 分段高度取整到设备像素，保证各段拼接无小数误差累积
                chunk_device = int(MAX_CHUNK_DEVICE_PX)
                chunk_css = chunk_device / scale
                # 让分段高度为 0.5 的整数倍，兼容 scale=1.5 等常见倍率
                chunk_css = math.floor(chunk_css * 2) / 2.0
                if chunk_css < 100:
                    raise RenderError("缩放倍率过大，无法规划截图分段。")
                spans = chunk_plan(css_height, scale, chunk_css)
                tiles: List[Image.Image] = []
                for (y, h) in spans:
                    # 关键：clip 使用页面坐标时 Playwright 仍要求 full_page=True，
                    # 否则裁剪区域被限制在首屏视口内而报错。
                    shot = page.screenshot(
                        clip={"x": 0, "y": y, "width": width, "height": h},
                        full_page=True,
                        type="png",
                        animations="disabled",
                    )
                    tile = Image.open(io.BytesIO(shot)).convert("RGB")
                    tiles.append(tile)
                chunks = len(tiles)
                if not tiles:
                    raise RenderError("分段截图未产生任何图像。")
                canvas_w = max(t.width for t in tiles)
                canvas_h = sum(t.height for t in tiles)
                image = Image.new("RGB", (canvas_w, canvas_h), (244, 237, 225))
                top = 0
                for tile in tiles:
                    if tile.width == canvas_w:
                        image.paste(tile, (0, top))
                    else:
                        image.paste(tile, (0, top))
                    top += tile.height
                method = "chunked_clip_stitch"

            info = {
                "engine": engine,
                "method": method,
                "chunks": chunks,
                "width": width,
                "height": css_height,
                "scrollWidth": scroll_width,
                "overflowX": overflow_x,
                "pageErrors": console_errors,
                "cleanup": cleanup_info,
            }
            return image, info
        finally:
            try:
                browser.close()
            except Exception:  # noqa: BLE001
                pass


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = ZhArgumentParser(
        prog="render_png.py",
        description="把自包含 HTML 报告渲染为整页 PNG 长图（过高时自动分段拼接）。",
    )
    parser.add_argument("--html", required=True, help="HTML 文件路径或 file:// URL")
    parser.add_argument("--png", required=True, help="输出 PNG 路径")
    parser.add_argument("--meta", required=True, help="输出渲染元信息 JSON 路径")
    parser.add_argument("--width", type=int, default=900, help="视口宽度（CSS 像素），默认 900")
    parser.add_argument("--scale", type=float, default=1.5, help="设备像素比，默认 1.5")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    _reconfig_stdio()
    started = time.perf_counter()
    meta_path = ""
    scale_for_meta: Optional[float] = None
    width_for_meta: Optional[int] = None
    try:
        args = parse_args(argv)
        meta_path = args.meta
        width = int(args.width)
        scale = float(args.scale)
        scale_for_meta = scale
        width_for_meta = width
        if not (320 <= width <= 2400):
            raise RenderError("--width 需在 320 到 2400 之间，当前为 %s。" % width)
        if not (0.5 <= scale <= 4.0) or math.isnan(scale) or math.isinf(scale):
            raise RenderError("--scale 需在 0.5 到 4.0 之间，当前为 %s。" % scale)
        if not str(args.png).strip() or Path(args.png).is_dir():
            raise RenderError("--png 输出路径无效：%s" % args.png)
        if not str(args.meta).strip() or Path(args.meta).is_dir():
            raise RenderError("--meta 输出路径无效：%s" % args.meta)

        url, source_path = resolve_html_url(args.html)

        try:
            import PIL  # noqa: F401
            import playwright  # noqa: F401
        except ImportError as exc:
            raise RenderError(
                "当前 Python 缺少渲染依赖（%s）。请使用装有 playwright 与 Pillow 的渲染用 Python 运行本脚本。" % exc
            )

        image, info = render_with_browser(url, width, scale)

        png_path = Path(args.png)
        png_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            image.save(str(png_path), format="PNG", optimize=False, compress_level=6)
        except OSError as exc:
            raise RenderError("写入 PNG 失败：%s（%s）" % (png_path, exc))

        # 用 Pillow 回读，确认落盘尺寸
        from PIL import Image

        with Image.open(str(png_path)) as check:
            check.load()
            png_w, png_h = check.size
            png_format = check.format or "PNG"
        if png_w <= 0 or png_h <= 0:
            raise RenderError("PNG 尺寸异常：%sx%s" % (png_w, png_h))
        expected_w = int(round(width * scale))
        if png_w != expected_w:
            # 只记录，不视为失败（不同 Chromium 取整方式可能不同）
            pass

        elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
        meta: Dict[str, Any] = {
            "ok": True,
            "width": width,
            "height": info["height"],
            "pngWidth": png_w,
            "pngHeight": png_h,
            "scale": scale,
            "png": str(png_path.resolve()),
            "pngBytes": png_path.stat().st_size,
            "html": info.get("html") or source_path,
            "engine": info["engine"],
            "method": info["method"],
            "chunks": info["chunks"],
            "overflowX": info["overflowX"],
            "pageErrors": info["pageErrors"],
            "cleanup": info.get("cleanup"),
            "elapsedMs": elapsed_ms,
        }
        write_meta(args.meta, meta)
        out_json(meta)
        return 0
    except RenderError as exc:
        message = str(exc)
        sys.stderr.write("错误：%s\n" % message)
        sys.stderr.flush()
        try:
            write_meta(
                meta_path,
                {
                    "ok": False,
                    "width": width_for_meta,
                    "height": None,
                    "pngWidth": None,
                    "pngHeight": None,
                    "scale": scale_for_meta,
                    "error": message,
                },
            )
        except Exception:  # noqa: BLE001
            pass
        return 1
    except KeyboardInterrupt:
        sys.stderr.write("错误：渲染已中断。\n")
        sys.stderr.flush()
        return 130
    except Exception as exc:  # noqa: BLE001
        message = "%s: %s" % (type(exc).__name__, exc)
        sys.stderr.write("错误：渲染 PNG 时发生未预期异常：%s\n" % message)
        sys.stderr.flush()
        try:
            write_meta(
                meta_path,
                {
                    "ok": False,
                    "width": width_for_meta,
                    "height": None,
                    "pngWidth": None,
                    "pngHeight": None,
                    "scale": scale_for_meta,
                    "error": message,
                },
            )
        except Exception:  # noqa: BLE001
            pass
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
