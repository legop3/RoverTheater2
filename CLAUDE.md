# RoverTheater2

[PLAN.md](PLAN.md) is the source of truth for the product, the target architecture and the remaining work. Read it before changing code.

## Rules

1. The feature set in PLAN.md Part 1 is final. Do not add features or new parallel subsystems. A new concept goes into PLAN.md before any code.
2. Work on `main` in small commits. Each commit keeps `npm test` passing, plus the runtime tests for the area it touches.
3. When a step replaces code, delete the old code in the same commit. Nobody uses this software: backward compatibility and migration are never needed, ever. No shims, legacy branches, config or database migrations, or old-version peer support. Old application state may be discarded.
4. Never modify attached original media through startup, scans or cache pressure.
5. Each step should leave less code than it found. If it can't, say why in the commit message.
6. Keep it simple. Build the plainest thing that fully works: an upload is written where it goes, a contribution is a file with a marker that approval removes, a copy is a copy, a move is a rename, a replay is a download. No staging areas, identity bindings, journals, reservations, leases, phase machines or defenses against attackers on the LAN. Let tools manage what they already manage (Kubo its own storage). Simple must still be complete: every feature works, errors are reported, nothing is half done.
7. Tick the PLAN.md checklist when a step is done.
8. Simulated tests do not prove real MRR replay delivery, physical displays or real home internet. Never claim them as verified.

## Commands

- `npm test`: unit tests
- `npm run upstream && npm run build`: frontend bundles
- `python3 lab/run.py --quick`: build, playback, sync, households and Compose
- `python3 lab/run.py --fast --publish`: build and unit tests only, then publish; for a small standalone change
- `python3 lab/run.py`: every lab stage; `--desktop` shows the household theaters on this screen
