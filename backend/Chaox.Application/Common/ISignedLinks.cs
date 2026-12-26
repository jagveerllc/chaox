namespace Chaox.Application.Common;

/// <summary>
/// Links to one file or table that work without signing in, for 15 minutes (docs/CONTRACTS.md, "Signed file links"). The MCP
/// tools hand them out, because a client's inline player has no credentials.
/// </summary>
public interface ISignedLinks
{
    /// <param name="address">A route of this API with its query, already escaped. The signature covers all of it.</param>
    string Create(string address);
}
