# bb-plugins

My plugins for [bb](https://getbb.app). Each directory is one plugin.

| Plugin | What it does |
|---|---|
| [bb-plugin-file-tree](bb-plugin-file-tree) | Adds Files (workspace file tree) and Changes (git diffs of the workspace and its submodules, including the latest agent turn) tabs to the right panel. |
| [bb-plugin-ipynb](bb-plugin-ipynb) | Opens `.ipynb` files as rendered notebooks: markdown, highlighted code, and saved outputs. |
| [bb-plugin-gpu-monitor](bb-plugin-gpu-monitor) | Monitors GPU hosts and Slurm clusters listed in your SSH config. |
| [bb-plugin-ml-watch](bb-plugin-ml-watch) | Dashboard and script-only monitor for ML runs (wandb, Slurm, SSH hosts) that tells the owning thread and Telegram when a run crashes, finishes, stalls or slows down. |
| [bb-plugin-thread-groups](bb-plugin-thread-groups) | Fork of the sidebar thread list with group tiles (ML research, documents, daily, ...) that filter projects and threads. |
| [bb-plugin-group-tasks](bb-plugin-group-tasks) | Fork of bb's Tasks tracker that shows only the tracker projects of the active thread group. |
| [bb-plugin-ios-simulator](bb-plugin-ios-simulator) | Shows a booted iOS Simulator device in the thread right panel: live screen, taps, swipes, typing, Home and Lock. Needs Xcode and AXe. |
| [bb-plugin-workflow-graph](bb-plugin-workflow-graph) | Workflows: plans as graphs of steps with progress, linked to threads and tasks. A Workflow tab in each thread and a Workflows page with every plan. |
| [bb-plugin-health](bb-plugin-health) | Health page with dashboards and goals for sleep, bedtime, weight and nutrition, filled in through a diary thread. |
| [bb-plugin-chat-math](bb-plugin-chat-math) | Renders inline LaTeX (`$...$`) in thread messages with KaTeX. |
| [bb-plugin-pdf-viewer](bb-plugin-pdf-viewer) | Opens PDF files with pages that scroll on phones and tablets. Replaces the built-in PDF preview. |
| [bb-plugin-clean-answers](bb-plugin-clean-answers) | Shows the agent's answers rewritten in plainer language by a cheap Claude model. A checkbox in the thread header switches between the rewrite and the original. |
| [bb-plugin-whiteboard](bb-plugin-whiteboard) | Opens `.excalidraw` files as editable Excalidraw whiteboards and adds a Whiteboard tab to the thread right panel. Boards are plain files, so agents can draw on them too. |
| [bb-plugin-modify-inplace](bb-plugin-modify-inplace) | Adds "Modify inplace" to the text-selection menu of agent replies: a small chat with the thread's agent changes the selected fragment in place instead of writing a new message. |
| [bb-plugin-context-health](bb-plugin-context-health) | Fork of [Context Health](https://github.com/MacHatter1/bb-context-health): a thread panel with context usage, recorded content, and the skills that are available and loaded. The fork also shows skills that Claude Code loads with its Skill tool or a `/skill` command. |
| [bb-plugin-events](bb-plugin-events) | Events page: a feed of events worth going to (hackathons, conferences, meetups, parties, concerts) near home and in trip cities, collected daily from Luma, Meetup, Devpost and others and scored by an agent, with filters, deadlines and one-click registration. |
| [bb-plugin-russian-full](bb-plugin-russian-full) | Fork of [Russian](https://github.com/g94590/bb-plugin-russian): translates the whole bb interface into Russian (buttons, menus, tabs, tooltips, settings, access options, reasoning levels) from a dictionary extracted from the bb source, and adds a RU/EN button to the sidebar footer. Messages, code and names stay untouched. |
| [bb-plugin-onboarding-tour](bb-plugin-onboarding-tour) | A two-minute guided tour for new people (Russian and English): a spotlight over the real app, a cursor that clicks and types a sample task into the composer, and small animated examples of what each control does. Starts once for each person; a graduation-cap button next to the account item replays it. |
| [bb-plugin-applications](bb-plugin-applications) | Job applications: one thread per application with its documents (Markdown comments to the thread), a plan as a workflow, referral contacts with reply monitoring in Telegram and Gmail, an Applications page with filters and a funnel, deadlines in Google Calendar, a morning Telegram digest and a watch on career pages. |

## Install

`~/bb-plugins` is a symlink to this repository. Each plugin is installed from
its local path:

```sh
ln -s ~/work/projects/bb-plugins ~/bb-plugins
cd ~/bb-plugins/bb-plugin-<name>
npm install
bb plugin build .
bb plugin install ~/bb-plugins/bb-plugin-<name> --yes
```

`node_modules/` and `dist/` are not committed. Run `npm install` and
`bb plugin build` after a fresh clone.

`bb-plugin-thread-groups` is a copy of bb's bundled thread list, and
`bb-plugin-group-tasks` is a copy of bb's bundled Tasks. Each has a
`scripts/sync-upstream.sh` that pulls upstream changes from
[get-bb/bb](https://github.com/get-bb/bb) when bb updates.
`bb-plugin-group-tasks` replaces the built-in Tasks: run
`bb plugin disable tasks` before you install it.

## Development

Changes are reviewed in the running bb before they go to `main`. See
[.bb/AGENTS.md](.bb/AGENTS.md) for the workflow.
