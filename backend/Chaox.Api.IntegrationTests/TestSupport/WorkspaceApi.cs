using System.Net.Http.Json;
using System.Text.Json;
using Chaox.Infrastructure.Simulations;
using Microsoft.Extensions.DependencyInjection;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>The caller's workspaces through the API, for tests that create content.</summary>
public static class WorkspaceApi
{
    /// <summary>The slug of the caller's personal workspace (created on their first request in local mode).</summary>
    public static async Task<string> PersonalSlugAsync(this HttpClient client)
    {
        var workspaces = await client.GetFromJsonAsync<JsonElement>("/api/workspaces");
        return workspaces.EnumerateArray()
            .First(w => w.GetProperty("kind").GetString() == "Personal")
            .GetProperty("slug").GetString()!;
    }

    /// <summary>The items of a list's page (<c>{ items, nextCursor }</c>).</summary>
    public static async Task<JsonElement> GetItemsAsync(this HttpClient client, string url) =>
        (await client.GetFromJsonAsync<JsonElement>(url)).GetProperty("items");

    /// <summary>The ids of a list's page.</summary>
    public static async Task<Guid[]> GetIdsAsync(this HttpClient client, string url) =>
        (await client.GetItemsAsync(url)).EnumerateArray().Select(item => item.GetProperty("id").GetGuid()).ToArray();

    /// <summary>The ids of every page of a list, read one item at a time through its cursors.</summary>
    public static async Task<Guid[]> GetIdsOneByOneAsync(this HttpClient client, string url)
    {
        var ids = new List<Guid>();
        string? cursor = null;
        do
        {
            var page = await client.GetFromJsonAsync<JsonElement>(
                url + (url.Contains('?') ? "&" : "?") + "limit=1" + (cursor is null ? "" : $"&cursor={Uri.EscapeDataString(cursor)}"));
            ids.AddRange(page.GetProperty("items").EnumerateArray().Select(item => item.GetProperty("id").GetGuid()));
            cursor = page.GetProperty("nextCursor").GetString();
        } while (cursor is not null && ids.Count < 100);
        return [.. ids];
    }

    /// <summary>POST /api/workspaces/{personal}/simulations.</summary>
    public static async Task<HttpResponseMessage> CreateSimulationAsync(this HttpClient client, object body) =>
        await client.PostAsJsonAsync($"/api/workspaces/{await client.PersonalSlugAsync()}/simulations", body);

    /// <summary>Deletes a simulation, then deletes it for good from the Deleted list. The worker erases it.</summary>
    public static async Task DeleteForGoodAsync(this HttpClient client, Guid simulation)
    {
        (await client.DeleteAsync($"/api/simulations/{simulation}")).EnsureSuccessStatusCode();
        (await client.DeleteAsync($"/api/simulations/{simulation}?permanent=true")).EnsureSuccessStatusCode();
    }

    /// <summary>One pass of the worker that erases deleted simulations. Returns how many it erased.</summary>
    public static Task<int> EraseSimulationsAsync(this ChaoxApiFactory factory) =>
        factory.Services.GetRequiredService<SimulationRetentionSweeper>().SweepAsync(CancellationToken.None);
}
