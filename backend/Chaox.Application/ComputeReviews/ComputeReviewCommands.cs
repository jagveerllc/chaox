using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Application.Agents;
using Chaox.Application.Common;
using Chaox.Application.Entitlements;
using Chaox.Application.Runs;
using Chaox.Application.Runs.Commands;
using Chaox.Application.Simulations.Commands;
using Chaox.Application.Sweeps;
using Chaox.Domain;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using FluentValidation;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.Workspaces;
using MediatR;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Chaox.Application.ComputeReviews;

/// <summary>
/// The live state of an assistant connection (docs/CONTRACTS.md C13), checked with Accounts on every review
/// request. Implemented by the API.
/// </summary>
public interface IConnectionVerifier
{
    /// <summary>
    /// The connection as it is now for the person, or null when it is gone, revoked or no longer matches their
    /// workspace. Throws <see cref="AccountsUnavailableException"/> when it can't be checked.
    /// </summary>
    Task<VerifiedConnection?> VerifyAsync(string connectionId, string sub, CancellationToken ct);
}

/// <param name="CanRun">The connection holds the run permission (and the plan includes server runs).</param>
public sealed record VerifiedConnection(
    Guid UserId, Workspace Workspace, string ClientId, string ClientName, bool CanRun);

/// <summary>What the review page shows (<c>GET /api/mcp/reviews/{id}</c> and the decisions' answers).</summary>
/// <param name="Status">
/// <c>pending</c>, <c>dispatching</c>, <c>approved</c>, <c>rejected</c>, <c>failed</c>, <c>expired</c> or <c>unknown</c>
/// (an approval without a receipt).
/// </param>
/// <param name="Url">The run or sweep, once approved.</param>
public sealed record ComputeReviewView(
    Guid Id, string Status, string ClientName, string Workspace, string WorkspaceSlug, string Kind, string Simulation,
    Guid SimulationId, int Version, JsonObject Parameters, int RunCount, DateTime ExpiresAt, string? Url)
{
    /// <summary>Only the decision is visible after revocation. All identifying details and parameters are withheld.</summary>
    public bool ReceiptOnly { get; init; }
}

/// <summary>An assistant proposes one run or a sweep of a saved simulation. Nothing runs until the person approves.</summary>
/// <param name="Arguments">The tool's arguments (<c>propose_run</c> or <c>propose_sweep</c>).</param>
public sealed record ProposeComputeReviewCommand(
    Guid UserId, Guid WorkspaceId, Guid SimulationId, string ConnectionId, string ClientId, bool Sweep, JsonObject Arguments)
    : IRequest<ComputeReview>;

public sealed class ProposeComputeReviewCommandValidator : AbstractValidator<ProposeComputeReviewCommand>
{
    public ProposeComputeReviewCommandValidator()
    {
        RuleFor(x => x.UserId).NotEmpty();
        RuleFor(x => x.WorkspaceId).NotEmpty();
        RuleFor(x => x.SimulationId).NotEmpty();
        RuleFor(x => x.ConnectionId).NotEmpty().MaximumLength(256);
        RuleFor(x => x.ClientId).NotEmpty().MaximumLength(256);
    }
}

