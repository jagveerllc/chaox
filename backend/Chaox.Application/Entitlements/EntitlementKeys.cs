namespace Chaox.Application.Entitlements;

/// <summary>
/// Chaox's entitlement keys: the contract Accounts' catalog fills for <c>products.chaox</c>.
/// docs/workspaces.md documents each one. A limit of null is unlimited, and one the catalog doesn't name is 0,
/// but for <see cref="Limits.MonthlyDeliveryMb"/>.
/// </summary>
public static class EntitlementKeys
{
    public static class Features
    {
        /// <summary>The AI simulation builder (streamed AI conversations).</summary>
        public const string Ai = "ai";

        /// <summary>
        /// Server runs (quick and batch runs on the cloudrunner; the UI says "server runs"). Checks and browser runs
        /// don't need it.
        /// </summary>
        public const string Cloud = "cloud";
    }

    public static class Limits
    {
        /// <summary>Members per team. Accounts enforces it.</summary>
        public const string Members = "members";

        /// <summary>Simulations per workspace. Creating or forking past it is refused.</summary>
        public const string Simulations = "simulations";

        /// <summary>Server runs of the workspace that haven't ended. Starting one more is refused.</summary>
        public const string ConcurrentCloudRuns = "concurrent_cloud_runs";

        /// <summary>
        /// The longest time limit a server run may have, in minutes. The server's own cap of 60 minutes applies on top.
        /// </summary>
        public const string MaxRunMinutes = "max_run_minutes";

        /// <summary>
        /// How many days a run (server or uploaded browser run) is kept: its expiry is fixed when it is created, and the
        /// retention sweeper then deletes its record and recording. Null keeps runs.
        /// </summary>
        public const string RunRetentionDays = "run_retention_days";

        /// <summary>
        /// The most runs (points × seeds) one sweep may have (C15). Creating a larger sweep is refused.
        /// </summary>
        public const string MaxSweepRuns = "max_sweep_runs";

        /// <summary>What the workspace's data files and recordings may take together, in MiB. What doesn't fit is refused.</summary>
        public const string StorageMb = "storage_mb";

        /// <summary>
        /// How much of them may be downloaded in a calendar month (UTC), in MiB. Visitors stop at it, members at twice as much. The shared
        /// packages' <c>DownloadMeter</c> reads it, and a plan that doesn't name it has none.
        /// </summary>
        public const string MonthlyDeliveryMb = "monthly_delivery_mb";

        public static readonly IReadOnlyList<string> All =
            [Members, Simulations, ConcurrentCloudRuns, MaxRunMinutes, RunRetentionDays, MaxSweepRuns, StorageMb, MonthlyDeliveryMb];
    }
}
