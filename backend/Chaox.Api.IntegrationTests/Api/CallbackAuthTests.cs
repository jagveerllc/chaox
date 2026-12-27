using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Chaox.Api.Endpoints;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Api.Security;
using Chaox.Infrastructure.Http;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Xunit;

namespace Chaox.Api.IntegrationTests.Api;

/// <summary>
/// Cloudrunner callbacks: HMAC-SHA256 over the body with <c>CallbackAuth:SharedSecret</c>, and the body must name the
/// run in the URL so a signed callback can't be replayed against another one. What a valid callback does is in
/// <c>RunCallbackApiTests</c>.
/// </summary>
public class CallbackAuthTests
{
    private static readonly Dictionary<string, string?> S3Storage = new()
    {
        ["Storage:Provider"] = "s3",
        ["Storage:Bucket"] = "chaox",
        ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
    };

    [PostgresTheory]
    [InlineData("callBack")]
    [InlineData("callback/")]
    [InlineData("LLM")]
    [InlineData("llm/")]
    public async Task NoncanonicalCallbacksAreRejectedEvenWhenSigned(string suffix)
    {
        await using var factory = new ChaoxApiFactory(S3Storage);
        var path = $"/api/runs/{Guid.NewGuid():D}/{suffix}";
        var response = await Callbacks.PostJsonAsync(factory.CreateClient(), path, "{}");
        response.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    [PostgresFact]
    public void Startup_FailsWithoutACallbackSecret()
    {
        using var factory = new ChaoxApiFactory(new Dictionary<string, string?> { ["CallbackAuth:SharedSecret"] = "" });

        var act = () => factory.CreateClient();

        act.Should().Throw<Exception>().Which.ToString().Should().Contain("CallbackAuth:SharedSecret");
    }

    [PostgresTheory]
    [InlineData(null)]
    [InlineData("deadbeef")]
    [InlineData("wrong-secret")]
    public async Task RunCallback_WithoutAValidSignature_Is401(string? secretOrSignature)
    {
        await using var factory = new ChaoxApiFactory(S3Storage);
        var runId = Guid.NewGuid();
        var body = $$"""{"runId":"{{runId}}","status":"failed"}""";
        var path = $"/api/runs/{runId}/callback";

        var response = secretOrSignature switch
        {
            null => await Callbacks.PostJsonAsync(factory.CreateClient(), path, body, secret: null),
            "deadbeef" => await Callbacks.PostRawAsync(factory.CreateClient(), path, body, "deadbeef"),
            _ => await Callbacks.PostJsonAsync(factory.CreateClient(), path, body, secretOrSignature)
        };

        response.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    [PostgresFact]
    public async Task RunCallback_RefusesAReplay_AStaleTimestamp_AndAnotherPath()
    {
        await using var factory = new ChaoxApiFactory(S3Storage);
        var client = factory.CreateClient();
        var runId = Guid.NewGuid();
        var body = $$"""{"runId":"{{runId}}","status":"failed"}""";
        var path = $"/api/runs/{runId}/callback";

        // Signed six minutes ago: a captured callback replayed later.
        using (var stale = Request(path, body))
        {
            Callbacks.AddSignature(stale, ChaoxApiFactory.CallbackSecret, path, body, DateTimeOffset.UtcNow.AddMinutes(-6));
            (await client.SendAsync(stale)).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        }

        // Signed for another run's path.
        using (var moved = Request(path, body))
        {
            Callbacks.AddSignature(moved, ChaoxApiFactory.CallbackSecret, $"/api/runs/{Guid.NewGuid()}/callback", body);
            (await client.SendAsync(moved)).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        }

        // The same callback signed now goes through (the run doesn't exist: 404, past the signature).
        (await Callbacks.PostJsonAsync(client, path, body)).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [PostgresTheory]
    [InlineData("callback")]
    [InlineData("llm")]
    public async Task WhatAProxyPassedOn_IsNotFound_EvenWhenSigned(string route)
    {
        await using var factory = new ChaoxApiFactory(S3Storage);
        // {} is a 400, once its signature is right.
        (await StatusAsync(factory, route, "203.0.113.7", forwardedFor: null)).Should().Be(400);
        // A proxy that the API trusts, and one that it doesn't.
        (await StatusAsync(factory, route, "127.0.0.1", "198.51.100.4")).Should().Be(404);
        (await StatusAsync(factory, route, "203.0.113.7", "198.51.100.4")).Should().Be(404);
    }

    private static async Task<int> StatusAsync(ChaoxApiFactory factory, string route, string sender, string? forwardedFor)
    {
        var path = $"/api/runs/{Guid.NewGuid()}/{route}";
        using var signed = Request(path, "{}");
        Callbacks.AddSignature(signed, ChaoxApiFactory.CallbackSecret, path, "{}");
        var answer = await factory.Server.SendAsync(http =>
        {
            http.Connection.RemoteIpAddress = IPAddress.Parse(sender);
            http.Request.Method = "POST";
            http.Request.Path = path;
            http.Request.ContentType = "application/json";
            http.Request.Body = new MemoryStream("{}"u8.ToArray());
            foreach (var header in signed.Headers)
                http.Request.Headers[header.Key] = header.Value.ToArray();
            if (forwardedFor is not null)
                http.Request.Headers["X-Forwarded-For"] = forwardedFor;
        });
        return answer.Response.StatusCode;
    }

    private static HttpRequestMessage Request(string path, string body) =>
        new(HttpMethod.Post, path) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    [PostgresTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RunCallback_MustNameTheRunInItsBody(bool otherRunId)
    {
        await using var factory = new ChaoxApiFactory(S3Storage);
        var runId = Guid.NewGuid();
        var body = otherRunId
            ? $$"""{"runId":"{{Guid.NewGuid()}}","status":"failed"}"""
            : """{"status":"failed"}""";

        var response = await Callbacks.PostJsonAsync(factory.CreateClient(), $"/api/runs/{runId}/callback", body);

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }
}

/// <summary>
/// SEC F2: the callback route is anonymous, so nothing may be parsed before the signature is checked. An unsigned
/// callback is refused before its body is read, a forged one reads at most <see cref="RunsEndpoints.CallbackBodyBytes"/>,
/// and neither is ever parsed (as JSON elements a 29 MB body used to cost about 700 MB). Not run in parallel with other
/// tests, so the process's allocations are this test's.
/// </summary>
[Collection(CallbackMemoryCollection.Name)]
public class CallbackBodyTests
{
    private const int Huge = 29_000_000; // under Kestrel's default cap of 30,000,000 bytes, as SEC sent it

    private static readonly Dictionary<string, string?> S3Storage = new()
    {
        ["Storage:Provider"] = "s3",
        ["Storage:Bucket"] = "chaox",
        ["Storage:S3:Endpoint"] = "http://127.0.0.1:1"
    };

    [PostgresFact]
    public async Task AnUnsignedCallback_IsRefusedBeforeItsBodyIsRead()
    {
        var reads = new BodyReads();
        await using var factory = Factory(reads);
        var client = factory.CreateClient();
        var runId = Guid.NewGuid();
        foreach (var signature in new string?[] { null, "", "deadbeef", new('z', 64) })
        {
            reads.Reset();
            var response = await PostAsync(client, runId, new CallbackShapedStream(runId, Huge), signature, contentLength: null);

            response.StatusCode.Should().Be(HttpStatusCode.Unauthorized, $"signature {signature ?? "(none)"} isn't 64 hex digits");
            reads.Bytes.Should().Be(0, "the body is refused before the API reads any of it");
        }
    }

    [PostgresFact]
    public async Task AForgedCallback_ReadsAtMostTheCap_AndParsesNothing()
    {
        var reads = new BodyReads();
        await using var factory = Factory(reads);
        var client = factory.CreateClient();
        var runId = Guid.NewGuid();
        var forged = new string('a', 64);

        // A declared length over the cap is refused before anything is read.
        (await PostAsync(client, runId, new CallbackShapedStream(runId, Huge), forged, contentLength: Huge)).StatusCode
            .Should().Be(HttpStatusCode.RequestEntityTooLarge);
        reads.Bytes.Should().Be(0);

        // Without one (chunked) it is read up to the cap, then refused; it is never parsed.
        reads.Reset();
        GC.Collect();
        var allocated = GC.GetTotalAllocatedBytes(precise: true);
        (await PostAsync(client, runId, new CallbackShapedStream(runId, Huge), forged, contentLength: null)).StatusCode
            .Should().Be(HttpStatusCode.RequestEntityTooLarge);
        var used = GC.GetTotalAllocatedBytes(precise: true) - allocated;
        reads.Bytes.Should().BeInRange(RunsEndpoints.CallbackBodyBytes, RunsEndpoints.CallbackBodyBytes + (1 << 20), "the read stops at the cap");
        // Measured: 889 MB before the fix (the body parsed as JSON elements), 112 MB after, most of it the test server
        // copying the whole 29 MB request on the client's side whatever the API reads.
        used.Should().BeLessThan(256L << 20, "the capped body is held as bytes and never parsed");

        // Within the cap, a forged body is read whole and its signature found wrong: 401, still unparsed.
        reads.Reset();
        (await PostAsync(client, runId, new CallbackShapedStream(runId, 3 << 20), forged, contentLength: null)).StatusCode
            .Should().Be(HttpStatusCode.Unauthorized);
        reads.Bytes.Should().Be(3 << 20);
    }

    [PostgresFact]
    public async Task ASignedCallbackAsLargeAsTheCloudrunnerSends_IsParsed()
    {
        await using var factory = new ChaoxApiFactory(S3Storage);
        var client = factory.CreateClient();
        var runId = Guid.NewGuid();
        // A summary as large as a 4 MiB run.json allows, with the callback's other fields.
        var summary = JsonSerializer.Serialize(new { x = new string('<', (4 << 20) - 300) }, Unescaped);
        var json = $$"""{"runId":"{{runId}}","status":"completed","stepsCompleted":1,"durationSeconds":1,"cpuMillicores":1000,"outputUri":"s3://chaox/runs/{{runId}}","summary":{{summary}}}""";
        Encoding.UTF8.GetByteCount(json).Should().BeLessThan((int)RunsEndpoints.CallbackBodyBytes);

        (await Callbacks.PostJsonAsync(client, $"/api/runs/{runId}/callback", json)).StatusCode
            .Should().Be(HttpStatusCode.NotFound, "the signature was checked and the body parsed: the run doesn't exist");
        (await Callbacks.PostJsonAsync(client, $"/api/runs/{runId}/callback", "[1,2"))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest, "a signed body that isn't a JSON object");
    }

    private static ChaoxApiFactory Factory(BodyReads reads) => new(S3Storage, reads.Install);

    private static readonly JsonSerializerOptions Unescaped = new() { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    private static Task<HttpResponseMessage> PostAsync(HttpClient client, Guid runId, Stream body, string? signature, long? contentLength)
    {
        var content = new StreamContent(body);
        content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
        content.Headers.ContentLength = contentLength;
        var request = new HttpRequestMessage(HttpMethod.Post, $"/api/runs/{runId}/callback") { Content = content };
        request.Headers.TransferEncodingChunked = contentLength is null;
        if (signature is not null)
        {
            request.Headers.TryAddWithoutValidation(ServiceRequestSigner.TimestampHeader,
                DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString(System.Globalization.CultureInfo.InvariantCulture));
            request.Headers.TryAddWithoutValidation(ServiceRequestSigner.SignatureHeader, signature);
        }
        return client.SendAsync(request);
    }

    /// <summary>
    /// <c>{"runId":..,"status":"completed","summary":[1,1,1,...]}</c> of <c>length</c> bytes, made as it is read (nothing
    /// held), counting what was read.
    /// </summary>
    private sealed class CallbackShapedStream(Guid runId, long length) : Stream
    {
        private readonly byte[] _head = Encoding.UTF8.GetBytes($$"""{"runId":"{{runId}}","status":"completed","summary":[""");
        private static readonly byte[] Tail = "1]}"u8.ToArray();

        public long Produced { get; private set; }

        public override int Read(byte[] buffer, int offset, int count)
        {
            var n = 0;
            while (n < count && Produced < length)
            {
                var left = length - Produced;
                buffer[offset + n] = Produced < _head.Length ? _head[Produced]
                    : left <= Tail.Length ? Tail[Tail.Length - left]
                    : (Produced - _head.Length) % 2 == 0 ? (byte)'1' : (byte)',';
                n++;
                Produced++;
            }
            return n;
        }

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => Produced; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}

[CollectionDefinition(Name, DisableParallelization = true)]
public sealed class CallbackMemoryCollection
{
    public const string Name = "Callback memory (not parallel)";
}
