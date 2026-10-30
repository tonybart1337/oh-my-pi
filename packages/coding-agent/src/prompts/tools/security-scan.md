OMP-native repository security scans: plan, start, inspect, cancel, validate.
`preflight`: immutable plan pinned to repository snapshot, model, exact OAuth credential.
`start`: plan → background OMP job.
`status`, `cancel`: returned operation ID.
`repository`: path of the Git checkout to scan when it is not the working directory: another repository, or a worktree you created for the scan. Pass the same value to `start`, `status`, `cancel`, `validate`, `cloud_pull`. `security://scans/<id>` resolves from any repository.
`cloud_scans`: Codex Security cloud configurations for the selected ChatGPT account: stored `openai-codex` OAuth account, else the sole provider route a proxy extension registered.
`cloud_start`: creates/enables configuration using `repository_id`, `repository_url`, `environment_id`; consumes account's separate Codex Security cloud allowance; NEVER native-scan fallback.
`cloud_status`: cloud progress.
`cloud_pull`: cloud findings → canonical OMP security store, available through `security://`.
`cloud_status`/`cloud_pull`: `cloud_configuration_id` required. Cloud actions: `credential_id` MAY pin OAuth account; `cloud_provider` MAY pick provider route (REQUIRED when several are registered).
Security MUST be enabled in settings.
