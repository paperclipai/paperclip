# Private cloud deployment

Use a persistent Linux VPS with Docker Engine and Docker Compose 2.24.4 or newer (the overlay uses !override). No Mac installation is required. Review hosting costs before provisioning. This configuration is not yet runtime-tested.

## First start
Clone this repository on the VPS and check out the approved deployment revision. In the docker directory, create a private .env file (chmod 600). Never commit it. Set BETTER_AUTH_SECRET and PAPERCLIP_TOOL_ACTION_SIGNING_SECRET to two independent values generated using openssl rand -hex 32. Preserve both across restarts. Set PAPERCLIP_PUBLIC_URL to http://localhost:3100 for an SSH tunnel or to the actual private HTTPS URL. Set PAPERCLIP_DATA_DIR to an absolute persistent host directory writable by the container user. Keep provider keys absent until approved.

From the docker directory:
```sh
docker compose -f docker-compose.quickstart.yml -f compose.intent-cloud.yml config --quiet
docker compose -f docker-compose.quickstart.yml -f compose.intent-cloud.yml up -d --build
docker compose -f docker-compose.quickstart.yml -f compose.intent-cloud.yml ps
```

The host port binds to loopback only. Access through an SSH tunnel (ssh -N -L 3100:127.0.0.1:3100 user@host) or a separately configured private HTTPS reverse proxy. Do not expose port 3100 publicly. Follow upstream authenticated onboarding and verify anonymous requests cannot access company data. See https://docs.paperclip.ing/reference/deploy/docker/ and https://docs.paperclip.ing/reference/deploy/deployment-modes/.

## Acceptance checklist
- [ ] Validate Compose and build on the selected VPS.
- [ ] Verify authenticated owner setup and private access.
- [ ] Verify persistent database and uploads after restart.
- [ ] Establish encrypted off-host backups and test restore before connecting repositories.
- [ ] Set company and provider budget limits; leave automatic heartbeats disabled initially.
- [ ] Connect selected GitHub repositories with least privilege, initially read-only.
- [ ] Create one company with separate projects for each product and separate agent workspaces.
- [ ] Start with one coordinator and one QA agent; require human review of every write, merge, deployment, payment activation, expenditure, or external message.
- [ ] Verify agent permissions and budget enforcement in a non-production test task.
- [ ] Enable additional engineering, marketing and operations roles only after acceptance.
- [ ] Keep credentials in managed secrets, not GitHub files or agent prompts.
- [ ] Record deployed commit, rollback procedure, monitoring and owner approvals.

This overlay does not provision infrastructure, register accounts, enable agents, or change product repositories.
