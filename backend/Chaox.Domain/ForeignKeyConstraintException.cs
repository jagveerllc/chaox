namespace Chaox.Domain;

/// <summary>
/// Thrown when a foreign key rejects a change: a row is added that refers to one that is gone (a run of a deleted
/// simulation), or a row is deleted while others still refer to it (a simulation that still has a run).
/// </summary>
public sealed class ForeignKeyConstraintException : Exception
{
    public ForeignKeyConstraintException()
        : base("The record refers to one that no longer exists, or is still referred to.")
    {
    }
}
