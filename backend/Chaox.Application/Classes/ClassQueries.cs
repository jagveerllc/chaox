using Chaox.Domain;
using Jagveer.Platform.Contracts;
using MediatR;

namespace Chaox.Application.Classes;

/// <summary>The simulation's classes, newest first, for those who can edit it.</summary>
public sealed record ListClassesQuery(Guid UserId, Guid SimulationId) : IRequest<IReadOnlyList<ClassItem>>;

/// <summary>The copies in a class, the last one taken first.</summary>
public sealed record ListClassCopiesQuery(Guid UserId, Guid SimulationId, Guid ClassId, string? Cursor = null, int? Limit = null)
    : IRequest<ListPage<ClassCopy>>;

public sealed class ListClassesQueryHandler(IClassRepository classes, ClassAccess access)
    : IRequestHandler<ListClassesQuery, IReadOnlyList<ClassItem>>, IRequestHandler<ListClassCopiesQuery, ListPage<ClassCopy>>
{
    public async Task<IReadOnlyList<ClassItem>> Handle(ListClassesQuery request, CancellationToken cancellationToken)
    {
        await access.RequireEditorAsync(request.UserId, request.SimulationId, cancellationToken);
        return await classes.ListAsync(request.SimulationId, cancellationToken);
    }

    public async Task<ListPage<ClassCopy>> Handle(ListClassCopiesQuery request, CancellationToken cancellationToken)
    {
        var found = await access.RequireOwnAsync(request.UserId, request.SimulationId, request.ClassId, cancellationToken);
        return await classes.ListCopiesAsync(found.Id, request.UserId, request.Cursor, request.Limit, cancellationToken);
    }
}
