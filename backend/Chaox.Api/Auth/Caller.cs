using Chaox.Domain.Users;

namespace Chaox.Api.Auth;

/// <summary>
/// The person who sent the request or whom its API key or assistant acts for. An endpoint that needs sign-in takes a
/// <c>Caller</c>, and one that anyone may call takes a <c>Caller?</c>.
/// </summary>
public sealed record Caller(User User)
{
    public Guid Id => User.Id;

    public static async ValueTask<Caller?> BindAsync(HttpContext context)
    {
        if (context.Features.Get<Caller>() is { } known)
            return known;
        if (context.User.FindFirst("sub")?.Value is not { } sub ||
            await context.RequestServices.GetRequiredService<IUserRepository>().GetBySubAsync(sub, context.RequestAborted) is not { } user)
            return null;
        var caller = new Caller(user);
        context.Features.Set(caller);
        return caller;
    }
}
