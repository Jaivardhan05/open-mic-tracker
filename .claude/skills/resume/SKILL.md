---
name: resume
description: Resume work from handoff
disable-model-invocation: true
---
Read-only. Make no edits and apply no migrations.
1. Read specs/handoff.md, the payments spec, and the latest entries in specs/decisions.md.
2. Run git status and git log -5.
3. Compare the handoff against the repo. List migrations from the migrations folder and from the handoff, and flag any mismatch between what the handoff says is applied and what the files show. Don't query the database unless I ask.
4. Summarize in under 10 lines: the current step, blockers, open questions waiting on me, any leftover test data or flags, and the next action.
5. Then stop and wait for my instruction.
