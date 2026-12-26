namespace Chaox.Api.Auth;

/// <summary>Endpoints that anyone may call and that know who it is when the person is signed in.</summary>
public static class Visitors
{
    private const string Policy = "visitors";

    /// <summary>
    /// Lets everyone in. Unlike <c>AllowAnonymous()</c> it keeps a signed-in person's workspaces up to date first, so a link to
    /// a private simulation works right after they joined its Team. The endpoint takes a <c>Caller?</c>.
    /// </summary>
    public static TBuilder WelcomeVisitors<TBuilder>(this TBuilder endpoint) where TBuilder : IEndpointConventionBuilder =>
        endpoint.RequireAuthorization(Policy);

    public static IServiceCollection AddVisitors(this IServiceCollection services)
    {
        services.AddAuthorizationBuilder().AddPolicy(Policy, policy => policy.RequireAssertion(_ => true));
        return services;
    }
}
