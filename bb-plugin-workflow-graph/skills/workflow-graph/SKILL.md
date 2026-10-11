---
name: workflow-graph
description: Plan work as a workflow — a graph of steps with progress — and keep it current with `bb workflow-graph`. Workflows link to threads and tasks and show in the Workflow tab and on the Workflows page. Use when the user asks to plan, break down, or visualize work as a workflow, graph, or plan (for example "make a workflow for this", "распиши план графом", "plan task ABC-12"), and whenever the thread sees a workflow (its instructions list them).
---

# Workflow graph

A workflow is a plan: a directed acyclic graph of steps with a status each.
It has its own id (`wf-k2p9qa`) and links to any number of threads and tasks.
A thread sees the workflows linked to it and the workflows of every task it
works on. They show in the thread's **Workflow** tab (next to Thread Info and
Diff) and on the **Workflows** page in the sidebar.

Workflows are plans and progress only. Nothing runs or checks on a schedule:
you move the steps as the work moves.

Create a workflow when the user asks for a plan or a visualization of work.
The built-in `bb workflows` command is a different tool (multi-agent
scripts); do not mix them up.

## Work by the plan

Do the work you were asked for, and keep the plan in step with it. A request
rarely matches exactly one step: it can cover several steps, one, none, or
work the plan does not have yet. When the thread sees a workflow:

1. Compare the request with the plan before you start:
   `bb workflow-graph show` (add `-w <id>` when the thread sees several). It
   marks ready steps and who holds which step.
2. Take the steps your work covers: `bb workflow-graph start <step> [<step>...]`.
   This records your thread on them, so other threads see who does them.
   Taking no step is fine when the request is outside the plan.
3. When the work differs from the plan, change the plan instead of working
   outside it: `add` a step for new work, `edit` or `remove` steps that no
   longer fit.
4. As work finishes, close each step it settles, several at once if needed:
   `bb workflow-graph done <step> [<step>...] --note "what happened" --link 'PR=https://...'`.
   The output lists the steps that became ready. Use `wait <step> --for "..."`
   when a step waits for something outside (a reply, a review, a date),
   `fail <step> --note "why"` when it cannot succeed, and `skip <step>` when it
   is not needed.
5. Before you report back, run `show` again and check that the plan matches
   what you did.

In a task, several threads share the task's workflows: take the steps you
do, leave the steps other threads hold. Do not mark a step done without
evidence (a commit, a sent message, the user's confirmation). The counts in
your instructions can be old; `show` is always current.

## 1. Break the work into steps

- One step gives one result that you can check. Start the title with a verb
  and keep it short (2–7 words), in the user's language.
- `after` lists only the direct prerequisites. Steps that can run in
  parallel go on separate branches.
- A step only the user can do (attend, sign, approve) gets `"owner": "user"`.
- The description says what to do, where (files, links), and when the step
  counts as done.
- Use 3–25 steps. Ids are short kebab-case and never change.

## 2. Create a workflow

Pass the JSON plan with `--plan`; a heredoc inside `$(...)` keeps it
readable (`--plan-stdin` accepts only one line):

```bash
bb workflow-graph create --plan "$(cat <<'EOF'
{
  "title": "Group filter for Tasks",
  "goal": "Tasks shows only the projects of the active thread group.",
  "nodes": [
    {"id": "read-groups", "title": "Read the group contract"},
    {"id": "filter-api", "title": "Filter projects in the API", "after": ["read-groups"]},
    {"id": "filter-ui", "title": "Filter the sidebar", "after": ["read-groups"]},
    {"id": "tests", "title": "Add tests", "after": ["filter-api", "filter-ui"]},
    {"id": "review", "title": "Review the change", "owner": "user", "after": ["tests"]}
  ]
}
EOF
)"
```

- The current thread is linked by default (`--no-thread` to skip).
- `--task ABC-12` (or `--link ABC-12,thr_...`) links tasks and threads. Use it
  when the plan belongs to a task: every thread of the task then sees it.
- Optional node fields: `description` (Markdown), `owner` (`agent` default or
  `user`), `due` (ISO date), `status` (`done`/`skipped` for steps already
  finished).

The command prints the new id. Tell the user in two or three lines what the
plan contains and which step you take first.

## Commands

| Command | Effect |
| --- | --- |
| `create --plan '<json>' [--task KEY]` | Create and link a workflow. |
| `list [--all \| --task KEY]` | Workflows this thread sees, a task's, or all. |
| `show [<step>] [--detail]` | The graph in dependency order, or one step in full. |
| `start` / `done` / `skip` / `fail` / `reopen <step> [<step>...]` | Change the status of one or more steps in one write. `--note`, `--link` add the outcome to each. |
| `wait <step> [<step>...] --for "..."` | Mark a step as waiting for something outside. |
| `add` / `edit` / `remove <step>` | Change the plan. |
| `note <step> "text"` | Add a note or links without a status change. |
| `link` / `unlink <ABC-12 \| thr_...>` | Link the workflow to more tasks or threads, or remove a link. |
| `rename --title/--goal` | Change the workflow's title or goal. |
| `open` | Open the Workflow tab in the current thread. |
| `delete --yes` | Delete the workflow. |

Every command except `create` and `list` acts on the only workflow the
thread sees, or on `-w <id>` (long: `--workflow`). Put it after the command name
(`show -w <id>`); before it the CLI rejects it. Add `--json` for machine-readable output.

## Errors

- `this thread sees N workflows`: pass `-w <id>` from the list in the error.
- `no step "x"`: run `bb workflow-graph show` and use the ids it prints.
- `cycle`: the dependencies form a loop. Remove one of the listed links.
- `the Tasks plugin is not available`: task links need group-tasks or the
  built-in Tasks; thread links still work.
