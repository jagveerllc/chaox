using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.Common;

/// <summary>404 <c>feature-disabled</c>: a server run or check was asked for, and <c>CloudRunner:BaseUrl</c> is empty.</summary>
public sealed class ServerRunsDisabledException() : ProblemException("feature-disabled", 404,
    "Server runs are disabled",
    "Server runs and checks are disabled on this server. An administrator can enable them by setting CloudRunner:BaseUrl.");
