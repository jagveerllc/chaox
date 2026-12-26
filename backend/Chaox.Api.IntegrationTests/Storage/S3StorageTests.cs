using System.Text;
using Chaox.Application.Storage;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.Storage;

/// <summary>The S3 store against a real MinIO (<c>CHAOX_TEST_S3</c>).</summary>
public class S3StorageTests
{
    /// <summary>
    /// Upload, download, copy and delete a prefix. Needs <c>CHAOX_TEST_S3</c> set to
    /// <c>http://127.0.0.1:9000|accessKey|secretKey</c>.
    /// </summary>
    [S3Fact]
    public async Task RealMinio_UploadDownloadCopyAndDelete()
    {
        var (endpoint, accessKey, secretKey) = S3FactAttribute.Settings!.Value;
        var bucket = $"chaox-test-{Guid.NewGuid():N}"[..24];
        using var services = StorageConfigurationTests.Build(new()
        {
            ["Storage:Provider"] = "s3",
            ["Storage:Bucket"] = bucket,
            ["Storage:S3:Endpoint"] = endpoint,
            ["Storage:S3:AccessKey"] = accessKey,
            ["Storage:S3:SecretKey"] = secretKey
        });
        var storage = services.GetRequiredService<IObjectStorage>();
        var options = services.GetRequiredService<Microsoft.Extensions.Options.IOptions<StorageOptions>>().Value;
        await S3FactAttribute.CreateBucketAsync(options, bucket);

        var uri = options.UriFor("runs/r1/run.json");
        await storage.UploadAsync(uri, new MemoryStream(Encoding.UTF8.GetBytes("run json")), "application/json");
        (await storage.DownloadStringAsync(uri)).Should().Be("run json");
        (await storage.CopyAsync(uri, options.UriFor("runs/r2/run.json"))).Should().BeTrue();
        (await storage.CopyAsync(options.UriFor("runs/missing/x"), options.UriFor("runs/r3/x"))).Should().BeFalse();
        (await storage.DownloadAsync(options.UriFor("runs/missing/x"))).Should().BeNull();

        (await storage.SizeOfPrefixAsync(options.UriFor("runs/"))).Should().Be(2 * "run json".Length);
        (await storage.SizeOfPrefixAsync(options.UriFor("runs/missing/"))).Should().Be(0);
        (await storage.DeletePrefixAsync(options.UriFor("runs/"))).Should().Be(2);
        (await storage.DownloadAsync(uri)).Should().BeNull();
        await S3FactAttribute.DeleteBucketAsync(options, bucket);
    }

    /// <summary>
    /// What run recordings need from a real store: the size of an object (null when missing) and streaming it into a
    /// response, as <c>GET /api/runs/{id}/files/{path}</c> does.
    /// </summary>
    [S3Fact]
    public async Task RealMinio_InfoAndStreamingReads()
    {
        var (endpoint, accessKey, secretKey) = S3FactAttribute.Settings!.Value;
        var bucket = $"chaox-test-{Guid.NewGuid():N}"[..24];
        using var services = StorageConfigurationTests.Build(new()
        {
            ["Storage:Provider"] = "s3",
            ["Storage:Bucket"] = bucket,
            ["Storage:S3:Endpoint"] = endpoint,
            ["Storage:S3:AccessKey"] = accessKey,
            ["Storage:S3:SecretKey"] = secretKey
        });
        var storage = services.GetRequiredService<IObjectStorage>();
        var options = services.GetRequiredService<Microsoft.Extensions.Options.IOptions<StorageOptions>>().Value;
        await S3FactAttribute.CreateBucketAsync(options, bucket);
        var chunk = new byte[3 * 1024 * 1024 + 17];
        Random.Shared.NextBytes(chunk);
        var uri = options.UriFor("runs/r1/frames/000000.cxf.gz");

        await storage.UploadAsync(uri, new MemoryStream(chunk), "application/gzip");

        (await storage.GetInfoAsync(uri))!.Length.Should().Be(chunk.Length);
        (await storage.GetInfoAsync(options.UriFor("runs/r1/missing.json"))).Should().BeNull();
        using var destination = new MemoryStream();
        (await storage.DownloadToAsync(uri, destination)).Should().BeTrue();
        destination.ToArray().Should().Equal(chunk);
        (await storage.DownloadToAsync(options.UriFor("runs/r1/missing.json"), new MemoryStream())).Should().BeFalse();

        (await storage.DeletePrefixAsync(options.UriFor("runs/r1/"))).Should().Be(1);
        await S3FactAttribute.DeleteBucketAsync(options, bucket);
    }
}

/// <summary>A test that needs a real S3-compatible server; see <see cref="S3StorageTests"/>.</summary>
public sealed class S3FactAttribute : FactAttribute
{
    public const string EnvironmentVariable = "CHAOX_TEST_S3";

    public S3FactAttribute()
    {
        if (Settings is null)
            Skip = $"Set {EnvironmentVariable} to endpoint|accessKey|secretKey (for example a local MinIO) to run this test.";
    }

    public static (string Endpoint, string AccessKey, string SecretKey)? Settings =>
        Environment.GetEnvironmentVariable(EnvironmentVariable)?.Split('|') is [var endpoint, var accessKey, var secretKey]
            ? (endpoint, accessKey, secretKey)
            : null;

    public static async Task CreateBucketAsync(StorageOptions options, string bucket)
    {
        using var client = Chaox.Infrastructure.Storage.S3ObjectStorage.CreateClient(options.S3, options.S3.Endpoint);
        await client.PutBucketAsync(bucket);
    }

    public static async Task DeleteBucketAsync(StorageOptions options, string bucket)
    {
        using var client = Chaox.Infrastructure.Storage.S3ObjectStorage.CreateClient(options.S3, options.S3.Endpoint);
        await client.DeleteBucketAsync(bucket);
    }
}
