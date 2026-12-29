using System.Collections.Concurrent;
using System.Net;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Mcp;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Simulations.Queries;
using FluentAssertions;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Runtime.Accounts;
using MediatR;
using Microsoft.AspNetCore.OutputCaching;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Gallery;

/// <summary>What visitors share of the gallery (<c>GET /api/simulations</c>), and with whom nobody shares.</summary>
public class GalleryCacheTests
{
    private const string Gallery = "/api/simulations";

    [PostgresFact]
    public async Task ApplyingItemAndProfileFeedsInvalidatesWarmVisitorAndSitemapAnswers()
    {
        await using var factory = new ChaoxApiFactory { Answers = new Kept() };
        var id = await GalleryApiTests.PublishedAsync(factory.SignedIn("user|ada"), McpTools.Source);
        var visitor = factory.Anonymous();
        async Task Visible(bool expected)
        {
            (await visitor.GetIdsAsync(Gallery)).Contains(id).Should().Be(expected);
            (await visitor.GetStringAsync("/sitemap.xml")).Contains(id.ToString()).Should().Be(expected);
        }

        async Task Advance(string feed, int position)
        {
            await factory.ExecuteDbContextAsync(async db =>
            {
                var row = await db.FindAsync<FeedCursor>(feed);
                if (row == null) row = db.Add(new FeedCursor { Feed = feed }).Entity;
                row.Position = position;
                await db.SaveChangesAsync();
            });
        }

        await Visible(true);
        var epoch = "support-" + Guid.NewGuid().ToString("N");
        await factory.DecideAsync("simulation", id, hidden: true);
        await Advance(epoch, 1);
        await Visible(false);
        await factory.HideAsync("ada");
        await Advance("profile-changes", 1);
        await factory.DecideAsync("simulation", id, hidden: false);
        await Advance(epoch, 2);
        await Visible(false);
        await factory.HideAsync("ada", hidden: false);
        await Advance("profile-changes", 2);
        await Visible(true);
        await factory.DecideAsync("simulation", id, hidden: true);
        await Advance("report-decisions", 1);
        await Visible(false);
    }

    [PostgresFact]
    public async Task OnlyVisitorsShareAnAnswer_AndOnlyForTheSameQuestion()
    {
        var kept = new Kept();
        await using var factory = new ChaoxApiFactory { Answers = kept };
        var (ada, bob, visitor) = (factory.SignedIn("user|ada"), factory.SignedIn("user|bob"), factory.Anonymous());
        var key = ApiKeyTests.KeyClient(factory, await ApiKeyTests.MakeKeyAsync(ada, "read"));
        var first = await GalleryApiTests.PublishedAsync(ada, McpTools.Source);
        foreach (var reader in new[] { ada, bob, key })
            (await reader.GetIdsAsync(Gallery)).Should().Equal(first);
        kept.Answers.Should().BeEmpty("what others were told isn't kept for visitors");

        var second = await GalleryApiTests.PublishedAsync(ada, McpTools.Source);
        (await visitor.GetIdsAsync(Gallery)).Should().Equal(second, first);
        await factory.BlockAsync("ada", "bob");
        (await bob.GetIdsAsync(Gallery)).Should().BeEmpty("what a visitor was told isn't for someone the maker blocked");
        var third = await GalleryApiTests.PublishedAsync(ada, McpTools.Source);
        foreach (var reader in new[] { ada, key })
            (await reader.GetIdsAsync(Gallery)).Should().Equal(third, second, first);
        var shared = await factory.Anonymous().GetAsync(Gallery);
        (await visitor.GetIdsAsync(Gallery)).Should().Equal([second, first], "visitors share the answer for a while");
        shared.Headers.GetValues("Cache-Control").Should().Equal(["no-store"], "nobody else keeps it");

        // Another question has an answer of its own.
        (await visitor.GetIdsAsync(Gallery + "?limit=24&sort=updated")).Should().Equal(third, second, first);
        kept.Answers.Should().HaveCount(2);
        (await ada.DeleteAsync($"/api/simulations/{third}")).EnsureSuccessStatusCode();
        (await visitor.GetIdsAsync(Gallery + "?limit=24&sort=updated")).Should().Contain(third, "for half a minute");
        (await visitor.GetAsync($"/api/simulations/{third}")).StatusCode.Should().Be(HttpStatusCode.NotFound, "and it opens for nobody");
    }

