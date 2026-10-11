Plan work as a graph of steps and watch it move.

## What you get

- A **Workflow** tab in the thread's right panel, next to Thread Info and Diff,
  with every plan the thread works on.
- A **Workflows** page in the sidebar with all plans and their progress.
- Plans link to threads and tasks: every thread of a task sees the task's
  plans and takes the steps it does.
- A click on a step shows what it involves, who took it, and the chain of steps
  before and after it.

## How it works

Ask an agent to plan the work as a workflow. It splits the work into steps
with `bb workflow-graph`, links the plan to the thread or a task, and updates
the steps as it works. Plans live in this plugin's storage on your bb server.
Nothing is sent anywhere else.
