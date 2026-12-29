# Coordinator chat evals

Scripted conversations with a real agent in its chat, to answer two questions about a build: does the coordinator work, and is it good to work with?

Each conversation runs in a new company on a **local** instance, as the person would use it. The suite records everything the person could see (messages, reactions, cards, tasks, results) with times, then assesses it in three layers:

1. **Checks** pass or fail: every message got a visible sign of its own, every task outcome was reported without asking, no needless approval, no repeated report, plus the point of each scenario. Code decides what the record shows by itself: times, links between messages, tasks, states and saved documents. What a text says, such as a right answer or a guide in Spanish, is an expectation in `expects`, and the judge decides it with a quote as evidence. With `--no-judge` those checks are left out.
2. **Measures**: time to the first sign from the agent (the 👀 that Paperclip adds to each message does not count), time the chat was busy, time until a finished task was reported, words per message.
3. **Judge**: a model scores routing, responsiveness, clarity, tone, updates and truthfulness. `compare` shows it two builds of the same conversation blind, in both orders.

The scenarios are in `scenarios.ts`; those on messages that belong to an existing task are in `follow-up-scenarios.ts`. In `task-question` and `subtask-question` a task asks the person something, and the suite answers the card that the chat shows. Model output varies, so read a single failed check in the transcript before acting on it, and use `--repeat 3` for a decision.

## Run

Start a local instance, then:

```bash
export ANTHROPIC_API_KEY=...   # Claude agents and the judge
export OPENAI_API_KEY=...      # Codex agents
export GEMINI_API_KEY=...      # Antigravity agents
export XAI_API_KEY=...         # Grok agents; leave it out to use the `grok` login in the server's home folder
export OPENROUTER_API_KEY=...  # OpenCode agents, with --model openrouter/<vendor>/<model>
TSX="node cli/node_modules/tsx/dist/cli.mjs evals/coordinator/run.ts"

$TSX run --url http://127.0.0.1:3100 --agent claude --label before
$TSX run --url http://127.0.0.1:3100 --agent claude --label after --only burst,stuck-task
$TSX rescore coordinator-eval-results/before-claude.json
$TSX compare coordinator-eval-results/before-claude.json coordinator-eval-results/after-claude.json
```

The `restart` scenario restarts the server while a task runs, so it runs alone: `--only restart --restart "<command that stops and starts the server>"`.

Options: `--model`, `--repeat`, `--parallel`, `--out`, `--no-judge`. Runs cost model usage. Results stay out of git; they contain full conversations but no credentials.

`pnpm exec vitest run --root evals/coordinator` tests the measures without a model.
