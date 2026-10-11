# bb-plugin-workflow-graph

Workflows for bb: plans as directed acyclic graphs of steps, with progress.

- A workflow has its own id (`wf-k2p9qa`) and links to any number of threads
  and tasks. A thread or a task can have any number of workflows.
- A thread sees the workflows linked to it and the workflows of every task it
  works on. They show in the thread's **Workflow** tab, right after Thread
  Info and Diff. With several workflows, the tab has a switcher.
- The **Workflows** page in the sidebar lists every workflow (search, hide
  finished) and opens one full size with the step details beside the graph.
- A click on a step highlights everything before and after it and shows its
  description, who took it, notes, result links, and activity. Buttons: Mark
  done, Start, Skip, Reopen.
- Agents build and update workflows with `bb workflow-graph`; the
  `workflow-graph` skill tells them how. Threads that see a workflow get short
  instructions to work by the plan, take steps with `start`, and close them.
  A thread can do only part of a plan.

Workflows are plans and progress only: nothing runs on a schedule.

## How it works

- One kv row per workflow on the bb server (`workflow:<id>`). Version-1 rows
  (`wf:<threadId>`, one workflow per thread) migrate on load.
- Task links go through the Tasks plugin's RPC: `group-tasks` (the fork in
  this repository), else the built-in `tasks`. The plugin keeps a short cache
  of each linked task's threads and refreshes it before every turn
  (`message.dispatch` hook, 2 s limit), so the thread's instructions are
  current. Without Tasks, thread links still work.
- A thread gets the Workflow tab once per workflow it starts to see, so a tab
  the user closed stays closed until another workflow appears.
- Deleting a thread removes its links; the workflow stays on the Workflows
  page.

## Commands

See [skills/workflow-graph/SKILL.md](skills/workflow-graph/SKILL.md) or
`bb workflow-graph --help`.

## Develop

    npm install
    npm test              # model and layout unit tests
    npx tsc --noEmit
    bb plugin build . && bb plugin reload workflow-graph
