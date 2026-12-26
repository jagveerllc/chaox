using Chaox.Api.Auth;
using Chaox.Application.Authorization;
using Chaox.Application.Simulations.Commands;
using Chaox.Application.Simulations.Queries;
using Chaox.Domain.Simulations;
using Jagveer.Platform.Runtime.SignIn;
using MediatR;

namespace Chaox.Api.Endpoints;

/// <summary>
/// Secret links (docs/CONTRACTS.md, "Secret links"): editors make them and switch them off, and <c>GET /api/shared</c> says what
/// one opens. The thing itself is read from its usual routes, with the link in the <c>X-Chaox-Link</c> header.
/// </summary>
public static class SecretLinksEndpoints
{
    public static IEndpointRouteBuilder MapSecretLinkEndpoints(this IEndpointRouteBuilder app)
    {
        var links = app.MapGroup("/simulations/{simulationId:guid}/links").WithTags("Secret links").RequireAuthorization();

        links.MapGet("", async (Guid simulationId, Caller caller, ISender sender, SecretLinkAddresses addresses, CancellationToken ct) =>
                (await sender.Send(new ListSecretLinksQuery(caller.Id, simulationId), ct)).Select(item => SecretLinkResponse.From(item, addresses)))
            .WithName("ListSecretLinks")
            .WithSummary("The simulation's secret links, newest first. Editors only.")
            .Produces<SecretLinkResponse[]>();

        links.MapPost("", async (Guid simulationId, CreateSecretLinkRequest body, Caller caller, ISender sender, SecretLinkAddresses addresses,
                    CancellationToken ct) =>
                SecretLinkResponse.From(await sender.Send(new CreateSecretLinkCommand(caller.Id, simulationId, body.RunId, body.SweepId), ct), addresses))
            .WithName("CreateSecretLink")
            .WithSummary("The secret link to the draft, or to one run or sweep of the simulation: a new one unless there is one.")
            .Produces<SecretLinkResponse>()
            .Produces(StatusCodes.Status404NotFound);

        links.MapDelete("/{linkId:guid}", async (Guid simulationId, Guid linkId, Caller caller, ISender sender, CancellationToken ct) =>
            {
                await sender.Send(new DeleteSecretLinkCommand(caller.Id, simulationId, linkId), ct);
                return Results.NoContent();
            })
            .WithName("DeleteSecretLink")
            .WithSummary("Switch a secret link off. Its address never works again.")
            .Produces(StatusCodes.Status204NoContent);

        app.MapGet("/shared", async (Caller? caller, ISender sender, CancellationToken ct) =>
                SharedItemResponse.From(await sender.Send(new GetSharedItemQuery(caller?.Id), ct)))
            .WithTags("Secret links")
            .WelcomeVisitors()
            .WithName("GetSharedItem")
            .WithSummary("What the secret link in the X-Chaox-Link header opens.")
            .Produces<SharedItemResponse>()
            .Produces(StatusCodes.Status404NotFound);
        return app;
    }

    private static string KindOf(SecretLink link) => link.RunId is not null ? "run" : link.SweepId is not null ? "sweep" : "draft";

    /// <summary>Which run or sweep to share; neither for the draft.</summary>
    public sealed record CreateSecretLinkRequest(Guid? RunId = null, Guid? SweepId = null);

    /// <param name="Kind"><c>draft</c>, <c>run</c> or <c>sweep</c>, or <c>class</c>: what lets those behind a class open the draft.</param>
    /// <param name="Url">Null for a class, whose link is only for those behind it.</param>
    /// <param name="Name">The run's name, when it has one, or the class's.</param>
    /// <param name="ItemCreatedAtUtc">When the run or sweep was created.</param>
    /// <param name="Runs">How many runs the sweep has.</param>
    public sealed record SecretLinkResponse(
        Guid Id, string Kind, string? Url, DateTime CreatedAtUtc, Guid? RunId, Guid? SweepId, string? Name, DateTime? ItemCreatedAtUtc, int? Runs)
    {
        internal static SecretLinkResponse From(SecretLinkItem item, SecretLinkAddresses addresses) => new(
            item.Link.Id, item.Class is null ? KindOf(item.Link) : "class", item.Class is null ? addresses.Of(item.Link.Id) : null,
            item.Link.CreatedAtUtc, item.Link.RunId, item.Link.SweepId, item.Class ?? item.Name, item.StartedAtUtc, item.Runs);
    }

    /// <param name="Class">The class whose copy it is: only those behind it opened it.</param>
    public sealed record SharedItemResponse(
        string Kind, SimulationsEndpoints.SimulationReferenceResponse Simulation, Guid? RunId, Guid? SweepId, SharedClassResponse? Class)
    {
        internal static SharedItemResponse From(SharedItem item) => new(
            KindOf(item.Link), new SimulationsEndpoints.SimulationReferenceResponse(item.Simulation.Id, item.Simulation.Name), item.Link.RunId, item.Link.SweepId,
            item.Class is { } from ? new SharedClassResponse(from.Name, from.SimulationId, from.VersionId) : null);
    }

    /// <param name="SimulationId">The simulation that the class hands out.</param>
    /// <param name="VersionId">The version of it that everyone in the class got.</param>
    public sealed record SharedClassResponse(string Name, Guid SimulationId, Guid VersionId);
}
