# 87 — Merge through GitHub, not the local queue

**Status:** building (accepted by the owner 2026-12-22; steps 2 and 3 of the approach are built). Asked: should Approve in the app merge the task's GitHub PR? Checked first; the answer
below is a smaller change.

## Why
- Approve ([ADR 0032](../decisions/0032-merge-queue.md)) fast-forwards the server's local `main` and never pushes.
- On this repo it has never merged an item. All 22 items marked merged landed another way, mostly as GitHub PRs. The
  one approve tap ended with "the target branch moved", because `main` moves on GitHub.
- `main` has no branch protection. Several PRs on 2026-12-17/18 merged seconds after opening, before their checks ended.

## What exists (checked 2026-12-22)
- Here: `ci.ts` reads a branch's PR, checks and merge state through `gh`; `ci_sheet.dart` opens the PR;
  `task-merge-watch.ts` closes a queue item once its commits are on origin.
- GitHub: [required checks and auto-merge](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/automatically-merging-a-pull-request),
  and merging from GitHub Mobile. Its merge queue needs an organization, and this repo is user-owned.
- Others: Claude Code Desktop's ["Merge when ready"](https://code.claude.com/docs/en/desktop) uses GitHub auto-merge;
  [Vibe Kanban](https://vibekanban.com/docs/workspaces/git-operations) sends PR merges to GitHub.

## Approach
1. **GitHub settings, no code:** require the `ci` and `leak-scan` checks on `main`, turn on auto-merge, allow merge
   commits only (the merge watch checks ancestry, which squash and rebase merges break).
2. **App:** the merge screen shows the PR's number, base branch and checks, with "Open on GitHub".
3. **Daemon:** refuse Approve for a project with a GitHub origin and say why. Projects without a remote keep the queue.

## Not doing: Approve merges the PR
- It would be the daemon's first GitHub write and needs a credential that can write repo contents.
- It is not a real gate: sessions run as the same user as `gh` and can merge without it.
- The queue tests a rebased commit, not the PR's head, so the tested and merged commits differ.
- Revisit, with an ADR and a separate narrow token, if merging inside the app is still wanted after 1 to 3.

## Risks / open
- `scripts/release.sh` pushed its version commit straight to `main`; it now merges it through a PR, so no bypass is
  needed. Checks add several minutes to a release.
- PRs need not be up to date with `main` before merging, so two green PRs can still break `main` together; CI on
  `main` shows it.
- A session holding the owner's `gh` login can change these settings. Only a separate account for sessions fixes that.
- Not checked: whether PR links open in GitHub Mobile on the owner's phone.
