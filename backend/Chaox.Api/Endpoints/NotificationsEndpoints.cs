using Chaox.Api.Auth;
using Chaox.Application.Comments;
using Chaox.Domain;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Contracts.Notifications;
using MediatR;

namespace Chaox.Api.Endpoints;

/// <summary>What the notifications page of the shared packages reads.</summary>
public static class NotificationsEndpoints
{
    public static IEndpointRouteBuilder MapNotificationEndpoints(this IEndpointRouteBuilder app)
    {
        var notifications = app.MapGroup("/notifications").WithTags("Notifications").RequireAuthorization();

        notifications.MapGet("", (Caller caller, ISender sender, bool? unread, string? cursor, int? limit, CancellationToken ct) =>
                sender.Send(new ListNotificationsQuery(caller.Id, unread ?? false, cursor, limit), ct))
            .WithName("ListNotifications")
            .WithSummary("Comments on what the caller made, and where they commented too, newest first.")
            .Produces<ListPage<NotificationItem>>();

        notifications.MapGet("/count", async (Caller caller, ISender sender, CancellationToken ct) =>
                new NotificationCountResponse(await sender.Send(new CountNotificationsQuery(caller.Id), ct)))
            .WithName("CountNotifications")
            .WithSummary("How many came since the caller last had them open, up to 100.")
            .Produces<NotificationCountResponse>();

        notifications.MapPost("/seen", async (Caller caller, ISender sender, CancellationToken ct) =>
            {
                await sender.Send(new SeeNotificationsCommand(caller.Id), ct);
                return Results.NoContent();
            })
            .WithName("SeeNotifications")
            .WithSummary("The caller has their notifications open: the count starts over.")
            .Produces(StatusCodes.Status204NoContent);

        notifications.MapPost("/read", async (Caller caller, ISender sender, ReadNotificationsRequest? body, CancellationToken ct) =>
            {
                await sender.Send(new ReadNotificationsCommand(caller.Id, body?.Ids), ct);
                return Results.NoContent();
            })
            .WithName("ReadNotifications")
            .WithSummary("Mark notifications read, all of them without ids.")
            .Produces(StatusCodes.Status204NoContent);
        return app;
    }

    public sealed record NotificationCountResponse(int Count);

    public sealed record ReadNotificationsRequest(IReadOnlyList<Guid>? Ids = null);
}