public sealed class ProposeComputeReviewCommandHandler(
    IComputeReviewRepository reviews, ISimulationRepository simulations, IWorkspaceRepository workspaces,
    IOptions<CloudRunnerServiceOptions> runner, IOptions<RunsOptions> runs,
    IOptions<SweepsOptions> sweeps, TimeProvider time) : IRequestHandler<ProposeComputeReviewCommand, ComputeReview>
{
    public async Task<ComputeReview> Handle(ProposeComputeReviewCommand request, CancellationToken ct)
    {
        if (!runner.Value.CanSubmit) throw new ServerRunsDisabledException();
        var workspace = await workspaces.GetByIdAsync(request.WorkspaceId, ct) ?? throw new RuleException(404, "Workspace not found.");
        var simulation = await simulations.GetByIdAsync(request.SimulationId, ct);
        if (simulation == null || simulation.WorkspaceId != workspace.Id) throw new RuleException(404, "Simulation not found.");
        var plan = workspace.PlanAt(time);
        plan.RequireServerRuns();
        var version = simulation.GetCurrentVersion();
        await simulations.LoadCodeAsync(version, ct);
        var settings = request.Arguments.DeepClone().AsObject();
        settings.Remove("simulation_id");
        if (settings.Remove("sample_seed", out var seed)) settings["sampleSeed"] = seed;
        var count = 1;
        // Nothing runs the model until the person approves. The schema is unknown when nobody could read the code
        // yet: a sweep's exact count is verified when it starts, and a run then refuses names it doesn't know.
        var schema = version.ParamsSchemaJson == null ? null : SweepParam.FromSchema(JsonNode.Parse(version.ParamsSchemaJson));
        if (request.Sweep)
        {
            var spec = SweepSpec.Parse(settings, schema, sweeps.Value.MaxRuns, runs.Value.Batch);
            count = spec.Total;
            plan.RequireSweepRuns(count);
            settings = ComputeReviewSettings.ReviewedSweep(settings, spec);
        }
        else
        {
            settings["kind"] ??= "quick";
            settings["seed"] ??= (long)BitConverter.ToUInt32(RandomNumberGenerator.GetBytes(4));
            if (schema != null) SweepParam.RequireRunValues(schema, settings);
        }

        var parameters = new JsonObject
        {
            ["settings"] = settings,
            ["limitsPerRun"] = ComputeReviewSettings.Limits(plan, settings, request.UserId, runs.Value),
            ["attachedFiles"] = version.DataFiles.Count
        }.ToJsonString();
        if (parameters.Length > ComputeReview.MaxParametersLength)
            throw new RuleException(400, "These settings are too large for a review.");
        var review = new ComputeReview(request.UserId, workspace.Id, simulation.Id, version.VersionNumber,
            DraftRevision.InputsOf(version), request.ConnectionId, request.ClientId, request.Sweep, count, parameters,
            time.GetUtcNow().UtcDateTime);
        if (!request.Sweep)
            await new CreateRunCommandValidator(runs).ValidateAndThrowAsync(ComputeReviewSettings.RunCommand(review, settings), ct);
        await reviews.AddAsync(review, ct);
        return review;
    }
}

/// <summary>The person opens a review link (read only: it never changes the review).</summary>
public sealed record GetComputeReviewQuery(Guid ReviewId, Guid UserId, string Sub) : IRequest<ComputeReviewView>;

public sealed class GetComputeReviewQueryValidator : AbstractValidator<GetComputeReviewQuery>
{
    public GetComputeReviewQueryValidator()
    {
        RuleFor(x => x.ReviewId).NotEmpty();
        RuleFor(x => x.UserId).NotEmpty();
        RuleFor(x => x.Sub).NotEmpty();
    }
}

public sealed class GetComputeReviewQueryHandler(ComputeReviewAccess access) : IRequestHandler<GetComputeReviewQuery, ComputeReviewView>
{
    public Task<ComputeReviewView> Handle(GetComputeReviewQuery request, CancellationToken ct) =>
        access.ReadAsync(request.ReviewId, request.UserId, request.Sub, ct);
}

/// <summary>
/// The person approves or rejects a review. An approval is committed before the run or sweep is submitted, so a
/// retry or a second tab can never spend it twice; the receipt (<see cref="ComputeReview.ResultId"/>) commits with
/// the run or sweep itself.
/// </summary>
public sealed record DecideComputeReviewCommand(Guid ReviewId, Guid UserId, string Sub, bool Approve) : IRequest<ComputeReviewView>;

public sealed class DecideComputeReviewCommandValidator : AbstractValidator<DecideComputeReviewCommand>
{
    public DecideComputeReviewCommandValidator()
    {
        RuleFor(x => x.ReviewId).NotEmpty();
        RuleFor(x => x.UserId).NotEmpty();
        RuleFor(x => x.Sub).NotEmpty();
    }
}

