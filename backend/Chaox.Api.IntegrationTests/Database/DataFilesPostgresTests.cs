using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Amazon.S3.Model;
using Chaox.Api.IntegrationTests.DataFiles;
using Chaox.Api.IntegrationTests.Mcp;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.Storage;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.Storage;
using Chaox.Infrastructure.Storage;
using FluentAssertions;
using Xunit;

namespace Chaox.Api.IntegrationTests.Database;

/// <summary>
/// Data files (C16) on a real, migrated PostgreSQL: the data lock serialises uploads, deletes and publishing, so no
/// change is lost, a locked version never changes, and an object is deleted only once nothing lists it. With
/// <c>CHAOX_TEST_S3</c> too, the whole flow runs against a real S3 store (MinIO): streamed uploads and downloads,
/// ranged reads for previews, server-side copies for forks and prefix deletes.
/// </summary>
public class DataFilesPostgresTests
{
    [PostgresFact]
    public async Task ConcurrentUploadsDeletesAndPublishing_AreSerialised()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        (await factory.Database.ScalarAsync("SELECT count(*) FROM \"SimulationDataFiles\"")).Should().Be(0, "the table is migrated");

        // Ten uploads at once, half of them the same bytes: every one lands, one object per content. They share a token,
        // as a page's requests do: each new client's token has a newer revision of the workspace, and so many changes to one
        // workspace at once are refused.
        var puts = await Task.WhenAll(Enumerable.Range(0, 10).Select(i =>
            PutAsync(client, simulation, $"f{i}.csv", Encoding.UTF8.GetBytes(i % 2 == 0 ? "same\n" : $"own {i}\n"))));
        puts.Should().OnlyContain(p => p.StatusCode == HttpStatusCode.OK);
        (await NamesAsync(client, simulation)).Should().HaveCount(10);
        storage.Objects.Should().HaveCount(6);

        // Uploads racing a publish: each lands in exactly one version, and the locked version is a prefix of the next.
        var racing = Enumerable.Range(0, 8)
            .Select(i => PutAsync(client, simulation, $"r{i}.csv", Encoding.UTF8.GetBytes($"race {i}\n")))
            .Append(client.PostAsync($"/api/simulations/{simulation}/versions", null))
            .ToList();
        (await Task.WhenAll(racing)).Should().OnlyContain(r => r.IsSuccessStatusCode);
        var v1 = await NamesAsync(client, simulation, 1);
        var v2 = await NamesAsync(client, simulation, 2);
        v2.Should().Contain(v1, "the next version starts with every file the locked one has");
        v2.Where(n => n.StartsWith('r')).Should().HaveCount(8, "every upload landed in the editable version");
        (await factory.Database.ScalarAsync(
            $"SELECT count(*) FROM \"SimulationDataFiles\" f JOIN \"SimulationVersions\" v ON v.\"Id\" = f.\"SimulationVersionId\" " +
            $"WHERE v.\"SimulationId\" = '{simulation}' AND v.\"VersionNumber\" = 1")).Should().Be(v1.Count);

        // A delete racing an upload of the same bytes under another name: the object stays, since the new name lists it.
        var content = Encoding.UTF8.GetBytes("shared\n");
        for (var round = 0; round < 5; round++)
        {
            (await DataFilesApiTests.PutAsync(client, simulation, "a.csv", content)).EnsureSuccessStatusCode();
            await Task.WhenAll(
                factory.CreateClient().DeleteAsync($"/api/simulations/{simulation}/data/a.csv"),
                DataFilesApiTests.PutAsync(factory.CreateClient(), simulation, "b.csv", content));
            (await client.GetByteArrayAsync($"/api/simulations/{simulation}/data/b.csv")).Should().Equal(content);
            (await client.DeleteAsync($"/api/simulations/{simulation}/data/b.csv")).EnsureSuccessStatusCode();
            storage.Objects.Keys.Should().NotContain(k => k.EndsWith(DataFilesApiTests.Sha(content)), "nothing lists it now");
        }

