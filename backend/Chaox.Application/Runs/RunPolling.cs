using Chaox.Domain.Runs;

namespace Chaox.Application.Runs;

/// <summary>
/// How the run status poller paces itself and when it gives up on a server run. Shared with the usage settings, which
/// must keep a run's usage reservation alive for as long as the poller may let the run live.
/// </summary>
public static class RunPolling
{
    /// <summary>How often the poller runs.</summary>
    public static readonly TimeSpan PollInterval = TimeSpan.FromSeconds(30);

    /// <summary>Runs younger than this are left to their callbacks (and to a quick run's own wait).</summary>
    public static readonly TimeSpan MinAge = TimeSpan.FromSeconds(30);

    /// <summary>
    /// A run created this long ago that the cloudrunner never accepted lost its submitter (a crash or restart
    /// between saving the run and submitting it): it ends with an error.
    /// </summary>
    public static readonly TimeSpan SubmissionTimeout = TimeSpan.FromMinutes(2);

    /// <summary>A submitted run the cloudrunner still hasn't started after this long ends with an error.</summary>
    public static readonly TimeSpan QueueTimeout = TimeSpan.FromMinutes(30);

    /// <summary>Grace after a run's time limit before the poller ends it with an error.</summary>
    public static readonly TimeSpan TimeoutGracePeriod = TimeSpan.FromMinutes(2);

    /// <summary>
    /// A submitted run the cloudrunner answers 404 for (it lost it, for example on a restart of the process
    /// executor) ends with an error once it was submitted this long ago.
    /// </summary>
    public static readonly TimeSpan NotFoundGrace = TimeSpan.FromMinutes(5);

    /// <summary>
    /// The longest a server run can stay active before the poller ends it: submission, waiting for capacity and
    /// running for the longest time limit, plus grace and a poll. Its usage reservation is extended for all of it.
    /// </summary>
    public static TimeSpan LongestRunLifetime =>
        SubmissionTimeout + QueueTimeout + TimeSpan.FromSeconds(Run.MaxTimeLimitSeconds) + TimeoutGracePeriod + PollInterval;
}