    /// <summary>An answer is kept under the text of its question, so a stranger mustn't be able to think up many of them.</summary>
    [PostgresFact]
    public async Task AQuestionThatTheAppDoesNotAsk_IsNotKept()
    {
        var kept = new Kept();
        await using var factory = new ChaoxApiFactory { Answers = kept };
        var visitor = factory.Anonymous();
        foreach (var question in new[]
                 {
                     "q=sim", "utm=1", "following=false", "limit=1", "limit=024", "limit=24%20", "limit=24&limit=24", "sort=NEWEST", "hasDataFiles=True",
                     "hasDataFiles=true%20", "sort=", "limit=24&q=sim"
                 })
            await visitor.GetAsync($"{Gallery}?{question}");
        kept.Answers.Should().BeEmpty();

        foreach (var host in new[] { "one.example.org", "two.example.org:81" })
            foreach (var address in new[] { Gallery + "?hasDataFiles=true", "/sitemap.xml", "/sitemap.xml?x=" + host })
            {
                using var request = new HttpRequestMessage(HttpMethod.Get, address);
                request.Headers.Host = host;
                (await visitor.SendAsync(request)).EnsureSuccessStatusCode();
            }
        kept.Answers.Should().HaveCount(2, "one for the gallery and one for the sitemap, whatever else a request says");
    }

    [PostgresFact]
    public async Task WhoAskedFirstCanLeave_WithoutTheOthersGoingWithout()
    {
        var gate = new Gate();
        await using var factory = new ChaoxApiFactory(configureServices: services =>
            services.AddSingleton<IPipelineBehavior<ListSimulationsQuery, ListPage<ListedSimulation>>>(gate)) { Answers = new Kept() };
        var simulation = await GalleryApiTests.PublishedAsync(factory.SignedIn("user|ada"), McpTools.Source);
        using var gone = new CancellationTokenSource();

        var first = factory.Anonymous().GetAsync(Gallery, gone.Token);
        await gate.Reached.Task;
        var others = Enumerable.Range(0, 5).Select(_ => factory.Anonymous().GetIdsAsync(Gallery)).ToArray();
        await gone.CancelAsync();
        gate.Open.SetResult();
        await ((Func<Task>)(() => first)).Should().ThrowAsync<OperationCanceledException>();

        foreach (var answer in await Task.WhenAll(others))
            answer.Should().Equal(simulation);
    }

    /// <summary>Keeps answers for good, so that a test doesn't depend on how fast it goes.</summary>
    private sealed class Kept : IOutputCacheStore
    {
        public ConcurrentDictionary<string, byte[]> Answers { get; } = [];

        public ValueTask EvictByTagAsync(string tag, CancellationToken cancellationToken) => ValueTask.CompletedTask;

        public ValueTask<byte[]?> GetAsync(string key, CancellationToken cancellationToken) =>
            ValueTask.FromResult(Answers.GetValueOrDefault(key));

        public ValueTask SetAsync(string key, byte[] value, string[]? tags, TimeSpan validFor, CancellationToken cancellationToken)
        {
            Answers[key] = value;
            return ValueTask.CompletedTask;
        }
    }

    /// <summary>Holds the gallery's answers back until it opens, or until the request is given up.</summary>
    private sealed class Gate : IPipelineBehavior<ListSimulationsQuery, ListPage<ListedSimulation>>
    {
        public TaskCompletionSource Reached { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Open { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public async Task<ListPage<ListedSimulation>> Handle(ListSimulationsQuery request,
            RequestHandlerDelegate<ListPage<ListedSimulation>> next, CancellationToken cancellationToken)
        {
            Reached.TrySetResult();
            await Open.Task;
            cancellationToken.ThrowIfCancellationRequested();
            return await next(cancellationToken);
        }
    }
}
