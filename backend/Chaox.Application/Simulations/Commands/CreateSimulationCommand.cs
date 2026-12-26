using Chaox.Application.Authorization;
using Chaox.Application.Entitlements;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using FluentValidation;
using Jagveer.Platform.Runtime.Workspaces;
using MediatR;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Simulations.Commands;

/// <summary>
/// Creates a simulation in a workspace (a member who can edit there). Refused with 402 <c>limit-reached</c> when the
/// workspace is at its <c>simulations</c> limit; the count and the insert hold a per-workspace lock, so concurrent
/// creates can't pass it.
/// </summary>
/// <param name="SourceCode">The Python source; null or empty starts from <see cref="StarterSimulation"/>.</param>
/// <param name="ParamsSchema">The parameters the source declares (C1 ParamJSON array), as the client's runtime read them.</param>
/// <param name="RuntimeVersion">The <c>chaox</c> version that read them.</param>
/// <param name="GitHubUrl">The file on GitHub the source comes from, if it does.</param>
public sealed record CreateSimulationCommand(
    Guid UserId,
    string WorkspaceSlug,
    string Name,
    string? Description,
    string? SourceCode,
    string? DefaultRunSettings,
    bool IsPublic,
    System.Text.Json.JsonElement? ParamsSchema = null,
    string? RuntimeVersion = null,
    string? Readme = null,
    string? GitHubUrl = null
) : IRequest<Guid>;

public sealed class CreateSimulationCommandHandler(
    ISimulationRepository repository,
    IAccessControlService access,
    TimeProvider time,
    ILogger<CreateSimulationCommandHandler> logger
) : IRequestHandler<CreateSimulationCommand, Guid>
{
    private readonly ISimulationRepository _repository = repository;
    private readonly ILogger<CreateSimulationCommandHandler> _logger = logger;

    public async Task<Guid> Handle(CreateSimulationCommand request, CancellationToken cancellationToken)
    {
        var membership = await WorkspaceAccess.RequireMemberAsync(
            access, request.UserId, request.WorkspaceSlug, WorkspacePermission.EditContent, cancellationToken);
        var workspace = membership.Workspace;

        _logger.LogInformation(
            "Creating simulation {Name} in workspace {WorkspaceId} for user {UserId}",
            request.Name,
            workspace.Id,
            request.UserId);

        var starter = string.IsNullOrWhiteSpace(request.SourceCode);
        var schema = SimulationSchemas.Normalize(request.ParamsSchema)
                     ?? (starter ? StarterSimulation.ParamsSchemaJson : null);
        var simulation = new Simulation(
            workspace.Id,
            request.UserId,
            request.Name,
            request.Description,
            starter ? StarterSimulation.Source : request.SourceCode!,
            request.DefaultRunSettings,
            request.IsPublic,
            schema,
            request.RuntimeVersion);
        if (request.Readme is not null)
            simulation.UpdateReadme(request.Readme);
        simulation.LinkToGitHub(request.GitHubUrl);

        await SimulationLimits.AddWithinLimitAsync(_repository, workspace.PlanAt(time), simulation, cancellationToken);

        _logger.LogInformation("Created simulation with Id {SimulationId}", simulation.Id);

        return simulation.Id;
    }
}

public sealed class CreateSimulationCommandValidator : AbstractValidator<CreateSimulationCommand>
{
    private const int MaxSettingsLength = 50_000;

    public CreateSimulationCommandValidator()
    {
        RuleFor(x => x.UserId)
            .NotEmpty();

        RuleFor(x => x.WorkspaceSlug)
            .NotEmpty();

        RuleFor(x => x.Name)
            .NotEmpty()
            .MaximumLength(Simulation.MaxNameLength);

        RuleFor(x => x.Description)
            .MaximumLength(Simulation.MaxDescriptionLength);

        RuleFor(x => x.Readme).MaximumLength(Simulation.MaxReadmeLength);

        RuleFor(x => x.SourceCode!)
            .WithinSourceLimit()
            .When(x => x.SourceCode is not null);

        RuleFor(x => x.ParamsSchema).MustBeParamsSchema();

        RuleFor(x => x.RuntimeVersion).MustBeRuntimeVersion();

        RuleFor(x => x.DefaultRunSettings)
            .MaximumLength(MaxSettingsLength);

        RuleFor(x => x.GitHubUrl).MustBeGitHubLink();
    }
}


/// <summary>The <c>simulations</c> limit: counted, and one more saved, under the workspace's lock.</summary>
public static class SimulationLimits
{
    public static Task AddWithinLimitAsync(
        ISimulationRepository repository, WorkspaceEntitlements plan, Simulation simulation, CancellationToken cancellationToken) =>
        SaveWithinLimitAsync(repository, plan, simulation.WorkspaceId, async () =>
        {
            await repository.AddAsync(simulation, cancellationToken);
            await repository.SaveChangesAsync(cancellationToken);
        }, cancellationToken);

    /// <summary><paramref name="save"/> gives the workspace one more simulation. A full workspace refuses it.</summary>
    public static Task SaveWithinLimitAsync(
        ISimulationRepository repository, WorkspaceEntitlements plan, Guid workspaceId, Func<Task> save, CancellationToken cancellationToken)
    {
        if (plan.Limit(EntitlementKeys.Limits.Simulations) is null)
            return save();

        return repository.ExecuteLockedAsync(workspaceId, async () =>
        {
            plan.RequireRoomForSimulation(await repository.CountByWorkspaceAsync(workspaceId, cancellationToken));
            await save();
            return true;
        }, cancellationToken);
    }
}
