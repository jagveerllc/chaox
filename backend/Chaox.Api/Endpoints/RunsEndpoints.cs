using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Api.Auth;
using Chaox.Api.Middleware;
using Chaox.Api.Security;
using Chaox.Application.Agents;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Application.Runs.Llm;
using Chaox.Application.Runs.Queries;
using Chaox.Application.Runs.Services;
using Chaox.Application.Storage;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Usage;
using Chaox.Domain.Users;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Downloads;
using Jagveer.Platform.Runtime.RateLimits;
using Jagveer.Platform.Runtime.SignIn;
using MediatR;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace Chaox.Api.Endpoints;

/// <summary>
/// Runs (docs/CONTRACTS.md, C11): server runs (quick and batch) on the cloudrunner, uploaded browser runs, their C4
/// recordings, and server checks. Members of its workspace read a run, and others as <c>RunAccess</c> says; starting,
/// cancelling, uploading, deleting and checking need a Member, Admin or Owner.
/// </summary>
public static class RunsEndpoints
{
    /// <summary>
    /// The body cap of <c>POST /runs/{runId}/llm</c>. The run worker sends a batch as at most 2 MiB of compact UTF-8 JSON
    /// (the cloudrunner's <c>MaxLLMBodyBytes</c>), and the cloudrunner forwards it re-encoded by Go's
    /// <c>encoding/json</c> without HTML escaping: only U+2028 and U+2029 still grow, to six bytes for three, so a batch
    /// the worker takes arrives at most twice as large, plus the run's id.
    /// </summary>
    public const long LlmBodyBytes = 2 * (2 << 20) + 64 * 1024;

    /// <summary>
    /// The body cap of <c>POST /runs/{runId}/callback</c>. The cloudrunner's largest callback carries a recording's
    /// <c>summary</c> and <c>error</c>, which come from its <c>run.json</c> (at most 4 MiB, compacted and not HTML-escaped
    /// on the way), and a few small fields.
    /// </summary>
    public const long CallbackBodyBytes = (4 << 20) + 64 * 1024;

