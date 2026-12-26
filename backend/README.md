# Chaox API

The .NET 10 API: simulations and their versions, runs and sweeps, `/mcp`, Chaox AI, and the calls to and from the
cloudrunner. [Architecture](../docs/architecture.md) says how it fits with the other parts,
[CONTRACTS.md](../docs/CONTRACTS.md) what its routes answer and [Configuration](../docs/configuration.md) what can be set.

| Project | What is in it |
|---|---|
| `Chaox.Api` | Endpoints, `/mcp` (`Mcp/`), signed calls and links (`Security/`), startup |
| `Chaox.Application` | A command or query per file, with its handler and validator. `Agents/` has the tools behind `/mcp` and Chaox AI, `Ai/Agent/` Chaox AI's turn, `Runs/` a run's life: submitting, usage, reconciling, checks, uploads |
| `Chaox.Domain` | Entities and repository interfaces |
| `Chaox.Infrastructure` | EF Core and its migrations, object storage, AI providers, the cloudrunner's client, background work |
| `Chaox.Application.Tests`, `Chaox.Api.IntegrationTests` | Unit tests, and tests through the real HTTP pipeline |

Sign-in, workspaces, plans, usage, API keys' storage, problems, rate limits and health checks come from the shared packages
(`Jagveer.Platform.*`). Change them there.

`Chaox.Application` embeds files from outside `backend/`: `shared/mcp/tools.json` (the tools' contract),
`runtime/src/chaox/guide.md` (what assistants and Chaox AI read), `_version.py` and `runtime/examples/*.py`. The next build
picks up a change to them, and tests check that they agree.

## Run it

[Development setup](../CONTRIBUTING.md#running-services-from-source) starts what it needs. Then
`dotnet run --project backend/Chaox.Api` listens on `http://localhost:5080`, with Swagger at `/swagger`.

## Migrations

There is one PostgreSQL database and a set of migrations for each of the four DbContexts, applied before the API listens.

```bash
backend/scripts/add-migration.sh AddSomething   # adds one to every context whose model changed
backend/scripts/check-migrations.sh             # fails when a model change has none (CI runs it)
```

## Test it

The API tests run on PostgreSQL, each on a database of its own, and a few need S3. Without the addresses they are skipped:

```bash
CHAOX_TEST_POSTGRES='Host=localhost;Port=5432;Username=chaox;Password=chaox' \
CHAOX_TEST_S3='http://127.0.0.1:9000|minioadmin|minioadmin' dotnet test backend/Chaox.slnx
```
