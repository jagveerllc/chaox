using Microsoft.Extensions.Logging;
using Polly;

namespace Chaox.Infrastructure.Resilience;

/// <summary>When a request to the cloudrunner is sent again.</summary>
public static class ResiliencePolicies
{
    /// <summary>
    /// True when a completed response is a transient failure of an idempotent GET or HEAD. POSTs (a run, a check) and
    /// DELETEs are never retried here: their callers decide.
    /// </summary>
    public static bool ShouldRetry(HttpResponseMessage? response)
    {
        if (response?.RequestMessage is null)
        {
            return false;
        }

        var method = response.RequestMessage.Method;
        if (method != HttpMethod.Get && method != HttpMethod.Head)
        {
            return false;
        }

        var status = (int)response.StatusCode;
        return status is 408 or 429 or >= 500;
    }

    /// <summary>
    /// Retry policy with exponential backoff for transient failures of GETs: 3 retries, 1 s, 2 s and 4 s apart.
    /// </summary>
    public static IAsyncPolicy<HttpResponseMessage> GetRetryPolicy(ILogger? logger = null)
    {
        return Policy<HttpResponseMessage>
            .HandleResult(static (HttpResponseMessage response) => ShouldRetry(response))
            .WaitAndRetryAsync(
                retryCount: 3,
                sleepDurationProvider: retryAttempt => TimeSpan.FromSeconds(Math.Pow(2, retryAttempt - 1)),
                onRetry: (outcome, timespan, retryAttempt, context) =>
                {
                    logger?.LogWarning(
                        "Request failed with {StatusCode}. Retry {RetryAttempt} after {Delay}ms",
                        outcome.Result?.StatusCode,
                        retryAttempt,
                        timespan.TotalMilliseconds);
                });
    }
}
