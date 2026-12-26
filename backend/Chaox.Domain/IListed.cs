namespace Chaox.Domain;

/// <summary>What a list sorts by when it is newest first.</summary>
public interface IListed
{
    Guid Id { get; }
    DateTime CreatedAtUtc { get; }
}
