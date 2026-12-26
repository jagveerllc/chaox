using Chaox.Application.Storage;
using Chaox.Infrastructure.Storage;
using FluentAssertions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Xunit;

namespace Chaox.Api.IntegrationTests.Storage;

/// <summary>
/// A batch delete that S3 answers with 200 but per-key errors (a key it couldn't delete) is a failure of the prefix
/// delete, after the other batches were tried: the caller keeps the run that refers to the objects and tries again.
/// Against a minimal fake S3 endpoint on a free local port.
/// </summary>
public class S3PartialDeleteTests
{
    private const string Listing = """
        <?xml version="1.0" encoding="UTF-8"?>
        <ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
          <Name>chaox</Name><Prefix>runs/x/</Prefix><KeyCount>2</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>
          <Contents><Key>runs/x/run.json</Key><Size>2</Size></Contents>
          <Contents><Key>runs/x/sim.py</Key><Size>2</Size></Contents>
        </ListBucketResult>
        """;

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task KeysS3CouldntDelete_FailTheDelete(bool oneFails)
    {
        var deleteResult = oneFails
            ? """
              <?xml version="1.0" encoding="UTF-8"?>
              <DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
                <Error><Key>runs/x/sim.py</Key><Code>AccessDenied</Code><Message>Access Denied</Message></Error>
              </DeleteResult>
              """
            : """
              <?xml version="1.0" encoding="UTF-8"?>
              <DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></DeleteResult>
              """;
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var app = builder.Build();
        app.MapGet("/{bucket}", () => Results.Content(Listing, "application/xml"));
        app.MapPost("/{bucket}", () => Results.Content(deleteResult, "application/xml"));
        await app.StartAsync();
        var endpoint = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();

        using var storage = new S3ObjectStorage(Options.Create(new StorageOptions
        {
            Provider = StorageProvider.S3,
            Bucket = "chaox",
            S3 = new S3StorageOptions { Endpoint = endpoint, AccessKey = "key", SecretKey = "secret", ForcePathStyle = true }
        }), NullLogger<S3ObjectStorage>.Instance);

        var delete = () => storage.DeletePrefixAsync("s3://chaox/runs/x/");

        if (oneFails)
            (await delete.Should().ThrowAsync<IOException>()).Which.Message.Should().Contain("1 objects").And.Contain("(1 were)");
        else
            (await delete()).Should().Be(2);
    }
}
