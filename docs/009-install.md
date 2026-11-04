# 009 Installation

This document is for the person putting the plugin onto a machine that already runs DeepSeek Harness. It assumes you have read [006 Deployment](006-deployment.md), which describes what has to be configured once it runs; this one is only about getting it loaded.

There are four steps. Three of them are profile edits, and the fourth is a restart. Nothing here needs a second process: the superagent runs inside the DSH host it is installed into, keeps its database under its own `stateDir`, and shows its panel in that host's sidebar.

## What you need

- Node `^22.19.0 || >=24.0.0` on `PATH`.
- A DSH install whose `engines.dsh` satisfies `^0.2.1-alpha.2`. The package declares that engine, and an incompatible host refuses the bundle rather than loading part of it.
- A directory for the state: the SQLite database, the worker shells, the worker git configuration and the Ticket directories all live under it. It must be absolute — a relative path resolves against the process's working directory, which the desktop host owns.
- The peer packages the client half injects (`@deepseek-ai/dsh-client-locale`, `-ui-settings`, `-ui-renderer`, `-ui-layout`, `-ui-sidebar`, `-ui-workspace`). They ship with the host, so in practice you need nothing extra; the declaration exists so a host that lacks them fails loudly.

## 1. Make the package resolvable from the profile

Install it the way the profile installs anything else — as a dependency of the profile, not of the host:

- local development: `"dsh-superagent": "link:E:/dsh/dsh-superagent"`
- a tarball you built: `"dsh-superagent": "file:./vendor/dsh-superagent-0.2.0.tgz"`
- a registry: the published version number

Then let pnpm install it in the profile directory. `link:` needs no install step, but every other form does, and a stale `node_modules` entry is the most common reason a bundle "does not exist" right after it was added.

## 2. Add it to the profile's bundle list

The host loads only what the profile lists. In the profile's `package.json`, add the package name to `dsh.profile.bundles`:

```json
"dsh": { "profile": { "bundles": ["…", "dsh-superagent"] } }
```

That single entry is enough for the host to read the package's own `dsh.bundle.patch` (`cordis.patch.yml`), apply it, and mount the client half on the side it declares (`platform: "web"`).

## 3. Tell it where its state lives

The patch file declares the rows but not your paths, so give the main row its directory in the profile's `cordis.patch.yml`:

```yaml
- id: dsh-superagent
  config:
    stateDir: E:\dsh\state\superagent
```

The other rows — the DSH Session Source and the GitHub Source — are declared by the same patch. Leave them as they are until the plugin is running; turn each on only when it has something to watch, because a Source that is on with no channel configured is a poller with nothing to poll.

## 4. Restart the host, then look

Restart the whole host process, not just the superagent service. The profile is loaded once at startup, and a second process that tries to own the same state directory fails with `session "…" is already owned by an active write handle` — that error means the host already has it, not that something is broken.

After the restart, the panel is in the sidebar, and the API answers on the host's own port:

```bash
curl -s -H 'x-orchestrator-request: 1' http://127.0.0.1:<port>/orchestrator/api/state
```

A plugin that loaded reports `problems: []` and its `policyVersion`. The `<port>` is the one the host prints at startup; it changes on every restart, which is worth remembering before you conclude the plugin is down.

## First configuration

Nothing is authorized until a Policy says so, so the plugin starts able to do nothing. Set, in this order, and check the panel after each one:

1. `policy` — at least one rule, with the people it admits and the paths it may write. `observe` mode is the right start: assessments are recorded and nothing is acted on.
2. `eval` — the model that judges requests, and `mode: auto` when you want the policy to admit without a person.
3. `executor` — the model that does the work, and the per-kind routes.
4. the Sources — the DSH Sessions it reads, and the GitHub repository it watches.

Channel credentials are references, not values: the plugin reads `~/.dsh/.credentials.yaml` through the host, so a token never appears in the settings database or in a commit.

## Upgrading

Replace the package, run `pnpm build` if you installed from a checkout, and restart the host. The settings database and the Ticket directories are yours, not the package's, so an upgrade keeps both — but read the release notes before a version that changes a settings block, because the blocks are versioned and a block the host cannot parse is a bundle that does not load.

## Removing it

Take the name out of `dsh.profile.bundles`, remove the dependency, and restart. Leave `stateDir` alone: it holds the Tickets and their reports, and deleting it is not part of removing a bundle.

## If it does not start

The host's own log names the row that failed. Three failures account for most of them:

- `cannot find module` — step 1 installed it somewhere the profile cannot resolve, or `node_modules` is stale.
- `waiting for service: orchestrator` — the main row failed first; read the line above it, not this one.
- `already owned by an active write handle` — you started a second copy against the same `stateDir`. Stop it and use the host's plugin.