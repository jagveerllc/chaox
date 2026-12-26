using Chaox.Application.Storage;
using Chaox.Infrastructure.Storage;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Xunit;

namespace Chaox.Api.IntegrationTests.Storage;

public class StorageConfigurationTests
{
    [Theory]
    [InlineData(null, typeof(GcsObjectStorage))]
    [InlineData("gcs", typeof(GcsObjectStorage))]
    [InlineData("s3", typeof(S3ObjectStorage))]
    public void Provider_SelectsTheImplementation(string? provider, Type expected)
    {
        using var services = Build(new()
        {
            ["Storage:Provider"] = provider,
            ["Storage:Bucket"] = "chaox",
            ["Storage:S3:Endpoint"] = "http://minio:9000"
        });

        var storage = services.GetRequiredService<IObjectStorage>();
        storage.Should().BeOfType(expected);
        services.GetRequiredService<IOptions<StorageOptions>>().Value.Scheme.Should().Be(provider == "s3" ? "s3" : "gs");
    }

    [Fact]
    public void NothingConfigured_StartsWithStorageReportedAsUnconfigured()
    {
        using var services = Build(new());

        var options = services.GetRequiredService<IOptions<StorageOptions>>().Value;
        options.Provider.Should().Be(StorageProvider.Gcs);
        options.IsConfigured.Should().BeFalse();
    }

    [Theory]
    [InlineData("s3", null, null, null, "Storage:Bucket")]
    [InlineData("gcs", null, null, null, "Storage:Bucket")]
    [InlineData("s3", "minio:9000", null, null, "Storage:S3:Endpoint")]
    [InlineData("s3", null, "access-only", null, "Storage:S3:AccessKey and Storage:S3:SecretKey")]
    [InlineData("s3", null, null, "secret-only", "Storage:S3:AccessKey and Storage:S3:SecretKey")]
    public void ChosenProviderWithoutItsSettings_FailsValidation(
        string provider, string? endpoint, string? accessKey, string? secretKey, string expectedKey)
    {
        using var services = Build(new()
        {
            ["Storage:Provider"] = provider,
            ["Storage:Bucket"] = expectedKey == "Storage:Bucket" ? "" : "chaox",
            ["Storage:S3:Endpoint"] = endpoint,
            ["Storage:S3:AccessKey"] = accessKey,
            ["Storage:S3:SecretKey"] = secretKey
        });

        var act = () => services.GetRequiredService<IOptions<StorageOptions>>().Value;

        act.Should().Throw<OptionsValidationException>().Which.Message.Should().Contain(expectedKey);
    }

    [Fact]
    public void UriFor_UsesTheProvidersSchemeAndBucket()
    {
        new StorageOptions { Provider = StorageProvider.S3, Bucket = "chaox" }.UriFor("runs/1/run.json")
            .Should().Be("s3://chaox/runs/1/run.json");
        new StorageOptions { Provider = StorageProvider.Gcs, Bucket = "artifacts" }.UriFor("/runs/2")
            .Should().Be("gs://artifacts/runs/2");
    }

    [Theory]
    [InlineData("s3://chaox/runs/1/run.json", "s3", "chaox", "runs/1/run.json")]
    [InlineData("gs://bucket/runs/x/", "gs", "bucket", "runs/x/")]
    [InlineData("GS://bucket", "gs", "bucket", "")]
    public void ObjectUri_Parses(string uri, string scheme, string bucket, string key)
    {
        ObjectUri.TryParse(uri, out var parsed).Should().BeTrue();
        parsed.Should().Be(new ObjectUri(scheme, bucket, key));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("https://bucket/key")]
    [InlineData("s3:///key")]
    [InlineData("/runs/1")]
    public void ObjectUri_RejectsNonStorageUris(string? uri)
    {
        ObjectUri.TryParse(uri, out _).Should().BeFalse();
    }

    [Fact]
    public async Task S3Storage_RefusesGcsUris()
    {
        using var services = Build(new() { ["Storage:Provider"] = "s3", ["Storage:Bucket"] = "chaox", ["Storage:S3:Endpoint"] = "http://127.0.0.1:1" });
        var storage = services.GetRequiredService<IObjectStorage>();

        var act = () => storage.DownloadAsync("gs://chaox/runs/1/run.json");

        (await act.Should().ThrowAsync<ArgumentException>()).Which.Message.Should().Contain("Storage:Provider is 's3'");
    }

    [Fact]
    public async Task GcsStorage_RefusesS3Uris_WithoutLoadingCredentials()
    {
        using var services = Build(new() { ["Storage:Provider"] = "gcs", ["Storage:Bucket"] = "chaox" });
        var storage = services.GetRequiredService<IObjectStorage>();

        var act = () => storage.DownloadAsync("s3://chaox/runs/1/run.json");

        (await act.Should().ThrowAsync<ArgumentException>()).Which.Message.Should().Contain("Storage:Provider is 'gcs'");
    }

    [Fact]
    public async Task DeletePrefix_RefusesAWholeBucket()
    {
        using var services = Build(new() { ["Storage:Provider"] = "s3", ["Storage:Bucket"] = "chaox", ["Storage:S3:Endpoint"] = "http://127.0.0.1:1" });

        var act = () => services.GetRequiredService<IObjectStorage>().DeletePrefixAsync("s3://chaox/");

        await act.Should().ThrowAsync<ArgumentException>();
    }

    internal static ServiceProvider Build(Dictionary<string, string?> settings)
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(settings).Build();
        return new ServiceCollection()
            .AddLogging()
            .AddChaoxStorage(configuration)
            .BuildServiceProvider();
    }
}
