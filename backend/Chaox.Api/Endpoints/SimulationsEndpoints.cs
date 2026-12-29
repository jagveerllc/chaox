using System;
using System.ComponentModel.DataAnnotations;
using System.Linq;
using System.Text.Json;
using Chaox.Api.Auth;
using Chaox.Api.Middleware;
using Chaox.Application.Authorization;
using Chaox.Application.Simulations.Commands;
using Chaox.Application.Simulations.Queries;
using Chaox.Application.Simulations.Thumbnails;
using Chaox.Application.Storage;
using Chaox.Domain;
using Chaox.Domain.Simulations;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Runtime.Measurement;
using Jagveer.Platform.Runtime.RateLimits;
using Jagveer.Platform.Runtime.SignIn;
using Jagveer.Platform.Runtime.Profiles;
using MediatR;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.OutputCaching;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Options;

namespace Chaox.Api.Endpoints;

public static class SimulationsEndpoints
{
    /// <summary>How long visitors share an answer of the gallery, and so how long one that was withdrawn can still be listed.</summary>
    private static readonly TimeSpan VisitorsShare = TimeSpan.FromSeconds(30);

    /// <summary>
    /// The questions that have a shared answer: each parameter once, spelled as the web app does. An answer is kept under the exact
    /// text of its question, so anything looser would let a stranger fill the memory.
    /// </summary>
    private static readonly Dictionary<string, string[]> SharedQuestions = new(StringComparer.OrdinalIgnoreCase)
    {
        ["limit"] = ["24"], ["sort"] = ["newest", "updated", "forks"], ["hasDataFiles"] = ["true", "false"]
    };

    public static IEndpointRouteBuilder MapSimulationsEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/simulations").WithTags("Simulations").WelcomeVisitors();

        group.MapPut("/{id:guid}/current", UpdateSimulationCurrentVersionAsync)
            .RequireAuthorization()
            .Limit("saves", 60)
            .WithRequestBodyLimit()
            .WithSummary("Save the current (unlocked) version's Python source, with its parameter schema and runtime version.")
            .ProducesProblem(StatusCodes.Status409Conflict)
            .Produces(StatusCodes.Status204NoContent)
            .Produces<ProblemDetails>(StatusCodes.Status400BadRequest)
            .Produces(StatusCodes.Status401Unauthorized);

        group.MapPut("/{id:guid}/visibility", UpdateSimulationVisibilityAsync)
            .RequireAuthorization()
            .Limit("saves", 60)
            .WithSummary("Update the visibility (public/private) of a simulation.")
            .Produces(StatusCodes.Status204NoContent)
            .Produces<ProblemDetails>(StatusCodes.Status400BadRequest)
            .Produces(StatusCodes.Status401Unauthorized);

        group.MapPut("/{id:guid}/info", UpdateSimulationInfoAsync)
            .RequireAuthorization()
            .Limit("saves", 60)
            .WithSummary("Update simulation metadata (name, description, GitHub link).")
            .Produces(StatusCodes.Status204NoContent)
            .Produces<ProblemDetails>(StatusCodes.Status400BadRequest)
            .Produces(StatusCodes.Status401Unauthorized);

        group.MapPut("/{id:guid}/readme", UpdateSimulationReadmeAsync)
            .RequireAuthorization()
            .Limit("saves", 60)
            .WithSummary("Update simulation readme/documentation.")
            .Produces(StatusCodes.Status204NoContent)
            .Produces<ProblemDetails>(StatusCodes.Status400BadRequest)
            .Produces(StatusCodes.Status401Unauthorized);

        group.MapPost("/{id:guid}/versions/{versionId:guid}/publish", PublishCheckpointAsync).MeasureOnSuccess("simulation_published")
            .RequireAuthorization()
            .Limit("saves", 60)
            .WithSummary("Publish a selected private checkpoint without changing the draft.")
            .ProducesProblem(StatusCodes.Status409Conflict)
            .Produces(StatusCodes.Status204NoContent);

        group.MapPost("/{id:guid}/versions/{versionId:guid}/hide", HideVersionAsync)
            .RequireAuthorization()
            .Limit("saves", 60)
            .WithSummary("Take a published version back to a private checkpoint of the workspace.")
            .Produces(StatusCodes.Status204NoContent)
            .Produces(StatusCodes.Status404NotFound);

        group.MapPost("/{id:guid}/versions", CreateSimulationVersionAsync).MeasureOnSuccess("simulation_published")
            .RequireAuthorization()
            .Limit("saves", 60)
            .WithSummary("Publish: lock the current version and start a new editable one from it.")
            .WithDescription($"A simulation has at most {Simulation.MaxVersions} versions.")
            .ProducesProblem(StatusCodes.Status409Conflict)
            .Produces(StatusCodes.Status204NoContent)
            .Produces<ProblemDetails>(StatusCodes.Status400BadRequest)
            .Produces(StatusCodes.Status401Unauthorized);

