---
name: handoff
description: Save session progress to specs/handoff.md
disable-model-invocation: true
---
1. Read specs/handoff.md and the latest entries in specs/decisions.md.
2. Run git status and git log -5.
3. Rewrite the handoff body so it reflects:
   - the CURRENT step
   - what was completed this session
   - decisions I made this session (also make sure they are in specs/decisions.md; tell me if any are missing, and don't add them without asking)
   - open questions, each with your recommended answer
   - the exact next action
4. Record migration state: which migrations are written, which are applied to the database, and which are pending. If you are not sure whether one is applied, say so rather than guessing.
5. Record any test data or fixtures left in the database (TEST venue, test shows, test accounts, flags switched on for testing) and whether each should be cleaned up or reset.
6. Mark any uncommitted or unpushed work explicitly.
7. Never write secrets, key values, tokens, webhook secrets, passwords or tunnel/ngrok domains into the handoff. The repo is public. Variable names are fine, values are not.
8. Do NOT commit. Print the git add and git commit commands for me to run.
