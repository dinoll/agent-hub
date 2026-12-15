# README images

1. `python3 seed.py <home> en|ko` writes demo rooms into a fresh `AGENTTALK_HOME`, then run `server.mjs` with that home on a spare port.
2. Open `http://127.0.0.1:<port>/?lang=en#<owner.token>` at 1180×760, run `fake.js` then `__fake('en')` in the page (demo agent list and settings), and capture `en-chat.png`, `en-pick.png`, `en-set.png`.
3. Copy the app icons from `assets/` next to `compose.html` / `compose2.html`, open them with `?lang=en|ko` at 1600px wide, and capture `hero-*.png` / `connect-*.png`.
