# Pedal test bench (public site)

## Commands
- Test: `npm ci` then `npm test` (drives the page in headless Edge; CI runs Chrome and Safari's engine). `SHOTS=1` also saves screenshots to `shots/`.
- Run locally: `python -m http.server 8080` and open `http://localhost:8080`.

## What this is
Static page on GitHub Pages (`main`, root) that plays pre-rendered clips of Thomas's pedals. No build step, no runtime dependencies.
- `index.html`, `style.css`, `app.js`: the page. It knows nothing about a specific pedal.
- `pedals.json`: list of pedals. `pedals/<slug>/pedal.json`: face, knobs, presets, amps, parts, levels. `pedals/<slug>/*.mp3`: clips. `off/*.mp3`: pedal-off clips shared by all pedals.

## Rules
- **This repo is public.** Never add circuit values, netlists, schematics, KiCad files or renderer code. Those stay in the private Guitar-Pedals repo.
- Never hand-edit `pedals.json`, `pedal.json` or clips. They are written by `tools/bench/bench.py` in Guitar-Pedals.
- Only use guitar parts, amp captures and cabs whose licence allows it, and credit them in `CREDITS.md`. TONE3000 site downloads (tweed, Super Reverb, Plexi, Bassman) are not allowed.
- AI cannot judge the clips by ear. Say so instead of claiming a clip sounds good.
- Branch per task, `npm test`, cross-model review, squash-merge.
