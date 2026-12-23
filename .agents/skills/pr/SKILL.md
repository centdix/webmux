---
name: pr
user_invocable: true
description: Open a draft pull request on GitHub. MUST use when you want to create/open a PR.
---

# Pull Request Skill

Create a draft pull request with a clear title and explicit description of changes. We are inside a fork. You MUST open the PR against the fork main, never against the original repo.

## Instructions

1. **Analyze branch changes**: Understand all commits since diverging from main
2. **Push to remote**: Ensure all commits are pushed
3. **Create draft PR**: Always open as draft for review before merging, with `gh pr create --repo centdix/webmux --base main --draft`

## PR Title Format

Follow conventional commit format for the PR title:

```
<type>: <description>
```

### Types

- `feat`: New feature or capability
- `fix`: Bug fix
- `refactor`: Code restructuring
- `docs`: Documentation changes
- `chore`: Maintenance tasks
- `perf`: Performance improvements

### Title Rules

- Keep under 70 characters
- Use lowercase, imperative mood
- No period at the end

## PR Body Format

The body MUST be explicit about what changed. Structure:

```markdown
## Summary

<Clear description of what this PR does and why>

## Changes

- <Specific change 1>
- <Specific change 2>
- <Specific change 3>

## How it was tested

- [ ] <Work verification 1>
- [ ] <Work verification 2>
```

## Screenshots

If the PR visibly changes the UI, add a `## Screenshots` section after the summary, with a mobile view too if the layout changes. See `frontend/AGENTS.md` for how to take them.

- Use mock data only: the repo is public.
- Commit the images to the `pr-assets` branch under `<branch>/`, from a temporary worktree. Never commit them to the PR branch.
- Embed them with `<img src="https://github.com/centdix/webmux/blob/pr-assets/<branch>/<name>.png?raw=true" alt="<what it shows>" width="720">`.
- If you can't take them, say why in the PR.

Once the PR is opened, return the PR url to the user.