    public static IEndpointRouteBuilder MapRunsEndpoints(this IEndpointRouteBuilder app)
    {
        var simulation = app.MapGroup("/simulations/{simulationId:guid}").WithTags("Runs").WelcomeVisitors();

        simulation.MapPost("/runs", CreateRunAsync)
            .RequireAuthorization()
            .Limit("expensive", 30)
            .AllowKeys(AgentScopes.Run)
            .WithName("CreateRun")
            .WithRequestBodyLimit()
            .WithSummary("Start a server run (quick or batch).")
            .WithDescription("A quick run is waited for (Runs:Quick:WaitSeconds): 201 with the ended run, else 202 with the run so far. A batch run answers 202 at once.")
            .Produces<RunResponse>(StatusCodes.Status201Created)
            .Produces<RunResponse>(StatusCodes.Status202Accepted)
            .ProducesProblem(StatusCodes.Status402PaymentRequired)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        simulation.MapGet("/runs", ListRunsAsync)
            .AllowKeys(AgentScopes.Read)
            .WithName("ListRuns")
            .WithSummary("A simulation's runs, newest first, without sweeps' runs (sweep={id}: only that sweep's). Nonmembers see verified runs of public releases.")
            .WithDescription("status, kind and origin (comma-separated, or repeated) keep runs with one of those values; q keeps runs whose name or note contains it.")
            .Produces<ListPage<RunResponse>>(StatusCodes.Status200OK)
            .Produces(StatusCodes.Status404NotFound);

        simulation.MapPost("/runs/upload", UploadRunAsync)
            .RequireAuthorization()
            .Limit("run-uploads", perMinute: 30, atOnce: 2)
            .DisableAntiforgery()
            .WithName("UploadRun")
            .WithSummary("Save a run that ran in the browser: its C4 recording as multipart form fields named by their paths.")
            .Accepts<IFormFileCollection>("multipart/form-data")
            .Produces<RunResponse>(StatusCodes.Status201Created)
            .ProducesProblem(StatusCodes.Status400BadRequest)
            .ProducesProblem(StatusCodes.Status413PayloadTooLarge);

        simulation.MapPost("/check", CheckSimulationAsync)
            .RequireAuthorization()
            .Limit("expensive", 30)
            .AllowKeys(AgentScopes.Run)
            .WithName("CheckSimulation")
            .WithRequestBodyLimit()
            .WithSummary("Check the simulation (or other source) on the server: import, setup and one step. Returns the C5 result.")
            .Produces(StatusCodes.Status200OK, contentType: "application/json")
            .ProducesProblem(StatusCodes.Status409Conflict)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        var run = app.MapGroup("/runs/{runId:guid}").WithTags("Runs").WelcomeVisitors();

        run.MapGet("", GetRunAsync)
            .AllowKeys(AgentScopes.Read)
            .WithName("GetRun")
            .WithSummary("A run. Nonmembers may read only verified runs of public releases.")
            .Produces<RunResponse>(StatusCodes.Status200OK)
            .Produces(StatusCodes.Status404NotFound);

        run.MapPost("/cancel", CancelRunAsync)
            .RequireAuthorization()
            .AllowKeys(AgentScopes.Run)
            .WithName("CancelRun")
            .WithSummary("Cancel a server run. Returns the run; an ended run is returned as it ended.")
            .WithDescription("503 (code run-not-stopped, with Retry-After) when the run could not be stopped: it is still running and the cancel can be retried.")
            .Produces<RunResponse>(StatusCodes.Status200OK)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        run.MapPatch("", UpdateRunAsync)
            .RequireAuthorization()
            .WithRequestBodyLimit(64 * 1024)
            .WithName("UpdateRun")
            .WithSummary("Name a run and write its note. An omitted field is kept; null or empty removes it.")
            .WithDescription("name: one line, at most 100 characters; note: at most 2,000. Members, Admins and Owners of the run's workspace, as for deleting it.")
            .Accepts<UpdateRunRequest>("application/json")
            .Produces<RunResponse>(StatusCodes.Status200OK)
            .ProducesProblem(StatusCodes.Status400BadRequest)
            .Produces(StatusCodes.Status404NotFound);

        run.MapDelete("", DeleteRunAsync)
            .RequireAuthorization()
            .WithName("DeleteRun")
            .WithSummary("Delete an ended run and its recording.")
            .Produces(StatusCodes.Status204NoContent)
            .ProducesProblem(StatusCodes.Status409Conflict);

        // Generated from metrics.csv on each request (never stored), so a person gets two at once, together with the data
        // links below. A literal route, so it wins over the catch-all below.
        run.MapGet("/files/" + RunFiles.MetricsParquet, GetMetricsParquetAsync)
            .Limit("run-exports", perMinute: 30, atOnce: 2)
            .AllowKeys(AgentScopes.Read)
            .WithName("GetRunMetricsParquet")
            .WithSummary("The run's metrics.csv as Parquet (step int64, t double, name string, value double or null), generated on the fly.")
            .WithDescription("Same access, signed links and headers as the recording files; streamed, so it has no Content-Length.")
            .Produces(StatusCodes.Status200OK, contentType: MetricsParquetWriter.ContentType)
            .Produces(StatusCodes.Status404NotFound);

        // A replay reads one file for each chunk of frames, and an export all of them (at most 204) at once.
        run.MapGet("/files/{**path}", GetRunFileAsync)
            .Limit("recordings", 2400)
            .AllowKeys(AgentScopes.Read)
            .WithName("GetRunFile")
            .WithSummary("A file of the run's C4 recording (run.json, sim.py, metrics.csv, logs.jsonl, frames/NNNNNN.cxf.gz).")
            .WithDescription("With exp and sig (a signed link from the MCP tools) the file is served to anyone holding the link until exp, with Access-Control-Allow-Origin: *; a bad or expired link is 403 invalid-file-link.")
            .Produces(StatusCodes.Status200OK)
            .Produces(StatusCodes.Status404NotFound);

        // get_run_data's links: a run's metric rows or log entries as the tool asked for them, signed, never stored.
        app.MapGet("/runs/{runId:guid}/data", GetRunDataAsync)
            .AllowAnonymous()
            .Limit("run-exports", perMinute: 30, atOnce: 2)
            .WithTags("Runs")
            .WithName("GetRunData")
            .WithSummary("A run's data from a signed get_run_data link (what, names, every, format, max_rows, exp, sig).")
            .Produces(StatusCodes.Status200OK)
            .ProducesProblem(StatusCodes.Status403Forbidden);

        // The cloudrunner's callback: authenticated by its HMAC signature, not a user.
        app.MapPost("/runs/{runId:guid}/callback", RunCallbackAsync)
            .WithTags("Run callbacks")
            .WithName("RunCallback")
            .WithRequestBodyLimit(CallbackBodyBytes)
            .WithSummary("Status report from the cloudrunner (C10 RunStatus), signed with X-Chaox-Timestamp and X-Chaox-Signature.")
            .Accepts<RunCallbackBody>("application/json")
            .Produces(StatusCodes.Status200OK)
            .Produces(StatusCodes.Status400BadRequest)
            .Produces(StatusCodes.Status401Unauthorized)
            .Produces(StatusCodes.Status404NotFound)
            .Produces(StatusCodes.Status413PayloadTooLarge);

        // A run's cx.llm() batch (C18), from the cloudrunner: authenticated by its request signature, not a user.
        app.MapPost("/runs/{runId:guid}/llm", RunLlmAsync)
            .WithTags("Run callbacks")
            .WithName("RunLlm")
            .WithRequestBodyLimit(LlmBodyBytes)
            .WithSummary("A server run's batch of model prompts from the cloudrunner, signed with X-Chaox-Timestamp and X-Chaox-Signature.")
            .WithDescription("403 llm-cap or llm-refused, 402 feature-not-included or a usage problem, 409 run-not-active; one result per prompt otherwise.")
            .Produces<RunLlmAnswer>(StatusCodes.Status200OK)
            .Produces(StatusCodes.Status401Unauthorized)
            .ProducesProblem(StatusCodes.Status403Forbidden)
            .ProducesProblem(StatusCodes.Status409Conflict);

        return app;
    }