        group.MapGet("/", ListSimulationsAsync)
            .AllowKeys(AgentScopes.Read)
            // On a busy day most people come without an account and open the same few pages of it. Only they share an answer.
            .CacheOutput(policy => policy.VaryByValue(PageEndpoints.Visibility).Expire(VisitorsShare).SetVaryByHost(false).With(context => context.HttpContext.Request.Query.All(
                asked => asked.Value.Count == 1 && SharedQuestions.GetValueOrDefault(asked.Key)?.Contains(asked.Value.ToString()) == true)))
            .WithSummary("The public gallery: public simulations with a published version, newest first.")
            .WithDescription("packages (comma-separated, or repeated) keeps simulations whose latest published version imports every one of them; hasDataFiles=true|false keeps those with data files, or without; q keeps those whose name or description contains every one of its words; author keeps those of one person or Team, by the id of their profile, and following=true those of the people and Teams that the caller follows. sort=newest (default), updated (latest published code first) or forks (most forked first).")
            .Produces<ListPage<SimulationSummaryResponse>>(StatusCodes.Status200OK)
            .Produces<ProblemDetails>(StatusCodes.Status400BadRequest);

        group.MapPut("/{id:guid}/thumbnail", PutThumbnailAsync)
            .RequireAuthorization()
            .Limit("expensive", 30)
            .WithSummary("Set the simulation's thumbnail: a PNG (the raw body, with Content-Length) drawn from one frame of a run.")
            .WithDescription($"At most {ThumbnailPng.MaxBytes} bytes (413 too-large) and {ThumbnailPng.MaxWidth} x {ThumbnailPng.MaxHeight} pixels; anything that isn't such a PNG is 400 invalid-thumbnail. Everyone who can open the simulation sees it; expectedPublic is the visibility the author saw (409 draft-conflict when it changed).")
            .Produces<SimulationThumbnailResponse>(StatusCodes.Status200OK)
            .ProducesProblem(StatusCodes.Status400BadRequest)
            .ProducesProblem(StatusCodes.Status409Conflict)
            .ProducesProblem(StatusCodes.Status413PayloadTooLarge)
            .Produces(StatusCodes.Status404NotFound);

        group.MapGet("/{id:guid}/thumbnail", GetThumbnailAsync)
            .AllowKeys(AgentScopes.Read)
            .WithSummary("The simulation's thumbnail (image/png), for everyone who can open the simulation.")
            .Produces(StatusCodes.Status200OK, contentType: ThumbnailPng.ContentType)
            .Produces(StatusCodes.Status304NotModified)
            .Produces(StatusCodes.Status404NotFound);

        group.MapDelete("/{id:guid}/thumbnail", RemoveThumbnailAsync)
            .RequireAuthorization()
            .WithSummary("Leave the simulation without a thumbnail.")
            .Produces(StatusCodes.Status204NoContent)
            .Produces(StatusCodes.Status404NotFound);

        group.MapGet("/{id:guid}", GetSimulationByIdAsync)
            .AllowKeys(AgentScopes.Read)
            .WithSummary("Get a simulation by id. Nonmembers see only published versions of public simulations.")
            .Produces<SimulationDetailResponse>(StatusCodes.Status200OK)
            .Produces(StatusCodes.Status404NotFound);

        group.MapGet("/{id:guid}/versions/{versionId:guid}", GetSimulationVersionByIdAsync)
            .AllowKeys(AgentScopes.Read)
            .WithSummary("Get a specific version of a simulation by id.")
            .Produces<SimulationVersionDetailResponse>(StatusCodes.Status200OK)
            .Produces(StatusCodes.Status404NotFound);

        group.MapDelete("/{id:guid}", DeleteSimulationAsync)
            .RequireAuthorization()
            .WithSummary("Move a simulation to its workspace's Deleted list (a member who can edit there).")
            .WithDescription($"It can be restored for {Simulation.DaysToRestore} days, then it is erased with its versions, data files and runs. Its server runs are cancelled. permanent=true erases one that is in the Deleted list now.")
            .Produces(StatusCodes.Status204NoContent)
            .Produces(StatusCodes.Status401Unauthorized)
            .Produces(StatusCodes.Status404NotFound);

        group.MapPost("/{id:guid}/restore", RestoreSimulationAsync)
            .RequireAuthorization()
            .WithSummary("Bring a simulation back from its workspace's Deleted list, as it was (a member who can edit there).")
            .Produces(StatusCodes.Status204NoContent)
            .Produces(StatusCodes.Status401Unauthorized)
            .ProducesProblem(StatusCodes.Status402PaymentRequired)
            .Produces(StatusCodes.Status404NotFound);

        group.MapGet("/examples", ListExamplesAsync)
            .WithSummary("The examples a new simulation can start from, with their code.")
            .Produces<ExampleResponse[]>(StatusCodes.Status200OK);

