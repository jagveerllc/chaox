using Chaox.Application.Common;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Application.ComputeReviews;

/// <summary>
/// 403 <c>review-not-allowed</c>: only the person the assistant acts for, signed in to Chaox in a browser, may see or
/// decide a review, and only while the connection that proposed it still allows runs in that workspace.
/// </summary>
public sealed class ReviewNotAllowedException() : ProblemException(
    "review-not-allowed", 403, "Review not allowed",
    "Open this link while signed in to Chaox in your browser, as the person the assistant acts for. If you revoked " +
    "the connection or its run permission, ask your assistant to reconnect.");

/// <summary>409 <c>review-changed</c>: the simulation, its files or the per-run limits changed since the proposal.</summary>
public sealed class ReviewChangedException() : ProblemException(
    "review-changed", 409, "Request changed",
    "The simulation, its files or the limits changed since this request. Ask your assistant for a new one.");

/// <summary>409 <c>review-decided</c>: the review was already approved, rejected or failed (perhaps in another tab).</summary>
public sealed class ReviewDecidedException() : ProblemException(
    "review-decided", 409, "Request already decided",
    "This request was already decided. Reload the page to see its status.");

/// <summary>409 <c>review-expired</c>: the review waited longer than 15 minutes.</summary>
public sealed class ReviewExpiredException() : ProblemException(
    "review-expired", 409, "Request expired",
    "This request expired. Ask your assistant for a new one.");
