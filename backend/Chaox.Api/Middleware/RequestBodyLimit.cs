using Microsoft.AspNetCore.Http.Features;

namespace Chaox.Api.Middleware;

/// <summary>An endpoint's request body cap, in bytes (<see cref="RequestBodyLimitExtensions.WithRequestBodyLimit"/>).</summary>
public sealed class RequestBodyLimitMetadata(long maxBytes)
{
    public long MaxBytes { get; } = maxBytes;
}

public static class RequestBodyLimitExtensions
{
    /// <summary>1 MiB: a JSON body carrying at most 256 KiB of source (even fully escaped) and its parameters.</summary>
    public const long JsonBodyBytes = 1024 * 1024;

    /// <summary>Caps the endpoint's request body (see <see cref="RequestBodyLimit"/>).</summary>
    public static TBuilder WithRequestBodyLimit<TBuilder>(this TBuilder builder, long maxBytes = JsonBodyBytes)
        where TBuilder : IEndpointConventionBuilder =>
        builder.WithMetadata(new RequestBodyLimitMetadata(maxBytes));

    /// <summary>
    /// Reads the request body whole, for an endpoint that checks it before parsing it (a signature). Only for endpoints
    /// with a cap (<see cref="WithRequestBodyLimit{TBuilder}"/>): a larger body is 413 before or while it is read, so this
    /// never holds more than the cap.
    /// </summary>
    public static async Task<byte[]> ReadCappedBodyAsync(this HttpContext context, CancellationToken cancellationToken)
    {
        var cap = context.GetEndpoint()?.Metadata.GetMetadata<RequestBodyLimitMetadata>()?.MaxBytes
                  ?? throw new InvalidOperationException("ReadCappedBodyAsync needs an endpoint with a request body limit.");
        // Content-Length is at most the cap here (RequestBodyLimit answered 413 otherwise), so it can size the buffer.
        using var buffer = new MemoryStream((int)Math.Clamp(context.Request.ContentLength ?? 0, 0, cap));
        await context.Request.Body.CopyToAsync(buffer, cancellationToken);
        return buffer.ToArray();
    }
}

/// <summary>
/// Caps the request body of endpoints that declare a limit (<see cref="RequestBodyLimitMetadata"/>: <c>/mcp</c>; the
/// check, run and simulation save routes, which carry source code, at 1 MiB; the cloudrunner's signed callbacks), so a
/// caller can't make the server hold a large body for a request that needs a small one. A larger <c>Content-Length</c> is 413 before anything reads the body; a body without
/// one (chunked) is cut off with 413 once it passes the cap. Kestrel's own limit (about 30 MB) still applies everywhere
/// else; uploads set theirs.
/// </summary>
public sealed class RequestBodyLimit(RequestDelegate next)
{
    public async Task InvokeAsync(HttpContext context)
    {
        if (context.GetEndpoint()?.Metadata.GetMetadata<RequestBodyLimitMetadata>() is not { } limit)
        {
            await next(context);
            return;
        }

        if (context.Request.ContentLength > limit.MaxBytes)
        {
            context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
            return;
        }
        if (context.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } feature)
            feature.MaxRequestBodySize = limit.MaxBytes;
        context.Request.Body = new LimitedStream(context.Request.Body, limit.MaxBytes);
        await next(context);
    }

    /// <summary>Reads through to the inner stream and throws 413 once more than the cap was read.</summary>
    private sealed class LimitedStream(Stream inner, long max) : Stream
    {
        private long _read;

        public override int Read(byte[] buffer, int offset, int count) => Count(inner.Read(buffer, offset, count));

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            Count(await inner.ReadAsync(buffer, cancellationToken));

        public override async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            Count(await inner.ReadAsync(buffer.AsMemory(offset, count), cancellationToken));

        private int Count(int read)
        {
            _read += read;
            if (_read > max)
                throw new BadHttpRequestException($"The request body may be at most {max} bytes.", StatusCodes.Status413PayloadTooLarge);
            return read;
        }

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => _read; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
