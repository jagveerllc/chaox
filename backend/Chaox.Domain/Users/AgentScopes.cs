namespace Chaox.Domain.Users;

/// <summary>
/// What an API key may do. Each MCP tool needs one (docs/CONTRACTS.md, C13), and on <c>/api</c> reads need
/// <see cref="Read"/> and starting checks and runs <see cref="Run"/>. The member's role caps them: a Viewer can't run
/// even with <see cref="Run"/>.
/// </summary>
public static class AgentScopes
{
    /// <summary><c>get_*</c>, <c>list_*</c>, <c>search_examples</c>, <c>get_guide</c>; <c>GET</c> on <c>/api</c>. Every key has it.</summary>
    public const string Read = "read";

    /// <summary><c>check_simulation</c>, <c>run_simulation</c>; checks, run creation and cancels on <c>/api</c>.</summary>
    public const string Run = "run";

    /// <summary><c>save_simulation</c>.</summary>
    public const string Write = "write";

    public static readonly string[] All = [Read, Run, Write];
}
