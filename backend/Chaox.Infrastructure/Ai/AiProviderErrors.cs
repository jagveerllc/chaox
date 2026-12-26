using System.ClientModel;
using System.Text.Json;
using Anthropic.Exceptions;
using Anthropic.Models;
using Chaox.Application.Ai;

namespace Chaox.Infrastructure.Ai;

/// <summary>
/// Sorts what the provider SDKs throw into <see cref="AiProviderFailure"/>s, from their structured fields first:
/// Anthropic's error type and exception type, Google.GenAI's status name, the error <c>code</c>/<c>type</c> of an
/// OpenAI-compatible server's error body, and the HTTP status. The words of the message decide only when none of that
/// exists (an exception without a response). A response with a status these don't recognise (a 400 about a parameter)
/// is <see cref="AiProviderFailure.Other"/>, never guessed from its words, except a 400 that says the API key is wrong
/// (how the Gemini API answers a bad key).
/// </summary>
public sealed class AiProviderErrors : IAiProviderErrors
{
    public AiProviderFailure Classify(Exception exception)
    {
        var answered = false;
        for (var ex = exception; ex is not null; ex = ex.InnerException)
        {
            var (failure, status) = Structured(ex);
            if (failure is { } known)
                return known;
            answered |= status;
        }
        return answered ? AiProviderFailure.Other : Words(Messages(exception)) ?? AiProviderFailure.Other;
    }

    public bool RefusesSetting(Exception exception, string setting) =>
        Classify(exception) == AiProviderFailure.Other && Messages(exception).Contains(setting, StringComparison.OrdinalIgnoreCase);

    private static string Messages(Exception exception)
    {
        var messages = new List<string>();
        for (var ex = exception; ex is not null; ex = ex.InnerException)
        {
            messages.Add(ex.Message);
            // Not every SDK puts the provider's words into its message.
            if (ex is AnthropicApiException { ResponseBody: { } body })
                messages.Add(body);
        }
        return string.Join(" | ", messages);
    }

    /// <summary>The failure an exception's structured fields name, and whether it carried a response status at all.</summary>
    private static (AiProviderFailure? Failure, bool Status) Structured(Exception ex)
    {
        switch (ex)
        {
            case AnthropicApiException api:
                return (FromAnthropic(api.ErrorType) ?? FromErrorBody(api.ResponseBody) ?? FromAnthropicType(api) ??
                        FromStatus((int)api.StatusCode, api.ResponseBody), true);
            case AnthropicServiceException { ErrorType: { } type }:
                return (FromAnthropic(type), false);
            case AnthropicIOException:
                return (AiProviderFailure.Unavailable, false);
            case Google.GenAI.ApiException google:
                return (FromGoogleStatus(google.Status) ?? FromStatus(google.StatusCode, google.Message), google.StatusCode > 0);
            case ClientResultException client:
                var body = client.GetRawResponse()?.Content?.ToString();
                return (FromErrorBody(body) ?? FromStatus(client.Status, body ?? client.Message), client.Status > 0);
            case HttpRequestException { StatusCode: { } status } http:
                return (FromStatus((int)status, http.Message), true);
            case HttpRequestException:
                return (AiProviderFailure.Unavailable, false); // no response: the provider couldn't be reached
        }
        // A Vertex AI client without Application Default Credentials (Google.GenAI throws this one plainly).
        if (ex.Message.Contains("application default credentials", StringComparison.OrdinalIgnoreCase))
            return (AiProviderFailure.Authentication, false);
        return (null, false);
    }

    private static AiProviderFailure? FromStatus(int status, string? text) => status switch
    {
        <= 0 => null,
        429 => AiProviderFailure.Quota,
        401 or 403 => AiProviderFailure.Authentication,
        404 => AiProviderFailure.Model,
        408 or 529 or >= 500 => AiProviderFailure.Unavailable,
        400 when SaysBadKey(text) => AiProviderFailure.Authentication,
        _ => AiProviderFailure.Other
    };

    private static bool SaysBadKey(string? text) =>
        text is not null &&
        (text.Contains("API_KEY_INVALID", StringComparison.OrdinalIgnoreCase) ||
         text.Contains("API key not valid", StringComparison.OrdinalIgnoreCase) ||
         text.Contains("invalid api key", StringComparison.OrdinalIgnoreCase));

