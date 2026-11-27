import argparse
import sys
from client import BrowserDelegation

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")


def main():
    parser = argparse.ArgumentParser(description="AI Agent 浏览器代操作 CLI v2.0")
    subparsers = parser.add_subparsers(dest="command")

    # status
    subparsers.add_parser("status", help="检查服务与插件连接状态")

    # tabs
    subparsers.add_parser("tabs", help="列出当前托管的标签页")

    # open
    open_p = subparsers.add_parser("open", help="在专属紫色标签组中打开网址")
    open_p.add_argument("url", help="目标网址")
    open_p.add_argument("--group", default="🤖 AI 代操作进行中...", help="标签组名称")
    open_p.add_argument("--active", action="store_true", help="切换到前台显示（默认后台静默执行）")
    open_p.add_argument("--no-hud", action="store_true", help="关闭页面顶部 HUD 悬浮条")
    open_p.add_argument("--snapshot", action="store_true", help="打开后打印 AXTree 语义快照")

    # stop-all
    subparsers.add_parser("stop-all", help="断开全部托管标签页（急停）")

    args = parser.parse_args()
    browser = BrowserDelegation()

    if args.command == "status":
        st = browser.status()
        print("服务状态:", "已连接 🟢" if st.get("connected") else "未连接 🔴")
        print("详情:", st)
    elif args.command == "tabs":
        tabs = browser.list_tabs()
        print(f"当前托管标签页数量: {len(tabs)}")
        for t in tabs:
            print(f"- [{t.get('tabId')}] {t.get('title') or '(无标题)'} | {t.get('url')} | paused={t.get('paused')}")
    elif args.command == "open":
        print(f"正在打开: {args.url} (active={args.active})")
        with browser.open_tab(
            args.url,
            active=args.active,
            group_name=args.group,
            hud=not args.no_hud,
        ) as tab:
            print("标题:", tab.get_title())
            print("URL:", tab.get_url())
            if args.snapshot:
                print("--- AXTree Snapshot ---")
                print(tab.snapshot())
        print("标签页已优雅关闭！")
    elif args.command == "stop-all":
        browser.stop_all()
        print("已断开所有托管标签页！")
    else:
        parser.print_help()


if __name__ == "__main__":
    main()
