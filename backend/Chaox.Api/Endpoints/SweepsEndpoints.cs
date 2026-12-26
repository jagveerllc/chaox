using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Api.Auth;
using Chaox.Api.Middleware;
using Chaox.Api.Security;
using Chaox.Application.Runs;
using Chaox.Application.Sweeps;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Users;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Runtime.RateLimits;
using Jagveer.Platform.Runtime.SignIn;
using MediatR;
using Microsoft.AspNetCore.Mvc;

namespace Chaox.Api.Endpoints;

/// <summary>
/// Sweeps (docs/CONTRACTS.md C15): a simulation's code run over a grid, a random sample or a search of parameter values ×
/// seeds, as ordinary server runs, and the table of what they did. Workspace members read sweeps. Creating, cancelling,
/// exporting inputs and deleting need a Member, Admin or Owner.
/// </summary>
public static class SweepsEndpoints
{
    public static IEndpointRouteBuilder MapSweepsEndpoints(this IEndpointRouteBuilder app)
    {
        var simulation = app.MapGroup("/simulations/{simulationId:guid}").WithTags("Sweeps").WelcomeVisitors();

        simulation.MapPost("/sweeps", CreateSweepAsync)
            .RequireAuthorization()
            .Limit("expensive", 30)
            .AllowKeys(AgentScopes.Run)
            .WithName("CreateSweep")
            .WithRequestBodyLimit()
            .WithSummary("Start a sweep of the simulation: the spec's points × seeds as server runs.")
            .WithDescription("The body is the spec (axes, mode, samples, goal, seeds, params, steps, dt, kind, metrics, sampleSeed; batch: timeLimitSeconds, cpuMillicores, memoryMb) plus optional source and version.")
            .Produces<SweepResponse>(StatusCodes.Status201Created)
            .ProducesProblem(StatusCodes.Status402PaymentRequired)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        simulation.MapGet("/sweeps", ListSweepsAsync)
            .AllowKeys(AgentScopes.Read)
            .WithName("ListSweeps")
            .WithSummary("A simulation's sweeps for workspace members, newest first.")
            .Produces<ListPage<SweepResponse>>(StatusCodes.Status200OK);

        var sweep = app.MapGroup("/sweeps/{sweepId:guid}").WithTags("Sweeps").WelcomeVisitors();

        sweep.MapGet("", GetSweepAsync)
            .AllowKeys(AgentScopes.Read)
            .WithName("GetSweep")
            .WithSummary("A sweep: status, counts and its resolved spec.")
            .Produces<SweepResponse>(StatusCodes.Status200OK)
            .Produces(StatusCodes.Status404NotFound);

        // Built from every run of the sweep on each request, so limited like the other expensive reads.
        sweep.MapGet("/results", GetSweepResultsAsync)
            .Limit("expensive", 30)
            .AllowKeys(AgentScopes.Read)
            .WithName("GetSweepResults")
            .WithSummary("A sweep's results: one row per run (aggregate=run) or per point (aggregate=point), as JSON or CSV.")
            .WithDescription("With exp and sig (a signed link from the sweep tool) the CSV is served to anyone holding the link until exp, with Access-Control-Allow-Origin: *.")
            .Produces(StatusCodes.Status200OK)
            .Produces(StatusCodes.Status404NotFound);

        // The archive is checked in a temporary file before it is sent.
        sweep.MapGet("/inputs.zip", ExportSweepInputsAsync)
            .RequireAuthorization()
            .Limit("sweep-inputs", perMinute: 10, atOnce: 1)
            .WithName("ExportSweepInputs")
            .WithSummary("Download the verified source, resolved spec and input files of this sweep. Requires edit permission.")
            .Produces(StatusCodes.Status200OK, contentType: "application/zip")
            .ProducesProblem(StatusCodes.Status409Conflict)
            .ProducesProblem(StatusCodes.Status429TooManyRequests)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        sweep.MapPost("/cancel", CancelSweepAsync)
            .RequireAuthorization()
            .AllowKeys(AgentScopes.Run)
            .WithName("CancelSweep")
            .WithSummary("Cancel a sweep: no more runs start, and the runs going are cancelled. Returns the sweep.")
            .Produces<SweepResponse>(StatusCodes.Status200OK)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable);

