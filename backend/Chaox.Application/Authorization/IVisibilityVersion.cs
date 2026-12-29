namespace Chaox.Application.Authorization;

/// <summary>Changes whenever a replica applies a visibility decision or a profile update.</summary>
public interface IVisibilityVersion
{
    Task<string> ReadAsync(CancellationToken cancellationToken);
}