        // A fork and a delete, on the database: the fork's manifest and objects outlive the original.
        var fork = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/fork", new { })).Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("id").GetGuid();
        await client.DeleteForGoodAsync(simulation);
        (await factory.EraseSimulationsAsync()).Should().Be(1);
        storage.Objects.Keys.Should().OnlyContain(k => k.Contains($"/simulations/{fork}/data/"));
        (await NamesAsync(client, fork)).Should().BeEquivalentTo(v1, "a fork copies the latest published version");
        (await factory.Database.ScalarAsync(
            $"SELECT count(*) FROM \"SimulationDataFiles\" f JOIN \"SimulationVersions\" v ON v.\"Id\" = f.\"SimulationVersionId\" " +
            $"WHERE v.\"SimulationId\" = '{simulation}'")).Should().Be(0, "the original's manifests went with it");
    }

    /// <summary>A person has four uploads at a time. The others try again, as the answer says, but sooner.</summary>
    private static async Task<HttpResponseMessage> PutAsync(HttpClient client, Guid simulation, string name, byte[] content)
    {
        while (true)
        {
            var answer = await DataFilesApiTests.PutAsync(client, simulation, name, content);
            if (answer.StatusCode != HttpStatusCode.TooManyRequests) return answer;
            await Task.Delay(20);
        }
    }

    [PostgresAndS3Fact]
    public async Task TheWholeFlow_OnPostgresAndARealS3Store()
    {
        var (endpoint, accessKey, secretKey) = S3FactAttribute.Settings!.Value;
        var bucket = $"chaox-data-{Guid.NewGuid():N}"[..24];
        var s3 = new S3StorageOptions { Endpoint = endpoint, AccessKey = accessKey, SecretKey = secretKey };
        var options = new StorageOptions { Provider = StorageProvider.S3, Bucket = bucket, S3 = s3 };
        await S3FactAttribute.CreateBucketAsync(options, bucket);
        await using var factory = new ChaoxApiFactory(new Dictionary<string, string?>
        {
            ["Storage:Provider"] = "s3",
            ["Storage:Bucket"] = bucket,
            ["Storage:S3:Endpoint"] = endpoint,
            ["Storage:S3:AccessKey"] = accessKey,
            ["Storage:S3:SecretKey"] = secretKey
        });
        var client = factory.CreateClient();
        using var raw = S3ObjectStorage.CreateClient(s3, endpoint);
        async Task<List<string>> KeysAsync() =>
            ((await raw.ListObjectsV2Async(new ListObjectsV2Request { BucketName = bucket })).S3Objects ?? []).Select(o => o.Key).ToList();

        try
        {
            var simulation = await client.CreateSimulationIdAsync();
            var lines = string.Concat(Enumerable.Range(1, 3000).Select(i => $"{i},{i * 2}\n"));
            var big = Encoding.UTF8.GetBytes("x,y\n" + lines);
            (await DataFilesApiTests.PutAsync(client, simulation, "table.csv", big)).EnsureSuccessStatusCode();
            (await DataFilesApiTests.PutAsync(client, simulation, "blob.bin", [0, 1, 2, 255])).EnsureSuccessStatusCode();
            (await KeysAsync()).Should().BeEquivalentTo(
                [$"simulations/{simulation}/data/{DataFilesApiTests.Sha(big)}", $"simulations/{simulation}/data/{DataFilesApiTests.Sha([0, 1, 2, 255])}"]);
            (await client.GetByteArrayAsync($"/api/simulations/{simulation}/data/table.csv")).Should().Equal(big);

            // Previews read only the start of each file (a ranged read).
            var mcp = await McpRpc.WithKeyAsync(client);
            var got = await mcp.StructuredAsync("get_simulation", new { simulation_id = simulation.ToString() });
            var files = got["data_files"]!.AsArray().ToDictionary(f => f!["name"]!.GetValue<string>(), f => f!.AsObject());
            files["table.csv"]["preview"]!.GetValue<string>().Should().Be("x,y\n" + string.Concat(Enumerable.Range(1, 19).Select(i => $"{i},{i * 2}\n")));
            files["blob.bin"].ContainsKey("preview").Should().BeFalse();
            var head = await mcp.StructuredAsync("get_data_file", new { simulation_id = simulation.ToString(), name = "table.csv", max_bytes = 10 });
            head["text"]!.GetValue<string>().Should().Be("x,y\n1,2\n2,");
            head["truncated"]!.GetValue<bool>().Should().BeTrue();

            // Publish, fork (a server-side copy), replace (the old object goes once nothing lists it), delete.
            (await client.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
            var fork = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/fork", new { })).Content.ReadFromJsonAsync<JsonElement>())
                .GetProperty("id").GetGuid();
            (await KeysAsync()).Should().Contain($"simulations/{fork}/data/{DataFilesApiTests.Sha(big)}");
            (await DataFilesApiTests.PutAsync(client, fork, "table.csv", "x,y\n0,0\n"u8.ToArray())).EnsureSuccessStatusCode();
            (await KeysAsync()).Should().NotContain($"simulations/{fork}/data/{DataFilesApiTests.Sha(big)}");
            await client.DeleteForGoodAsync(simulation);
            (await factory.EraseSimulationsAsync()).Should().Be(1);
            (await KeysAsync()).Should().OnlyContain(k => k.StartsWith($"simulations/{fork}/data/"));
            (await client.GetByteArrayAsync($"/api/simulations/{fork}/data/blob.bin")).Should().Equal([0, 1, 2, 255]);
            (await client.GetByteArrayAsync($"/api/simulations/{fork}/data/table.csv")).Should().Equal("x,y\n0,0\n"u8.ToArray());
        }
        finally
        {
            foreach (var key in await KeysAsync())
                await raw.DeleteObjectAsync(bucket, key);
            await S3FactAttribute.DeleteBucketAsync(options, bucket);
        }
    }

    private static async Task<List<string>> NamesAsync(HttpClient client, Guid simulation, int? version = null) =>
        (await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}/data{(version is { } v ? $"?version={v}" : string.Empty)}"))
        .GetProperty("files").EnumerateArray().Select(f => f.GetProperty("name").GetString()!).ToList();
}

/// <summary>A test that needs both a real PostgreSQL (<c>CHAOX_TEST_POSTGRES</c>) and a real S3 store (<c>CHAOX_TEST_S3</c>).</summary>
public sealed class PostgresAndS3FactAttribute : FactAttribute
{
    public PostgresAndS3FactAttribute()
    {
        if (string.IsNullOrWhiteSpace(PostgresFactAttribute.ServerConnectionString) || S3FactAttribute.Settings is null)
            Skip = $"Set {PostgresFactAttribute.EnvironmentVariable} and {S3FactAttribute.EnvironmentVariable} to run this test.";
    }
}