        sweep.MapDelete("", DeleteSweepAsync)
            .RequireAuthorization()
            .WithName("DeleteSweep")
            .WithSummary("Delete a sweep. Its runs going are cancelled, and its runs and results erased, in the background.")
            .Produces(StatusCodes.Status204NoContent);
        return app;
    }

    /// <summary><c>/api/workspaces/{slug}/sweeps</c>: scratch sweeps (code swept without a saved simulation) and the workspace's sweeps.</summary>
    public static RouteGroupBuilder MapWorkspaceSweepEndpoints(this RouteGroupBuilder workspace)
    {
        workspace.MapPost("/sweeps", CreateWorkspaceSweepAsync)
            .Limit("expensive", 30)
            .WithTags("Sweeps")
            .AllowKeys(AgentScopes.Run)
            .WithName("CreateWorkspaceSweep")
            .WithRequestBodyLimit()
            .WithSummary("Start a scratch sweep: Python source swept on the server without a saved simulation (members only).")
            .Produces<SweepResponse>(StatusCodes.Status201Created)
            .ProducesProblem(StatusCodes.Status402PaymentRequired);

        workspace.MapGet("/sweeps", ListWorkspaceSweepsAsync)
            .WithTags("Sweeps")
            .AllowKeys(AgentScopes.Read)
            .WithName("ListWorkspaceSweeps")
            .WithSummary("The workspace's sweeps, newest first; with scratch=true only its scratch sweeps.")
            .Produces<ListPage<SweepResponse>>(StatusCodes.Status200OK);
        return workspace;
    }

    private static async Task<IResult> CreateSweepAsync(
        Guid simulationId, JsonElement body, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        var (spec, source, version) = Split(body);
        var sweep = await sender.Send(new CreateSweepCommand(caller.Id, simulationId, spec, RunOrigin.Web, source, Version: version), cancellationToken);
        return Created(sweep);
    }

    private static async Task<IResult> CreateWorkspaceSweepAsync(
        string slug, JsonElement body, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        var (spec, source, version) = Split(body);
        if (version is not null)
            throw Invalid.Field("version", "A scratch sweep has no version.");
        if (source is null)
            throw Invalid.Field("source", "A scratch sweep needs source.");
        var sweep = await sender.Send(new CreateSweepCommand(caller.Id, null, spec, RunOrigin.Web, source, slug), cancellationToken);
        return Created(sweep);
    }

    private static async Task<IResult> ListSweepsAsync(
        Guid simulationId, [FromQuery] string? cursor, [FromQuery] int? limit, Caller? caller,
        ISender sender, CancellationToken cancellationToken)
    {
        var sweeps = await sender.Send(new ListSweepsQuery(caller?.Id, simulationId, cursor, limit), cancellationToken);
        return Results.Ok(sweeps.With(sweeps.Items.Select(SweepResponse.From).ToList()));
    }

    private static async Task<IResult> ListWorkspaceSweepsAsync(
        string slug, [FromQuery] bool? scratch, [FromQuery] string? cursor, [FromQuery] int? limit, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        var sweeps = await sender.Send(
            new ListWorkspaceSweepsQuery(caller.Id, slug, scratch == true, cursor, limit), cancellationToken);
        return Results.Ok(sweeps.With(sweeps.Items.Select(SweepResponse.From).ToList()));
    }

    private static async Task<IResult> GetSweepAsync(
        Guid sweepId, Caller? caller, ISender sender, CancellationToken cancellationToken)
    {
        return Results.Ok(SweepResponse.From(await sender.Send(new GetSweepQuery(caller?.Id, sweepId), cancellationToken)));
    }

    /// <summary>
    /// The results, built from the sweep's runs as they are now. JSON: <c>{columns, rows}</c> or <c>{columns, points}</c>.
    /// CSV: <c>results.csv</c> or <c>points.csv</c> as an attachment with the sandbox CSP (cells that would start a
    /// spreadsheet formula are prefixed with <c>'</c>). A signed link serves its CSV to whoever holds it, with open CORS.
    /// </summary>
    private static async Task<IResult> GetSweepResultsAsync(
        Guid sweepId,
        [FromQuery] string? format,
        [FromQuery] string? aggregate,
        HttpContext http,
        Caller? caller,
        ISender sender,
        ISweepRepository sweeps,
        SignedLinks links,
        CancellationToken cancellationToken)
    {
        format ??= "json";
        aggregate ??= "run";
        if (format is not ("json" or "csv"))
            throw Invalid.Field("format", "format must be json or csv.");
        if (aggregate is not ("run" or "point"))
            throw Invalid.Field("aggregate", "aggregate must be run or point.");

        SweepTable table;
        if (links.Accept(http.Request))
        {
            if (await sweeps.FindAsync(sweepId, cancellationToken) is not { } found)
                return Results.NotFound();
            table = await SweepViews.TableAsync(sweeps, found, cancellationToken);
            http.Response.Headers.AccessControlAllowOrigin = "*";
        }
        else
        {
            table = (await sender.Send(new GetSweepResultsQuery(caller?.Id, sweepId), cancellationToken)).Table;
        }

        // Written to the response a row at a time: a large sweep's results are never one string or JSON tree.
        var points = aggregate == "point";
        if (format == "json")
            return Results.Stream(body => SweepTables.WriteJsonAsync(table, points, body, http.RequestAborted), "application/json");

        var headers = http.Response.Headers;
        headers.ContentSecurityPolicy = "default-src 'none'; sandbox";
        var name = points ? "points" : "results";
        headers.ContentDisposition = $"attachment; filename=\"sweep-{sweepId:D}-{name}.csv\"";
        return Results.Stream(body => SweepTables.WriteCsvAsync(table, points, body, http.RequestAborted), "text/csv; charset=utf-8");
    }

    private static async Task<IResult> ExportSweepInputsAsync(
        Guid sweepId, HttpContext http, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        var inputs = await sender.Send(new ExportSweepInputsQuery(caller.Id, sweepId), cancellationToken);
        http.Response.Headers.CacheControl = "private, no-store";
        http.Response.Headers.ContentSecurityPolicy = "default-src 'none'; sandbox";
        return Results.Stream(inputs, "application/zip", $"sweep-{sweepId:D}-inputs.zip");
    }

    private static async Task<IResult> CancelSweepAsync(
        Guid sweepId, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        await sender.Send(new CancelSweepCommand(caller.Id, sweepId), cancellationToken);
        return Results.Ok(SweepResponse.From(await sender.Send(new GetSweepQuery(caller.Id, sweepId), cancellationToken)));
    }

    private static async Task<IResult> DeleteSweepAsync(
        Guid sweepId, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        await sender.Send(new DeleteSweepCommand(caller.Id, sweepId), cancellationToken);
        return Results.NoContent();
    }

    /// <summary>Separates <c>source</c> and <c>version</c> from the body; the rest is the spec.</summary>
    private static (JsonObject Spec, string? Source, int? Version) Split(JsonElement body)
    {
        var spec = Invalid.Members(body);
        var source = Take<string>("source", "source must be text.");
        var version = Take<int?>("version", "version must be a version number.");
        return (spec, source, version);

        T? Take<T>(string field, string problem)
        {
            var node = spec[field];
            spec.Remove(field);
            return node switch
            {
                null => default,
                JsonValue value when value.TryGetValue<T>(out var found) => found,
                _ => throw Invalid.Field(field, problem)
            };
        }
    }

    private static IResult Created(Sweep sweep) =>
        Results.Created($"/api/sweeps/{sweep.Id}", SweepResponse.From(new SweepView(sweep, 0)));
}

