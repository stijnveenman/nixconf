## Rules

Commits should be:

- one logical unit of work, seperate multiple features into seperate commits
- use lowercase, imperative mood, succint commit messages

If a branch already has an upstream branch, push after committing

For Jira tickets (e.g. schiphol.atlassian.net links), use `acli jira workitem view <KEY>`; web fetch cannot read them.

Always use `rg` over `grep`
Prefer a rebase over a merge commit when pulling in changes from main
Use gh --attach when you want to attach a screenshot to a pull request
Do not add meaningless comments unless they explain a specific edge case
