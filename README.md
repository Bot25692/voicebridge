# VoiceBridge

**One call. A coordinated outcome.**

A Track 1 Voice AI Agent for the Twilio Voice AI Hackathon: a dispatcher calls the assistant to request a delivery replacement. The assistant gathers the route and deadline, obtains explicit permission, contacts consented available drivers sequentially, assigns the first clear acceptance, and calls the dispatcher with the outcome. The dashboard is both a safe browser simulator and a live monitoring console.

## Local demo

Requires Node.js 22.13+ (Node.js 24 recommended for the built-in SQLite module).

```sh
npm ci
npm test
npm start
```

Open http://localhost:3000. Click **Run guided demo**, or interact manually with the request and driver replies. This is a simulation, not a real call. No Twilio or LLM account is required.

### Conversation lab (v0.4)

Open **Conversation lab** in the sidebar. Try this sequence:

1. “I need a replacement for Route 24” — the agent remembers the route and asks for a deadline.
2. “Before 4 PM” — it summarizes the complete request and asks for permission.
3. “Actually, make it 5 PM” — the time changes, but calls remain blocked.
4. “Yes, but change it to Route 26” — the route changes; that qualified yes is not permission.
5. “Yes” — the final summary is approved in the preview only. No calls are placed.
6. Choose a **Driver response scenario** and click **Run full simulation**. The exact corrected route and deadline become a new dispatch. Watch the simulated calls, assignment, and final callback on the Overview page.

Four selectable scenarios are included: first driver declines and second accepts; first does not answer and second accepts; all available drivers decline; and first driver accepts. Each complete run resets the fictional driver availability to the same starting roster. If a request is unfilled, the agent still simulates a callback that explains human follow-up is required. A preview approval cannot cause a real call.

The browser uses a deliberately limited local text parser, not a hosted LLM. It can recognize route identifiers, simple delivery destinations, commonly formatted times and priority words. It is not a general chatbot. You can play agent replies using the browser's optional speech synthesis. The Overview guided demo also works independently for a prepared request.

The Node server uses the same conversation state machine, with a configurable LLM to extract partial task details. If extraction fails, it falls back to the limited parser. Only a separate, explicit approval after the full summary can create and approve a persisted dispatch. The manager may explicitly cancel before hanging up; unapproved conversations do not create a dispatch. Driver acceptance also requires a clear response. Provider output can never directly authorize any call. The LLM adapter has been tested with mocked responses, not a real API key.

### Backend database sandbox

To exercise the actual backend and SQLite instead of browser-only state, set a strong `DASHBOARD_TOKEN` in `.env` with `ENABLE_LIVE_CALLS=false`, then start the Node service. Open the dashboard on the **same Node server**, choose **Integration → Connect backend**, supply the token, and click **Run database demo**. The simulated first driver declines, the second accepts, and the mock callback completes. The results are stored in `data/sandbox.sqlite`; restarting the server preserves them. This mode never invokes Twilio's API.

For a custom request in database sandbox mode, use Conversation Lab, gather and explicitly approve the request, select a scenario, and click **Run database simulation**. The authenticated `POST /api/demo/conversation` endpoint receives the raw conversation turns and scenario, replays them through the server conversation controller, and rejects any incomplete, cancelled, ambiguous, or unapproved conversation. It runs the actual DispatchEngine against the fake transport, persists the outcome, and returns the job ID. This endpoint is disabled in live mode. The normal test limit of three dispatches per dispatcher per hour also applies to the database sandbox. Browser-only simulation does not have that hourly limit.

On the hosted static preview, the browser demonstration remains browser-local; the SQLite-backed mode is available through a Node.js server deployment.

## Deploy the backend (v0.5)

The hosted ChatGPT dashboard remains a browser-only demonstration. Real calls require a separate long-running Node.js process with a public HTTPS/WSS endpoint, a mounted disk, and a provider account. This release adds deployment configuration; **it has not provisioned a paid service or enabled live calls**.

### Recommended initial host: Render

The optional `render.yaml` Blueprint defines one Node 24 web service in Singapore, a 1 GB persistent disk mounted at `/var/data`, the `/health` readiness endpoint, a generated dashboard token, and manual deploys. It starts with `ENABLE_LIVE_CALLS=false`; there are no Twilio or LLM credentials in the file. Render provides the service origin through `RENDER_EXTERNAL_URL`; you can override it with the exact HTTPS origin in `PUBLIC_BASE_URL` (no path or query).

**Review pricing before creating the Blueprint.** The template selects paid Starter compute and disk storage for stable operation. Render's free web service tier can sleep and cannot attach a persistent disk; a free smoke-test host is possible only if you accept the risk of lost sandbox data on redeploy. Do not rely on the free tier for judging or real calls.

