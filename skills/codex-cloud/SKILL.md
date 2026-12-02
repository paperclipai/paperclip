---
name: codex-cloud
description: Delegate any code change in a repo with a company Codex Cloud environment. Own the spec and judge the result.
---

Use this skill for any code change in a repo with a company Codex Cloud environment. Write the spec and review the work. Leave code edits to Codex Cloud.

1. Write a spec with the outcome in plain words, what done looks like, the files or areas involved, and the tests that must pass. Instruct Codex Cloud to open a PR to the repo's default branch.
2. Use the helper shipped with this skill. Run from a branch that exists in the Cloud repo. Save the task ID on the issue so you can resume review if interrupted.

   ```sh
   bash <skill-dir>/scripts/codex-cloud.sh start "<spec file>"
   bash <skill-dir>/scripts/codex-cloud.sh wait <task>
   bash <skill-dir>/scripts/codex-cloud.sh diff <task>
   ```

   The run needs a Codex CLI signed in to ChatGPT and `CODEX_CLOUD_ENV_ID` set for the target repo. Set it through the project's environment variables or bind a company secret through the agent's Secrets & variables settings. If a wait times out, keep the task ID and check that task again before submitting another.
3. Read the whole diff and PR, including test results. Judge whether the change meets the spec, is correct, is small, has the required tests, and avoids unrelated changes. If it falls short, start a follow-up task from the remote PR branch when one exists. Name the PR and the exact fixes needed. After at most three rounds total, hand any remaining problems to the board with the PR and task IDs.
4. When the work meets the spec, say so on the issue and link the PR. Leave merging, deploying and restarting to the existing local merge and deploy step.
