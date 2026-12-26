using Chaox.Api.Auth;
using Chaox.Application.ComputeReviews;
using Jagveer.Platform.Runtime.RateLimits;
using MediatR;

namespace Chaox.Api.Mcp;

/// <summary>
/// The review page's API (docs/CONTRACTS.md C13): a run or sweep that a connected assistant proposed waits here until the
/// person decides. No key or assistant can open these. The handlers check the connection and the simulation's inputs again.
/// </summary>
internal static class ComputeReviewEndpoints
{
    public static void MapComputeReviews(this IEndpointRouteBuilder api)
    {
        var review = api.MapGroup("/mcp/reviews/{id:guid}").RequireAuthorization().WithTags("Assistant approvals");
        review.MapGet("", (Guid id, Caller caller, ISender sender, CancellationToken ct) =>
                sender.Send(new GetComputeReviewQuery(id, caller.Id, caller.User.Sub), ct))
            .WithName("GetComputeReview");
        review.MapPost("/approve", (Guid id, Caller caller, ISender sender, CancellationToken ct) =>
                sender.Send(new DecideComputeReviewCommand(id, caller.Id, caller.User.Sub, Approve: true), ct))
            .LimitSensitive().WithName("ApproveComputeReview");
        review.MapPost("/reject", (Guid id, Caller caller, ISender sender, CancellationToken ct) =>
                sender.Send(new DecideComputeReviewCommand(id, caller.Id, caller.User.Sub, Approve: false), ct))
            .LimitSensitive().WithName("RejectComputeReview");
    }
}
