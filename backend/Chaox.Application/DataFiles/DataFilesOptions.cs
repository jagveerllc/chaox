using Microsoft.Extensions.Options;

namespace Chaox.Application.DataFiles;

/// <summary>
/// The <c>Data</c> section: limits on a simulation version's data files (C16). Data files need object storage
/// (<c>Storage:Bucket</c>); without it they are off (<c>/api/config</c> <c>data.enabled</c> false). The cloudrunner has
/// its own caps on what one run gets (<c>MAX_DATA_FILES</c>, <c>MAX_DATA_BYTES</c>); the chart sets both from one value.
/// </summary>
public sealed class DataFilesOptions
{
    public const string SectionName = "Data";

    /// <summary>The largest one file may be: 25 MiB, and never more than <see cref="MaxTotalBytes"/>.</summary>
    public long MaxFileBytes { get => Math.Min(field, MaxTotalBytes); set; } = 25L * 1024 * 1024;

    /// <summary>The most files one version may have.</summary>
    public int MaxFiles { get; set; } = 20;

    /// <summary>The most bytes one version's files may have together: 100 MiB.</summary>
    public long MaxTotalBytes { get; set; } = 100L * 1024 * 1024;
}

public sealed class DataFilesOptionsValidator : IValidateOptions<DataFilesOptions>
{
    /// <summary>10 GiB: more than a run pod's disk should hold.</summary>
    public const long MaxConfigurableTotalBytes = 10L * 1024 * 1024 * 1024;

    public ValidateOptionsResult Validate(string? name, DataFilesOptions options)
    {
        var failures = new List<string>();
        if (options.MaxFiles is < 1 or > 1000)
            failures.Add("Data:MaxFiles must be 1 to 1000.");
        if (options.MaxTotalBytes < 1 || options.MaxTotalBytes > MaxConfigurableTotalBytes)
            failures.Add($"Data:MaxTotalBytes must be 1 to {MaxConfigurableTotalBytes}.");
        if (options.MaxFileBytes < 1)
            failures.Add("Data:MaxFileBytes must be at least 1.");
        return failures.Count == 0 ? ValidateOptionsResult.Success : ValidateOptionsResult.Fail(failures);
    }
}
