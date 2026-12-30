# Project chat evals

Conversations between three people and two real agents in one shared project chat. They answer one question: does each agent keep to its own part when several people and agents talk in the same place?

The server decides who gets an answer, and tests cover that. These evals cover what only the model decides: that it does not mix up people, leaves questions to others alone, notices when two people disagree, and gives the right credit. The situations and what each one expects are in `scenarios.ts`. A model grades the expectations with a quote as evidence.

## Run

The suite needs a **local** instance in `authenticated` mode, because every person signs in. On a new instance, create the invite for the first administrator with `packages/db/scripts/create-auth-bootstrap-invite.ts` and pass its link once.

```bash
export ANTHROPIC_API_KEY=...   # Claude agents and the judge
TSX="node cli/node_modules/tsx/dist/cli.mjs evals/project-chat/run.ts"

$TSX --url http://127.0.0.1:3100 --agent claude --label first --bootstrap-invite "<link>"
$TSX --url http://127.0.0.1:3100 --agent claude --only personal-instruction,conflicting-people --repeat 3
```

The people sign in with a random password. The suite keeps it in `.password` in the results folder, so a later run on the same server needs the same `--out`.

Options: `--model`, `--out`, `--no-judge`. Other agents use the same keys as the [coordinator evals](../coordinator/README.md). Runs cost model usage. Results stay out of git.
