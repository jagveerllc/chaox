using Chaox.Application.Agents;
using MediatR;

namespace Chaox.Application.Simulations.Queries;

/// <summary>The examples a new simulation can start from: those whose code runs on its own, by title.</summary>
public sealed record ListExamplesQuery : IRequest<IReadOnlyList<Example>>;

public sealed class ListExamplesQueryHandler(AgentContent content) : IRequestHandler<ListExamplesQuery, IReadOnlyList<Example>>
{
    public Task<IReadOnlyList<Example>> Handle(ListExamplesQuery request, CancellationToken cancellationToken) =>
        Task.FromResult<IReadOnlyList<Example>>([.. content.Examples.Where(e => e.RunsAlone).OrderBy(e => e.Title, StringComparer.Ordinal)]);
}
