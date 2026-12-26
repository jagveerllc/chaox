using Jagveer.Platform.Contracts;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Api.Endpoints;

/// <summary>A signed link to a file that has expired, or that was changed.</summary>
public sealed class InvalidLinkException()
    : ProblemException("invalid-file-link", StatusCodes.Status403Forbidden, "Invalid file link",
        "This link has expired, or it isn't a link to this file. Ask for a new one.");

/// <summary>A stored file that can't be read right now.</summary>
public sealed class FileUnavailableException(Exception? inner = null)
    : ProblemException("file-unavailable", StatusCodes.Status503ServiceUnavailable, "File unavailable",
        "The file can't be read right now. Try again later.", inner);