public sealed class DecideComputeReviewCommandHandler(
    ComputeReviewAccess access, IComputeReviewRepository reviews, RunningToolLimiter limiter, ISender sender,
    TimeProvider time, ILogger<DecideComputeReviewCommandHandler> logger)
    : IRequestHandler<DecideComputeReviewCommand, ComputeReviewView>
{
    public async Task<ComputeReviewView> Handle(DecideComputeReviewCommand request, CancellationToken ct)
    {
        var item = await access.RequireAsync(request.ReviewId, request.UserId, request.Sub, ct);
        var review = item.Review;
        if (request.Approve) access.RequireUnchanged(item);
        switch (review.StatusAt(time.GetUtcNow().UtcDateTime))
        {
            case "pending": break;
            case "expired": throw new ReviewExpiredException();
            default: throw new ReviewDecidedException();
        }
        if (request.Approve && !limiter.TryAcquire(request.UserId, out var wait))
            throw new RateLimitedException(wait);

        // Status is a concurrency token. Commit BEFORE dispatch, across replicas: a disconnect or
        // retry cannot spend this approval twice, even if submission fails.
        review.Decide(request.Approve, time.GetUtcNow().UtcDateTime);
        try { await reviews.SaveChangesAsync(ct); }
        catch (ConcurrencyConflictException) { throw new ReviewDecidedException(); }

        if (request.Approve)
        {
            var settings = item.Parameters["settings"]!.AsObject();
            // The decision is committed. Client cancellation must not interrupt a reservation or submit.
            try
            {
                _ = review.Sweep
                    ? (await sender.Send(new CreateSweepCommand(request.UserId, review.SimulationId, settings, RunOrigin.Mcp,
                        Version: review.Version, ExpectedRuns: review.RunCount, ExpectedInputs: review.Revision,
                        ReviewId: review.Id), CancellationToken.None)).Id
                    : (await sender.Send(ComputeReviewSettings.RunCommand(review, settings), CancellationToken.None)).Id;
            }
            catch (Exception ex)
            {
                // Never flush what the failed command left tracked: record the failure on the committed review.
                // The person can inspect their runs in Chaox.
                var consumed = await reviews.GetCommittedAsync(review.Id, CancellationToken.None);
                if (consumed.Fail())
                {
                    await reviews.SaveChangesAsync(CancellationToken.None);
                    logger.LogWarning(ex, "Approved review {ReviewId} could not start its {Kind}", review.Id, review.Sweep ? "sweep" : "run");
                }
                throw;
            }
            // The data lock may have refreshed tracked entities. Read the committed receipt.
            review = await reviews.GetCommittedAsync(review.Id, CancellationToken.None);
        }
        return access.View(review, item);
    }
}

