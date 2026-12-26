using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>The bytes the API read of request bodies (counted before anything else wraps them).</summary>
public sealed class BodyReads
{
    private long _bytes;

    /// <summary>Counts what the API reads of every request body from now on (<c>configureServices</c> of a factory).</summary>
    public void Install(IServiceCollection services)
    {
        services.AddSingleton(this);
        services.AddTransient<IStartupFilter, CountBodyReads>();
    }

    public long Bytes => Interlocked.Read(ref _bytes);

    public void Add(int n) => Interlocked.Add(ref _bytes, n);

    public void Reset() => Interlocked.Exchange(ref _bytes, 0);
}

internal sealed class CountBodyReads(BodyReads reads) : IStartupFilter
{
    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        app.Use(async (context, nextMiddleware) =>
        {
            context.Request.Body = new CountingStream(context.Request.Body, reads);
            await nextMiddleware();
        });
        next(app);
    };

    private sealed class CountingStream(Stream inner, BodyReads reads) : Stream
    {
        public override int Read(byte[] buffer, int offset, int count) => Count(inner.Read(buffer, offset, count));

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            Count(await inner.ReadAsync(buffer, cancellationToken));

        public override async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            Count(await inner.ReadAsync(buffer.AsMemory(offset, count), cancellationToken));

        private int Count(int n)
        {
            reads.Add(n);
            return n;
        }

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
