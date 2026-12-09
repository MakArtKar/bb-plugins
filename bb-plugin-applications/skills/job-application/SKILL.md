---
name: job-application
description: Work through one job, internship or PhD application in its bb thread — posting snapshot, fit, CV variant, cover letter, form answers, referral contacts and messages, submission, replies, interviews — with the `bb applications` CLI, the application's workflow and its folder in the docs repo. Use in a thread that the Applications plugin started («Заявка: …», `bb applications show` knows it), when the user asks to apply somewhere or to add an application, and when a message holds "Markdown comment on" or "PDF comment on" a file of an application folder.
---

# Job application

An application has three parts:

| Part | Where | Tool |
|---|---|---|
| Record: stage, deadline, URL, contacts, dates, Gmail search | Applications plugin | `bb applications show / set / contact … / date …` |
| Plan: the standard steps | Workflow tab | `bb workflow-graph show / start / done / wait / skip` |
| Documents | `applications/<YYYY-MM>_<id>/` in this worktree of the docs repo | files |

In the application's thread the id may be omitted: `bb applications show`.
Chat with the user in Russian; documents in the language of the recipient.

## Hard rules

- Never send a message or an email, never submit a form, never pay. Prepare
  everything up to the last click: Telegram and Gmail get drafts only
  (`bb applications contact draft`), the user sends them.
- Never drive LinkedIn with a browser. LinkedIn messages are text the user
  copies from the Рефералы tab.
- Facts about the user come from the `about-me` skill and the `cv` repo. If a
  fact is missing, ask; do not invent dates, grades, numbers or titles.
- Texts are short. Lead with the claim, keep numbers, drop filler.
- Keep the workflow in step: `start` a step when you begin it, `done` with a
  note when it has a result, `skip` a step that is not needed (no cover
  letter asked → skip `letter`).

## Steps

### 1. posting — Сохранить вакансию

1. Copy the template: `cp -r applications/_template applications/<folder>`
   (the folder name is in `bb applications show`).
2. Read the posting (the `web-fetch` agent or `curl`; Google and Apple pages
   load jobs with JavaScript, so their text comes from the page's embedded
   JSON or a search). Write `posting.md`: URL, date saved, deadline, how to
   apply, documents asked, requirements, the full text.
3. Record what you learned: `bb applications set --deadline YYYY-MM-DD
   --location … --kind …`. Set a Gmail search for replies of the company:
   `--mail-query 'from:(@company.com) "<role words>"'`.

### 2. fit — Разобрать требования

`fit.md`: one row per requirement with the evidence from the CV and papers,
the gaps, and the documents to prepare. Then show the user the fit and the
document plan in one short message and wait for «ок» before you write the
documents.

### 3. cv — Собрать вариант CV

CVs live in the `cv` repo on this server (`/home/bb/projects/cv`; read its
`.bb/AGENTS.md`): copy a base entrypoint to `cvs/<YYYY-MM>_<company>_<role>.tex`,
change the sections, `make`, look at the PDF (one page, nothing over the
margins). Copy the built PDF to `applications/<folder>/cv.pdf` — it is the
record of what was submitted.

### 4. letter, answers — Письмо и ответы

- `cover-letter.md` (and a PDF if the portal wants one).
- `answers.md`: read `applications/_bank/answers.md` first and reuse its
  answers. After the user approves a new answer that fits other applications,
  add it to the bank.

### 5. contacts, outreach — Рефералы

1. Find people who can refer or advise: the team's papers and pages, people
   from earlier applications (`bb applications list --json`), the user's
   Telegram (`telegram_search`, `telegram_chats`).
2. Add each one with the message text:
   `bb applications contact add --name "…" --about "…" --channel telegram|email|linkedin --handle … --message-file msg.txt`.
   For Telegram pass `--tg-chat <chat id>` when the chat exists
   (`telegram_chats` with the person's name).
3. The user sends from the Рефералы tab (draft into Telegram or Gmail, or
   copy for LinkedIn) and marks LinkedIn messages as sent. Telegram and Gmail
   messages the user sends become «Отправлено» by themselves.
4. The watch checks Telegram and Gmail every 20 minutes. A reply comes to
   this thread as a message «Ответ по заявке …». Read it in full
   (`telegram_history` / Gmail), tell the user what it says and propose the
   next step; draft the answer if one is needed.

### 6. review, submit — Проверка и подача

The user reviews the documents in the Заявка tab. Comments arrive as
messages:

```
Markdown comment on `applications/…/cover-letter.md`:
> quoted passage
remark
```

(`PDF comment on …` for PDFs.) For each comment: find the quoted passage,
change the source (for the CV: the `.tex` in the cv repo, then `make` and copy
the PDF again), and answer each comment in one line.

The user submits. After «подал»: `bb applications set --stage submitted`,
`bb workflow-graph done submit`, `bb workflow-graph wait wait --for "ответ
компании"`. Commit the folder and, after the user's «ок», merge into `main`
(docs `.bb/AGENTS.md`).

### 7. wait, prep, interview — Ответ и интервью

- Mail that matches the Gmail search comes to this thread. An invitation:
  `bb applications date add --kind interview --title "…" --start YYYY-MM-DDTHH:MM --place <link>`
  (Berlin time; it goes to Google Calendar and moves the stage to
  interview).
- `interview-prep.md`: the group's recent papers and the interviewers' papers
  (arXiv, Google Scholar, their pages), how they meet the user's work, likely
  questions with short answers, a 2-minute research story, questions to ask.
- Outcome: `bb applications set --stage offer|rejected|withdrawn`. Then run
  the `close-thread` skill.

## Other commands

| Command | Use |
|---|---|
| `bb applications list [--open]` | All applications, by deadline |
| `bb applications contact set <c1> --status replied …` | Fix a status by hand |
| `bb applications careers [--fetch]` | Openings the career-page watch found |
| `bb applications new --company … --role … --url …` | A new application with its own thread (from another thread: only when the user asks) |
| `bb applications digest --dry-run` | The next Telegram digest |
| `bb applications config` | Watch, digest and Google status |
