# 이 컴퓨터의 Claude 세션 목록(이름·상태만, 열쇠 파일은 읽지 않는다). SSH로 다른 컴퓨터에서도 그대로 돌린다.
# 떠 있는 세션(~/.claude/sessions)에 더해, 데스크톱 앱이 기억하는 쉬는 세션(보관하지 않은 것)도 넣는다. 쉬는 세션은 앱 메시지로 깨워 부른다.
import json, glob, os
live, out = {}, []
for f in glob.glob(os.path.expanduser("~/.claude/sessions/*.json")):
    try:
        d = json.load(open(f)); os.kill(int(d["pid"]), 0)
        if d.get("name") and d.get("messagingSocketPath"):
            live[d["sessionId"]] = d
    except Exception:
        pass
seen, byid = set(), {}
for f in glob.glob(os.path.expanduser("~/Library/Application Support/Claude/claude-code-sessions/*/*/local_*.json")):
    try:
        d = json.load(open(f))
        if not d.get("sessionId", "").startswith("local_"): continue
        if d["sessionId"] in byid and (byid[d["sessionId"]].get("lastActivityAt") or 0) >= (d.get("lastActivityAt") or 0): continue  # 계정 폴더마다 같은 세션 파일이 있을 수 있다
        byid[d["sessionId"]] = d
    except Exception:
        pass
for d in byid.values():
    try:
        if d.get("isArchived"): continue
        l = live.get(d.get("cliSessionId")) or next((x for x in live.values() if x.get("hostSessionId") == d["sessionId"]), None)
        if l: seen.add(l["sessionId"])
        out.append({"sessionId": l["sessionId"] if l else None, "appId": d["sessionId"], "name": (d.get("title") or (l or {}).get("name") or "").strip() or "이름 없는 세션",
                    "status": l.get("status") if l else "resting", "bridgeSessionId": (l or {}).get("bridgeSessionId"), "last": d.get("lastActivityAt") or 0})
    except Exception:
        pass
gone = {i for i, d in byid.items() if d.get("isArchived")}
for k, d in live.items():  # 앱 밖(터미널)에서 띄운 세션. 보관한 세션은 떠 있어도 넣지 않는다
    if k not in seen and d.get("hostSessionId") not in gone and not any(x.get("cliSessionId") == k for i, x in byid.items() if i in gone):
        out.append({"sessionId": k, "appId": d.get("hostSessionId"), "name": d["name"], "status": d.get("status"), "bridgeSessionId": d.get("bridgeSessionId"), "last": d.get("updatedAt") or 0})
out.sort(key=lambda x: (x["status"] == "resting", -(x["last"] or 0)))
print(json.dumps(out, ensure_ascii=False))