    private static AiProviderFailure? FromAnthropic(ErrorType? type) => type switch
    {
        ErrorType.RateLimitError or ErrorType.BillingError => AiProviderFailure.Quota,
        ErrorType.AuthenticationError or ErrorType.PermissionError => AiProviderFailure.Authentication,
        ErrorType.NotFoundError => AiProviderFailure.Model,
        ErrorType.OverloadedError or ErrorType.ApiError or ErrorType.TimeoutError => AiProviderFailure.Unavailable,
        ErrorType.InvalidRequestError => AiProviderFailure.Other,
        _ => null
    };

    private static AiProviderFailure? FromAnthropicType(AnthropicApiException api) => api switch
    {
        AnthropicRateLimitException => AiProviderFailure.Quota,
        AnthropicUnauthorizedException or AnthropicForbiddenException => AiProviderFailure.Authentication,
        AnthropicNotFoundException => AiProviderFailure.Model,
        Anthropic5xxException => AiProviderFailure.Unavailable,
        _ => null
    };

    /// <summary>Google's canonical status names (<c>error.status</c>).</summary>
    private static AiProviderFailure? FromGoogleStatus(string? status) => status?.ToUpperInvariant() switch
    {
        "RESOURCE_EXHAUSTED" => AiProviderFailure.Quota,
        "UNAUTHENTICATED" or "PERMISSION_DENIED" => AiProviderFailure.Authentication,
        "NOT_FOUND" => AiProviderFailure.Model,
        "UNAVAILABLE" or "INTERNAL" or "DEADLINE_EXCEEDED" => AiProviderFailure.Unavailable,
        _ => null
    };

    /// <summary>
    /// <c>{"error": {"code", "type"}}</c>, the error body of OpenAI, OpenAI-compatible servers and Anthropic (whose
    /// <c>type</c> is the error type); a numeric <c>code</c> (vLLM's) is an HTTP status.
    /// </summary>
    private static AiProviderFailure? FromErrorBody(string? body)
    {
        if (string.IsNullOrWhiteSpace(body) || body.TrimStart() is not ['{', ..])
            return null;
        try
        {
            using var document = JsonDocument.Parse(body);
            if (!document.RootElement.TryGetProperty("error", out var error) || error.ValueKind != JsonValueKind.Object)
                return null;
            foreach (var field in new[] { "code", "type" })
            {
                if (!error.TryGetProperty(field, out var value))
                    continue;
                var failure = value.ValueKind switch
                {
                    JsonValueKind.String => FromErrorName(value.GetString()),
                    JsonValueKind.Number when value.TryGetInt32(out var status) => FromStatus(status, body),
                    _ => null
                };
                if (failure is not null)
                    return failure;
            }
            return null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static AiProviderFailure? FromErrorName(string? name) => name?.ToLowerInvariant() switch
    {
        "insufficient_quota" or "rate_limit_exceeded" or "rate_limit_error" or "billing_error" or "quota_exceeded" or
            "resource_exhausted" or "billing_hard_limit_reached" => AiProviderFailure.Quota,
        "invalid_api_key" or "authentication_error" or "permission_error" or "permission_denied" or "unauthenticated" or
            "invalid_organization" => AiProviderFailure.Authentication,
        "model_not_found" or "not_found_error" => AiProviderFailure.Model,
        "server_error" or "api_error" or "overloaded_error" or "service_unavailable" or "timeout_error" =>
            AiProviderFailure.Unavailable,
        _ => null
    };

    /// <summary>The last resort, for an exception with no response: the provider's words.</summary>
    private static AiProviderFailure? Words(string text)
    {
        var t = text.ToLowerInvariant().Replace("_", " ", StringComparison.Ordinal);
        if (t.Contains("quota") || t.Contains("rate limit") || t.Contains("resource exhausted"))
            return AiProviderFailure.Quota;
        if (t.Contains("api key") || t.Contains("unauthenticated") || t.Contains("unauthorized") || t.Contains("permission denied") ||
            t.Contains("credential"))
            return AiProviderFailure.Authentication;
        if (t.Contains("model") && (t.Contains("not found") || t.Contains("does not exist") || t.Contains("no such model") ||
                                    t.Contains("unknown model")))
            return AiProviderFailure.Model;
        if (t.Contains("overloaded") || t.Contains("unavailable") || t.Contains("timed out") || t.Contains("connection refused"))
            return AiProviderFailure.Unavailable;
        return null;
    }
}
