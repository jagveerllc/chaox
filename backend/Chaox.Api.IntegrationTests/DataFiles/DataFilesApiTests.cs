using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Chaox.Application.Common;
using Chaox.Api.IntegrationTests.Auth;
using Chaox.Api.IntegrationTests.Runs;
using Chaox.Api.IntegrationTests.TestSupport;
using Chaox.Application.DataFiles;
using Chaox.Application.Runs;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Chaox.Api.IntegrationTests.DataFiles;

/// <summary>
/// A simulation version's data files (C16) through the API, with in-memory storage: upload, list, download (headers,
/// ETag), delete, the name rule and limits, who may read and write, versions and forks carrying them, objects deleted
/// once no version lists them, signed links, and which runs and checks get them.
/// </summary>
public class DataFilesApiTests
{
    private static readonly byte[] Cities = "name,pop\nA,1\nB,2\n"u8.ToArray();

    [PostgresFact]
    public async Task SaveGuardsTheFileManifestUsedForTheParameterSchema()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var id = await client.CreateSimulationIdAsync("before = 1");
        var url = $"/api/simulations/{id}";
        var revision = (await client.GetFromJsonAsync<JsonElement>(url)).GetProperty("draftRevision").GetString();
        (await PutAsync(client, id, "cities.csv", Cities)).EnsureSuccessStatusCode();

        Task<HttpResponseMessage> SaveAsync(Dictionary<string, string> files) =>
            client.PutAsJsonAsync($"{url}/current", new
            {
                sourceCode = "after = 2", expectedRevision = revision, expectedFiles = files,
                paramsSchema = new[] { new { name = "n", kind = "integer", @default = 2 } }
            });

