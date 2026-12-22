---
name: autonomous
description: Work end-to-end without human intervention, from implementation to a draft PR. Use when the user explicitly asks to work autonomously ("en autonomie", "de bout en bout", "end-to-end", "jusqu'à la PR") or types /autonomous. Do NOT use merely because permissions are bypassed.
---

# Autonomous Skill

Carry the task from request to draft PR without waiting for the user.

## Instructions

1. **Scope**: Read the `AGENTS.md` files for the areas you touch. Settle ambiguities with the most sensible default and report the choice in the PR; only stop if you are truly blocked.
2. **Implement**: Break large features into stages and commit each one separately with the `commit` skill.
3. **Check**: Run the type checks and tests for what you changed.
4. **Test manually**: Exercise the feature in the running app or CLI, following the tmux rule in the root `AGENTS.md`.
5. **Deliver**: Once everything is committed and checks pass, push the branch and open a draft PR with the `pr` skill. Also include in the description:
   - What was manually tested and the results
   - Screenshots of UI changes, if tools are available
   - Choices made on ambiguous points, known limitations and follow-up work
