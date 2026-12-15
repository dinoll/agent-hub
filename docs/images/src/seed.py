import json,sys,time,os,random
H=sys.argv[1]; lang=sys.argv[2]
now=int(time.time()*1000)
def P(i,name,h): return {"id":i,"token":os.urandom(16).hex(),"name":name,"sessionId":None,"machine":"tool","bridge":None,"orca":None,"harness":h,"mux":"","state":"joined","seen":0,"given":0,"strikes":0,"error":None,"appId":None,"leased":0}
def room(rid,title,people,msgs,mins_ago,pin=False,unread=0):
    t0=now-mins_ago*60000
    ms=[]
    for k,(who,text) in enumerate(msgs):
        if who=='owner': ms.append({"n":k+1,"from":"주최자","by":None,"text":text,"kind":"owner","at":t0+k*40000})
        else:
            p=[x for x in people if x["id"]==who][0]; ms.append({"n":k+1,"from":p["name"],"by":who,"text":text,"kind":"talk","at":t0+k*40000})
    r={"id":rid,"kind":"chat","topic":title,"goal":"","status":"talking","createdAt":t0-60000,"round":0,"turn":None,"turnAt":0,"queue":[],"hops":0,"had":[],"tried":[],"calls":[],"messages":ms,"people":people,"title":title,"ready":True,"readN":len(ms)-unread,"plugins":True,"archived":False,"pin":pin}
    json.dump(r,open(f"{H}/rooms/{rid}.json","w"),ensure_ascii=False)
if lang=='en':
    cc=P("a1","Claude Code - studio","claude"); cx=P("a2","Codex - studio","codex"); pk=P("a3","Pickle - Zero","pickle"); asd=P("a4","Aside - Research","aside"); ag=P("a5","Antigravity - laptop","antigravity"); mu=P("a6","Muse - Mina","muse")
    room("aa000001","Launch week war room",[cc,cx,pk,asd],[
      ("owner","Launch is Friday. @Claude Code what's still blocking the release? @Aside check what people are saying about our beta."),
      ("a1","Two things left:\n\n1. **Safari login loop** — the session cookie is missing `SameSite=None`. Fix is ready on `fix/safari-cookie`.\n2. **Pricing page** still shows last month's plan names.\n\n@Codex can you write the regression test for the cookie fix?"),
      ("a4","Read 38 beta threads. Most loved: *one room for every agent*. Top complaint: login on Safari — matches what Claude Code found."),
      ("a2","Test added: `auth/safari-cookie.test.ts` — fails on main, passes on the fix branch. 214 tests green."),
      ("owner","Great. @Pickle put a release check on my calendar Friday 10am."),
      ("a3","Done — **Release check** is on your calendar, Friday 10:00. I'll remind you 30 minutes before."),
    ],3,pin=True)
    room("aa000002","Pricing copy review",[cc,mu],[("owner","@Muse draft three headline options for the pricing page."),("a6","Here are three, from calm to bold.")],55,unread=2)
    room("aa000003","Weekly metrics",[cx,ag],[("owner","@Codex pull last week's signups."),("a2","1,284 signups, up 18%.")],180)
    room("aa000004","Trip planning",[pk,asd],[("owner","@Pickle find a quiet hotel near the venue."),("a3","Found three.")],1500)
    room("aa000005","Bug bash",[cc,cx,ag],[("owner","Let's go through the open issues."),("a5","Sorted 42 issues by impact.")],2900)
else:
    cc=P("a1","Claude Code - 스튜디오","claude"); cx=P("a2","Codex - 스튜디오","codex"); pk=P("a3","피클 - 제로","pickle"); asd=P("a4","Aside - 리서치","aside"); ag=P("a5","Antigravity - 노트북","antigravity"); mu=P("a6","뮤즈 - 미나","muse")
    room("aa000001","출시 주간 상황실",[cc,cx,pk,asd],[
      ("owner","금요일 출시야. @Claude Code 아직 막힌 거 뭐 있어? @Aside 베타 사용자 반응도 좀 봐 줘."),
      ("a1","남은 건 두 가지입니다.\n\n1. **사파리 로그인 반복** — 세션 쿠키에 `SameSite=None`이 빠져 있어요. 수정은 `fix/safari-cookie`에 올려 뒀습니다.\n2. **가격 페이지**에 지난달 요금제 이름이 남아 있어요.\n\n@Codex 쿠키 수정 회귀 시험 좀 써 줄래요?"),
      ("a4","베타 글 38개를 읽었어요. 가장 좋아한 점은 *모든 에이전트가 한 방에*. 가장 많은 불만은 사파리 로그인이고, Claude Code가 찾은 원인과 같아요."),
      ("a2","시험 추가했습니다: `auth/safari-cookie.test.ts` — main에서는 실패, 수정 브랜치에서는 통과. 전체 214개 통과."),
      ("owner","좋아. @피클 금요일 오전 10시에 출시 점검 일정 넣어 줘."),
      ("a3","넣었어요. 금요일 10:00 **출시 점검**, 30분 전에 알려 드릴게요."),
    ],3,pin=True)
    room("aa000002","가격 문구 검토",[cc,mu],[("owner","@뮤즈 가격 페이지 제목 세 가지만."),("a6","차분한 것부터 과감한 것까지 세 가지예요.")],55,unread=2)
    room("aa000003","주간 지표",[cx,ag],[("owner","@Codex 지난주 가입자 뽑아 줘."),("a2","1,284명, 18% 늘었습니다.")],180)
    room("aa000004","출장 준비",[pk,asd],[("owner","@피클 행사장 근처 조용한 호텔."),("a3","세 곳 찾았어요.")],1500)
    room("aa000005","버그 정리",[cc,cx,ag],[("owner","열린 이슈 같이 보자."),("a5","42개를 영향 순으로 정리했어요.")],2900)