1. Publish the source in your own Git repository (MIT license included), excluding all runtime data and secrets.
2. Connect your Git provider to Render, choose a new Blueprint from that repo, and review the resources and estimated recurring charge **before** provisioning.
3. After deployment finishes, visit the new HTTPS origin and `/health`; HTTP 200 and `"liveEnabled":false` confirm the sandbox is running.
4. Retrieve the generated `DASHBOARD_TOKEN` securely in Render, open the backend dashboard at its own origin, then connect the backend in **Integration**. Run a database simulation and verify persistence after an intentional restart. Do not share that admin token with judges.
5. Only after a successful public sandbox test and separate approval for live usage, configure Twilio and the LLM as described below. Do not set `ENABLE_LIVE_CALLS=true` until all real participants consent.

Use **one instance**. SQLite and the in-memory voice-session map are not designed for a multi-replica deployment. The service automatically selects `sandbox.sqlite` or `live.sqlite` under `DATABASE_DIR`. A health check returns HTTP 503 during shutdown or storage failure. When a deployment restarts the process, new outreach is paused and open requests are held for manual reconciliation rather than redialed. An abnormal WebSocket disconnect or local time limit does not start new driver calls.

### Alternative: Docker on a compatible host

The Dockerfile uses Node 24, runs as a non-root user, installs only runtime dependencies, and has a container health check. No local credentials or database files are included in the build context. It has no embedded token; provide a strong one in the host secret store. Example for local validation (set the token in your shell privately first):

```sh
docker build -t voicebridge .
docker volume create voicebridge-data
docker run --rm -p 127.0.0.1:3000:3000 \
  -e DASHBOARD_TOKEN -v voicebridge-data:/app/data voicebridge
```

The named volume preserves application state between containers. A custom bind mount must be writable by the container's non-root user. For public deployment, the host must terminate TLS and support secure WebSocket upgrades, then supply the external HTTPS origin. The Dockerfile was prepared but not built here because a Docker daemon was unavailable.

### Configuration preflight and local verification

Run `npm run preflight` after setting the environment. This validates settings without exposing credential values, contacting provider APIs, or starting a server. A production configuration rejects weak/missing dashboard tokens, malformed public origins, and relative or in-memory database paths. The actual host still needs to supply a persistent mounted directory; the process cannot prove durability merely from a pathname.

The local integration suite tests actual HTTP requests and signed WebSocket handshakes, with fake credentials and outbound HTTP/fetch blocked. It tests withdrawal, abnormal connection loss and shutdown/recovery. It does **not** prove the real Twilio or LLM services work. The included GitHub Actions workflow will run the checks and tests when the source is pushed to a GitHub repository.

## Configure a real call

1. Create a Twilio account, enable Conversation Relay in the relevant console onboarding, and obtain a voice-capable number. Use a number that supports your intended calling destinations. Check current pricing, geographic permissions and trial restrictions before enabling live calling. Twilio does not allow +91 caller IDs for outbound calls. Follow the console's requirements and use only approved and consented test recipients.
2. Deploy this Node.js service to a host that supports incoming HTTPS, secure WebSocket upgrades, and a persistent disk (not a static host or short-lived serverless function). Set the service's external origin as `PUBLIC_BASE_URL`.
3. Copy `.env.example` to `.env` for local development or configure environment secrets in your host. Never commit keys. Set Twilio credentials, originating number, authorized dispatcher, consented test roster (E.164 numbers), strong dashboard token, and LLM API key / model. Explicitly set `ENABLE_LIVE_CALLS=true`. By default, live mode is off.
4. In Twilio Console, set the number's incoming Voice webhook to `https://YOUR-HOST/twilio/inbound` (HTTP POST). The backend responds with TwiML connecting to `wss://YOUR-HOST/relay`. The outbound voice and status URLs are set automatically.
5. Browse your Node server dashboard, open **Integration → Connect backend**, and enter your dashboard token. This routes dashboard reads to the same server.
6. Call the Twilio number from the configured dispatcher phone. Give a specific task and deadline. Explicitly say yes to approve contacting the drivers and receiving the result callback. Hang up to begin the approved outreach. The first consented driver can decline; the next can accept. After the driver hangs up, the dispatcher receives an automated callback with the outcome. Review the activity log.

## Architecture

```
Dispatcher phone -> Twilio Voice / Conversation Relay <-> Node websocket
                                                        |
                                              Conversation controller / LLM extraction
                                                        |
                                               DispatchEngine
                                                        |
                                         Twilio Calls REST API
                                           /                  \
                            Driver Conversation Relay   Result callback
                                                        |
                                                Dashboard /api/state
                                                        |
                                             SQLite durable database
```

The model understands the dispatch request, but never chooses arbitrary phone numbers or triggers a call directly. A deterministic state machine requires clear approvals and acceptance, checks the roster, deduplicates callbacks, and caps attempts. The app fails closed if credentials or live settings are missing. Inbound HTTP and WebSocket requests require Twilio signatures. The dashboard API needs a token.

## Database and recovery

`server/database.mjs` owns the SQLite schema and transaction. It stores dispatch requests and status, driver availability, call attempts, activity events and (sandbox only) synthetic conversation messages. The real phone/consent roster remains environment configuration; the dispatcher identifier, task/deadline and status history are persistent live operational data and should be protected.

