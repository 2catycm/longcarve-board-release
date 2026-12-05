#!/usr/bin/env python3
"""群聊页(Comms)的浏览器级冒烟：不是「后端 200」，而是 DOM 里真的长出了这些节点。

用无头 Chrome 的 --dump-dom 抓 #/comms，断言：
  1. 左栏存在（.comms-rail），且至少列出 lobby 与一个频道按钮；
  2. 消息流里至少有一条消息（.comms-msg），且每条都有身份名与 kind；
  3. 底部有发言框（.comms-compose textarea + 发送按钮）；
  4. 若存在人类身份，身份切换器里能选中它（说明人真的能开口）；
  5. 人类消息带 utterance 芯片，且「原话」页能把 H-xxxx 读成逐字正文（P0.5）。

用法：
  python3 scripts/comms_ui_smoke.py [--base http://127.0.0.1:5210] [--api http://127.0.0.1:8810]
                                      [--chrome /path/to/chrome]

退出码 0=全过，1=有断言失败，2=环境缺失（没有 chrome / 页面打不开）。
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request

CHROME_CANDIDATES = [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "chrome",
]

# macOS 上 Chrome 不在 PATH 里，只按命令名找会静默 SKIP，冒烟等于没跑。
CHROME_APP_PATHS = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/snap/bin/chromium",
]


def find_chrome(override=None):
    if override:
        return override if os.path.exists(override) else None
    for name in CHROME_CANDIDATES:
        p = shutil.which(name)
        if p:
            return p
    for p in CHROME_APP_PATHS:
        if os.path.exists(p):
            return p
    return None


def dump_dom(chrome, url, budget_ms=9000):
    cmd = [
        chrome, "--headless=new", "--disable-gpu", "--no-sandbox",
        f"--virtual-time-budget={budget_ms}", "--dump-dom", url,
    ]
    out = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    return out.stdout


def api_json(base, path):
    with urllib.request.urlopen(base.rstrip("/") + path, timeout=10) as r:
        return json.loads(r.read().decode())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default=os.environ.get("COMMS_UI_BASE", "http://127.0.0.1:5210"))
    ap.add_argument("--api", default=os.environ.get("COMMS_API_BASE", "http://127.0.0.1:8810"))
    ap.add_argument(
        "--chrome",
        default=os.environ.get("COMMS_CHROME"),
        help="Chrome/Chromium 可执行文件路径；不填则按 PATH 与常见 App 路径找",
    )
    args = ap.parse_args()

    chrome = find_chrome(args.chrome)
    if not chrome:
        print(
            "SKIP: 找不到 chrome/chromium，无法做 DOM 断言；"
            "可用 --chrome 指定，例如 --chrome \"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome\"",
            file=sys.stderr,
        )
        return 2

    url = args.base.rstrip("/") + "/#/comms"
    dom = dump_dom(chrome, url)
    if not dom or "comms-rail" not in dom:
        print(f"FAIL: {url} 上没有渲染出 .comms-rail（页面没起来或 JS 报错）", file=sys.stderr)
        print(dom[:400], file=sys.stderr)
        return 1

    fails = []

    # 1. 频道栏
    chs = re.findall(r'class="comms-ch-name">([^<]+)<', dom)
    if "lobby" not in chs:
        fails.append(f"频道栏里没有 lobby（实际: {chs}）")
    print(f"ok 频道栏: {chs}")

    # 2. 消息流
    msgs = re.findall(r'class="comms-msg k-(\w+)[^"]*"', dom)
    heads = re.findall(r'class="comms-msg-head"><b>([^<]+)</b><span class="comms-kind">([^<]*)</span>', dom)
    if not read_msg_ok(dom):
        fails.append("消息流里一条消息都没有")
    if len(msgs) != len(heads):
        fails.append(f"消息块 {len(msgs)} 条与头部 {len(heads)} 条对不上")
    kinds = {k for _, k in heads}
    print(f"ok 消息流: {len(msgs)} 条，kind={sorted(kinds)}")

    # 3. 发言框
    if 'class="comms-compose"' not in dom or "<textarea" not in dom:
        fails.append("没有发言框（.comms-compose textarea）")
    if not re.search(r'comms-compose[\s\S]{0,600}?<button[^>]*>发送</button>', dom):
        fails.append("发言框里没有「发送」按钮")
    print("ok 发言框: textarea + 发送")


    try:
        ids = api_json(args.api, "/api/chat/identities")
    except Exception as e:  # noqa: BLE001
        fails.append(f"读不到 /api/chat/identities：{e}")
        ids = []
    humans = [i["handle"] for i in ids if i.get("kind") == "human"]
    if humans:
        picked = [h for h in humans if f'value="{h}"' in dom]
        if not picked:
            fails.append(f"有 {humans} 人类身份，但切换器里选不到")
        else:
            print(f"ok 人类身份可在切换器选中: {picked}")
    else:
        print("note 还没有人类身份（页面上会提示「＋ 新建人类身份」）")

    # 5. 能力标签：注册了就必须看得见，否则「按能力分工」只是口头约定
    with_caps = [i["handle"] for i in ids if i.get("capabilities")]
    chips = re.findall(r'class="comms-cap">([^<]+)<', dom)
    if with_caps and not chips:
        fails.append(f"{with_caps} 登记了 capabilities，但左栏一个能力芯片都没渲染")
    elif with_caps:
        print(f"ok 能力芯片: {sorted(set(chips))[:6]}")

    # 5. 原话芯片与原话页（P0.5）：人类说的话必须点得回逐字记录
    utt_ids = re.findall(r'class="comms-utt mono" href="#/utterances/(H-\d+)"', dom)
    try:
        utts = api_json(args.api, "/api/utterances?limit=10")
        utt_total = utts.get("total", 0)
    except Exception as e:  # noqa: BLE001
        fails.append(f"读不到 /api/utterances：{e}")
        utt_total = 0
    # 只有「消息本身挂了原话」时才该有芯片：终端 capture 的原话不在消息流里，
    # 拿总量去要求芯片会把两件事混成一件（tests/README 里也这么解释）。
    try:
        lobby = api_json(args.api, "/api/chat/channels/lobby/messages?limit=20").get("messages", [])
    except Exception:  # noqa: BLE001
        lobby = []
    msg_with_utt = [m["utterance"] for m in lobby if m.get("utterance")]
    if msg_with_utt and not utt_ids:
        fails.append(f"lobby 有 {len(msg_with_utt)} 条消息挂了原话，但消息流里一个芯片都没渲染")
    elif utt_ids:
        print(f"ok 原话芯片: {sorted(set(utt_ids))[:4]}")
    if utt_total:
        first_id = utts["items"][0]["id"]
        utt_dom = dump_dom(chrome, args.base.rstrip("/") + f"/#/utterances/{first_id}")
        if 'class="utt-body"' not in utt_dom:
            fails.append(f"{first_id} 的原话页没有渲染逐字正文（.utt-body）")
        else:
            print(f"ok 原话页: {first_id} 有逐字正文 + 派生卡区")
        list_dom = dump_dom(chrome, args.base.rstrip("/") + "/#/utterances")
        if 'class="utt-list"' not in list_dom:
            fails.append("原话列表页没有渲染 .utt-list")
        else:
            print("ok 原话列表页")

    # 6. 文档页：群聊说明与端点表必须在，否则「会用 curl 的人才会用」
    docs_dom = dump_dom(chrome, args.base.rstrip("/") + "/#/docs")
    if "群聊怎么用" not in docs_dom:
        fails.append("文档页没有「群聊怎么用」一节")
    elif "/api/chat/channels/{slug}/messages" not in docs_dom:
        fails.append("文档页的接口速查里没有群聊端点")
    else:
        print("ok 文档页: 群聊怎么用 + chat 端点表")
    # 6. FDE 接入话术：新项目第一句话有归属，且 onboard 的坑写在文档里
    if "FDE 先开口" not in docs_dom:
        fails.append("文档页没有「接入一个新项目：FDE 先开口」")
    elif "必须带 commit/artifact" not in docs_dom:
        fails.append("文档页没写 report 必须带 ref 这个坑")
    else:
        print("ok FDE 接入: 文档有开场流程与 report-ref 的坑")
    fde = [i for i in ids if i.get("handle") == "fde"]
    if not fde:
        print("note 还没有 fde 身份（跑 ./board.sh onboard 铺）")
    elif "onboard-channels" not in (fde[0].get("capabilities") or []):
        fails.append("fde 存在但能力里没有 onboard-channels")
    else:
        print("ok fde 身份: capabilities 含 onboard-channels")

    if fails:
        for f in fails:
            print("FAIL: " + f, file=sys.stderr)
        return 1
    print("PASS")
    return 0


def read_msg_ok(dom):
    return 'class="comms-msg ' in dom


if __name__ == "__main__":
    sys.exit(main())