    /// <summary>
    /// <c>/api/workspaces/{slug}/check</c>: check source that isn't saved (the editor's draft, an agent's code);
    /// <c>/api/workspaces/{slug}/runs</c>: scratch runs (code run without a simulation) and the workspace's runs.
    /// </summary>
    public static RouteGroupBuilder MapWorkspaceRunEndpoints(this RouteGroupBuilder workspace)
    {
        workspace.MapPost("/runs", CreateWorkspaceRunAsync)
            .Limit("expensive", 30)
            .WithTags("Runs")
            .AllowKeys(AgentScopes.Run)
            .WithName("CreateWorkspaceRun")
            .WithRequestBodyLimit()
            .WithSummary("Start a scratch run: Python source run on the server without a saved simulation (members only).")
            .WithDescription("As POST /api/simulations/{id}/runs, with source required.")
            .Produces<RunResponse>(StatusCodes.Status201Created)
            .Produces<RunResponse>(StatusCodes.Status202Accepted)
            .ProducesProblem(StatusCodes.Status402PaymentRequired)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        workspace.MapGet("/runs", ListWorkspaceRunsAsync)
            .WithTags("Runs")
            .AllowKeys(AgentScopes.Read)
            .WithName("ListWorkspaceRuns")
            .WithSummary("The workspace's runs, newest first, without sweeps' runs (sweep={id}: only that sweep's); with scratch=true only its scratch runs.")
            .WithDescription("status, kind, origin and q narrow it as they do a simulation's runs.")
            .Produces<ListPage<RunResponse>>(StatusCodes.Status200OK);

        workspace.MapPost("/check", CheckSourceAsync)
            .Limit("expensive", 30)
            .WithTags("Runs")
            .AllowKeys(AgentScopes.Run)
            .WithName("CheckSource")
            .WithRequestBodyLimit()
            .WithSummary("Check Python source on the server: import, setup and one step. Returns the C5 result.")
            .Produces(StatusCodes.Status200OK, contentType: "application/json")
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);
        return workspace;
    }

    private static async Task<IResult> CreateRunAsync(
        Guid simulationId,
        CreateRunRequest request,
        Caller caller,
        ISender sender,
        RunWaiter waiter,
        IOptions<RunsOptions> options,
        CancellationToken cancellationToken)
    {
        return await StartRunAsync(request, caller.Id, simulationId, workspaceSlug: null, sender, waiter, options, cancellationToken);
    }

    private static async Task<IResult> CreateWorkspaceRunAsync(
        string slug,
        CreateRunRequest request,
        Caller caller,
        ISender sender,
        RunWaiter waiter,
        IOptions<RunsOptions> options,
        CancellationToken cancellationToken)
    {
        if (request.Source is null)
            throw Invalid.Field("source", "A scratch run needs source.");
        return await StartRunAsync(request, caller.Id, simulationId: null, slug, sender, waiter, options, cancellationToken);
    }

    /// <summary>Starts a run of a simulation or a scratch run, and waits for a quick one (201 ended, else 202).</summary>
    private static async Task<IResult> StartRunAsync(
        CreateRunRequest request,
        Guid userId,
        Guid? simulationId,
        string? workspaceSlug,
        ISender sender,
        RunWaiter waiter,
        IOptions<RunsOptions> options,
        CancellationToken cancellationToken)
    {
        if (!TryParseKind(request.Kind, out var kind))
            throw Invalid.Field("kind", "kind must be quick or batch.");

        var run = await sender.Send(new CreateRunCommand(
            userId,
            simulationId,
            kind,
            RunOrigin.Web,
            request.Source,
            request.Params,
            request.Seed,
            request.Steps,
            request.Dt,
            request.RecordEvery,
            request.TimeLimitSeconds,
            request.CpuMillicores,
            request.MemoryMb,
            workspaceSlug,
            Version: request.Version,
            Changes: request.Changes), cancellationToken);

        if (kind == RunKind.Quick && !run.Status.IsTerminal())
        {
            try
            {
                await waiter.WaitForEndAsync(run, TimeSpan.FromSeconds(options.Value.Quick.WaitSeconds), cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                // The client went away; the run goes on.
            }
        }

        var location = $"/api/runs/{run.Id}";
        var body = RunResponse.From(run);
        return run.Status.IsTerminal() ? Results.Created(location, body) : Results.Accepted(location, body);
    }

    private static async Task<IResult> ListRunsAsync(
        Guid simulationId,
        [FromQuery] string? cursor,
        [FromQuery] int? limit,
        [FromQuery] Guid? sweep,
        [FromQuery] string[]? status,
        [FromQuery] string[]? kind,
        [FromQuery] string[]? origin,
        [FromQuery] string? q,
        Caller? caller,
        IRunLlmUsageRepository llmUsages,
        ISender sender,
        CancellationToken cancellationToken)
    {
        var runs = await sender.Send(
            new ListRunsQuery(caller?.Id, simulationId, cursor, limit, sweep, Values(status), Values(kind), Values(origin), q),
            cancellationToken);
        return Results.Ok(await WithLlmAsync(runs, llmUsages, cancellationToken));
    }

    private static async Task<IResult> ListWorkspaceRunsAsync(
        string slug,
        [FromQuery] bool? scratch,
        [FromQuery] string? cursor,
        [FromQuery] int? limit,
        [FromQuery] Guid? sweep,
        [FromQuery] string[]? status,
        [FromQuery] string[]? kind,
        [FromQuery] string[]? origin,
        [FromQuery] string? q,
        Caller caller,
        IRunLlmUsageRepository llmUsages,
        ISender sender,
        CancellationToken cancellationToken)
    {
        var runs = await sender.Send(
            new ListWorkspaceRunsQuery(
                caller.Id, slug, scratch == true, cursor, limit, sweep, Values(status), Values(kind), Values(origin), q),
            cancellationToken);
        return Results.Ok(await WithLlmAsync(runs, llmUsages, cancellationToken));
    }

    /// <summary>A list filter's values: comma-separated, or the parameter repeated; null when none were given.</summary>
    private static List<string>? Values(string[]? values)
    {
        var list = (values ?? [])
            .SelectMany(v => v.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            .ToList();
        return list.Count == 0 ? null : list;
    }

    /// <summary>A page of runs, each with its model calls (C18), read in one query.</summary>
    private static async Task<ListPage<RunResponse>> WithLlmAsync(
        ListPage<Run> runs, IRunLlmUsageRepository llmUsages, CancellationToken cancellationToken)
    {
        var usages = await llmUsages.GetByRunIdsAsync(runs.Items.Select(r => r.Id).ToList(), cancellationToken);
        return runs.With(runs.Items.Select(r => RunResponse.From(r, usages.GetValueOrDefault(r.Id))).ToList());
    }

    private static async Task<IResult> GetRunAsync(
        Guid runId, Caller? caller, IRunLlmUsageRepository llmUsages, ISender sender,
        CancellationToken cancellationToken)
    {
        var run = await sender.Send(new GetRunQuery(caller?.Id, runId), cancellationToken);
        // The run's model calls (C18), shown on its detail only.
        var llm = await llmUsages.GetAsync(run.Id, cancellationToken);
        return Results.Ok(RunResponse.From(run, llm));
    }

    /// <summary>A run's batch of model prompts, which the cloudrunner signed and passed on.</summary>
    private static async Task<RunLlmAnswer> RunLlmAsync(Guid runId, HttpContext http, ISender sender, CancellationToken cancellationToken)
    {
        var request = await ServiceRequestAuth.ReadAsync<RunLlmBody>(http, $"/api/runs/{runId:D}/llm", cancellationToken);
        // The signature covers the path, which names the run; the body must name the same one.
        if (request.RunId != runId)
            throw Invalid.Field("runId", "The body's runId must be the run in the URL.");
        return await sender.Send(
            new RunLlmCommand(runId, request.System, request.MaxTokens ?? 0, request.Temperature, request.Prompts ?? [],
                request.Schema is { ValueKind: not (JsonValueKind.Null or JsonValueKind.Undefined) } schema ? schema : null,
                request.Model),
            cancellationToken);
    }

    private static async Task<IResult> CancelRunAsync(
        Guid runId, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        return Results.Ok(RunResponse.From(await sender.Send(new CancelRunCommand(caller.Id, runId), cancellationToken)));
    }

    /// <summary>
    /// <c>PATCH /api/runs/{runId}</c>: <c>name</c> and <c>note</c>, each a string or null. A field the body leaves out is
    /// kept, so the body is read as JSON: a missing field and a null one mean different things.
    /// </summary>
    private static async Task<IResult> UpdateRunAsync(
        Guid runId, JsonElement body, Caller caller, IRunLlmUsageRepository llmUsages, ISender sender, CancellationToken cancellationToken)
    {
        var changes = Invalid.Members(body);
        if (changes.Select(field => field.Key).FirstOrDefault(key => key is not ("name" or "note")) is { } other)
            throw Invalid.Field(other, "Only name and note can be changed.");
        var run = await sender.Send(
            new UpdateRunCommand(caller.Id, runId, Text("name"), Text("note"), changes.ContainsKey("name"), changes.ContainsKey("note")), cancellationToken);
        return Results.Ok(RunResponse.From(run, await llmUsages.GetAsync(run.Id, cancellationToken)));

        string? Text(string field) => changes[field] switch
        {
            null => null,
            JsonValue value when value.TryGetValue<string>(out var text) => text,
            _ => throw Invalid.Field(field, $"{field} must be a string or null.")
        };
    }

    private static async Task<IResult> DeleteRunAsync(
        Guid runId, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        await sender.Send(new DeleteRunCommand(caller.Id, runId), cancellationToken);
        return Results.NoContent();
    }

    /// <summary>
    /// Streams one recording file from object storage. Only the C4 paths are served (anything else is 404 before
    /// storage is touched). Files are user data, so they are sent as types browsers don't render or run, with a
    /// sandboxing Content-Security-Policy, as attachments; the frame chunks are gzip bytes the player decompresses.
    /// A signed link (<see cref="SignedLinks"/>) is served to whoever holds it, with <c>Access-Control-Allow-Origin: *</c>.
    /// </summary>
    private static async Task<IResult> GetRunFileAsync(
        Guid runId,
        string? path,
        HttpContext http,
        Caller? caller,
        ISender sender,
        IRunRepository runs,
        SignedLinks links,
        IObjectStorage storage,
        IOptions<StorageOptions> storageOptions,
        FileDownloads downloads,
        CancellationToken cancellationToken)
    {
        if (!RunFiles.IsAllowed(path))
            return Results.NotFound();
        var (run, signed) = await RunForFileAsync(runId, path, http, caller, sender, runs, links, cancellationToken);

        var options = storageOptions.Value;
        if (!run.Status.HasRecording() || run.OutputUri is null || !options.IsConfigured)
            return Results.NotFound();

        SetFileHeaders(http, path, signed);
        return await StorageDownload.SendAsync(http, storage, RunFiles.ObjectUri(options, run.Id, path), RunFiles.ContentType(path),
            bytes => downloads.CountAsync(run.WorkspaceId, signed ? null : caller?.Id, bytes, cancellationToken));
    }

    /// <summary>
    /// <c>metrics.parquet</c> (C17): the run's <c>metrics.csv</c> converted to Parquet as it streams from storage, a row
    /// group at a time, so memory stays bounded whatever the run's size. Access, signed links and headers are those of
    /// the recording files. A failure after the first bytes cuts the response short rather than ending it as if whole.
    /// </summary>
    private static async Task<IResult> GetMetricsParquetAsync(
        Guid runId,
        HttpContext http,
        Caller? caller,
        ISender sender,
        IRunRepository runs,
        SignedLinks links,
        RecordingFiles recordings,
        FileDownloads downloads,
        CancellationToken cancellationToken)
    {
        const string path = RunFiles.MetricsParquet;
        var (run, signed) = await RunForFileAsync(runId, path, http, caller, sender, runs, links, cancellationToken);
        if (!recordings.Available(run))
            return Results.NotFound();

        Func<CancellationToken, Task<TextReader>>? open;
        try
        {
            // Count the source CSV. The size of the generated Parquet is known only after sending it.
            open = await recordings.OpenAsync(run, RunFiles.Metrics, cancellationToken,
                count: bytes => downloads.CountAsync(run.WorkspaceId, signed ? null : caller?.Id, bytes, cancellationToken));
        }
        catch (Exception ex) when (ex is not (OperationCanceledException or DownloadLimitException))
        {
            throw new FileUnavailableException(ex);
        }
        if (open is null)
            return Results.NotFound();

        SetFileHeaders(http, path, signed);
        return Results.Stream(async body =>
        {
            using var csv = await open(http.RequestAborted);
            await MetricsParquetWriter.WriteAsync(csv, body, http.RequestAborted);
        }, RunFiles.ContentType(path));
    }

    /// <summary>
    /// The run a file request is for. Without a signed link the caller must be able to read the run (404 otherwise).
    /// </summary>
    private static async Task<(Run Run, bool Signed)> RunForFileAsync(
        Guid runId,
        string path,
        HttpContext http,
        Caller? caller,
        ISender sender,
        IRunRepository runs,
        SignedLinks links,
        CancellationToken cancellationToken)
    {
        if (!links.Accept(http.Request))
            return (await sender.Send(new GetRunQuery(caller?.Id, runId), cancellationToken), false);
        return (await runs.GetByIdAsync(runId, cancellationToken) ?? throw new RuleException(404), true);
    }

    /// <summary>
    /// The headers of every run file: user data, so sandboxed and an attachment; cacheable by the browser that fetched it
    /// (an ended run's files never change); open CORS for signed links, whose holder has the permission.
    /// </summary>
    private static void SetFileHeaders(HttpContext http, string path, bool signed)
    {
        var headers = http.Response.Headers;
        headers.ContentSecurityPolicy = "default-src 'none'; sandbox";
        headers.ContentDisposition = $"attachment; filename=\"{Path.GetFileName(path)}\"";
        // Bytes are immutable but workspace membership, visibility and expiring capabilities are not.
        headers.CacheControl = "private, no-cache";
        if (signed)
        {
            // Holding the link is the permission, so any page may read the answer (an MCP client's inline player).
            headers.AccessControlAllowOrigin = "*";
        }
    }

    /// <summary>
    /// Streams the rows a signed link stands for (<see cref="SignedLinks"/>); there is no other way to ask for them here.
    /// Answered like a recording file: an attachment with the sandbox CSP and open CORS.
    /// </summary>
    private static async Task<IResult> GetRunDataAsync(
        Guid runId,
        HttpContext http,
        IRunRepository runs,
        SignedLinks links,
        RunDataExports data,
        FileDownloads downloads,
        CancellationToken cancellationToken)
    {
        if (!links.Accept(http.Request) || RunDataRequest.ParseRaw(http.Request.QueryString.Value) is not { } request)
            throw new InvalidLinkException();
        if (await runs.GetByIdAsync(runId, cancellationToken) is not { } run || !run.Status.HasRecording() || run.OutputUri is null)
            return Results.NotFound();

        // Like Parquet, a filtered export counts the source file, before the response starts.
        var open = await data.OpenAsync(run, request, cancellationToken,
            bytes => downloads.CountAsync(run.WorkspaceId, null, bytes, cancellationToken));
        var headers = http.Response.Headers;
        headers.ContentSecurityPolicy = "default-src 'none'; sandbox";
        headers.ContentDisposition = $"attachment; filename=\"{RunDataExports.FileName(request)}\"";
        headers.CacheControl = "private, no-cache";
        headers.AccessControlAllowOrigin = "*";
        return Results.Stream(async body =>
        {
            await using var writer = new StreamWriter(body, new System.Text.UTF8Encoding(false), 64 * 1024, leaveOpen: true);
            await RunDataExports.WriteAsync(open, request, writer, http.RequestAborted);
        }, RunDataExports.ContentType(request));
    }

    private static async Task<IResult> UploadRunAsync(
        Guid simulationId,
        HttpContext http,
        Caller caller,
        ISender sender,
        IOptions<RunsOptions> options,
        CancellationToken cancellationToken)
    {
        // Who may save a run here is decided before the body is read, so nobody else can make the API buffer one.
        await sender.Send(new AuthorizeRunUploadCommand(caller.Id, simulationId, http.Request.ContentLength), cancellationToken);

        var maxBytes = options.Value.Upload.MaxBytes;
        // The whole request may carry the recording plus multipart framing; RecordingTooLarge is decided on the files.
        if (http.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit)
            limit.MaxRequestBodySize = maxBytes + 1024 * 1024;
        if (http.Request.ContentLength > maxBytes + 1024 * 1024)
            throw new RecordingTooLargeException($"The recording may be at most {maxBytes:N0} bytes.", maxBytes);
        if (!http.Request.HasFormContentType)
            throw new InvalidRecordingException("Send the recording as multipart/form-data, one field per file named by its path.");

        IFormCollection form;
        try
        {
            form = await http.Request.ReadFormAsync(new FormOptions
            {
                MultipartBodyLengthLimit = maxBytes + 1024 * 1024,
                ValueCountLimit = RunFiles.MaxChunks + 16,
                MultipartHeadersLengthLimit = 16 * 1024
            }, cancellationToken);
        }
        catch (InvalidDataException ex)
        {
            throw new InvalidRecordingException($"The upload isn't readable multipart form data: {ex.Message}");
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
        {
            throw new RecordingTooLargeException($"The recording may be at most {maxBytes:N0} bytes.", maxBytes);
        }

        if (form.Count > 0)
            throw new InvalidRecordingException("Send every file as a file part; the upload has plain form values.");
        var files = form.Files
            .Select(f => new UploadedRunFile(f.Name, f.Length, f.OpenReadStream))
            .ToList();
        var run = await sender.Send(new UploadRunCommand(caller.Id, simulationId, files), cancellationToken);
        return Results.Created($"/api/runs/{run.Id}", RunResponse.From(run));
    }

    private static async Task<IResult> CheckSimulationAsync(
        Guid simulationId, CheckSimulationRequestBody? request, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        var result = await sender.Send(
            new CheckSimulationCommand(caller.Id, simulationId, request?.Source, request?.Params, request?.Seed,
                ExpectedRevision: request?.ExpectedRevision, ExpectedFiles: request?.ExpectedFiles), cancellationToken);
        return Results.Json(result.Json);
    }

    private static async Task<IResult> CheckSourceAsync(
        string slug, CheckRequestBody request, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        var result = await sender.Send(
            new CheckSourceCommand(caller.Id, slug, request.Source ?? string.Empty, request.Params, request.Seed), cancellationToken);
        return Results.Json(result.Json);
    }

    /// <summary>What the cloudrunner reports about a run, signed (<see cref="ServiceRequestAuth"/>).</summary>
    private static async Task<IResult> RunCallbackAsync(
        Guid runId, HttpContext http, ISender sender, CancellationToken cancellationToken)
    {
        var request = await ServiceRequestAuth.ReadAsync<RunCallbackBody>(http, $"/api/runs/{runId:D}/callback", cancellationToken);
        // The body must name the run in the URL too (the signature binds the path), as a second guard against a report
        // for one run landing on another.
        if (request.RunId != runId)
            throw Invalid.Field("runId", "The body's runId must be the run in the URL.");
        var outcome = await sender.Send(new RunCallbackCommand(request.ToReport(runId)), cancellationToken);
        return outcome == RunReportOutcome.Rejected
            ? Results.BadRequest(new { error = "Unknown status, or an output location outside this run's." })
            : Results.Ok();
    }

    private static bool TryParseKind(string? value, out RunKind kind)
    {
        switch (value?.Trim().ToLowerInvariant())
        {
            case null or "" or "quick":
                kind = RunKind.Quick;
                return true;
            case "batch":
                kind = RunKind.Batch;
                return true;
            default:
                kind = default;
                return false;
        }
    }
}

/// <summary>Body of <c>POST /api/simulations/{id}/runs</c>.</summary>
/// <param name="Kind"><c>quick</c> (default) or <c>batch</c>.</param>
/// <param name="Source">Python source to run instead of the current version's.</param>
/// <param name="Changes">New values of live parameters from a step on: <c>[{"step": 120, "params": {"density": 0.6}}]</c>.</param>
/// <param name="Version">Source and data version, otherwise the workspace draft. An exact public release can produce a public run.</param>
public sealed record CreateRunRequest(
    string? Kind = null,
    string? Source = null,
    JsonElement? Params = null,
    long? Seed = null,
    int? Steps = null,
    double? Dt = null,
    int? RecordEvery = null,
    int? TimeLimitSeconds = null,
    int? CpuMillicores = null,
    int? MemoryMb = null,
    int? Version = null,
    JsonElement? Changes = null);

/// <summary>Body of <c>PATCH /api/runs/{runId}</c> (for the OpenAPI document; the endpoint reads the JSON itself).</summary>
/// <param name="Name">One line, at most 100 characters; null or empty removes it; left out, it is kept.</param>
/// <param name="Note">At most 2,000 characters; null or empty removes it; left out, it is kept.</param>
public sealed record UpdateRunRequest(string? Name = null, string? Note = null);

/// <summary>Checks a saved simulation, optionally using local source instead of the draft's.</summary>
/// <param name="ExpectedRevision">The saved draft revision seen by the caller, if supplied.</param>
/// <param name="ExpectedFiles">The exact name-to-SHA256 map seen by the caller, also checked for local source.</param>
public sealed record CheckSimulationRequestBody(
    string? Source = null, JsonElement? Params = null, long? Seed = null,
    string? ExpectedRevision = null, IReadOnlyDictionary<string, string>? ExpectedFiles = null);

/// <summary>Checks standalone source in a workspace.</summary>
public sealed record CheckRequestBody(string? Source = null, JsonElement? Params = null, long? Seed = null);

/// <summary>A run's resources.</summary>
public sealed record RunResourcesResponse(int CpuMillicores, int MemoryMb, int TimeLimitSeconds);

/// <summary>
/// A run, as every run endpoint returns it (C11). <c>simulationId</c> is null for a scratch run; <c>sweepId</c> names the
/// sweep that started it (C15); <c>name</c> and <c>note</c> are what its workspace's members wrote (null when unset).
/// <c>params</c> are the values it started with, and <c>changes</c> the new values of live parameters from a step on.
/// </summary>
public sealed record RunResponse(
    Guid Id,
    Guid? SimulationId,
    Guid? SimulationVersionId,
    Guid WorkspaceId,
    Guid CreatedByUserId,
    string Kind,
    string Origin,
    string Status,
    string CodeSha256,
    JsonElement? Params,
    JsonElement? Changes,
    long Seed,
    int? Steps,
    double? Dt,
    int? RecordEvery,
    RunResourcesResponse? Resources,
    int StepsCompleted,
    JsonElement? Summary,
    JsonElement? Error,
    string? RuntimeVersion,
    bool HasRecording,
    DateTime CreatedAtUtc,
    DateTime? StartedAtUtc,
    DateTime? CompletedAtUtc,
    double? DurationSeconds,
    DateTime? ExpiresAtUtc,
    RunLlmUsageResponse? Llm = null,
    Guid? SweepId = null,
    string? Name = null,
    string? Note = null,
    bool PublicationVerified = false)
{
    /// <summary>The run; <paramref name="llm"/>, its model calls, on <c>GET /api/runs/{runId}</c> and the run lists.</summary>
    public static RunResponse From(Run run, RunLlmUsage? llm = null) =>
        new(
            run.Id,
            run.SimulationId,
            run.SimulationVersionId,
            run.WorkspaceId,
            run.CreatedByUserId,
            run.Kind.ToWire(),
            run.Origin.ToWire(),
            run.Status.ToWire(),
            run.CodeSha256,
            RunJson.Element(run.ParamsJson),
            RunJson.Element(run.ChangesJson),
            run.Seed,
            run.Steps,
            run.Dt,
            run.RecordEvery,
            run.IsServerRun ? new RunResourcesResponse(run.CpuMillicores, run.MemoryMb, run.TimeLimitSeconds) : null,
            run.StepsCompleted,
            RunJson.Element(run.SummaryJson),
            RunJson.Element(run.ErrorJson),
            run.RuntimeVersion,
            run.Status.HasRecording() && run.OutputUri is not null,
            run.CreatedAtUtc,
            run.StartedAtUtc,
            run.CompletedAtUtc,
            run.DurationSeconds,
            run.ExpiresAtUtc,
            RunLlmUsageResponse.From(llm),
            run.SweepId,
            run.Name,
            run.Note,
            run.PublicationVerified);
}

/// <summary>The body of <c>POST /api/runs/{runId}/llm</c> (C18): the cloudrunner's forward of a run's batch.</summary>
public sealed record RunLlmBody(
    Guid? RunId, string? System, int? MaxTokens, double? Temperature, IReadOnlyList<string>? Prompts, JsonElement? Schema = null,
    string? Model = null);

/// <summary>
/// A run's model calls (C18): how many were sent, the tokens they used, and whether a batch was refused for the run's caps
/// (<c>capped</c>: its later calls got no answer); none (null) when it made none and wasn't capped.
/// </summary>
public sealed record RunLlmUsageResponse(int Calls, long InputTokens, long OutputTokens, bool Capped = false)
{
    // Every ended server run has a usage (its settlement closes an empty one), and a refused first batch leaves one.
    public static RunLlmUsageResponse? From(RunLlmUsage? usage) =>
        usage is null || (usage.Calls == 0 && !usage.IsCapped)
            ? null
            : new RunLlmUsageResponse(usage.Calls, usage.InputTokens, usage.OutputTokens, usage.IsCapped);
}

/// <summary>The callback body: C10 RunStatus.</summary>
public sealed record RunCallbackBody(
    Guid? RunId,
    string? Status,
    int? StepsCompleted = null,
    DateTime? StartedAt = null,
    DateTime? CompletedAt = null,
    double? DurationSeconds = null,
    int? CpuMillicores = null,
    string? OutputUri = null,
    JsonElement? Summary = null,
    JsonElement? Error = null)
{
    public RunStatusReport ToReport(Guid runId) =>
        new(
            runId,
            Status ?? string.Empty,
            Math.Max(0, StepsCompleted ?? 0),
            StartedAt?.ToUniversalTime(),
            CompletedAt?.ToUniversalTime(),
            DurationSeconds,
            CpuMillicores,
            OutputUri,
            Summary is { ValueKind: not (JsonValueKind.Null or JsonValueKind.Undefined) } summary ? summary : null,
            Error is { ValueKind: not (JsonValueKind.Null or JsonValueKind.Undefined) } error ? error : null);
}
