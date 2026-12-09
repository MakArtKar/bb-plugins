# bb-plugin-applications

Job applications in bb: one thread per application, its documents, its plan,
the people asked for a referral, and reminders.

| Part | What it does |
|---|---|
| **Applications** page | Every application with filters (stage, type, deadline window, search), plan progress, referrals and the next step; the funnel (submitted → interview → offer); openings from career pages; settings. |
| **Заявка** tab | In the application's thread: stage, deadline, the documents of its folder (Markdown opens with comments, PDF in the PDF viewer), dates, mail. |
| **Рефералы** tab | People to ask, the message for each, a draft in their Telegram chat or in Gmail, LinkedIn by hand, statuses. |
| Markdown + комментарии | File opener for `.md`: select text → «Комментарий» → «Отправить в тред». The message reads `Markdown comment on \`<file>\`: > quote / remark`, like the PDF viewer's comments. |
| `bb applications` | CLI for agents and the user; the `job-application` skill says how a thread works through an application. |
| Watch | Every 20 min: replies of contacts in Telegram (tg-client daemon) and Gmail, mail that matches an application's Gmail search, interviews within 2 h. A reply goes to the thread and to Telegram. |
| Digest | Every morning (09:00 Berlin) to Telegram: dates today and tomorrow, deadlines within a week, people to remind, stalled applications, new openings. |
| Career pages | Twice a day: Google and Apple careers search, Ashby, Greenhouse and Lever boards, filtered by keywords. |
| Google Calendar | Deadlines, interviews and calls become events. |

## Files

| File | Content |
|---|---|
| `server.ts` | Storage (SQLite), RPC, CLI, schedules, OAuth callback route. |
| `src/model.ts` | Schemas and pure functions: plan, views, filters, funnel, digest. |
| `src/telegram.ts` | tg-client daemon client and the send-telegram helper. |
| `src/google.ts` | OAuth, Gmail search and drafts, Calendar events. |
| `src/careers.ts` | Career page sources. |
| `src/view/*` | Page, thread tabs, Markdown comment viewer. |
| `skills/job-application/SKILL.md` | How an agent works through an application. |

## Setup

- Docs repo on the bb server: setting **Docs repository** (default
  `~/projects/docs`) and the bb project named `docs`. A new application's
  thread gets a worktree of it; the folder template is `applications/_template/`.
- Telegram: the tg-client daemon (`~/services/tg-client`) for drafts and
  history, the send-telegram helper for notifications.
- Google: an OAuth client of type *Web application* with the redirect URI
  `<bb origin>/api/v1/plugins/applications/http/google/callback`, Gmail API
  and Calendar API on, the consent screen published (a test-mode client loses
  its refresh token after 7 days). `GOOGLE_CLIENT_ID` and
  `GOOGLE_CLIENT_SECRET` go to `~/.config/bb-applications/google.env` through
  `bb secret request`; then **Подключить Google** on the page.

```sh
npm install && npm test && npm run typecheck
bb plugin build . && bb plugin install ~/bb-plugins/bb-plugin-applications --yes
```
