using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Common;

/// <summary>
/// 503 with <c>Retry-After</c>: another service couldn't do its part right now (the cloudrunner couldn't stop a job, say).
/// Nothing was left half done, so the same request can simply be sent again.
/// </summary>
public abstract class TemporarilyUnavailableException : ProblemException
{
    protected TemporarilyUnavailableException(
        string code, string title, string detail, Exception? innerException = null, TimeSpan? retryAfter = null)
        : base(code, 503, title, detail, innerException) =>
        RetryAfter = retryAfter ?? TimeSpan.FromSeconds(10);
}
