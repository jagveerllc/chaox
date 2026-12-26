namespace Chaox.Application.Ai;

/// <summary>Why a model call failed, as people are told it (the provider's own words go to the log only).</summary>
public enum AiProviderFailure
{
    /// <summary>The provider's quota or rate limit (429, "quota", "rate limit").</summary>
    Quota,

    /// <summary>The provider refused the server's credentials (401, 403, a missing Vertex AI credential).</summary>
    Authentication,

    /// <summary>The provider doesn't know the configured model (404).</summary>
    Model,

    /// <summary>The provider is down, overloaded or unreachable (5xx, connection failures).</summary>
    Unavailable,

    /// <summary>Anything else.</summary>
    Other
}

/// <summary>Sorts the exceptions of whichever provider SDK <c>Ai:Provider</c> uses into <see cref="AiProviderFailure"/>s.</summary>
public interface IAiProviderErrors
{
    AiProviderFailure Classify(Exception exception);

    /// <summary>Whether the provider refused the request itself, and its words name <paramref name="setting"/>.</summary>
    bool RefusesSetting(Exception exception, string setting);
}

public static class AiProviderFailures
{
    /// <summary>The wire name (<c>reason</c> of an <c>ai-provider-error</c>).</summary>
    public static string ToWire(this AiProviderFailure failure) => failure switch
    {
        AiProviderFailure.Quota => "quota",
        AiProviderFailure.Authentication => "authentication",
        AiProviderFailure.Model => "model",
        AiProviderFailure.Unavailable => "unavailable",
        _ => "other"
    };

    /// <summary>What the person reads.</summary>
    public static string Describe(this AiProviderFailure failure) => failure switch
    {
        AiProviderFailure.Quota =>
            "The AI provider's quota or rate limit was reached. Try again later; if it keeps happening, an administrator can check the provider's plan.",
        AiProviderFailure.Authentication =>
            "The AI provider refused this server's credentials. An administrator needs to check Ai:ApiKey (or the Vertex AI credentials).",
        AiProviderFailure.Model =>
            "The AI provider doesn't know the configured model. An administrator needs to check Ai:Model.",
        AiProviderFailure.Unavailable =>
            "The AI provider is unavailable right now. Try again in a moment.",
        _ =>
            "The AI provider answered with an error. Try again; if it keeps happening, an administrator can find the details in the server's log."
    };
}
