using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Chaox.Infrastructure.Http;

/// <summary>
/// Request authentication for the backend's calls to the cloudrunner (docs/CONTRACTS.md, "Request authentication"). Every request carries
/// <c>X-Chaox-Timestamp</c> (Unix seconds) and <c>X-Chaox-Signature</c>, the lowercase hex
/// HMAC-SHA256 under <c>CallbackAuth:SharedSecret</c> of
/// <c>METHOD "\n" TARGET "\n" TIMESTAMP "\n" BODY</c>, where TARGET is the path and query as sent. The
/// cloudrunner rejects unsigned requests, other signatures and timestamps more than five minutes off.
/// </summary>
public static class ServiceRequestSigner
{
    public const string SignatureHeader = "X-Chaox-Signature";
    public const string TimestampHeader = "X-Chaox-Timestamp";

    public static string Sign(string secret, string method, string target, long timestamp, ReadOnlySpan<byte> body)
    {
        using var hmac = IncrementalHash.CreateHMAC(HashAlgorithmName.SHA256, Encoding.UTF8.GetBytes(secret));
        hmac.AppendData(Encoding.UTF8.GetBytes(
            $"{method.ToUpperInvariant()}\n{target}\n{timestamp.ToString(CultureInfo.InvariantCulture)}\n"));
        hmac.AppendData(body);
        return Convert.ToHexStringLower(hmac.GetHashAndReset());
    }
}

/// <summary>
/// Signs every outgoing request with <see cref="ServiceRequestSigner"/>. Add it inside any retry policy so each
/// attempt gets a fresh timestamp. The body is buffered to be signed and sent unchanged.
/// </summary>
public sealed class ServiceRequestSigningHandler(Func<string> secret, TimeProvider time) : DelegatingHandler
{
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        byte[] body = [];
        if (request.Content is not null)
        {
            body = await request.Content.ReadAsByteArrayAsync(cancellationToken);
            var buffered = new ByteArrayContent(body);
            foreach (var header in request.Content.Headers)
            {
                if (!header.Key.Equals("Content-Length", StringComparison.OrdinalIgnoreCase))
                    buffered.Headers.TryAddWithoutValidation(header.Key, header.Value);
            }
            request.Content = buffered;
        }

        var uri = request.RequestUri ?? throw new InvalidOperationException("The request has no URI.");
        var timestamp = time.GetUtcNow().ToUnixTimeSeconds();
        request.Headers.Remove(ServiceRequestSigner.TimestampHeader);
        request.Headers.Remove(ServiceRequestSigner.SignatureHeader);
        request.Headers.TryAddWithoutValidation(ServiceRequestSigner.TimestampHeader, timestamp.ToString(CultureInfo.InvariantCulture));
        request.Headers.TryAddWithoutValidation(ServiceRequestSigner.SignatureHeader,
            ServiceRequestSigner.Sign(secret(), request.Method.Method, uri.PathAndQuery, timestamp, body));

        return await base.SendAsync(request, cancellationToken);
    }
}
