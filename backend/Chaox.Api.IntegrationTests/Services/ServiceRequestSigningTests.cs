using System.Net;
using System.Text;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Runs.Services;
using Chaox.Infrastructure.Http;
using Chaox.Infrastructure.Runs;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Services;

/// <summary>
/// The backend signs its requests to the cloudrunner (docs/CONTRACTS.md, "Request authentication"). The vectors are
/// shared with shared/go/requestauth.
/// </summary>
public class ServiceRequestSigningTests
{
    private const string VectorSecret = "chaox-test-secret";
    private const long VectorTimestamp = 1767225600; // 2026-01-01T00:00:00Z
    private const string VectorBody = """{"buildId":"3f2504e0-4f89-11d3-9a0c-0305e82c3301"}""";

    [PostgresFact]
    public void Sign_MatchesTheSharedVectors()
    {
        ServiceRequestSigner.Sign(VectorSecret, "POST", "/build", VectorTimestamp, Encoding.UTF8.GetBytes(VectorBody))
            .Should().Be("71b565b4b68a8e150a08a12f80f1b5a0401a82415c27882103509429f4c4149e");
        ServiceRequestSigner.Sign(VectorSecret, "get", "/run/123e4567-e89b-12d3-a456-426614174000", VectorTimestamp, [])
            .Should().Be("63d52759a8ac2a11452dee852f228e28784d10b6a12cdeb8c104b11f7045c7af");
    }

    [PostgresFact]
    public async Task Handler_SignsMethodTargetTimestampAndBody_AndSendsTheBodyUnchanged()
    {
        var fake = FakeHttpMessageHandler.Json(HttpStatusCode.Accepted, "{}");
        var time = new ManualTime(DateTimeOffset.FromUnixTimeSeconds(VectorTimestamp));
        using var client = new HttpClient(new ServiceRequestSigningHandler(() => VectorSecret, time) { InnerHandler = fake })
        {
            BaseAddress = new Uri("http://builder:8080")
        };

        await client.PostAsync("/build", new StringContent(VectorBody, Encoding.UTF8, "application/json"));
        await client.GetAsync("/run/123e4567-e89b-12d3-a456-426614174000");

        var post = fake.Requests[0];
        post.Headers.GetValues(ServiceRequestSigner.TimestampHeader).Single().Should().Be("1767225600");
        post.Headers.GetValues(ServiceRequestSigner.SignatureHeader).Single()
            .Should().Be("71b565b4b68a8e150a08a12f80f1b5a0401a82415c27882103509429f4c4149e");
        post.Content!.Headers.ContentType!.MediaType.Should().Be("application/json");
        fake.RequestBodies[0].Should().Be(VectorBody);
        fake.Requests[1].Headers.GetValues(ServiceRequestSigner.SignatureHeader).Single()
            .Should().Be("63d52759a8ac2a11452dee852f228e28784d10b6a12cdeb8c104b11f7045c7af");
    }

    [PostgresFact]
    public async Task Handler_ResignsEachAttempt()
    {
        var fake = FakeHttpMessageHandler.Json(HttpStatusCode.OK, "{}");
        var time = new ManualTime(DateTimeOffset.FromUnixTimeSeconds(VectorTimestamp));
        var invoker = new HttpMessageInvoker(new ServiceRequestSigningHandler(() => VectorSecret, time) { InnerHandler = fake });
        using var request = new HttpRequestMessage(HttpMethod.Post, "http://builder:8080/build")
        {
            Content = new StringContent(VectorBody, Encoding.UTF8, "application/json")
        };

        await invoker.SendAsync(request, CancellationToken.None);
        time.Advance(TimeSpan.FromSeconds(30));
        await invoker.SendAsync(request, CancellationToken.None);

        fake.Requests[1].Headers.GetValues(ServiceRequestSigner.TimestampHeader).Single().Should().Be("1767225630");
        fake.Requests[1].Headers.GetValues(ServiceRequestSigner.SignatureHeader).Should().ContainSingle();
        fake.RequestBodies[1].Should().Be(VectorBody);
    }

    [PostgresFact]
    public async Task TheApp_SignsCloudRunnerRequests_WithTheCallbackSecret()
    {
        var fake = FakeHttpMessageHandler.Json(HttpStatusCode.OK, "{}");
        await using var factory = new ChaoxApiFactory(
            new Dictionary<string, string?> { ["CloudRunner:BaseUrl"] = "http://127.0.0.1:1" },
            services => services.AddHttpClient<ICloudRunnerService, HttpCloudRunnerService>().ConfigurePrimaryHttpMessageHandler(() => fake));
        using var scope = factory.Services.CreateScope();
        var cloudRunner = scope.ServiceProvider.GetRequiredService<ICloudRunnerService>();

        await cloudRunner.CheckAsync(new CheckRequest(Guid.NewGuid(), Guid.NewGuid(), "def setup(sim): pass", """{"n":3}""", 7));
        await cloudRunner.GetRunStatusAsync(Guid.NewGuid());
        await cloudRunner.CancelRunAsync(Guid.NewGuid());

        fake.Requests.Should().HaveCount(3);
        for (var i = 0; i < fake.Requests.Count; i++)
        {
            var request = fake.Requests[i];
            var timestamp = long.Parse(request.Headers.GetValues(ServiceRequestSigner.TimestampHeader).Single());
            timestamp.Should().BeCloseTo(DateTimeOffset.UtcNow.ToUnixTimeSeconds(), 60);
            request.Headers.GetValues(ServiceRequestSigner.SignatureHeader).Single().Should().Be(ServiceRequestSigner.Sign(
                ChaoxApiFactory.CallbackSecret, request.Method.Method, request.RequestUri!.PathAndQuery, timestamp,
                Encoding.UTF8.GetBytes(fake.RequestBodies[i])));
        }
    }

    private sealed class ManualTime(DateTimeOffset now) : TimeProvider
    {
        private DateTimeOffset _now = now;

        public override DateTimeOffset GetUtcNow() => _now;

        public void Advance(TimeSpan by) => _now += by;
    }
}
