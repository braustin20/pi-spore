<div align="center">

<img src="docs/assets/logo.svg" alt="spore logo" width="120">

# spore

A local workbench for Pi coding agents.

[![License: MIT](https://img.shields.io/badge/license-MIT-7b47f5.svg)](LICENSE)
[![Node 26](https://img.shields.io/badge/node-26-7b47f5.svg)](.nvmrc)

</div>

spore is a local, single-user workbench for managing coding agents across Git projects. It uses
[Pi](https://github.com/earendil-works/pi) as its agent runtime. You can follow each change from the worker through
review and adversarial review. Unity projects get first-class support.

spore includes a Node server, a React web UI, and the `pi-spore` CLI. The server binds to `127.0.0.1` only.
There are no accounts and no hosting.

![A workspace: the chat asks to open a PR, and the Pipeline tab shows a passed run](docs/assets/screenshot-chat.png)

## Features

- **Workspaces.** Each piece of work gets its own Git worktree and branch, with its chat, terminals, changes, and
  artifacts.
- **Chats.** Every agent is a real `pi` process with your normal Pi setup. Read-only side chats run next to the main one.
- **Pipelines.** A worker writes the code. Fresh reviewers check it, and check and test gates must pass.
- **Home and board.** Questions and approvals from agents wait on Home. A kanban board holds planned work, and a card
  starts a workspace.
- **Model router and usage.** The `spore/auto` model picks a model for each request. The Usage page shows plan
  windows and token use.
- **Unity.** spore opens and closes editors, copies `Library/` into new worktrees, and runs EditMode and PlayMode
  tests as gates.
- **Phone.** The UI works on a phone and installs as a web app. It reaches the server through `tailscale serve`.
  The Home Screen app gets push notifications for questions, approvals, and failed or finished chats, and its icon
  shows the Home count.

## Screenshots

All screenshots show demo data from a dev server.

| Home | Board (Spore Day theme) |
| :---: | :---: |
| ![Home with a PR approval from an agent](docs/assets/screenshot-home.png) | ![The kanban board in the light theme](docs/assets/screenshot-board.png) |

<p align="center">
  <img src="docs/assets/screenshot-phone.png" alt="Home and the board on a phone" width="480">
</p>

## Quick start

You need:

- Node 26 (see `.nvmrc`)
- `git`
- [Pi](https://github.com/earendil-works/pi), set up and logged in, with `pi` on your `PATH`

```sh
nvm use
npm ci
npm run build
npm start
```

Then open <http://127.0.0.1:7420>. Set `PI_SPORE_PORT` to use another port.

The CLI talks to the same server:

```sh
node packages/cli/dist/main.js health
```

### Run it in the background (Linux with systemd)

Put the `pi-spore` command on your PATH once, then run the server as a systemd user service. Closing a terminal
then does not stop the agents ([ADR 0184](docs/decisions/0184-systemd-user-service.md)).

```sh
nvm use
npm link -w @pi-spore/cli     # one time
pi-spore service install      # shows the unit, asks, then starts the service
pi-spore open                 # opens the UI
pi-spore logs -f              # follows the server log
```

After you pull new code:

```sh
pi-spore rebuild              # builds; if it passes, asks before it stops busy agents, then restarts
pi-spore rebuild --install    # runs npm ci first, when dependencies changed
```

`pi-spore start --open` runs the server in this terminal instead. `pi-spore service uninstall` removes the service.
systemd does not read your shell files: put variables such as API keys in `~/.config/pi-spore/service.env`. The
service starts when your desktop session starts and stops when you log out (ADR 0191).

## Docs

- [Vision and requirements](docs/vision.md)
- [Architecture](docs/architecture.md)
- [Visual design](docs/design.md)
- [Decisions (ADRs)](docs/decisions/)

## License

[MIT](LICENSE)
