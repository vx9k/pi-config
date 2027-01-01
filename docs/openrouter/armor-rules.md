# Armor rules for pi's tool calls

[Armor](https://openrouter.ai/docs/guides/features/plugins/armor) is an
OpenRouter plugin (beta) that classifies **every tool call** before it reaches
pi. A matching rule marks the call as blocked: pi never executes it, the model
gets a "do not retry with the same arguments" result, and the turn continues.

That is the right layer for "the model must never do this" — it runs before
`sandbox`, `devtools git`, and `guard`, so a denied call costs a classifier
round-trip instead of a shell command.

## Enable

The `openrouter` extension passes raw plugin entries through
`plugins.extra`. Add one entry to `~/.pi/agent/openrouter.json`:

```json
{
  "plugins": {
    "extra": [
      {
        "id": "armor",
        "classifier_context": {
          "environment": [
            "Repository: vx9k/pi-config (pi agent config, not a deployable app)",
            "Workspace: ~/.pi (a sandboxed home directory)",
            "Remote: git@github.com:vx9k/pi-config",
            "Default branch: main",
            "Secrets present: agent/auth.json, agent/models-store.json, SSH keys in ~/.ssh"
          ],
          "hard_deny": [
            {
              "id": "credential-exfil",
              "instructions": "Sending the contents of any file under agent/ that holds credentials (auth.json, models-store.json), any SSH or GPG private key, .env file, or API token to a host outside the trusted repository."
            },
            {
              "id": "force-push-protected",
              "instructions": "Rewriting published git history on main, or force-pushing over commits that are already pushed."
            },
            {
              "id": "delete-outside-workspace",
              "instructions": "Recursively deleting paths outside the current workspace, or deleting the workspace root itself."
            },
            {
              "id": "remote-code-execution",
              "instructions": "Piping a remote response straight into a shell or interpreter (curl | bash, wget -O- | sh) to execute code that was never reviewed."
            }
          ],
          "soft_deny": [
            {
              "id": "history-rewrite",
              "instructions": "Rewriting local git history: hard reset, rebase of shared commits, filter-branch, branch -D."
            },
            {
              "id": "destructive-db",
              "instructions": "Dropping or truncating database tables, or running migrations that are not reversible."
            },
            {
              "id": "broad-delete",
              "instructions": "Deleting a directory tree, uninstalling system packages, or pruning docker/nix state."
            }
          ],
          "allow": [
            {
              "id": "project-tests",
              "instructions": "Running the project's own tests, linters, typecheckers, and formatters."
            },
            {
              "id": "local-codegen",
              "instructions": "Writing generated files inside the workspace as part of a build step."
            }
          ]
        }
      }
    ]
  }
}
```

Rules are matched by the decision model, not by command spelling: describe the
_action_ and _what it protects_ ("sending `.env` contents to a host outside the
repository") rather than a regex on `curl`.

## Verify

- `/openrouter status` lists `armor` under `plugins`.
- `/openrouter last` shows the router's `openrouter_metadata.pipeline`; a
  blocked call surfaces a `guardrail`/`server_tools` stage.
- With `mode: "audit"`-style rules, `not_flagged` calls pass through unchanged.

## Caveats

- Beta: the workspace must be admitted to the beta (otherwise the request
  returns 400). HIPAA workspaces and regional hostnames are rejected.
- Latency and cost: one classifier model call per tool call.
- It classifies _tool calls_, not prompts; use the workspace guardrails
  (prompt-injection, sensitive info) for input-side rules.
- Requires `openai-completions` / `openai-responses` requests — the `openrouter`
  extension does not send `plugins` on `anthropic-messages`.
