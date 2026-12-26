namespace Chaox.Domain;

/// <summary>
/// Thrown when a persistence update loses an optimistic concurrency check.
/// </summary>
public sealed class ConcurrencyConflictException : Exception
{
    public ConcurrencyConflictException()
        : base("The record was updated by another request.")
    {
    }

    public ConcurrencyConflictException(string message)
        : base(message)
    {
    }
}
