using System.Text.Json;
using System.Text.Json.Nodes;
using Chaox.Application.Runs;
using FluentValidation;
using FluentValidation.Results;
using Jagveer.Platform.Contracts.Problems;

namespace Chaox.Api.Endpoints;

internal static class Invalid
{
    /// <summary>The answer to a request with a wrong value: 400 <c>invalid-request</c>, naming the field.</summary>
    public static ValidationException Field(string field, string message) => new([new ValidationFailure(field, message)]);

    /// <summary>
    /// The members of a body that is read one by one. Such an endpoint takes a <see cref="JsonElement"/>: binding a
    /// <see cref="JsonObject"/> with a repeated name fails as if the fault were ours.
    /// </summary>
    public static JsonObject Members(JsonElement body)
    {
        if (body.ValueKind != JsonValueKind.Object)
            throw new RuleException(400, "The request body must be a JSON object.");
        try
        {
            // Validate eagerly. JsonObject otherwise throws when a duplicate is first accessed.
            using var document = JsonDocument.Parse(body.GetRawText(), RunJson.Written);
            return JsonObject.Create(body)!;
        }
        catch (JsonException)
        {
            throw new RuleException(400, "Each property name must occur only once.");
        }
    }
}