        (await SaveAsync([])).StatusCode.Should().Be(HttpStatusCode.Conflict);
        var stale = await SaveAsync(new() { ["cities.csv"] = Sha("old"u8.ToArray()) });
        stale.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await stale.Content.ReadAsStringAsync()).Should().Contain("draft-conflict");
        var unchanged = await client.GetFromJsonAsync<JsonElement>(url);
        unchanged.GetProperty("currentSourceCode").GetString().Should().Be("before = 1");
        unchanged.GetProperty("currentParamsSchema").ValueKind.Should().Be(JsonValueKind.Null);

        (await SaveAsync(new() { ["cities.csv"] = Sha(Cities) })).StatusCode.Should().Be(HttpStatusCode.NoContent);
        var saved = await client.GetFromJsonAsync<JsonElement>(url);
        saved.GetProperty("currentParamsSchema")[0].GetProperty("name").GetString().Should().Be("n");
    }

    [PostgresFact]
    public async Task AFile_IsUploaded_Listed_Downloaded_AndDeleted()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        // Whatever type the client says (a browser sends the file's own), the bytes are stored as they are.
        var put = await client.PutAsync($"/api/simulations/{simulation}/data/cities.csv",
            new ByteArrayContent(Cities) { Headers = { ContentType = new MediaTypeHeaderValue("text/csv") } });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        var file = await put.Content.ReadFromJsonAsync<JsonElement>();
        file.GetProperty("name").GetString().Should().Be("cities.csv");
        file.GetProperty("size").GetInt64().Should().Be(Cities.Length);
        file.GetProperty("sha256").GetString().Should().Be(Sha(Cities));
        file.GetProperty("uploadedAtUtc").GetDateTime().Should().BeCloseTo(DateTime.UtcNow, TimeSpan.FromMinutes(1));
        storage.Objects.Keys.Should().Equal($"s3://chaox/simulations/{simulation}/data/{Sha(Cities)}");

        var list = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}/data");
        list.GetProperty("version").GetInt32().Should().Be(1);
        list.GetProperty("files").EnumerateArray().Select(f => f.GetProperty("name").GetString()).Should().Equal("cities.csv");
        var limits = list.GetProperty("limits");
        limits.GetProperty("maxFileBytes").GetInt64().Should().Be(25L * 1024 * 1024);
        limits.GetProperty("maxFiles").GetInt32().Should().Be(20);
        limits.GetProperty("maxTotalBytes").GetInt64().Should().Be(100L * 1024 * 1024);

        var download = await client.GetAsync($"/api/simulations/{simulation}/data/cities.csv");
        download.StatusCode.Should().Be(HttpStatusCode.OK);
        (await download.Content.ReadAsByteArrayAsync()).Should().Equal(Cities);
        download.Content.Headers.ContentType!.MediaType.Should().Be("application/octet-stream");
        download.Content.Headers.ContentLength.Should().Be(Cities.Length);
        download.Content.Headers.ContentDisposition!.DispositionType.Should().Be("attachment");
        download.Content.Headers.ContentDisposition.FileName!.Trim('"').Should().Be("cities.csv");
        download.Headers.GetValues("X-Content-Type-Options").Single().Should().Be("nosniff");
        download.Headers.GetValues("Content-Security-Policy").Single().Should().Be("default-src 'none'; sandbox");
        download.Headers.ETag!.Tag.Should().Be($"\"{Sha(Cities)}\"");
        download.Headers.CacheControl!.NoCache.Should().BeTrue("the editable version's file may be replaced");
        download.Headers.Contains("Access-Control-Allow-Origin").Should().BeFalse();

        foreach (var tag in new[] { $"\"{Sha(Cities)}\"", $"W/\"{Sha(Cities)}\"", $"\"other\", \"{Sha(Cities)}\"", "*" })
        {
            using var conditional = new HttpRequestMessage(HttpMethod.Get, $"/api/simulations/{simulation}/data/cities.csv");
            conditional.Headers.TryAddWithoutValidation("If-None-Match", tag);
            var cached = await client.SendAsync(conditional);
            cached.StatusCode.Should().Be(HttpStatusCode.NotModified, tag);
            (await cached.Content.ReadAsByteArrayAsync()).Should().BeEmpty();
        }
        using (var stale = new HttpRequestMessage(HttpMethod.Get, $"/api/simulations/{simulation}/data/cities.csv"))
        {
            stale.Headers.TryAddWithoutValidation("If-None-Match", $"\"{new string('0', 64)}\"");
            (await client.SendAsync(stale)).StatusCode.Should().Be(HttpStatusCode.OK);
        }

        (await client.DeleteAsync($"/api/simulations/{simulation}/data/cities.csv")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await client.DeleteAsync($"/api/simulations/{simulation}/data/cities.csv")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.GetAsync($"/api/simulations/{simulation}/data/cities.csv")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        storage.Objects.Should().BeEmpty("no version lists the bytes any more");
    }

    [PostgresFact]
    public async Task ManifestObjectRemovedAfterLookup_ReturnsUnavailableWithoutFileHeaders()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        (await PutAsync(client, simulation, "cities.csv", Cities)).EnsureSuccessStatusCode();
        var url = $"/api/simulations/{simulation}/data/cities.csv";
        (await client.GetByteArrayAsync(url)).Should().Equal(Cities);

        storage.BeforeDownload = (uri, _) => storage.DeleteAsync(uri);
        var response = await client.GetAsync(url);

        storage.Objects.Should().BeEmpty();
        response.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        response.Headers.ETag.Should().BeNull();
        response.Content.Headers.ContentDisposition.Should().BeNull();
        response.Content.Headers.ContentType!.MediaType.Should().Be("application/problem+json");
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("code").GetString().Should().Be("file-unavailable");
    }

    [PostgresFact]
    public async Task ReplacingAFile_KeepsOneObjectPerContent_AndDeletesTheOldOne()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var other = "x\n1\n"u8.ToArray();

        (await PutAsync(client, simulation, "a.csv", Cities)).EnsureSuccessStatusCode();
        (await PutAsync(client, simulation, "b.csv", Cities)).EnsureSuccessStatusCode();
        storage.Objects.Should().HaveCount(1, "two names with the same bytes share an object");

        (await PutAsync(client, simulation, "a.csv", other)).EnsureSuccessStatusCode();
        storage.Objects.Should().HaveCount(2, "b.csv still has the old bytes");
        (await PutAsync(client, simulation, "b.csv", other)).EnsureSuccessStatusCode();
        storage.Objects.Keys.Should().Equal($"s3://chaox/simulations/{simulation}/data/{Sha(other)}");
        (await client.GetByteArrayAsync($"/api/simulations/{simulation}/data/a.csv")).Should().Equal(other);
    }

    [PostgresTheory]
    [InlineData("..%2Fa.csv")]
    [InlineData("a%2Fb.csv")]
    [InlineData(".hidden")]
    [InlineData("a.")]
    [InlineData("a%20b.csv")]
    [InlineData("a.csv%0A")]
    [InlineData("%C3%A9t%C3%A9.csv")]
    [InlineData("-a")]
    public async Task NamesOutsideTheRule_AreRefused_WithoutTouchingStorage(string name)
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var put = await client.PutAsync($"/api/simulations/{simulation}/data/{name}", new ByteArrayContent(Cities));
        put.StatusCode.Should().BeOneOf(HttpStatusCode.BadRequest, HttpStatusCode.NotFound);
        (await client.GetAsync($"/api/simulations/{simulation}/data/{name}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.DeleteAsync($"/api/simulations/{simulation}/data/{name}")).StatusCode
            .Should().BeOneOf(HttpStatusCode.BadRequest, HttpStatusCode.NotFound);
        storage.Objects.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task ANameOfAHundredCharacters_IsFine_AndOneMoreIsNot()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        (await PutAsync(client, simulation, new string('a', 96) + ".csv", Cities)).StatusCode.Should().Be(HttpStatusCode.OK);
        (await PutAsync(client, simulation, new string('a', 97) + ".csv", Cities)).StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await PutAsync(client, simulation, "Data_2.v1-final.NPY", Cities)).StatusCode.Should().Be(HttpStatusCode.OK, "case and these marks are fine");
    }

    [PostgresFact]
    public async Task Sizes_AreEnforced_BeforeAndWhileTheBodyIsRead()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), new() { ["Data:MaxFileBytes"] = "10", ["Data:MaxTotalBytes"] = "15" }, storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        // Over the file cap by its Content-Length: refused before the body is read.
        var big = await PutAsync(client, simulation, "big.bin", new byte[11]);
        big.StatusCode.Should().Be(HttpStatusCode.RequestEntityTooLarge);
        (await big.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("too-large");

        // No Content-Length (chunked): 411.
        using (var chunked = new HttpRequestMessage(HttpMethod.Put, $"/api/simulations/{simulation}/data/c.bin"))
        {
            chunked.Content = new StreamContent(new NoLengthStream(new byte[3]));
            chunked.Headers.TransferEncodingChunked = true;
            (await client.SendAsync(chunked)).StatusCode.Should().Be(HttpStatusCode.LengthRequired);
        }

        // The total: 10 + 6 > 15.
        (await PutAsync(client, simulation, "a.bin", new byte[10])).EnsureSuccessStatusCode();
        var over = await PutAsync(client, simulation, "b.bin", new byte[6]);
        over.StatusCode.Should().Be(HttpStatusCode.Conflict);
        var problem = await over.Content.ReadFromJsonAsync<JsonElement>();
        problem.GetProperty("type").GetString().Should().Be("data-files-limit");
        problem.GetProperty("limit").GetString().Should().Be("max_data_bytes");
        problem.GetProperty("max").GetInt64().Should().Be(15);
        // Replacing counts the new size instead of the old one.
        (await PutAsync(client, simulation, "a.bin", new byte[5])).EnsureSuccessStatusCode();
        (await PutAsync(client, simulation, "b.bin", new byte[6])).EnsureSuccessStatusCode();
        storage.Objects.Should().HaveCount(2);

        // An empty file is a file.
        (await PutAsync(client, simulation, "empty.txt", [])).StatusCode.Should().Be(HttpStatusCode.OK);
        var empty = await client.GetAsync($"/api/simulations/{simulation}/data/empty.txt");
        empty.StatusCode.Should().Be(HttpStatusCode.OK);
        empty.Content.Headers.ContentLength.Should().Be(0);
        empty.Headers.ETag!.Tag.Should().Be($"\"{Sha([])}\"");
    }

    [PostgresFact]
    public async Task ABodyShorterOrLongerThanItsLength_StoresNothing()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        // The API reads the body itself, so its rules hold whatever the server in front of it enforces.
        await using var scope = factory.Services.CreateAsyncScope();
        foreach (var (claimed, body) in new[] { (10L, new byte[4]), (2L, new byte[4]) })
        {
            var spool = () => DataUpload.SpoolAsync(new MemoryStream(body), claimed, 25, CancellationToken.None);
            await spool.Should().ThrowAsync<InvalidDataUploadException>();
        }
        var tooLarge = () => DataUpload.SpoolAsync(new MemoryStream(new byte[30]), 30, 25, CancellationToken.None);
        await tooLarge.Should().ThrowAsync<DataFileTooLargeException>("the cap holds whatever Content-Length said");
        await using (var ok = await DataUpload.SpoolAsync(new MemoryStream(Cities), Cities.Length, 25, CancellationToken.None))
        {
            ok.Sha256.Should().Be(Sha(Cities));
            ok.Size.Should().Be(Cities.Length);
        }
        storage.Objects.Should().BeEmpty();
    }

    [PostgresFact]
    public async Task TheFileCount_IsLimited_AndAReplaceDoesntCount()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), new() { ["Data:MaxFiles"] = "2" });
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        (await PutAsync(client, simulation, "a.csv", Cities)).EnsureSuccessStatusCode();
        (await PutAsync(client, simulation, "b.csv", Cities)).EnsureSuccessStatusCode();
        var third = await PutAsync(client, simulation, "c.csv", Cities);
        third.StatusCode.Should().Be(HttpStatusCode.Conflict);
        (await third.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("limit").GetString().Should().Be("max_data_files");
        (await PutAsync(client, simulation, "b.csv", "new"u8.ToArray())).StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [PostgresFact]
    public async Task Publishing_LocksTheFiles_AndTheNextVersionStartsWithThem()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        (await PutAsync(client, simulation, "cities.csv", Cities)).EnsureSuccessStatusCode();
        (await PutAsync(client, simulation, "gone.txt", "bye"u8.ToArray())).EnsureSuccessStatusCode();

        (await client.PostAsync($"/api/simulations/{simulation}/versions", null)).StatusCode.Should().Be(HttpStatusCode.NoContent);
        var changed = "name,pop\nC,3\n"u8.ToArray();
        (await PutAsync(client, simulation, "cities.csv", changed)).EnsureSuccessStatusCode();
        (await PutAsync(client, simulation, "v2.txt", "new"u8.ToArray())).EnsureSuccessStatusCode();
        (await client.DeleteAsync($"/api/simulations/{simulation}/data/gone.txt")).EnsureSuccessStatusCode();

        var detail = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}");
        var versions = detail.GetProperty("versions").EnumerateArray().ToList();
        Names(versions[0].GetProperty("dataFiles")).Should().Equal("cities.csv", "gone.txt");
        Names(versions[1].GetProperty("dataFiles")).Should().Equal("cities.csv", "v2.txt");
        var v1 = await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}/versions/{versions[0].GetProperty("id").GetGuid()}");
        v1.GetProperty("dataFiles").EnumerateArray().First().GetProperty("sha256").GetString().Should().Be(Sha(Cities));

        (await client.GetByteArrayAsync($"/api/simulations/{simulation}/data/cities.csv?version=1")).Should().Equal(Cities);
        (await client.GetByteArrayAsync($"/api/simulations/{simulation}/data/cities.csv")).Should().Equal(changed);
        (await client.GetByteArrayAsync($"/api/simulations/{simulation}/data/gone.txt?version=1")).Should().Equal("bye"u8.ToArray(),
            "a locked version keeps its files, objects included");
        (await client.GetAsync($"/api/simulations/{simulation}/data/v2.txt?version=1")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await client.GetAsync($"/api/simulations/{simulation}/data?version=9")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        var locked = await client.GetAsync($"/api/simulations/{simulation}/data/cities.csv?version=1");
        locked.Headers.CacheControl!.NoCache.Should().BeTrue("membership and visibility may change even on a locked version");
        storage.Objects.Should().HaveCount(4, "both versions' bytes are kept: cities.csv twice, gone.txt, v2.txt");
    }

    [PostgresFact]
    public async Task AFork_CopiesTheFilesAndTheirObjects()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        (await PutAsync(client, simulation, "a.csv", Cities)).EnsureSuccessStatusCode();
        (await PutAsync(client, simulation, "b.csv", Cities)).EnsureSuccessStatusCode();

        var fork = (await (await client.PostAsJsonAsync($"/api/simulations/{simulation}/fork", new { }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

        Names((await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{fork}/data")).GetProperty("files")).Should().Equal("a.csv", "b.csv");
        storage.Objects.Keys.Should().Contain($"s3://chaox/simulations/{fork}/data/{Sha(Cities)}");
        (await client.GetByteArrayAsync($"/api/simulations/{fork}/data/a.csv")).Should().Equal(Cities);

        // Each has its own objects: deleting the original's file leaves the fork's.
        (await client.DeleteAsync($"/api/simulations/{simulation}/data/a.csv")).EnsureSuccessStatusCode();
        (await client.DeleteAsync($"/api/simulations/{simulation}/data/b.csv")).EnsureSuccessStatusCode();
        (await client.GetByteArrayAsync($"/api/simulations/{fork}/data/b.csv")).Should().Equal(Cities);
    }

    [PostgresFact]
    public async Task AForkWhoseObjectsCantBeCopied_IsNotSaved()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        (await PutAsync(client, simulation, "a.csv", Cities)).EnsureSuccessStatusCode();
        var before = (await client.GetItemsAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/simulations")).GetArrayLength();

        storage.FailCopies = true;
        var fork = await client.PostAsJsonAsync($"/api/simulations/{simulation}/fork", new { });
        fork.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        (await fork.Content.ReadAsStringAsync()).Should().NotContain("s3://");
        (await client.GetItemsAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/simulations")).GetArrayLength().Should().Be(before);

        // An object storage lost: the same.
        storage.FailCopies = false;
        storage.Objects.Clear();
        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/fork", new { })).StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
    }

    [PostgresFact]
    public async Task DeletingTheSimulation_DeletesItsObjects_OrKeepsItWhenStorageFails()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var keep = await client.CreateSimulationIdAsync();
        (await PutAsync(client, simulation, "a.csv", Cities)).EnsureSuccessStatusCode();
        (await client.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        (await PutAsync(client, simulation, "b.csv", "b"u8.ToArray())).EnsureSuccessStatusCode();
        (await PutAsync(client, keep, "a.csv", Cities)).EnsureSuccessStatusCode();

        await client.DeleteForGoodAsync(simulation);
        storage.FailDeletes = true;
        (await factory.EraseSimulationsAsync()).Should().Be(0);
        storage.Objects.Should().HaveCount(3, "nothing was deleted");

        storage.FailDeletes = false;
        (await factory.EraseSimulationsAsync()).Should().Be(1);
        storage.Objects.Keys.Should().Equal($"s3://chaox/simulations/{keep}/data/{Sha(Cities)}");
    }

    [PostgresFact]
    public async Task AnObjectThatCantBeDeleted_LeavesTheChangeStanding()
    {
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        (await PutAsync(client, simulation, "a.csv", Cities)).EnsureSuccessStatusCode();

        storage.FailDeletes = true;
        (await client.DeleteAsync($"/api/simulations/{simulation}/data/a.csv")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        Names((await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}/data")).GetProperty("files")).Should().BeEmpty();
        storage.Objects.Should().HaveCount(1, "left behind until the simulation is deleted");
    }

    [PostgresFact]
    public async Task WithoutStorage_DataFilesAreOff()
    {
        await using var factory = new ChaoxApiFactory();
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        (await client.GetFromJsonAsync<JsonElement>("/api/config")).GetProperty("settings").GetProperty("data").GetProperty("enabled").GetBoolean().Should().BeFalse();
        (await PutAsync(client, simulation, "a.csv", Cities)).StatusCode.Should().Be(HttpStatusCode.NotFound);
        Names((await client.GetFromJsonAsync<JsonElement>($"/api/simulations/{simulation}/data")).GetProperty("files")).Should().BeEmpty();
    }

    [PostgresFact]
    public async Task WithStorage_TheConfigSaysSo()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner(), new() { ["Data:MaxFiles"] = "7" });
        var data = (await factory.Anonymous().GetFromJsonAsync<JsonElement>("/api/config")).GetProperty("settings").GetProperty("data");
        data.GetProperty("enabled").GetBoolean().Should().BeTrue();
        data.GetProperty("maxFiles").GetInt32().Should().Be(7);
    }

    [PostgresTheory]
    [InlineData("0", "20", "100")]
    [InlineData("10", "0", "100")]
    public void InvalidLimits_StopStartup(string fileBytes, string files, string totalBytes)
    {
        var options = new DataFilesOptions { MaxFileBytes = long.Parse(fileBytes), MaxFiles = int.Parse(files), MaxTotalBytes = long.Parse(totalBytes) };
        new DataFilesOptionsValidator().Validate(null, options).Failed.Should().BeTrue();
        new DataFilesOptionsValidator().Validate(null, new DataFilesOptions()).Succeeded.Should().BeTrue();
    }

    [PostgresFact]
    public async Task OnlyReleasedFiles_ArePublic_EvenAfterDraftReplacement()
    {
        await using var factory = ApiKeyTests.OidcFactory();
        var alice = factory.SignedIn("user|alice", TestClaims.Team("owner"));
        var vera = factory.SignedIn("user|vera", TestClaims.Team("viewer"));
        var bob = factory.SignedIn("user|bob");
        var anonymous = factory.Anonymous();
        const string team = "lab";
        var closed = await CreateAsync(alice, team, isPublic: false);
        var open = await CreateAsync(alice, team, isPublic: true);
        (await PutAsync(alice, closed, "a.csv", Cities)).EnsureSuccessStatusCode();
        (await PutAsync(alice, open, "a.csv", Cities)).EnsureSuccessStatusCode();
        (await anonymous.GetAsync($"/api/simulations/{open}/data")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await alice.PostAsync($"/api/simulations/{open}/versions", null)).EnsureSuccessStatusCode();
        var draft = "private"u8.ToArray();
        (await PutAsync(alice, open, "a.csv", draft)).EnsureSuccessStatusCode();
        (await vera.GetByteArrayAsync($"/api/simulations/{open}/data/a.csv")).Should().Equal(draft);

        foreach (var reader in new[] { alice, vera, bob, anonymous })
        {
            (await reader.GetAsync($"/api/simulations/{open}/data")).StatusCode.Should().Be(HttpStatusCode.OK);
            (await reader.GetAsync($"/api/simulations/{open}/data/a.csv")).StatusCode.Should().Be(HttpStatusCode.OK);
        }
        (await vera.GetAsync($"/api/simulations/{closed}/data/a.csv")).StatusCode.Should().Be(HttpStatusCode.OK, "a Viewer reads");
        foreach (var outsider in new[] { bob, anonymous })
        {
            (await outsider.GetByteArrayAsync($"/api/simulations/{open}/data/a.csv")).Should().Equal(Cities);
            (await outsider.GetAsync($"/api/simulations/{open}/data?version=2")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await outsider.GetAsync($"/api/simulations/{open}/data/a.csv?version=2")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await outsider.GetAsync($"/api/simulations/{closed}/data")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await outsider.GetAsync($"/api/simulations/{closed}/data/a.csv")).StatusCode.Should().Be(HttpStatusCode.NotFound);
        }

        // Writing is for Editors: a Viewer gets 403, anyone else 404 (or 401 signed out), whether public or not.
        foreach (var simulation in new[] { closed, open })
        {
            (await PutAsync(vera, simulation, "b.csv", Cities)).StatusCode.Should().Be(HttpStatusCode.Forbidden);
            (await vera.DeleteAsync($"/api/simulations/{simulation}/data/a.csv")).StatusCode.Should().Be(HttpStatusCode.Forbidden);
            (await PutAsync(bob, simulation, "b.csv", Cities)).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await bob.DeleteAsync($"/api/simulations/{simulation}/data/a.csv")).StatusCode.Should().Be(HttpStatusCode.NotFound);
            (await PutAsync(anonymous, simulation, "b.csv", Cities)).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        }
        Names((await alice.GetFromJsonAsync<JsonElement>($"/api/simulations/{open}/data")).GetProperty("files")).Should().Equal("a.csv");
    }

    [PostgresFact]
    public async Task AnApiKey_ReadsFiles_ButCantWriteThem()
    {
        await using var factory = ApiKeyTests.OidcFactory();
        var alice = factory.SignedIn("user|alice");
        var simulation = await alice.CreateSimulationIdAsync();
        (await PutAsync(alice, simulation, "a.csv", Cities)).EnsureSuccessStatusCode();
        var agent = ApiKeyTests.KeyClient(factory, await ApiKeyTests.MakeKeyAsync(alice, "read", "run", "write"));

        (await agent.GetAsync($"/api/simulations/{simulation}/data/a.csv")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await PutAsync(agent, simulation, "b.csv", Cities)).StatusCode.Should().Be(HttpStatusCode.Forbidden, "uploads need an interactive sign-in");
        (await agent.DeleteAsync($"/api/simulations/{simulation}/data/a.csv")).StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    [PostgresFact]
    public async Task Uploads_AreRateLimited()
    {
        await using var factory = RunsApiTests.Factory(new FakeCloudRunner());
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();

        var statuses = new List<HttpStatusCode>();
        for (var i = 0; i < 61; i++)
            statuses.Add((await PutAsync(client, simulation, "a.csv", Cities)).StatusCode);
        statuses.Take(60).Should().OnlyContain(s => s == HttpStatusCode.OK);
        statuses[60].Should().Be(HttpStatusCode.TooManyRequests);
    }

    [PostgresFact]
    public async Task SignedLinks_ServeOneFileOfOneVersion_ToAnyoneUntilTheyExpire()
    {
        var time = new MutableTime(DateTimeOffset.UtcNow);
        await using var factory = ApiKeyTests.OidcFactory(time: time);
        var alice = factory.SignedIn("user|alice");
        var anonymous = factory.Anonymous();
        var simulation = await alice.CreateSimulationIdAsync();
        (await PutAsync(alice, simulation, "a.csv", Cities)).EnsureSuccessStatusCode();
        (await PutAsync(alice, simulation, "b.csv", "b"u8.ToArray())).EnsureSuccessStatusCode();
        var links = factory.Services.GetRequiredService<ISignedLinks>();
        var link = new Uri(links.Create($"/api/simulations/{simulation}/data/a.csv?version=1&sha256={Sha(Cities)}"));
        var path = link.PathAndQuery;

        var served = await anonymous.GetAsync(path);
        served.StatusCode.Should().Be(HttpStatusCode.OK);
        (await served.Content.ReadAsByteArrayAsync()).Should().Equal(Cities);
        served.Headers.GetValues("Access-Control-Allow-Origin").Single().Should().Be("*");
        served.Headers.GetValues("Content-Security-Policy").Single().Should().Contain("sandbox");

        foreach (var forged in new[]
                 {
                     path.Replace("/a.csv?", "/b.csv?"),
                     path.Replace("version=1", "version=2"),
                     path.Replace(Sha(Cities), Sha("private"u8.ToArray())),
                     path.Replace("&sig=", "&sig=A"),
                     path[..path.IndexOf("&sig=", StringComparison.Ordinal)],
                     path.Replace("version=1&", string.Empty),
                     path.Replace(simulation.ToString("D"), Guid.NewGuid().ToString("D"))
                 })
        {
            var refused = await anonymous.GetAsync(forged);
            refused.StatusCode.Should().Be(HttpStatusCode.Forbidden, forged);
            (await refused.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("type").GetString().Should().Be("invalid-file-link");
        }
        (await anonymous.GetAsync($"/api/simulations/{simulation}/data/a.csv")).StatusCode.Should().Be(HttpStatusCode.NotFound, "unsigned, it's private");

        (await PutAsync(alice, simulation, "a.csv", "private"u8.ToArray())).EnsureSuccessStatusCode();
        (await anonymous.GetAsync(path)).StatusCode.Should().Be(HttpStatusCode.NotFound, "a link may never follow a replacement");

        time.Now += TimeSpan.FromMinutes(16);
        (await anonymous.GetAsync(path)).StatusCode.Should().Be(HttpStatusCode.Forbidden, "it has expired");
    }

    [PostgresTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task StandaloneRuns_HoldReplacedInputsUntilTheLastCancellation(bool retryDelete)
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(runner, storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        var key = $"s3://chaox/simulations/{simulation}/data/{Sha(Cities)}";
        (await PutAsync(client, simulation, "cities.csv", Cities)).EnsureSuccessStatusCode();
        var first = await RunsApiTests.StartBatchAsync(client, simulation);
        var second = await RunsApiTests.StartBatchAsync(client, simulation);
        (await PutAsync(client, simulation, "cities.csv", "changed"u8.ToArray())).EnsureSuccessStatusCode();
        storage.Objects.Keys.Should().Contain(key);
        (await client.PostAsync($"/api/runs/{first}/cancel", null)).EnsureSuccessStatusCode();
        storage.Objects.Keys.Should().Contain(key);
        storage.FailDeletes = retryDelete;
        (await client.PostAsync($"/api/runs/{second}/cancel", null)).EnsureSuccessStatusCode();
        if (retryDelete)
        {
            storage.Objects.Keys.Should().Contain(key);
            storage.FailDeletes = false;
            await using var scope = factory.Services.CreateAsyncScope();
            await scope.ServiceProvider.GetRequiredService<IRunInputRelease>().RetryAsync(CancellationToken.None);
        }
        storage.Objects.Keys.Should().NotContain(key);
        storage.Objects.Should().HaveCount(1);
    }

    [PostgresFact]
    public async Task RunsAndChecksOfASavedSimulation_GetItsVersionsFiles_AndScratchRunsNone()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(runner, storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        (await PutAsync(client, simulation, "cities.csv", Cities)).EnsureSuccessStatusCode();
        (await PutAsync(client, simulation, "a.json", "{}"u8.ToArray())).EnsureSuccessStatusCode();
        var slug = await client.PersonalSlugAsync();

        var saved = await RunsApiTests.StartBatchAsync(client, simulation);
        var draft = await StartAsync(client, $"/api/simulations/{simulation}/runs", new { kind = "batch", source = "x = 2\n" });
        (await client.PostAsync($"/api/simulations/{simulation}/versions", null)).EnsureSuccessStatusCode();
        (await client.DeleteAsync($"/api/simulations/{simulation}/data/a.json")).EnsureSuccessStatusCode();
        var ofVersion1 = await StartAsync(client, $"/api/simulations/{simulation}/runs", new { kind = "batch" });
        var scratch = await StartAsync(client, $"/api/workspaces/{slug}/runs", new { kind = "batch", source = "x = 3\n" });

        var expected = new[]
        {
            ("a.json", 2L, Sha("{}"u8.ToArray()), $"simulations/{simulation}/data/{Sha("{}"u8.ToArray())}"),
            ("cities.csv", (long)Cities.Length, Sha(Cities), $"simulations/{simulation}/data/{Sha(Cities)}")
        };
        Files(runner.Submitted[saved].Data).Should().Equal(expected, "sorted by name, with the objects' keys");
        Files(runner.Submitted[draft].Data).Should().Equal(expected, "a draft runs with the current version's files");
        Files(runner.Submitted[ofVersion1].Data).Should().Equal([expected[1]], "the current version (2) no longer has a.json");
        runner.Submitted[scratch].Data.Should().BeNull("a scratch run has no simulation, so no files");

        (await client.PostAsJsonAsync($"/api/simulations/{simulation}/check", new { })).EnsureSuccessStatusCode();
        (await client.PostAsJsonAsync($"/api/workspaces/{slug}/check", new { source = "x = 1\n" })).EnsureSuccessStatusCode();
        var checks = runner.Checks.ToList();
        Files(checks[^2].Data).Should().Equal([expected[1]]);
        checks[^1].Data.Should().BeNull();
    }

    [PostgresFact]
    public async Task TheCloudrunnersCheckResultsAndRunErrors_KeepTheMissingFileMarker()
    {
        var runner = new FakeCloudRunner();
        var storage = new InMemoryObjectStorage();
        await using var factory = RunsApiTests.Factory(runner, storage: storage);
        var client = factory.CreateClient();
        var simulation = await client.CreateSimulationIdAsync();
        runner.CheckResponse = _ =>
        {
            using var document = JsonDocument.Parse("""
                {"ok": false, "problems": [
                  {"severity": "warning", "phase": "load", "line": 3, "message": "sim.py reads data file 'x.csv', which this simulation doesn't have", "data_file": "x.csv"},
                  {"severity": "error", "phase": "load", "line": 3, "message": "FileNotFoundError: x.csv", "data_file": "x.csv"}],
                 "params": [], "settings": {"steps": 1, "dt": 1.0}, "channels": {"order": [], "items": {}}}
                """);
            return new Application.Runs.Services.CheckResult(document.RootElement);
        };

        var check = await client.PostAsJsonAsync($"/api/simulations/{simulation}/check", new { });
        var problems = (await check.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("problems").EnumerateArray().ToList();
        problems.Select(p => p.GetProperty("data_file").GetString()).Should().Equal("x.csv", "x.csv");

        var run = await RunsApiTests.StartBatchAsync(client, simulation);
        var callback = await Callbacks.PostAsync(client, run, new
        {
            runId = run, status = "failed", stepsCompleted = 0, durationSeconds = 1, cpuMillicores = 1000,
            error = new { phase = "load", message = "FileNotFoundError: x.csv", line = 3, data_file = "x.csv" }
        });
        callback.EnsureSuccessStatusCode();
        var ended = await client.GetFromJsonAsync<JsonElement>($"/api/runs/{run}");
        ended.GetProperty("error").GetProperty("data_file").GetString().Should().Be("x.csv");
    }

    internal static Task<HttpResponseMessage> PutAsync(HttpClient client, Guid simulation, string name, byte[] bytes) =>
        client.PutAsync($"/api/simulations/{simulation}/data/{name}", new ByteArrayContent(bytes));

    internal static string Sha(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));

    private static IEnumerable<string?> Names(JsonElement files) => files.EnumerateArray().Select(f => f.GetProperty("name").GetString());

    private static IEnumerable<(string, long, string, string)> Files(IReadOnlyList<Application.Runs.Services.RunDataFile>? data) =>
        (data ?? []).Select(f => (f.Name, f.Size, f.Sha256, f.Key));

    private static async Task<Guid> CreateAsync(HttpClient client, string slug, bool isPublic) =>
        (await (await client.PostAsJsonAsync($"/api/workspaces/{slug}/simulations", new { name = "Data", isPublic }))
            .Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();

    private static async Task<Guid> StartAsync(HttpClient client, string path, object body)
    {
        var response = await client.PostAsJsonAsync(path, body);
        response.IsSuccessStatusCode.Should().BeTrue(await response.Content.ReadAsStringAsync());
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
    }

    /// <summary>A body without a length, so the request is chunked.</summary>
    private sealed class NoLengthStream(byte[] bytes) : MemoryStream(bytes)
    {
        public override bool CanSeek => false;
    }
}
