using System.Net;
using System.Text;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>
/// Records requests (with their bodies read eagerly) and answers each with a fixed response.
/// </summary>
public sealed class FakeHttpMessageHandler : HttpMessageHandler
{
    private readonly Func<HttpRequestMessage, HttpResponseMessage> _respond;

    public FakeHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> respond) => _respond = respond;

    public List<HttpRequestMessage> Requests { get; } = [];

    public List<string> RequestBodies { get; } = [];

    /// <summary>How long each answer takes (it honours the request's cancellation).</summary>
    public TimeSpan Delay { get; init; }

    public static FakeHttpMessageHandler Json(HttpStatusCode status, string json) =>
        new(_ => new HttpResponseMessage(status)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json")
        });

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        Requests.Add(request);
        RequestBodies.Add(request.Content is null ? string.Empty : await request.Content.ReadAsStringAsync(cancellationToken));
        if (Delay > TimeSpan.Zero)
            await Task.Delay(Delay, cancellationToken);
        return _respond(request);
    }
}
