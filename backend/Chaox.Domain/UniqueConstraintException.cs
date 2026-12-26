namespace Chaox.Domain;

/// <summary>
/// Thrown when a unique index rejects an insert or update.
/// </summary>
public sealed class UniqueConstraintException : Exception
{
    public UniqueConstraintException()
        : base("A conflicting record already exists.")
    {
    }

    public UniqueConstraintException(string message)
        : base(message)
    {
    }
}
