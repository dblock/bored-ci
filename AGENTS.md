# Agent Instructions

- Read [CONTRIBUTING](CONTRIBUTING.md) for commands and [DESIGN](DESIGN.md) for the queue protocol before changing behavior.
- Run `npm run lint`, `npm test` against a Valkey server, and `npm run build` before committing; commit the rebuilt `coordinator/dist` and `worker/dist` with the source change.
- Keep queue state changes atomic in Lua scripts in `src/stores/valkey.ts`, and update the key table in DESIGN when keys change.
- Add a store as a module in `src/stores` that implements `Queue` from `src/queue.ts`, and register it in `src/stores/index.ts`; add a tunnel as a module in `src/tunnels`, registered in `src/tunnels/index.ts`.
- Test failures fail only worker jobs; the coordinator fails only for coordination problems, such as a timeout or tasks that never ran.
- Messages are full sentences ending with a period.
- Keep the README inputs tables in step with `coordinator/action.yml` and `worker/action.yml`.