        group.MapPost("/{id:guid}/fork", ForkSimulationAsync)
            .RequireAuthorization()
            .Limit("saves", 60)
            .WithSummary("Copy a published version by number or default to the latest. Private and unpublished content stays in its workspace.")
            .Produces<ForkSimulationResponse>(StatusCodes.Status201Created)
            .Produces<ProblemDetails>(StatusCodes.Status400BadRequest)
            .Produces(StatusCodes.Status401Unauthorized)
            .Produces(StatusCodes.Status404NotFound);

        return app;
    }

    /// <summary><c>/api/workspaces/{slug}/simulations</c>: list and create the workspace's simulations.</summary>
    public static RouteGroupBuilder MapWorkspaceSimulationEndpoints(this RouteGroupBuilder workspace)
    {
        workspace.MapGet("/simulations", ListWorkspaceSimulationsAsync).AllowKeys(AgentScopes.Read).WithTags("Simulations").WithName("ListWorkspaceSimulations")
            .WithDescription("packages, hasDataFiles, q and sort narrow and order it as they do the gallery, by the version each card shows (sort=updated counts saves of any version).");
        workspace.MapGet("/simulations/deleted", ListDeletedSimulationsAsync).WithTags("Simulations").WithName("ListDeletedSimulations")
            .WithSummary("The workspace's Deleted list, the last deleted first (members who can edit).")
            .WithDescription("eraseAtUtc is when a simulation is erased with everything it has, unless it is restored before.")
            .Produces<ListPage<DeletedSimulation>>(StatusCodes.Status200OK);
        workspace.MapPost("/simulations", CreateSimulationAsync).MeasureOnSuccess("simulation_created").WithTags("Simulations").WithName("CreateSimulation")
            .Limit("saves", 60)
            .WithRequestBodyLimit();
        return workspace;
    }

    private static async Task<IResult> ListWorkspaceSimulationsAsync(
        string slug,
        Caller caller,
        ISender sender,
        [FromQuery] string? cursor,
        [FromQuery] int? limit,
        [FromQuery] string[]? packages,
        [FromQuery] bool? hasDataFiles,
        [FromQuery] string? q,
        [FromQuery] string? sort,
        CancellationToken cancellationToken)
    {
        var simulations = await sender.Send(
            new ListSimulationsByWorkspaceQuery(caller.Id, slug, cursor, limit, PackageNames(packages), hasDataFiles, q, sort),
            cancellationToken);
        return Results.Ok(simulations.With(simulations.Items.Select(MapToSummary).ToList()));
    }

    private static async Task<IResult> ListExamplesAsync(ISender sender, CancellationToken cancellationToken)
    {
        var examples = await sender.Send(new ListExamplesQuery(), cancellationToken);
        return Results.Ok(examples.Select(e => new ExampleResponse(
            e.Id, e.Title, string.Join(' ', e.Description.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)), e.Packages, e.Code)));
    }

    /// <summary>The <c>packages</c> filter's names: comma-separated, or the parameter repeated.</summary>
    private static List<string> PackageNames(string[]? packages) =>
        (packages ?? [])
            .SelectMany(p => p.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            .ToList();

    private static async Task<IResult> CreateSimulationAsync(
        string slug,
        CreateSimulationRequest request,
        Caller caller,
        ISender sender,
        CancellationToken cancellationToken)
    {
        var command = new CreateSimulationCommand(
            caller.Id,
            slug,
            request.Name,
            request.Description,
            request.SourceCode,
            request.DefaultRunSettings,
            request.IsPublic,
            request.ParamsSchema,
            request.RuntimeVersion,
            GitHubUrl: request.GitHubUrl);

        var id = await sender.Send(command, cancellationToken);

        var response = new CreateSimulationResponse(id);

        return Results.Created($"/api/simulations/{id}", response);
    }

    [EndpointName("UpdateSimulationCurrentVersion")]
    [Tags("Simulations")]
    private static async Task<IResult> UpdateSimulationCurrentVersionAsync(
        Guid id,
        UpdateSimulationCurrentVersionRequest request,
        HttpResponse response,
        Caller caller,
        ISender sender,
        CancellationToken cancellationToken)
    {
        var command = new UpdateSimulationCurrentVersionCommand(
            id,
            caller.Id,
            request.SourceCode,
            request.ParamsSchema,
            request.RuntimeVersion,
            request.ExpectedRevision,
            request.ExpectedFiles);

        response.Headers["X-Chaox-Revision"] = await sender.Send(command, cancellationToken);

        return Results.NoContent();
    }

    [EndpointName("UpdateSimulationVisibility")]
    [Tags("Simulations")]
    private static async Task<IResult> UpdateSimulationVisibilityAsync(
        Guid id,
        UpdateSimulationVisibilityRequest request,
        Caller caller,
        ISender sender,
        CancellationToken cancellationToken)
    {
        var command = new UpdateSimulationVisibilityCommand(
            id,
            caller.Id,
            request.IsPublic,
            request.Thumbnail);

        await sender.Send(command, cancellationToken);

        return Results.NoContent();
    }

    [EndpointName("UpdateSimulationInfo")]
    [Tags("Simulations")]
    private static async Task<IResult> UpdateSimulationInfoAsync(
        Guid id,
        UpdateSimulationInfoRequest request,
        Caller caller,
        ISender sender,
        CancellationToken cancellationToken)
    {
        var command = new UpdateSimulationInfoCommand(
            id,
            caller.Id,
            request.Name,
            request.Description,
            request.GitHubUrl);

        await sender.Send(command, cancellationToken);

        return Results.NoContent();
    }

    [EndpointName("UpdateSimulationReadme")]
    [Tags("Simulations")]
    private static async Task<IResult> UpdateSimulationReadmeAsync(
        Guid id,
        UpdateSimulationReadmeRequest request,
        Caller caller,
        ISender sender,
        CancellationToken cancellationToken)
    {
        var command = new UpdateSimulationReadmeCommand(
            id,
            caller.Id,
            request.Readme,
            request.ExpectedReadme);

        await sender.Send(command, cancellationToken);

        return Results.NoContent();
    }

    private static async Task<IResult> PublishCheckpointAsync(
        Guid id, Guid versionId, [FromBody] PublishCheckpointRequest request, Caller caller,
        ISender sender, CancellationToken cancellationToken)
    {
        await sender.Send(new CreateSimulationVersionCommand(id, caller.Id, ExpectedPublic: request.ExpectedPublic,
            CheckpointId: versionId, Thumbnail: request.Thumbnail), cancellationToken);
        return Results.NoContent();
    }

    /// <param name="Thumbnail">The sha256 of the thumbnail the author was shown, as in <see cref="PublishVersionRequest"/>.</param>
    public sealed record PublishCheckpointRequest(bool? ExpectedPublic, string? Thumbnail = null);

    [EndpointName("HideSimulationVersion")]
    [Tags("Simulations")]
    private static async Task<IResult> HideVersionAsync(
        Guid id, Guid versionId, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        await sender.Send(new HideSimulationVersionCommand(id, versionId, caller.Id), cancellationToken);
        return Results.NoContent();
    }

    [EndpointName("CreateSimulationVersion")]
    [Tags("Simulations")]
    private static async Task<IResult> CreateSimulationVersionAsync(
        Guid id,
        [FromBody] PublishVersionRequest? request,
        HttpResponse response,
        Caller caller,
        ISender sender,
        CancellationToken cancellationToken)
    {
        var command = new CreateSimulationVersionCommand(
            id,
            caller.Id,
            request?.Notes,
            request?.ExpectedRevision,
            request?.ExpectedFiles,
            request?.ExpectedPublic,
            IsPublic: request?.IsPublic,
            HideEarlier: request?.HideEarlier ?? false,
            Thumbnail: request?.Thumbnail);

        response.Headers["X-Chaox-Revision"] = await sender.Send(command, cancellationToken);

        return Results.NoContent();
    }

    [EndpointName("ListSimulations")]
    [Tags("Simulations")]
    private static async Task<IResult> ListSimulationsAsync(
        Caller? caller,
        ISender sender,
        HttpContext http,
        [FromQuery] string? cursor,
        [FromQuery] int? limit,
        [FromQuery] string[]? packages,
        [FromQuery] bool? hasDataFiles,
        [FromQuery] string? q,
        [FromQuery] string? sort,
        [FromQuery] string? author,
        [FromQuery] bool? following,
        CancellationToken cancellationToken)
    {
        // Others may wait for this answer. When the one who asked first leaves, that mustn't end their requests too.
        if (http.Features.Get<IOutputCacheFeature>()?.Context.AllowCacheStorage == true)
            cancellationToken = CancellationToken.None;
        var simulations = await sender.Send(
            new ListSimulationsQuery(
                caller?.Id, cursor, limit, PackageNames(packages), hasDataFiles, q, sort, author, following == true),
            cancellationToken);

        return Results.Ok(simulations.With(simulations.Items.Select(MapToSummary).ToList()));
    }

    [EndpointName("PutSimulationThumbnail")]
    [Tags("Simulations")]
    private static async Task<IResult> PutThumbnailAsync(
        Guid id,
        [FromQuery] bool? expectedPublic,
        HttpContext http,
        Caller caller,
        ISender sender,
        CancellationToken cancellationToken)
    {
        // One byte over the cap reaches the command, which refuses it as too large (Kestrel's own limit would end the read
        // with a less useful error).
        if (http.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit)
            limit.MaxRequestBodySize = ThumbnailPng.MaxBytes + 1;
        var sha256 = await sender.Send(
            new PutThumbnailCommand(caller.Id, id, http.Request.ContentLength, http.Request.Body, expectedPublic), cancellationToken);
        return Results.Ok(SimulationThumbnailResponse.For(id, sha256));
    }

    [EndpointName("RemoveSimulationThumbnail")]
    [Tags("Simulations")]
    private static async Task<IResult> RemoveThumbnailAsync(
        Guid id, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        await sender.Send(new RemoveThumbnailCommand(caller.Id, id), cancellationToken);
        return Results.NoContent();
    }

    /// <summary>
    /// Serves the thumbnail as untrusted user content from the API's origin: <c>image/png</c> only, <c>nosniff</c>, and a
    /// CSP that allows nothing and sandboxes it, should anyone open it as a page. Who may open the simulation is
    /// rechecked before revalidation (<c>ETag</c>, 304).
    /// </summary>
    [EndpointName("GetSimulationThumbnail")]
    [Tags("Simulations")]
    private static async Task<IResult> GetThumbnailAsync(
        Guid id,
        HttpContext http,
        Caller? caller,
        ISender sender,
        ThumbnailObjects objects,
        ILoggerFactory loggers,
        CancellationToken cancellationToken)
    {
        var view = await sender.Send(new GetThumbnailQuery(caller?.Id, id), cancellationToken);
        if (!objects.Enabled)
            return Results.NotFound();

        var headers = http.Response.Headers;
        headers.ContentSecurityPolicy = "default-src 'none'; sandbox";
        headers.XContentTypeOptions = "nosniff";
        headers.ETag = $"\"{view.Sha256}\"";
        // Who may open the simulation can change while the same thumbnail is current.
        headers.CacheControl = "private, no-cache";
        if (DataFilesEndpoints.Matches(http.Request.Headers.IfNoneMatch, view.Sha256))
            return Results.StatusCode(StatusCodes.Status304NotModified);

        var png = await objects.DownloadAsync(view.SimulationId, view.Sha256, cancellationToken);
        if (png is null)
        {
            // The row names it, so storage lost it: the card shows its placeholder meanwhile.
            loggers.CreateLogger("SimulationsEndpoints").LogError(
                "Thumbnail {Sha256} of simulation {SimulationId} is missing from storage", view.Sha256, view.SimulationId);
            headers.CacheControl = "no-store";
            headers.Remove("ETag");
            return Results.NotFound();
        }
        return Results.Bytes(png, ThumbnailPng.ContentType);
    }

    [EndpointName("GetSimulationById")]
    [Tags("Simulations")]
    private static async Task<IResult> GetSimulationByIdAsync(
        Guid id,
        ISender sender,
        Caller? caller,
        ISimulationRepository simulations,
        IAccessControlService access,
        CancellationToken cancellationToken)
    {
        var simulation = await simulations.GetByIdAsync(id, cancellationToken);
        if (simulation is null)
        {
            return Results.NotFound();
        }

        // Open to the caller, or they are a member of the simulation's workspace, or have a link to its draft.
        var membership = caller?.Id is { } uid ? await access.GetSimulationAccessAsync(uid, simulation, cancellationToken) : null;
        var draft = membership is not null;
        if (membership is not null)
        {
            access.EnsureUsable(membership.Workspace);
        }
        else if (!(draft = await ContentAccess.OpensDraftAsync(access, caller?.Id, simulation, cancellationToken)) &&
                 !await ContentAccess.IsOpenToAsync(access, caller?.Id, simulation, cancellationToken))
        {
            return Results.NotFound();
        }

        var attribution = await sender.Send(
            new GetSimulationAttributionQuery(simulation.Id, simulation.WorkspaceId, simulation.ForkedFromId, caller?.Id),
            cancellationToken);
        // Everything others get must describe a release, including the "current" fields.
        var current = draft
            ? simulation.GetCurrentVersion()
            : simulation.Versions.Where(v => v.IsPublished).MaxBy(v => v.VersionNumber)!;
        await simulations.LoadCodeAsync(current, cancellationToken);
        return Results.Ok(MapToDetail(simulation, current, membership, draft, attribution));
    }

    [EndpointName("GetSimulationVersionById")]
    [Tags("Simulations")]
    private static async Task<IResult> GetSimulationVersionByIdAsync(
        Guid id,
        Guid versionId,
        Caller? caller,
        ISimulationRepository simulations,
        IAccessControlService access,
        CancellationToken cancellationToken)
    {
        var simulation = await simulations.GetByIdAsync(id, cancellationToken);
        if (simulation is null)
        {
            return Results.NotFound();
        }

        var version = simulation.Versions.SingleOrDefault(v => v.Id == versionId);
        if (version is null || !(await ContentAccess.IsMemberAsync(access, caller?.Id, simulation, cancellationToken)
                                 || version.IsPublished && await ContentAccess.IsOpenToAsync(access, caller?.Id, simulation, cancellationToken)
                                 || !version.IsLocked && await ContentAccess.OpensDraftAsync(access, caller?.Id, simulation, cancellationToken)))
        {
            return Results.NotFound();
        }

        await simulations.LoadCodeAsync(version, cancellationToken);
        var response = new SimulationVersionDetailResponse(
            version.Id,
            version.VersionNumber,
            version.IsLocked,
            version.IsPublished,
            version.CreatedAtUtc,
            version.LastUpdatedAtUtc,
            version.SourceCode,
            ParamsSchemaElement(version.ParamsSchemaJson),
            version.RuntimeVersion,
            DataFileResponse.Of(version),
            version.Notes);

        return Results.Ok(response);
    }

    [EndpointName("DeleteSimulation")]
    [Tags("Simulations")]
    private static async Task<IResult> DeleteSimulationAsync(
        Guid id,
        Caller caller,
        ISender sender,
        CancellationToken cancellationToken,
        bool permanent = false)
    {
        await sender.Send(new DeleteSimulationCommand(id, caller.Id, permanent), cancellationToken);
        return Results.NoContent();
    }

    private static async Task<IResult> RestoreSimulationAsync(
        Guid id, Caller caller, ISender sender, CancellationToken cancellationToken)
    {
        await sender.Send(new RestoreSimulationCommand(id, caller.Id), cancellationToken);
        return Results.NoContent();
    }

    private static async Task<IResult> ListDeletedSimulationsAsync(
        string slug,
        Caller caller,
        ISender sender,
        CancellationToken cancellationToken,
        string? cursor = null,
        int? limit = null) =>
        Results.Ok(await sender.Send(new ListDeletedSimulationsQuery(caller.Id, slug, cursor, limit), cancellationToken));

    [EndpointName("ForkSimulation")]
    [Tags("Simulations")]
    private static async Task<IResult> ForkSimulationAsync(
        Guid id,
        [FromBody] ForkSimulationRequest? request,
        Caller caller,
        ISender sender,
        CancellationToken cancellationToken)
    {
        // Into the workspace the caller chose; by default their personal workspace (a public simulation) or the
        // simulation's own workspace (a private one, which can't leave it).
        var target = string.IsNullOrWhiteSpace(request?.Workspace) ? null : request!.Workspace;
        var forkedId = await sender.Send(new ForkSimulationCommand(id, caller.Id, target, request?.Version), cancellationToken);
        return Results.Created($"/api/simulations/{forkedId}", new ForkSimulationResponse(forkedId));
    }

    /// <param name="SourceCode">Python source; leave it out for the starter simulation.</param>
    /// <param name="ParamsSchema">The parameters the source declares (an array of C1 ParamJSON), as the client's runtime read them.</param>
    /// <param name="RuntimeVersion">The <c>chaox</c> version that read them.</param>
    /// <param name="GitHubUrl">The Python file on GitHub the source comes from, if it does.</param>
    public sealed record CreateSimulationRequest(
        [property: Required] string Name,
        string? Description,
        string? SourceCode,
        string? DefaultRunSettings,
        bool IsPublic,
        JsonElement? ParamsSchema = null,
        string? RuntimeVersion = null,
        string? GitHubUrl = null
    );

    public sealed record CreateSimulationResponse(Guid Id);

    public sealed record ForkSimulationResponse(Guid Id);

    /// <param name="Workspace">The slug of the workspace to fork into. When empty: the caller's personal workspace for a
    /// public simulation, the simulation's own workspace for a private one (the only place it can be forked to).</param>
    /// <param name="Version">An exact published version number. Omit to copy the latest release.</param>
    public sealed record ForkSimulationRequest(string? Workspace, int? Version = null);

    /// <param name="ParamsSchema">The parameters the new source declares; without it, a changed source clears the stored schema.</param>
    /// <param name="ExpectedRevision">If set, only save over this draft revision.</param>
    /// <param name="ExpectedFiles">The exact name-to-SHA256 map the saved parameter schema was checked against.</param>
    public sealed record UpdateSimulationCurrentVersionRequest(
        [property: Required] string SourceCode,
        JsonElement? ParamsSchema = null,
        string? RuntimeVersion = null,
        string? ExpectedRevision = null,
        IReadOnlyDictionary<string, string>? ExpectedFiles = null
    );

    /// <param name="Notes">What changed in the version being published, as plain text (at most 2,000 characters); optional.</param>
    /// <param name="ExpectedRevision">If set, only lock this draft revision.</param>
    /// <param name="ExpectedFiles">When supplied, the exact name-to-SHA256 map the author previewed.</param>
    /// <param name="ExpectedPublic">The visibility the author saw in the publish dialog.</param>
    /// <param name="IsPublic">Whether everyone can open the simulation from now on; leave it out to keep that as it is.</param>
    /// <param name="HideEarlier">Whether the versions published before this one become private checkpoints.</param>
    /// <param name="Thumbnail">The sha256 of the thumbnail the author was shown. A simulation that opens to everyone
    /// without it starts without a thumbnail, because an unseen one may show a draft.</param>
    public sealed record PublishVersionRequest(
        string? Notes, string? ExpectedRevision = null, IReadOnlyDictionary<string, string>? ExpectedFiles = null,
        bool? ExpectedPublic = null, bool? IsPublic = null, bool HideEarlier = false, string? Thumbnail = null);

    /// <param name="Thumbnail">The sha256 of the thumbnail the author was shown, as in <see cref="PublishVersionRequest"/>.</param>
    public sealed record UpdateSimulationVisibilityRequest(
        [property: Required] bool IsPublic,
        string? Thumbnail = null
    );

    /// <param name="GitHubUrl">The Python file on GitHub its code comes from; without it, the simulation has none.</param>
    public sealed record UpdateSimulationInfoRequest(
        [property: Required] string Name,
        string? Description,
        string? GitHubUrl = null
    );

    /// <param name="Packages">The supported packages (C7) its latest published version imports (the editable one's while none is published).</param>
    /// <param name="HasDataFiles">Whether that version has data files.</param>
    /// <param name="Thumbnail">Its thumbnail, or null when it has none.</param>
    /// <param name="Description">Its description, or null.</param>
    /// <param name="ForkCount">How many simulations were forked from it (private ones counted, not named).</param>
    /// <param name="UpdatedAtUtc">When its shown code was last saved (in a workspace's list, any version's).</param>
    /// <param name="Author">Who it is by: the person or Team of its workspace, or null while they have no handle.</param>
    /// <param name="Hidden">A moderator hid it: only its workspace sees it.</param>
    public sealed record SimulationSummaryResponse(
        Guid Id,
        Guid WorkspaceId,
        Guid CreatedByUserId,
        string Name,
        DateTime CreatedAtUtc,
        int VersionCount,
        bool IsPublic,
        IReadOnlyList<string> Packages,
        bool HasDataFiles,
        SimulationThumbnailResponse? Thumbnail,
        string? Description,
        int ForkCount,
        DateTime? UpdatedAtUtc,
        ProfileSummary? Author,
        int PublishedVersionCount,
        bool Hidden
    );

    /// <summary>Another simulation, by id and name.</summary>
    public sealed record SimulationReferenceResponse(Guid Id, string Name);

    /// <summary>A simulation's thumbnail: where to get it (a URL that changes with it, so it can be cached) and its sha256.</summary>
    /// <param name="Url">The path of <c>GET /api/simulations/{id}/thumbnail</c>, with <c>v</c> naming this thumbnail.</param>
    public sealed record SimulationThumbnailResponse(string Url, string Sha256)
    {
        /// <summary>The <c>v</c> that names a thumbnail in its URL: the start of its sha256.</summary>
        public static string Version(string sha256) => ThumbnailUrls.Version(sha256);

        public static SimulationThumbnailResponse For(Guid simulationId, string sha256) =>
            new(ThumbnailUrls.Path(simulationId, sha256), sha256);

        public static SimulationThumbnailResponse? ForOrNull(Guid simulationId, string? sha256) =>
            sha256 is null ? null : For(simulationId, sha256);
    }

    /// <param name="DataFiles">The version's data files (C16), by name.</param>
    /// <param name="Notes">What its publisher said changed in it (plain text); null when they said nothing, and on the editable version.</param>
    public sealed record SimulationVersionResponse(
        Guid Id,
        int VersionNumber,
        bool IsLocked,
        bool IsPublished,
        DateTime CreatedAtUtc,
        DateTime LastUpdatedAtUtc,
        string? RuntimeVersion,
        IReadOnlyList<DataFileResponse> DataFiles,
        string? Notes
    );

    /// <param name="DataFiles">The version's data files (C16), by name.</param>
    /// <param name="Notes">What its publisher said changed in it (plain text); null when they said nothing, and on the editable version.</param>
    public sealed record SimulationVersionDetailResponse(
        Guid Id,
        int VersionNumber,
        bool IsLocked,
        bool IsPublished,
        DateTime CreatedAtUtc,
        DateTime LastUpdatedAtUtc,
        string SourceCode,
        JsonElement? ParamsSchema,
        string? RuntimeVersion,
        IReadOnlyList<DataFileResponse> DataFiles,
        string? Notes
    );

    /// <param name="WorkspaceSlug">The simulation's workspace, when the caller is a member of it (else null).</param>
    /// <param name="Role">The caller's role there, when a member.</param>
    /// <param name="CanEdit">Whether the caller may change the simulation, start server runs and check it.</param>
    /// <param name="CurrentParamsSchema">The current version's parameters (C1 ParamJSON array), or null when unknown.</param>
    /// <param name="CurrentRuntimeVersion">The <c>chaox</c> version that last read or ran the current version.</param>
    /// <param name="Thumbnail">Its thumbnail, or null when it has none.</param>
    /// <param name="Author">
    /// Who it is by: the person or Team of its workspace, or null while they have no handle. Without a <c>handle</c>, they may
    /// have no page here: it is a draft that a secret link opens.
    /// </param>
    /// <param name="ForkCount">How many simulations were forked from it (private ones counted, not named).</param>
    /// <param name="ForkedFrom">The simulation it was forked from, when the caller may read that one.</param>
    /// <param name="GitHubUrl">The Python file on GitHub its code comes from, or null.</param>
    /// <param name="DraftRevision">Opaque save and publish precondition for the draft, null for public readers.</param>
    /// <param name="Hidden">A moderator hid it: only its workspace sees it.</param>
    /// <param name="Class">For its workspace: the class it is a copy of, whose teachers can open its draft and the comments on it.</param>
    public sealed record SimulationDetailResponse(
        Guid Id,
        Guid WorkspaceId,
        string? WorkspaceSlug,
        WorkspaceRole? Role,
        bool CanEdit,
        Guid CreatedByUserId,
        string Name,
        string? Description,
        DateTime CreatedAtUtc,
        string? DefaultRunSettings,
        bool IsPublic,
        string CurrentSourceCode,
        JsonElement? CurrentParamsSchema,
        string? CurrentRuntimeVersion,
        Guid CurrentVersionId,
        string Readme,
        IReadOnlyList<SimulationVersionResponse> Versions,
        SimulationThumbnailResponse? Thumbnail,
        ProfileSummary? Author,
        int ForkCount,
        SimulationReferenceResponse? ForkedFrom,
        string? GitHubUrl,
        string? DraftRevision,
        bool Hidden,
        string? Class
    );

    /// <param name="Id">The example's file name without <c>.py</c>; its picture in the web app is <c>/examples/{id}.png</c>.</param>
    public sealed record ExampleResponse(string Id, string Title, string Description, IReadOnlyList<string> Packages, string Code);

    /// <param name="ExpectedReadme">The readme that the change started from: 409 <c>draft-conflict</c> when it's another one now.</param>
    public sealed record UpdateSimulationReadmeRequest([property: Required] string Readme, string? ExpectedReadme = null);

    private static SimulationSummaryResponse MapToSummary(ListedSimulation listed) => MapToSummary(listed.Item, listed.Author);

    private static SimulationSummaryResponse MapToSummary(SimulationListItem simulation, ProfileSummary? author) =>
        new(simulation.Id, simulation.WorkspaceId, simulation.CreatedByUserId, simulation.Name, simulation.CreatedAtUtc,
            simulation.VersionCount, simulation.IsPublic, SimulationPackages.Parse(simulation.Packages), simulation.HasDataFiles,
            SimulationThumbnailResponse.ForOrNull(simulation.Id, simulation.ThumbnailSha256),
            simulation.Description, simulation.ForkCount, simulation.UpdatedAtUtc, author, simulation.PublishedVersionCount,
            simulation.Hidden);

    /// <param name="draft">The caller may read the draft: a member, or someone with a secret link to it.</param>
    private static SimulationDetailResponse MapToDetail(
        Simulation simulation, SimulationVersion currentVersion, SimulationMembership? membership, bool draft, SimulationAttribution attribution)
    {
        var versions = simulation.Versions
            .Where(v => membership is not null || v == currentVersion && draft || v.IsPublished && simulation.IsPublic)
            .OrderBy(v => v.VersionNumber)
            .Select(v => new SimulationVersionResponse(
                v.Id,
                v.VersionNumber,
                v.IsLocked,
                v.IsPublished,
                v.CreatedAtUtc,
                v.LastUpdatedAtUtc,
                v.RuntimeVersion,
                DataFileResponse.Of(v),
                v.Notes))
            .ToList();

        var author = attribution.Author;
        // Someone has a page here only once they have something public. A link to a draft doesn't say that they have none.
        if (membership is null && !ContentAccess.HasPublicVersion(simulation) && author is { Handle: { } handle })
            author = author with { Handle = null, Name = author.Name ?? "@" + handle };

        return new SimulationDetailResponse(
            simulation.Id,
            simulation.WorkspaceId,
            membership?.Workspace.Slug,
            membership?.Role,
            membership is not null && WorkspacePermissions.CanEditContent(membership.Role),
            simulation.CreatedByUserId,
            simulation.Name,
            simulation.Description,
            simulation.CreatedAtUtc,
            simulation.DefaultRunSettings,
            simulation.IsPublic,
            currentVersion.SourceCode,
            ParamsSchemaElement(currentVersion.ParamsSchemaJson),
            currentVersion.RuntimeVersion,
            currentVersion.Id,
            simulation.Readme,
            versions,
            membership is null && !ContentAccess.HasPublicVersion(simulation)
                ? null
                : SimulationThumbnailResponse.ForOrNull(simulation.Id, simulation.ThumbnailSha256),
            author,
            attribution.ForkCount,
            attribution.ForkedFrom is { } source ? new SimulationReferenceResponse(source.Id, source.Name) : null,
            simulation.GitHubUrl,
            membership is null ? null : DraftRevision.Of(currentVersion),
            simulation.HiddenAtUtc is not null,
            membership is null ? null : attribution.Class);
    }

    private static JsonElement? ParamsSchemaElement(string? json) => Chaox.Application.Runs.RunJson.Element(json);
}
