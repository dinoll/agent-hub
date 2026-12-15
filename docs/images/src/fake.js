window.__fake = (L) => {
  const ko = L === 'ko'
  const S = (name, harness, mux, status, machine = 'local', key) => ({ name, harness, mux, status, machine, key: key || name })
  const peers = { machines: [
    { id: 'local', label: 'Studio Mac', error: null, sessions: [
      S(ko ? 'Claude Code - 결제 API' : 'Claude Code - payments API', 'claude', 'Orca', 'idle'), S(ko ? 'Codex - 웹 프런트' : 'Codex - web frontend', 'codex', 'Orca', 'working'), S(ko ? 'Antigravity - 문서' : 'Antigravity - docs', 'antigravity', 'Orca', 'idle'),
      S(ko ? '릴리스 노트' : 'Release notes', 'claude', ko ? 'Claude 앱' : 'Claude app', 'idle'),
      S(ko ? '피클 - 제로' : 'Pickle - Zero', 'pickle', ko ? '피클' : 'Pickle', 'idle', 'pickle'), S(ko ? '뮤즈 - 미나' : 'Muse - Mina', 'muse', ko ? '뮤즈' : 'Muse', 'idle', 'muse'),
      S(ko ? 'Aside - 새 대화' : 'Aside - New chat', 'aside', 'Aside', 'idle', 'aside'), S(ko ? 'Aside - 경쟁사 조사' : 'Aside - Competitor research', 'aside', 'Aside', 'idle', 'aside', 'aside2') ] },
    { id: 'mbp', label: 'MacBook Pro', error: null, sessions: [ S(ko ? 'Claude Code - 데이터 파이프라인' : 'Claude Code - data pipeline', 'claude', ko ? '터미널' : 'Terminal', 'idle', 'mbp'), S(ko ? 'Codex - 모바일 앱' : 'Codex - mobile app', 'codex', ko ? '터미널' : 'Terminal', 'working', 'mbp') ] } ] }
  const setup = { server: { up: true, autostart: true, version: '0.4.0' },
    agents: { pickle: { label: 'Pickle', connected: true, running: true, ready: true }, muse: { label: 'Muse', connected: true, running: true, ready: true }, aside: { label: 'Aside', connected: true, running: true, ready: true }, dots: { label: 'Dots', connected: true, running: true, ready: true } },
    tools: { claude: { label: 'Claude Code', found: true, connected: true }, codex: { label: 'Codex', found: true, connected: true }, antigravity: { label: 'Antigravity', found: true, connected: true }, gemini: { label: 'Gemini CLI', found: true, connected: false }, cursor: { label: 'Cursor', found: true, connected: true }, kimi: { label: 'Kimi Code', found: false, connected: false } } }
  const orig = window.api
  window.api = async (p, b) => p === 'setup' ? setup : String(p).startsWith('peers') ? peers : p === 'rooms' ? { ...(await orig(p, b)), desk: true } : orig(p, b)
  const st = document.createElement('style'); st.textContent = '#desk{visibility:hidden}'; document.head.append(st)
}
