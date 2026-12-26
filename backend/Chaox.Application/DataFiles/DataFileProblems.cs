using Chaox.Application.Common;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.DataFiles;

/// <summary>413 <c>too-large</c>: one file is over <c>Data:MaxFileBytes</c>.</summary>
public sealed class DataFileTooLargeException(long maxFileBytes) : ProblemException(
    "too-large", 413, "File too large",
    $"A data file may be at most {maxFileBytes:N0} bytes.")
{
    public long MaxFileBytes { get; } = maxFileBytes;
}

/// <summary>409 <c>data-files-limit</c>: the version would have more than <c>Data:MaxFiles</c> files or <c>Data:MaxTotalBytes</c> bytes.</summary>
public sealed class DataFilesLimitException : ProblemException
{
    public DataFilesLimitException(string limit, long max, string detail)
        : base("data-files-limit", 409, "Data file limit reached", detail)
    {
        Limit = limit;
        Max = max;
        Extensions = new Dictionary<string, object?> { ["limit"] = limit, ["max"] = max };
    }

    /// <summary><c>max_data_files</c> (the count) or <c>max_data_bytes</c> (the total).</summary>
    public string Limit { get; }

    public long Max { get; }
}

/// <summary>400 <c>invalid-request</c>: the upload's body isn't the file it announced (fewer bytes than its <c>Content-Length</c>).</summary>
public sealed class InvalidDataUploadException(string message) : ProblemException("invalid-request", 400, "Invalid upload", message);

/// <summary>411 <c>length-required</c>: an upload must say its size.</summary>
public sealed class DataUploadLengthRequiredException() : ProblemException(
    "length-required", 411, "Length required",
    "Send the file as the raw body, with Content-Length.");

/// <summary>503: data files need object storage (<c>Storage:Bucket</c>), which this server doesn't have.</summary>
public sealed class DataFilesDisabledException() : ProblemException("feature-disabled", 404,
    "Data files are disabled", "This server has no object storage for data files (Storage:Bucket).");

/// <summary>503 <c>data-files-unavailable</c>: storage failed while reading, writing or copying data files; retry.</summary>
public sealed class DataFilesUnavailableException(string message, Exception? inner = null)
    : TemporarilyUnavailableException(ProblemCode, "Data files unavailable", message, inner)
{
    public const string ProblemCode = "data-files-unavailable";
}
