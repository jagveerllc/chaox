using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Chaox.Api.Middleware;
using Chaox.Infrastructure.Http;
using Jagveer.Platform.Contracts.Problems;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.Extensions.Options;

namespace Chaox.Api.Security;

/// <summary>
/// Checks that the cloudrunner signed a request (docs/CONTRACTS.md, "Request authentication", in the other direction):
/// <c>X-Chaox-Timestamp</c> within one minute of this server's clock and <c>X-Chaox-Signature</c>, the HMAC-SHA256 under
/// <c>CallbackAuth:SharedSecret</c> of the method, the request target as sent, the timestamp and the body. The signature
/// binds the request to its run's path and to its time, so a captured one can't be replayed for another run or later.
/// Compared in constant time. Run pods never hold the secret. The cloudrunner asks the API itself, so a request that a
/// proxy passed on (<c>X-Forwarded-For</c>) came from outside, where these addresses don't exist.
/// </summary>
public static class ServiceRequestAuth
{
    public static readonly TimeSpan MaxSkew = TimeSpan.FromMinutes(1);

    /// <summary>
    /// Reads a signed JSON body. The signature headers are checked first, so an unsigned or stale request is refused
    /// without reading a byte of it. The endpoint has a body cap (<see cref="RequestBodyLimit"/>).
    /// </summary>
    public static async Task<T> ReadAsync<T>(HttpContext http, string path, CancellationToken cancellationToken) where T : class
    {
        var services = http.RequestServices;
        var log = services.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(ServiceRequestAuth));
        // The second is what the first is called once the address in it was taken from a proxy that the API trusts.
        if (http.Request.Headers.ContainsKey(ForwardedHeadersDefaults.XForwardedForHeaderName) ||
            http.Request.Headers.ContainsKey(ForwardedHeadersDefaults.XOriginalForHeaderName))
        {
            log.LogWarning("Refused a request to {Path} that came through a proxy: the cloudrunner must reach the API itself", http.Request.Path);
            throw new RuleException(404);
        }
        var now = services.GetRequiredService<TimeProvider>().GetUtcNow();
        var refusal = Headers(http, now, out var timestamp, out var signature);
        // ASP.NET accepts case and trailing-slash variants that the mesh's literal callback paths do not.
        var target = http.Features.Get<IHttpRequestFeature>()?.RawTarget is { Length: > 0 } raw
            ? raw
            : http.Request.PathBase + http.Request.Path + http.Request.QueryString;
        if (!string.Equals(target, path, StringComparison.Ordinal))
            refusal = "unexpected callback path";
        var body = refusal is null ? await http.ReadCappedBodyAsync(cancellationToken) : [];
        if (refusal is null && !IsSigned(http.Request.Method, path, body, services.GetRequiredService<IOptions<CallbackAuthOptions>>().Value.SharedSecret, timestamp, signature))
            refusal = "signature mismatch";
        if (refusal is not null)
        {
            log.LogWarning("Refused a cloudrunner request to {Path}: {Why}", http.Request.Path, refusal);
            throw new RuleException(401, "The request isn't signed by this installation's cloudrunner.");
        }
        try
        {
            return JsonSerializer.Deserialize<T>(body, JsonSerializerOptions.Web) ?? throw new JsonException();
        }
        catch (JsonException)
        {
            throw new RuleException(400, "The body must be a JSON object.");
        }
    }

    private static bool IsSigned(string method, string target, ReadOnlySpan<byte> body, string secret, long timestamp, string signature)
    {
        var expected = ServiceRequestSigner.Sign(secret, method, target, timestamp, body);
        return CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(expected), Encoding.ASCII.GetBytes(signature));
    }

    /// <summary>Null when the signature headers are there, well formed and recent. Otherwise why not, for the log.</summary>
    private static string? Headers(HttpContext http, DateTimeOffset now, out long timestamp, out string signature)
    {
        var request = http.Request;
        var timestampText = request.Headers[ServiceRequestSigner.TimestampHeader].ToString();
        signature = request.Headers[ServiceRequestSigner.SignatureHeader].ToString().Trim().ToLowerInvariant();
        if (!long.TryParse(timestampText, NumberStyles.None, CultureInfo.InvariantCulture, out timestamp) || signature.Length != 64 ||
            !signature.All(char.IsAsciiHexDigit))
            return "missing or malformed signature headers";
        var skew = now.ToUnixTimeSeconds() - timestamp;
        return Math.Abs(skew) > MaxSkew.TotalSeconds ? $"timestamp {skew} seconds off" : null;
    }
}
