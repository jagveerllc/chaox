using Jagveer.Platform.Runtime.Ai;

namespace Chaox.Application.Usage;

/// <summary>
/// Chaox's meters. Names are product-local; Accounts prices them as <c>chaox.&lt;meter&gt;</c>.
/// docs/workspaces.md documents each one.
/// </summary>
public static class UsageMeters
{
    /// <summary>
    /// AI tokens (prompt plus output, as the provider reports them) per model call of the AI agent. Reserved with an
    /// estimate before the model is called, committed with the actual count afterwards.
    /// </summary>
    public const string AiTokens = "ai_tokens";

    /// <summary>
    /// CPU-core seconds of a server run (quick or batch): its CPU (in cores) × the seconds it ran, rounded up. Memory
    /// isn't metered separately (it is bounded by what a run may ask for). Accounts prices it under this name.
    /// </summary>
    public const string CloudCpuSeconds = "cloud_cpu_seconds";

    public static readonly IReadOnlyList<string> All = [AiTokens, CloudCpuSeconds];
}

/// <summary>How many tokens a model call's request is held for before it is made.</summary>
public static class AiTokenEstimate
{
    /// <summary>
    /// Roughly four characters per token for the call's whole request (system prompt, conversation, tools and their
    /// results). With the largest output (<c>Ai:Agent:MaxOutputTokens</c>), weighed by the model
    /// (<see cref="AiModel.Reserve"/>), it is what one call is charged at most; the commit carries what it used.
    /// </summary>
    public static long ForRequest(long requestCharacters) => (Math.Max(0, requestCharacters) + 3) / 4;

    /// <summary>
    /// What a provider reported, with the estimates where it reported nothing. A bare total counts as output, so that nothing
    /// is charged below its cost.
    /// </summary>
    public static AiUsage Fill(long? input, long? cachedInput, long? output, long? total, long inputEstimate, long outputEstimate)
    {
        if (input is null && output is null && total is { } only)
            return new AiUsage(0, 0, Math.Max(0, only));
        var all = Math.Max(0, input ?? inputEstimate);
        return new AiUsage(all, Math.Clamp(cachedInput ?? 0, 0, all), Math.Max(0, output ?? outputEstimate));
    }
}

/// <summary>A server run's meter and quantities (<see cref="UsageMeters.CloudCpuSeconds"/>).</summary>
public static class RunUsage
{
    /// <summary>The meter every server run is charged on.</summary>
    public const string Meter = UsageMeters.CloudCpuSeconds;

    /// <summary>The reservation made when a run is created: its CPU for its whole time limit.</summary>
    public static long Estimate(int cpuMillicores, int timeLimitSeconds) =>
        CpuSeconds(cpuMillicores, Math.Max(0, timeLimitSeconds));

    /// <summary>
    /// What a charged run used: its CPU for the seconds it ran (rounded up), at least one second and at most its time
    /// limit.
    /// </summary>
    public static long Actual(int cpuMillicores, double durationSeconds, int timeLimitSeconds) =>
        CpuSeconds(cpuMillicores, BilledSeconds(durationSeconds, timeLimitSeconds));

    /// <summary>The whole seconds a run is billed for: its duration rounded up, from 1 to its time limit.</summary>
    public static int BilledSeconds(double durationSeconds, int timeLimitSeconds)
    {
        var seconds = double.IsFinite(durationSeconds) ? Math.Ceiling(Math.Max(0, durationSeconds)) : 0;
        return (int)Math.Clamp(seconds, 1, Math.Max(1, timeLimitSeconds));
    }

    /// <summary>CPU-core seconds, rounded up: <paramref name="cpuMillicores"/> / 1000 × <paramref name="seconds"/>.</summary>
    public static long CpuSeconds(int cpuMillicores, long seconds) =>
        ((long)Math.Max(0, cpuMillicores) * Math.Max(0, seconds) + 999) / 1000;
}
