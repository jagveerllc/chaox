using Chaox.Application.Authorization;
using Chaox.Domain.Simulations;
using Jagveer.Platform.Contracts.Problems;
using MediatR;

namespace Chaox.Application.DataFiles;

/// <summary>
/// A version's data files (C16), for whoever may read the simulation: anyone for a public one (browsers running it need
/// them), its workspace's members otherwise (404 for anyone else). <paramref name="Version"/> is a version number; null
/// is the current draft for members, or the latest published version for public readers.
/// </summary>
public sealed record GetDataFilesQuery(Guid? UserId, Guid SimulationId, int? Version = null) : IRequest<DataFilesView>;

/// <summary>
/// One data file of a version, read as <see cref="GetDataFilesQuery"/> reads them, or for anyone holding a signed link
/// (<paramref name="Signed"/>: the endpoint checked it, and it names the version).
/// </summary>
public sealed record GetDataFileQuery(Guid? UserId, Guid SimulationId, string Name, int? Version = null, bool Signed = false)
    : IRequest<DataFileView>;

public sealed record DataFilesView(Simulation Simulation, SimulationVersion Version)
{
    public IReadOnlyList<SimulationDataFile> Files => DataFileObjects.Sorted(Version);
}

public sealed record DataFileView(Simulation Simulation, SimulationVersion Version, SimulationDataFile File);

public sealed class GetDataFilesQueryHandler(ISimulationRepository simulations, IAccessControlService access)
    : IRequestHandler<GetDataFilesQuery, DataFilesView>, IRequestHandler<GetDataFileQuery, DataFileView>
{
    public async Task<DataFilesView> Handle(GetDataFilesQuery request, CancellationToken cancellationToken)
    {
        return await ReadableAsync(request.UserId, request.SimulationId, request.Version, signed: false, cancellationToken);
    }

    public async Task<DataFileView> Handle(GetDataFileQuery request, CancellationToken cancellationToken)
    {
        if (!SimulationDataFile.IsValidName(request.Name))
            throw new RuleException(404, "No such data file.");
        var (simulation, version) = await ReadableAsync(request.UserId, request.SimulationId, request.Version, request.Signed, cancellationToken);
        var file = version.DataFile(request.Name)
                   ?? throw new RuleException(404, $"Version {version.VersionNumber} has no data file '{request.Name}'.");
        return new DataFileView(simulation, version, file);
    }

    private async Task<DataFilesView> ReadableAsync(Guid? userId, Guid simulationId, int? number, bool signed, CancellationToken cancellationToken)
    {
        var simulation = await simulations.GetByIdAsync(simulationId, cancellationToken)
                         ?? throw new RuleException(404, "Simulation not found.");
        if (signed && number is not null || await ContentAccess.IsMemberAsync(access, userId, simulation, cancellationToken))
            return new DataFilesView(simulation, VersionOf(simulation, number));
        var draft = simulation.GetCurrentVersion();
        if ((number ?? draft.VersionNumber) == draft.VersionNumber && await ContentAccess.OpensDraftAsync(access, userId, simulation, cancellationToken))
            return new DataFilesView(simulation, draft);

        var released = simulation.Versions.Where(v => v.IsPublished);
        var version = number is { } n ? released.SingleOrDefault(v => v.VersionNumber == n) : released.MaxBy(v => v.VersionNumber);
        if (version is null || !await ContentAccess.IsOpenToAsync(access, userId, simulation, cancellationToken))
            throw new RuleException(404, "Simulation not found.");
        return new DataFilesView(simulation, version);
    }

    /// <summary>The version numbered <paramref name="number"/>, or the current one.</summary>
    public static SimulationVersion VersionOf(Simulation simulation, int? number) =>
        number is { } n
            ? simulation.Versions.FirstOrDefault(v => v.VersionNumber == n)
              ?? throw new RuleException(404, $"The simulation has no version {n}.")
            : simulation.GetCurrentVersion();
}
