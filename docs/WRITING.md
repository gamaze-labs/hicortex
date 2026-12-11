# Writing the public changelog

This guide governs every entry in the website's changelog page, the changelog on
the public site. Read it before writing an entry. The format was approved on
30 November 2026; two writers following this guide produce the same shape.
The owner sees the text first. The page goes live only with a deploy the owner triggers.

## The entry

1. **Heading:** `Version X.Y.Z — <the two or three things that matter>`. A
   fragment, no period, no verb. One theme is enough when there is one.
2. **Month line:** the month and year alone (`December 2026`), on its own
   line, directly under the heading. No other line before the items — no
   intro sentence.
3. **Groups, in this order:** **Features**, **Improvements**, **Fixes**.
   Omit an empty group. Nothing appears outside a group. One entry per
   public release, newest on top; rc-only iterations and releases with
   nothing user-visible get no entry.
4. **Which group:** ask what the reader could do in the previous public
   release.
   - Could not do it → **Features** (a new command, screen, or capability).
   - Could do it, but worse — slower, larger, uglier, misleading →
     **Improvements**.
   - Could do it, but it was broken → **Fixes**.
5. **The item:** a bold lead that is a user action or the outcome the user
   gets, in the present tense — an imperative (`Archive a space you're done
   with — …`) or a plain statement (`A failed install says so.`) — then an
   em dash or a period, then one or two plain sentences. **Fifteen to forty
   words, total.** Related small changes share one item; anything that fits
   no themed item is dropped, not appended.
6. **Anchors:** at most two concrete anchors per item — a command, a config
   key, or the name of a screen, in backticks. UI paths use `→`.

## Never appears

- The word "we" (or "our", "us"). The reader is the implied subject;
  "you/your" only as possessive.
- Issue or pull-request numbers, links to issues, commit hashes.
- Internal names: files, functions, tables, architecture words (queue, seam,
  transaction). A user-facing command or config key is not an internal name.
- Measurements of the maintainers' installation — corpus sizes, timings,
  token spend. A number belongs only if any reader can see it on their own
  install or set it in config.
- Security items, at all. A security fix gets no public line.
- A **Fix** for something that was never in a previous public release. If
  the broken behavior never shipped, the item is a Feature or an Improvement
  stating what the release does — or it is left out.
- Anything that exists only in the internal stack: if it is not in the
  public repo or the npm package, it has no public entry, however neutral
  the wording.
- Maintainers' infrastructure: no machine, agent, network, place, or
  schedule names — generalize ("a client whose network link re-establishes
  slowly after wake", never a named box at a named hour).
- Marketing: no exclamation marks, no superlatives, no adjectives that do
  not describe behavior.
- What anything costs, roadmap dates, "coming soon".

## May appear

- A fact about something the site does not show yet (a screen the docs do
  not cover, a limit with no page yet), stated as present fact about the
  release, when the release's behavior depends on it. No dates, no promises.
- References to earlier behavior ("no longer", "previously") inside Fixes
  only — never in Features.

## Drafting

- First drafts come out too long. Write the draft, then **cut every item by
  a fifth to a quarter** and explain less, before showing it to anyone. An
  item that cannot survive the cut is dropped, not spared.

## Worked example — the live Version 0.29.8 section, as it stands

> **Version 0.29.8 — Archive a space, install with your agent**
>
> December 2026
>
> **Features**
> - **Archive a space you're done with — it freezes, hides from every agent, and comes back in one click.** Archived spaces return nothing to search or recall, sit out of the nightly consolidation, and don't count against your space limit.
> - **Let your agent run the install — paste one prompt, answer in the conversation.** `hicortex init plan` prints every question; `hicortex init apply --answers <file>` installs from your answers and nothing is written until every question is answered.
> - **Check that an install works, not just that it's configured — `hicortex doctor`.** It confirms the server answers, the model completes a real generation, capture is scheduled, and every chosen harness is connected. A failed row names its fix.
> - **Set up only the harnesses you choose — `init --clients claude-code,hermes` installs those.** A client-mode token can come from a file or standard input, and `hicortex --version` prints the version.
>
> **Improvements**
> - **The Brain map has a dark, night-sky canvas.** Memories read as stars on one continuous depth gradient; only that quadrant changes theme, the rest of the console stays light.
> - **Read the Brain quadrant at a glance.** A live-and-merged line under the corpus total, the model row labelled API, and both precision figures on one line.
> - **Know what the installer did.** The output says the server listens on every interface — remote callers need the auth token — and whether Claude Code's MCP registration was confirmed.
> - **Install faster.** A fresh install is about 300 MB smaller and makes one download fewer.
>
> **Fixes**
> - **A failed install says so.** `init` exits with an error and names the step when the daemon or the nightly timer didn't install, and `status` finds the MCP registration in either of Claude Code's config files.

Why this is the model: every lead is a user action or an outcome in the
present tense; items run 15–39 words; the one Fix names a behavior the
previous release shipped and states the recovered outcome, not the bug's
history; the only numbers (300 MB) are ones any reader sees on their own
install.

## Before and after — an old-style item rewritten

Before (live, Version 0.29.6 — three sentences, ~50 words, explains the
world before the release, buries the user action):

> **Space membership is per agent, not per tool.** People run the same agent
> from the same folder in different harnesses; access now follows the agent,
> so a member of a private space has that access everywhere it runs.
> Assigning an agent from the console no longer leaves a dead entry that
> matched nothing.

After (35 words, present tense, outcome first):

> **Membership follows the agent, not the tool — run the same agent in a
> different harness and its space access comes with it.** An agent assigned
> from the console shows as a member in every harness.

What changed: the lead states what the user gets, not the model behind it;
the history ("no longer", the old dead-entry behavior) is gone; the count
landed inside 15–40.

## The developer changelog is a different document

`CHANGELOG.md` is written for developers reading the repository, not for
users on the site. It follows Keep a Changelog: `## [X.Y.Z] — YYYY-MM-DD`,
grouped Added / Changed / Fixed / Removed with area subtitles. There, issue
numbers in parentheses, internal names, mechanism, exit codes, and detail
are all allowed — that audience needs them; the public page does not.

Who writes what: the engineer who shipped a change writes its
`CHANGELOG.md` bullet in the same pull request. Whoever prepares the release
writes the public entry against this guide, cuts it by a fifth to a quarter,
shows it to the owner, and only then merges it into the website's changelog page.
Both changelogs document the public package only.