/// <summary>
/// Loads a review for the person who may decide it, with its simulation and the connection as it is now. Shared by
/// the review's query and command.
/// </summary>
public sealed class ComputeReviewAccess(
    IComputeReviewRepository reviews, ISimulationRepository simulations, IConnectionVerifier connections,
    IOptions<RunsOptions> runs, AppInstance app, TimeProvider time)
{
    public sealed record Item(ComputeReview Review, Simulation Simulation, VerifiedConnection Connection, JsonObject Parameters);

    public async Task<ComputeReviewView> ReadAsync(Guid reviewId, Guid userId, string sub, CancellationToken ct)
    {
        var review = await OwnedAsync(reviewId, userId, ct);
        try
        {
            var item = await RequireConnectionAsync(review, userId, sub, ct);
            RequireUnchanged(item);
            return View(review, item);
        }
        catch (ReviewNotAllowedException)
        {
            var status = review.StatusAt(time.GetUtcNow().UtcDateTime);
            if (status is "pending" or "dispatching") throw;
            return new ComputeReviewView(review.Id, status, "", "", "", "", "", Guid.Empty, 0, new JsonObject(), 0,
                review.ExpiresAtUtc, null) { ReceiptOnly = true };
        }
    }

    private async Task<ComputeReview> OwnedAsync(Guid reviewId, Guid userId, CancellationToken ct) =>
        await reviews.GetForUserAsync(reviewId, userId, ct) ?? throw new RuleException(404, "Request not found.");

    public async Task<Item> RequireAsync(Guid reviewId, Guid userId, string sub, CancellationToken ct) =>
        await RequireConnectionAsync(await OwnedAsync(reviewId, userId, ct), userId, sub, ct);

    private async Task<Item> RequireConnectionAsync(ComputeReview review, Guid userId, string sub, CancellationToken ct)
    {
        var connection = await connections.VerifyAsync(review.ConnectionId, sub, ct);
        if (connection is not { CanRun: true } || connection.ClientId != review.ClientId ||
            connection.UserId != userId || connection.Workspace.Id != review.WorkspaceId)
            throw new ReviewNotAllowedException();
        var simulation = await simulations.GetByIdAsync(review.SimulationId, ct);
        if (simulation == null || simulation.WorkspaceId != review.WorkspaceId) throw new RuleException(404, "Request not found.");
        await simulations.LoadCodeAsync(simulation.GetCurrentVersion(), ct);
        return new Item(review, simulation, connection, JsonNode.Parse(review.Parameters)!.AsObject());
    }

    /// <summary>A pending review runs exactly what the person saw: the same inputs and the same limits per run.</summary>
    public void RequireUnchanged(Item item)
    {
        if (item.Review.StatusAt(time.GetUtcNow().UtcDateTime) != "pending") return;
        var limits = ComputeReviewSettings.Limits(item.Connection.Workspace.PlanAt(time),
            item.Parameters["settings"]!.AsObject(), item.Review.UserId, runs.Value);
        if (DraftRevision.InputsOf(item.Simulation.GetCurrentVersion()) != item.Review.Revision ||
            !JsonNode.DeepEquals(item.Parameters["limitsPerRun"], limits))
            throw new ReviewChangedException();
    }

    public ComputeReviewView View(ComputeReview review, Item item)
    {
        var status = review.StatusAt(time.GetUtcNow().UtcDateTime);
        var kind = review.Sweep ? "sweep" : "run";
        var url = status == "approved" && review.ResultId is { } result
            ? $"{app.PublicUrl}/simulations/{item.Simulation.Id:D}?{kind}={result:D}"
            : null;
        return new ComputeReviewView(review.Id, status, item.Connection.ClientName, item.Connection.Workspace.Name,
            item.Connection.Workspace.Slug, kind, item.Simulation.Name, review.SimulationId, review.Version,
            item.Parameters, review.RunCount, review.ExpiresAtUtc, url);
    }
}

/// <summary>How a review's settings become the run or sweep it approves.</summary>
public static class ComputeReviewSettings
{
    /// <summary>
    /// Freezes generated seeds. Keeps the original ranges for the command to resolve against the actual schema
    /// (integer rounding, internal range markers and the size of a search's rounds are storage details).
    /// </summary>
    public static JsonObject ReviewedSweep(JsonObject requested, SweepSpec preview)
    {
        var settings = preview.ToJson();
        settings["axes"] = requested["axes"]!.DeepClone();
        settings.Remove("points");
        settings.Remove("round");
        return settings;
    }

    /// <summary>The resources each run gets, within the workspace's <c>max_run_minutes</c>.</summary>
    public static JsonObject Limits(WorkspaceEntitlements plan, JsonObject settings, Guid userId, RunsOptions runs)
    {
        var (seconds, cpu, memory) = CreateRunCommandHandler.Resources(
            new CreateRunCommand(userId, null, Kind(settings)), runs, plan.Limit(EntitlementKeys.Limits.MaxRunMinutes));
        plan.RequireTimeLimit(seconds);
        return new JsonObject { ["timeLimitSeconds"] = seconds, ["cpuMillicores"] = cpu, ["memoryMb"] = memory };
    }

    public static CreateRunCommand RunCommand(ComputeReview review, JsonObject settings) =>
        new(review.UserId, review.SimulationId, Kind(settings), RunOrigin.Mcp,
            Params: settings["params"] is { } values ? JsonSerializer.SerializeToElement(values) : null,
            Seed: JsonInteger.Int64(settings["seed"]), Steps: JsonInteger.Int32(settings["steps"]), Dt: (double?)settings["dt"],
            Version: review.Version, ExpectedInputs: review.Revision, ReviewId: review.Id,
            Changes: settings["changes"] is { } changes ? JsonSerializer.SerializeToElement(changes) : null);

    private static RunKind Kind(JsonObject settings) => (string?)settings["kind"] == "batch" ? RunKind.Batch : RunKind.Quick;
}
