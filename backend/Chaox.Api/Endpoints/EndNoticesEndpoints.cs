using Chaox.Api.Auth;
using Chaox.Application.Runs.EndNotices;
using MediatR;

namespace Chaox.Api.Endpoints;

/// <summary>Who gets an email when a server run or a sweep ends (docs/CONTRACTS.md, "Email when a run ends").</summary>
public static class EndNoticesEndpoints
{
    public static IEndpointRouteBuilder MapEndNoticeEndpoints(this IEndpointRouteBuilder app)
    {
        var notices = app.MapGroup("").WithTags("Email when a run ends").RequireAuthorization();

        notices.MapGet("/end-notices", async (Caller caller, ISender sender, CancellationToken ct) =>
            {
                var wanted = await sender.Send(new ListEndNoticesQuery(caller.Id), ct);
                return new EndNoticesResponse([.. wanted.Select(n => n.RunId).OfType<Guid>()], [.. wanted.Select(n => n.SweepId).OfType<Guid>()]);
            })
            .WithName("ListEndNotices")
            .WithSummary("The runs and sweeps whose end the caller gets an email about.")
            .Produces<EndNoticesResponse>();

        notices.MapPut("/runs/{runId:guid}/end-notice", (Guid runId, Caller caller, ISender sender, CancellationToken ct) =>
                SetAsync(sender, new(caller.Id, runId, null, Wanted: true), ct))
            .WithName("EmailWhenRunEnds")
            .WithSummary("Get an email when the run ends. For members of its workspace.")
            .Produces(StatusCodes.Status204NoContent)
            .Produces(StatusCodes.Status404NotFound)
            .Produces(StatusCodes.Status409Conflict);

        notices.MapDelete("/runs/{runId:guid}/end-notice", (Guid runId, Caller caller, ISender sender, CancellationToken ct) =>
                SetAsync(sender, new(caller.Id, runId, null, Wanted: false), ct))
            .WithName("DoNotEmailWhenRunEnds")
            .WithSummary("No email when the run ends.")
            .Produces(StatusCodes.Status204NoContent);

        notices.MapPut("/sweeps/{sweepId:guid}/end-notice", (Guid sweepId, Caller caller, ISender sender, CancellationToken ct) =>
                SetAsync(sender, new(caller.Id, null, sweepId, Wanted: true), ct))
            .WithName("EmailWhenSweepEnds")
            .WithSummary("Get an email when the sweep ends. For members of its workspace.")
            .Produces(StatusCodes.Status204NoContent)
            .Produces(StatusCodes.Status404NotFound)
            .Produces(StatusCodes.Status409Conflict);

        notices.MapDelete("/sweeps/{sweepId:guid}/end-notice", (Guid sweepId, Caller caller, ISender sender, CancellationToken ct) =>
                SetAsync(sender, new(caller.Id, null, sweepId, Wanted: false), ct))
            .WithName("DoNotEmailWhenSweepEnds")
            .WithSummary("No email when the sweep ends.")
            .Produces(StatusCodes.Status204NoContent);
        return app;
    }

    private static async Task<IResult> SetAsync(ISender sender, SetEndNoticeCommand command, CancellationToken ct)
    {
        await sender.Send(command, ct);
        return Results.NoContent();
    }

    public sealed record EndNoticesResponse(IReadOnlyList<Guid> RunIds, IReadOnlyList<Guid> SweepIds);
}