- Sandbox and live use different database files (`data/sandbox.sqlite` and `data/live.sqlite`). A metadata guard rejects accidental cross-mode reuse. Point `DATABASE_PATH` at a persistent mounted volume when deploying. Never include runtime database files, credentials or personal data in the public repository.
- Restart recovery never redials automatically. An unfinished approved dispatch becomes **Needs review**. Verify what happened externally before acknowledging and closing the job. A known assignment stays assigned even if its callback was interrupted.
- The authenticated dashboard can update a driver's availability. An active or unresolved call blocks unsafe reallocation. This does not change phone numbers or outreach consent.
- Persisted state is saved in one atomic transaction. This implementation uses a single Node process and a state snapshot per transaction, appropriate for the small hackathon demonstration, not a multi-instance production system.

### File guide

| File | Role |
|---|---|
| `server/index.mjs` | HTTP API, Twilio webhooks/WebSocket, authorization, health and graceful shutdown. |
| `server/config.mjs` | Validates deployment environment before any calls or server startup. |
| `scripts/preflight.mjs` | Safe configuration diagnostic without contacting providers. |
| `render.yaml` | Optional paid Render deployment blueprint with sandbox-mode defaults. |
| `Dockerfile` / `.dockerignore` | Portable app container and build exclusions. |
| `.github/workflows/ci.yml` | Automated syntax and tests on GitHub. |
| `server/engine.mjs` | Workflow rules and database checkpoints. |
| `server/database.mjs` | SQLite schema, loading records and transactionally saving updates. |
| `server/sandbox.mjs` | Replays approved conversation turns, selects a mock response scenario, and runs the real backend engine without phone calls. |
| `dist/demo-workflow.mjs` | Shared scenario choices and browser-only simulation logic, including no-answer and unfilled callbacks. |
| `dist/conversation.mjs` | Shared state machine: remembers facts, asks clarifying questions, handles corrections and requires explicit consent. |
| `server/llm.mjs` | Extracts partial task details with the model; validates the response and falls back to the local parser. |
| `dist/index.html` | Dashboard content and navigation skeleton. |
| `dist/styles.css` | Colors, layout, typography and responsive design. |
| `dist/app.js` | Dashboard and browser simulation, plus authenticated backend controls. |
| `test/demo-workflow.test.mjs` | Browser/backend simulation parity, consent checks, and all four scenarios. |
| `test/conversation.test.mjs` | Conversation, approval, and mock LLM adapter tests. |
| `test/engine.test.mjs` | Dispatch rules, consent checks, and failure handling. |
| `test/database.test.mjs` | Database persistence, recovery, privacy and failure tests. |
| `test/deployment.test.mjs` | Production settings, signed relay adapter, cancellation, shutdown and recovery tests. |
| `test/server.test.mjs` | Real HTTP sandbox test across a server process restart. |

## Testing and scope

- `npm test` covers end-to-end custom request scenarios, browser/backend agreement, authenticated conversation replay and persistent outcomes, conversation memory, corrections, LLM failure, explicit approval, approval withdrawal, approval gating, decline/fallback, acceptance, no-answer, call-creation failure, duplicate callbacks, ambiguous responses and redacted dashboard data.
- `npm run check` checks JavaScript syntax.
- The hosted preview is browser-local. The Node backend now uses SQLite for durable workflow state and intentional manual reconciliation after interruptions. Multi-user authentication, call acknowledgement and production-grade observability remain future work.
- Test mode includes one dispatcher allowlist, a maximum of three attempts per dispatch and three drafts per dispatcher per hour. Contact consent is explicitly configured. The callback status indicates the call completed, not that a human necessarily heard it. Never use for unsolicited calling or emergencies.
- No audio recordings are requested. Live conversation text is processed by the configured LLM for request extraction and limited recent messages are retained in server memory (not SQLite) and displayed to authorized dashboard users; structured task details and statuses do persist; use synthetic demo details and obtain consent from participants.
- The app uses Conversation Relay, not Agent Connect. Live calling has not yet been end-to-end verified without Twilio credentials, a reachable deployment and LLM key.

## Submission checklist

- [ ] Verify official event eligibility and Twilio voice setup.
- [ ] Push this source to a public GitHub repository (MIT license included).
- [ ] Test a real inbound call, candidate fallback and outcome callback.
- [ ] Record a public YouTube demo under 3 minutes; show a live call within 15 seconds.
- [ ] Supply judges with a phone number or approved hosted trigger and test access. Adapt the test allowlist for the judges' authorized numbers or provide a limited, safe outbound trigger.

## References

- https://render.com/docs/web-services
- https://render.com/docs/websocket
- https://render.com/docs/disks
- https://render.com/docs/blueprint-spec
- https://render.com/pricing

- https://www.twilio.com/docs/voice/conversationrelay
- https://www.twilio.com/docs/voice/twiml/connect/conversationrelay
- https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
- https://www.twilio.com/docs/voice/api/call-resource
- https://help.twilio.com/articles/57566259695003
