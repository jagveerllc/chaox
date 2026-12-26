using Chaox.Domain.Simulations;
using Jagveer.Platform.Contracts.Formats;
using Jagveer.Platform.Runtime.Accounts;
using MediatR;

namespace Chaox.Application.Simulations.Queries;

/// <summary><c>GET /sitemap.xml</c>: the page of every public simulation, the newest first.</summary>
public sealed record GetSitemapQuery : IRequest<string>;

public sealed class GetSitemapQueryHandler(ISimulationRepository simulations, AppInstance site) : IRequestHandler<GetSitemapQuery, string>
{
    public async Task<string> Handle(GetSitemapQuery request, CancellationToken cancellationToken)
    {
        var pages = await simulations.ListPublicPagesAsync(SearchFiles.MaxPages, cancellationToken);
        return SearchFiles.Sitemap(pages.Select(page =>
            ($"{site.PublicUrl}/simulations/{page.Id:D}", new DateTimeOffset(page.UpdatedAtUtc, TimeSpan.Zero))));
    }
}
