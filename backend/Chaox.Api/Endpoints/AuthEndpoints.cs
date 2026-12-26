using Chaox.Api.Auth;

namespace Chaox.Api.Endpoints;

public static class AuthEndpoints
{
    public static void MapAuthEndpoints(this IEndpointRouteBuilder app)
    {
        app.MapGet("/auth/me", (Caller caller) => new AuthProfileResponse(caller.Id, caller.User.Sub, caller.User.Name))
           .RequireAuthorization()
           .WithTags("Auth")
           .WithName("GetProfile")
           .WithSummary("The signed-in person, as Chaox knows them. Their account and profile are in Accounts.");
    }

    public sealed record AuthProfileResponse(Guid Id, string Sub, string? Name);
}