/// <summary>A sweep, as every sweep endpoint returns it (C15). <c>simulationId</c> is null for a scratch sweep.</summary>
/// <param name="Done">Runs that ended, failed ones included (progress is <c>done / total</c>).</param>
/// <param name="Failed">Of <c>done</c>, the runs that ended without a result: failed, error or canceled.</param>
/// <param name="Running">Runs that haven't ended.</param>
/// <param name="Error">Why it ended early (<c>partial</c>, <c>failed</c>): <c>{message, code}</c>; else null.</param>
public sealed record SweepResponse(
    Guid Id,
    Guid? SimulationId,
    Guid? SimulationVersionId,
    Guid WorkspaceId,
    Guid CreatedByUserId,
    string Origin,
    string Kind,
    string Status,
    string CodeSha256,
    JsonElement Spec,
    int Total,
    int Done,
    int Failed,
    int Running,
    JsonElement? Error,
    DateTime CreatedAtUtc,
    DateTime? StartedAtUtc,
    DateTime? CompletedAtUtc,
    DateTime? ExpiresAtUtc,
    bool InputsPinned)
{
    public static SweepResponse From(SweepView view)
    {
        var sweep = view.Sweep;
        return new SweepResponse(
            sweep.Id,
            sweep.SimulationId,
            sweep.SimulationVersionId,
            sweep.WorkspaceId,
            sweep.CreatedByUserId,
            sweep.Origin.ToWire(),
            sweep.Kind.ToWire(),
            sweep.Status.ToWire(),
            sweep.CodeSha256,
            JsonDocument.Parse(sweep.SpecJson).RootElement.Clone(),
            sweep.Total,
            sweep.Done,
            sweep.Failed,
            view.Running,
            sweep.ErrorJson is { } error ? JsonDocument.Parse(error).RootElement.Clone() : null,
            sweep.CreatedAtUtc,
            sweep.StartedAtUtc,
            sweep.CompletedAtUtc,
            sweep.ExpiresAtUtc,
            sweep.HasPinnedInputs() && RunCode.Sha256(sweep.Source) == sweep.CodeSha256);
    }
}
