# VETSCAN 360

AI-based animal disease detection & veterinary assistance system — **preliminary
screening, never a diagnosis or prescription.** IDT project 2026-27, VTU · CSBS.

## What's in the box

| Path |
|---|
| `index.html` |
| `vet.html` |
| `js/cards.js` |
| `js/rules.js` |
| `js/store.js` |
| `firmware/can360_vitals/` |
| `tests/smoke.mjs` |
| `assets/fonts/` |

## Run it (no install needed)

```bash
cd vetscan360
npx serve .          # or: python -m http.server 8000
```
Open `http://localhost:3000` (or `:8000`). Works with zero configuration —
storage defaults to localStorage, so the whole flow runs offline.

Deep links: `#cow` / `#dog` / `#cat` jump straight to that
species' vitals step, and `#demo` opens a filled sample report.

## The honest boundary

> Preliminary screening only. Not a diagnosis, not a prescription. A qualified
> veterinarian confirms diagnosis and treatment. Reference-table based, awaiting
> veterinary validation.
