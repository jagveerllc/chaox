using Chaox.Application.Authorization;
using Jagveer.Platform.Runtime.SignIn;

namespace Chaox.Api.Auth;

/// <summary>
/// The one workspace that an API key or a connected assistant works in. It is a claim of the request, so every membership
/// check sees it. People who are signed in, and jobs, have none and aren't limited.
/// </summary>
public sealed class CallerScope(IHttpContextAccessor http, SecretLinkAddresses links) : ICallerScope
{
    public string? OnlyWorkspace => http.HttpContext?.User.AgentWorkspaceId();

    public Guid? SecretLinkId => http.HttpContext is { } context ? links.Read(context.Request.Headers[SecretLinkAddresses.Header]) : null;
}
